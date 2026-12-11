/**
 * Finds the deepest Raydium pool of each long-tail token, and of SOL/USDC for multi-hop swaps, and writes them to
 * `config/pools.json`:
 *
 *   npm run find-pools
 *
 * CoinGecko suggests the pools; the chain decides. A pool counts only when its owner is one of the Raydium programs in
 * `config/solana.ts` and its own mints are the token and one we swap through (SOL, USDC or USDT), and pools are ranked
 * by what their vaults hold: the API still lists reserves for pools that were emptied long ago.
 */
import * as fs from "node:fs";
import { NoPool, PoolEntry, POOLS_FILE } from "../config/pools";
import { BOME, JUP, POPCAT, RAY, runStartupChecks, Token, TOKENS, USDC, USDT, WIF, WSOL } from "../config/solana";
import { log } from "../lib/chain";
import { CoinGecko, ListedPool } from "../lib/coingecko";
import { mainnetConnection } from "../lib/env";
import { rankPools } from "../lib/pools";

/** The API lists pools by volume, 20 a page and at most 10 pages, so the deepest may not be on the first. */
const MAX_PAGES = 10;
/** A thinner pool than this is no use to a swap. */
const MIN_THIN_SIDE_USD = 100;
/** Each token, and for every pool it needs the tokens that one may be quoted in. */
const SEARCHES: { token: Token; pools: Token[][] }[] = [
  ...[BOME, WIF, JUP, POPCAT].map((token) => ({ token, pools: [[WSOL, USDC, USDT]] })),
  // RAY is deepest against USDC; its SOL pool joins it to every other token.
  { token: RAY, pools: [[USDC], [WSOL]] },
  { token: WSOL, pools: [[USDC]] },
];

async function listPools(api: CoinGecko, token: Token): Promise<ListedPool[]> {
  const pools: ListedPool[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const listed = await api.tokenPools(token.mint, page);
    pools.push(...listed);
    if (listed.length < 20) break;
  }
  return pools;
}

const dollars = (value: number): string => `$${Math.round(value).toLocaleString("en-US")}`;

async function main(): Promise<void> {
  const conn = mainnetConnection();
  await runStartupChecks(conn);
  const api = new CoinGecko();
  console.log(`Pools from the ${api.source}`);
  const prices = await api.tokenPrices(TOKENS.map((t) => t.mint));
  const usd = new Map([...prices].map(([mint, price]) => [mint, Number(price)]));

  const entries: (PoolEntry | NoPool)[] = [];
  for (const { token, pools } of SEARCHES) {
    const listed = await listPools(api, token);
    console.log(`${token.symbol}: ${listed.length} pools listed`);
    const addresses = [...new Set(listed.filter((p) => p.dex.startsWith("raydium")).map((p) => p.address))];
    for (const quotes of pools) {
      const ranked = await rankPools(conn, addresses, token, quotes, usd);
      const best = ranked.find((p) => p.thinSideUsd >= MIN_THIN_SIDE_USD);
      const common = { mint: token.mint.toBase58(), symbol: token.symbol, updatedAt: new Date().toISOString() };
      if (!best) {
        const note = `no Raydium pool against ${quotes.map((q) => q.symbol).join(", ")} with ${dollars(MIN_THIN_SIDE_USD)} on each side (${ranked.length} checked)`;
        entries.push({ ...common, pool: null, note });
        console.log(`  ${note}`);
        continue;
      }
      const { dex, address, quote, reserveUsd, thinSideUsd } = best;
      entries.push({
        ...common,
        poolType: dex.poolType,
        program: dex.program.toBase58(),
        pool: address.toBase58(),
        quoteMint: quote.mint.toBase58(),
        reserveUsd: Math.round(reserveUsd),
        thinSideUsd: Math.round(thinSideUsd),
      });
      log(
        `${token.symbol}/${quote.symbol}`,
        `${dex.poolType} ${address.toBase58()}, ${dollars(reserveUsd)} (${dollars(thinSideUsd)} on the thin side), best of ${ranked.length}`,
      );
    }
  }
  fs.writeFileSync(POOLS_FILE, `${JSON.stringify(entries, null, 2)}\n`);
  console.log(`\nWrote ${entries.length} entries to ${POOLS_FILE}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
