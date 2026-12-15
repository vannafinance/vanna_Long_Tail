/**
 * Snapshots mainnet pools for the oracle's tests (`tests/fixtures/pools`), with the prices CoinGecko gave at that
 * moment, so the program's pool math is tested on real account bytes:
 *
 *   npm run dump-pool-fixtures
 *
 * Read-only.
 */
import { PublicKey } from "@solana/web3.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { JUP, WSOL } from "../config/solana";
import { REPO_DIR } from "../lib/chain";
import { CoinGecko } from "../lib/coingecko";
import { mainnetConnection } from "../lib/env";
import { poolCheckAccounts, usdE9 } from "../lib/feeds";
import { BOME, FIXTURE_TOKENS, POPCAT, RAY, WIF } from "./fixture-tokens";
import { saveAccounts } from "./fixtures";

const OUT = path.join(REPO_DIR, "tests", "fixtures", "pools");

/** Each pool, and the token of it that the tests price. */
const POOLS = [
  ["58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2", WSOL], // AMM v4, SOL/USDC
  ["6UmmUiYoBjSrhakAobJw8BvkmJtDVxaeBtbt7rxWo1mg", RAY], // AMM v4, RAY/USDC
  ["DSUvc5qf5LJHHV5e2tD184ixotSnCnwj7i4jJa4Xsrmt", BOME], // AMM v4, BOME/SOL
  ["EP2ib6dYdEeqD8MfE2ezHCxX3kP3K2eLKkirfPm5eyMx", WIF], // AMM v4, WIF/SOL
  ["FRhB8L7Y9Qq41qZXYLtC2nw8An1RJfLLxRF2x9RwLLMo", POPCAT], // AMM v4, POPCAT/SOL
  ["EZVkeboWeXygtq8LMyENHyXdF5wpYrtExRNH9UwB1qYw", JUP], // CLMM, JUP/SOL
  ["47hq28mcL7q5GhBg7epyGF2dnuJd4MKFt8QhT7CzYUp4", WSOL], // CPMM, SOL/USDC
  // CLMM pools nobody trades in any more, both priced at more than twice the market: WIF/SOL and JUP/USDC.
  ["BuavWdfsNTfmEQbnPt2PLc51B7pifRNhqNiDUtGLeNNn", WIF],
  ["5Z2YAbbCeagp8kMTAD61fvbT5bcw45Qjubz8t8YobtZR", JUP],
] as const;

async function main(): Promise<void> {
  const conn = mainnetConnection();
  const accounts = new Set(FIXTURE_TOKENS.map((t) => t.mint.toBase58()));
  for (const [pool, { mint }] of POOLS) {
    const [, , ...vaults] = await poolCheckAccounts(conn, new PublicKey(pool), mint);
    for (const key of [pool, ...vaults.map(String)]) accounts.add(key);
  }
  const prices = await new CoinGecko().tokenPrices(FIXTURE_TOKENS.map((t) => t.mint));
  fs.mkdirSync(OUT, { recursive: true });
  const { time } = await saveAccounts(conn, OUT, [...accounts].map((key) => new PublicKey(key)));
  const rows = FIXTURE_TOKENS.map(({ symbol, mint }) => {
    const price = prices.get(mint.toBase58());
    if (!price) throw new Error(`no price for ${symbol}`);
    return `    ("${mint.toBase58()}", ${usdE9(price)}), // ${symbol}`;
  });
  const snapshot = [
    "// Written by `npm run dump-pool-fixtures`: the accounts' block time, and CoinGecko's on-chain price of each token then.",
    `pub const POOL_SNAPSHOT_UNIX_TIMESTAMP: i64 = ${time};`,
    `pub const COINGECKO_PRICES_E9: [(&str, u64); ${rows.length}] = [`,
    ...rows,
    "];",
    "",
  ];
  fs.writeFileSync(path.join(OUT, "snapshot.rs"), snapshot.join("\n"));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
