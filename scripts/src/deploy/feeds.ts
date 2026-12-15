/**
 * Phase 2, the CoinGecko prices: each token's price feed (`open_price_feed`), its settings whenever they differ from
 * the config, and the first post of every feed without one, since a token registers only while it has a price.
 */
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { loadPools } from "../config/pools";
import { chainTime, loadKeypair } from "../lib/chain";
import { toBaseUnits } from "../lib/cli";
import { CoinGecko } from "../lib/coingecko";
import { AssetSpec, configKey, NetworkConfig, resolveOracle } from "../lib/config";
import { deepestPool, fetchPriceFeed, POOL_KIND, PRICE_DECIMALS, PriceFeed } from "../lib/feeds";
import { oracleMetas } from "../lib/oracle";
import { priceFeedPda, protocolConfigPda } from "../lib/pda";
import { PriceKeeper } from "../keeper/keeper";
import { Ctx, same, Step } from "./context";
import { emptyOracleConfig, pythSource } from "./sources";

/** The configured keeper ("admin" names the admin itself). */
export function keeperOf(cfg: NetworkConfig, admin: PublicKey): PublicKey {
  const { keeper } = cfg.priceFeeds;
  return keeper === "admin" ? admin : configKey(keeper, "priceFeeds.keeper");
}

/** A token's `FeedConfig`, and the Pyth account that checks it, if a pool does not. */
export function feedConfigOf({ cfg, admin }: Pick<Ctx, "cfg" | "admin">, symbol: string, spec: AssetSpec) {
  const coingecko = resolveOracle(cfg, spec.oracle).coingecko!;
  if (!coingecko.pool === !coingecko.reference) throw new Error(`${symbol}: a CoinGecko price is checked against one second source: "pool": true or a Pyth "reference"`);
  const pool = coingecko.pool ? deepestPool(loadPools(), new PublicKey(spec.mint)) : undefined;
  if (coingecko.pool && !pool) throw new Error(`${symbol}: pools.json has no pool the oracle can check it against; run \`npm run find-pools\``);
  const quote = pool && Object.entries(cfg.assets).find(([, { mint }]) => mint === pool.quoteMint);
  if (pool && !(quote && resolveOracle(cfg, quote[1].oracle).coingecko)) throw new Error(`${symbol}: its pool trades against ${quote?.[0] ?? pool.quoteMint}, which has no CoinGecko price feed to value the pool with`);
  const [low, high] = (coingecko.band ?? ["0", "0"]).map((price) => toBaseUnits(price, PRICE_DECIMALS));
  const reference = coingecko.reference ? pythSource(coingecko.reference) : { config: emptyOracleConfig(), accounts: [] };
  const config = {
    authority: keeperOf(cfg, admin),
    maxStalenessS: coingecko.maxStalenessSecs ?? cfg.priceFeeds.maxStalenessSecs,
    maxDevBps: coingecko.maxDevBps ?? cfg.priceFeeds.maxDevBps,
    emaAlphaBps: coingecko.emaAlphaBps ?? cfg.priceFeeds.emaAlphaBps,
    minPriceUsdE9: low,
    maxPriceUsdE9: high,
    poolKind: pool ? POOL_KIND[pool.poolType] : { none: {} },
    pool: pool ? new PublicKey(pool.pool) : PublicKey.default,
    reference: reference.config,
  };
  const band = coingecko.band ? ` and $${coingecko.band.join(" to $")}` : "";
  return { config, accounts: reference.accounts, checks: `${pool ? "its Raydium pool" : "Pyth"}${band}` };
}

export async function priceFeedSteps(ctx: Ctx, symbols: string[]): Promise<Step[]> {
  const { cfg, oracle, admin } = ctx;
  const protocolConfig = protocolConfigPda()[0];
  const steps: Step[] = [];
  const unpriced: { symbol: string; mint: PublicKey }[] = [];
  for (const symbol of symbols) {
    const spec = cfg.assets[symbol];
    if (!spec) throw new Error(`asset "${symbol}" is not in the network config`);
    if (!resolveOracle(cfg, spec.oracle).coingecko || spec.oracle.receipt) continue;
    const mint = new PublicKey(spec.mint);
    const priceFeed = priceFeedPda(mint);
    const { config, accounts, checks } = feedConfigOf(ctx, symbol, spec);
    const current: PriceFeed | null = await fetchPriceFeed(oracle, mint);
    if (!current) {
      const ix = await oracle.methods
        .openPriceFeed(config)
        .accounts({ admin, payer: admin, protocolConfig, mint, priceFeed, systemProgram: SystemProgram.programId } as any)
        .remainingAccounts(oracleMetas(accounts))
        .instruction();
      steps.push({ what: `open ${symbol}'s CoinGecko price feed (checked against ${checks})`, ixs: [ix] });
    } else if (!same(current.config, config)) {
      const ix = await oracle.methods
        .setPriceFeed(config)
        .accounts({ admin, protocolConfig, priceFeed } as any)
        .remainingAccounts(oracleMetas(accounts))
        .instruction();
      steps.push({ what: `update ${symbol}'s price feed settings (checked against ${checks})`, ixs: [ix] });
    }
    if (!current || current.priceUsdE9 === 0n) unpriced.push({ symbol, mint });
  }
  if (unpriced.length > 0) {
    const mints = unpriced.map(({ mint }) => mint);
    steps.push({ what: `post the first price of ${unpriced.map(({ symbol }) => symbol).join(", ")}`, ixs: [], run: () => firstPrices(ctx, mints) });
  }
  return steps;
}

/** The keeper's key when this machine has it: the admin's own, or the file `KEEPER_KEYPAIR` names. */
function keeperKeypair(ctx: Ctx): Keypair {
  const keeper = keeperOf(ctx.cfg, ctx.admin);
  if (ctx.signer?.publicKey.equals(keeper)) return ctx.signer;
  const key = process.env.KEEPER_KEYPAIR ? loadKeypair(process.env.KEEPER_KEYPAIR) : undefined;
  if (key?.publicKey.equals(keeper)) return key;
  throw new Error(`the first prices need the keeper's key (${keeper.toBase58()}): run \`npm run keeper -- --once\` with it, then this command again`);
}

async function firstPrices(ctx: Ctx, mints: PublicKey[]): Promise<string> {
  const coingecko = new CoinGecko();
  const keeper = new PriceKeeper({ conn: ctx.conn, signer: keeperKeypair(ctx), mints, coingecko, now: () => chainTime(ctx.conn), crossCheck: false });
  const { posted, missed } = await keeper.round();
  if (missed.length > 0) throw new Error(`${missed.length} of ${mints.length} prices could not be posted`);
  return `${posted.length} posted from the ${coingecko.source}`;
}
