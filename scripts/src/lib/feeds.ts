/**
 * The oracle's CoinGecko price feeds: what is stored on chain, which pool cross-checks a token, and the integer form
 * prices are posted in. The deploy opens the feeds with this and the keeper posts to them.
 */
import * as anchor from "@coral-xyz/anchor";
import { getScaledUiAmountConfig, TOKEN_2022_PROGRAM_ID, unpackMint } from "@solana/spl-token";
import { AccountInfo, Connection, PublicKey } from "@solana/web3.js";
import { PoolEntry } from "../config/pools";
import { PoolType } from "../config/solana";
import { CoinGecko } from "./coingecko";
import { priceFeedPda } from "./pda";
import { readPool } from "./pools";

export const PRICE_DECIMALS = 9;

/** The oracle's `PoolKind` of each pool type. */
export const POOL_KIND: Record<PoolType, Record<string, object>> = {
  amm_v4: { raydiumAmmV4: {} },
  cpmm: { raydiumCpmm: {} },
  clmm: { raydiumClmm: {} },
};

/** The pool types priced by their vaults' balances; a CLMM pool keeps its price in the pool account. */
const PRICED_BY_VAULTS: readonly PoolType[] = ["amm_v4", "cpmm"];

/** The deepest of a token's pools. */
export function deepestPool(pools: readonly PoolEntry[], mint: PublicKey): PoolEntry | undefined {
  return pools.filter((p) => p.mint === mint.toBase58()).sort((a, b) => b.thinSideUsd - a.thinSideUsd)[0];
}

/** What a post of `mint` has to pass for its pool check: the pool, the other token's feed, a constant-product pool's vaults. */
export async function poolCheckAccounts(conn: Pick<Connection, "getAccountInfo">, pool: PublicKey, mint: PublicKey): Promise<PublicKey[]> {
  const found = readPool(await conn.getAccountInfo(pool));
  if (!found) throw new Error(`${pool.toBase58()} is not a pool of a supported program on this cluster`);
  const quote = found.mints.find((other) => !other.equals(mint));
  if (!quote || !found.mints.some((own) => own.equals(mint))) throw new Error(`pool ${pool.toBase58()} does not trade ${mint.toBase58()}`);
  return [pool, priceFeedPda(quote), ...(PRICED_BY_VAULTS.includes(found.dex.poolType) ? found.vaults : [])];
}

/** A decimal price as whole billionths of a dollar, rounded down, without passing through a float. */
export function usdE9(price: string): bigint {
  const match = /^(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(price.trim());
  if (!match) throw new Error(`"${price}" is not a price`);
  const [, whole, fraction = "", exponent = "0"] = match;
  const shift = PRICE_DECIMALS - fraction.length + Number(exponent);
  const digits = BigInt(whole + fraction);
  return shift >= 0 ? digits * 10n ** BigInt(shift) : digits / 10n ** BigInt(-shift);
}

/**
 * How many tokens a wallet shows for each one the chain counts. An issuer raises it when a stock pays a dividend or splits
 * (Token-2022's `ScaledUiAmount`). A market lists the price of a token as shown; a pool, and CoinGecko's on-chain price,
 * that of a token as counted, which is this many times as much. 1 for any other mint.
 */
export function shownPerToken(mint: PublicKey, account: AccountInfo<Buffer> | null, now: number): number {
  if (!account?.owner.equals(TOKEN_2022_PROGRAM_ID)) return 1;
  const scaled = getScaledUiAmountConfig(unpackMint(mint, account, TOKEN_2022_PROGRAM_ID));
  if (!scaled) return 1;
  return now >= Number(scaled.newMultiplierEffectiveTimestamp) ? scaled.newMultiplier : scaled.multiplier;
}

/**
 * CoinGecko's price of each mint, per token as the chain counts them. The on-chain price comes first; now and then the API
 * has none for a token, USDC included, and its market price then stands in. A mint with neither is left out.
 */
export async function fetchPrices(coingecko: Pick<CoinGecko, "tokenPrices" | "marketPrices">, conn: Connection, mints: readonly PublicKey[], now: number): Promise<Map<string, string>> {
  const prices = new Map(await coingecko.tokenPrices(mints));
  const missing = mints.filter((mint) => !prices.has(mint.toBase58()));
  if (missing.length === 0) return prices;
  const [market, accounts] = await Promise.all([coingecko.marketPrices(missing).catch(() => new Map<string, number>()), conn.getMultipleAccountsInfo(missing)]);
  for (const [i, mint] of missing.entries()) {
    const shown = market.get(mint.toBase58());
    if (shown !== undefined) prices.set(mint.toBase58(), (shown * shownPerToken(mint, accounts[i], now)).toFixed(12));
  }
  return prices;
}

/** A mint's `PriceFeed`, as the oracle stores it. */
export interface PriceFeed {
  mint: PublicKey;
  priceUsdE9: bigint;
  /** In dollars, for display. */
  price: number;
  updatedAt: number;
  paused: boolean;
  /** Why it is paused: `outsideBand`, `poolDeviation`, `referenceDeviation`, `unchecked` or `admin`. */
  pauseReason: string;
  /** `FeedConfig`, as Anchor decodes it. */
  config: any;
}

export async function fetchPriceFeeds(oracle: anchor.Program, mints: readonly PublicKey[]): Promise<(PriceFeed | null)[]> {
  const accounts: any[] = await (oracle.account as any).priceFeed.fetchMultiple(mints.map(priceFeedPda));
  return accounts.map((feed) =>
    feed === null
      ? null
      : {
          mint: feed.mint,
          priceUsdE9: BigInt(feed.priceUsdE9.toString()),
          price: Number(feed.priceUsdE9.toString()) / 10 ** PRICE_DECIMALS,
          updatedAt: Number(feed.updatedAt.toString()),
          paused: feed.paused,
          pauseReason: Object.keys(feed.pauseReason)[0],
          config: feed.config,
        },
  );
}

export async function fetchPriceFeed(oracle: anchor.Program, mint: PublicKey): Promise<PriceFeed | null> {
  return (await fetchPriceFeeds(oracle, [mint]))[0];
}

/** Mirrors `PriceFeed::read_price`: "live" when the feed may back new risk, or why it may not. */
export function feedState(feed: PriceFeed, now: number): string {
  if (feed.paused) return `paused (${feed.pauseReason})`;
  if (feed.priceUsdE9 === 0n) return "no price yet";
  const age = Math.abs(now - feed.updatedAt);
  return age > feed.config.maxStalenessS ? `stale (${age}s)` : "live";
}
