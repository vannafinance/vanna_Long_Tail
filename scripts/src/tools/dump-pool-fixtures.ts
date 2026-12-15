/**
 * Snapshots mainnet pools for the oracle's tests (`tests/fixtures/pools`), with the prices CoinGecko gave at that
 * moment, so the program's pool math is tested on real account bytes:
 *
 *   npm run dump-pool-fixtures
 *
 * Read-only. Each `.acct` file is the owner, lamports, the executable flag, then the data, as the other fixtures.
 */
import { PublicKey } from "@solana/web3.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { JUP, WSOL } from "../config/solana";
import { log, REPO_DIR } from "../lib/chain";
import { CoinGecko } from "../lib/coingecko";
import { mainnetConnection } from "../lib/env";
import { poolCheckAccounts, usdE9 } from "../lib/feeds";
import { BOME, FIXTURE_TOKENS, POPCAT, RAY, WIF } from "./fixture-tokens";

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
  const keys = [...accounts];
  const prices = await new CoinGecko().tokenPrices(FIXTURE_TOKENS.map((t) => t.mint));
  const { context, value } = await conn.getMultipleAccountsInfoAndContext(keys.map((key) => new PublicKey(key)));
  fs.mkdirSync(OUT, { recursive: true });
  for (const file of fs.readdirSync(OUT)) if (file.endsWith(".acct")) fs.unlinkSync(path.join(OUT, file));
  value.forEach((account, i) => {
    if (!account) throw new Error(`${keys[i]} does not exist`);
    const lamports = Buffer.alloc(8);
    lamports.writeBigUInt64LE(BigInt(account.lamports));
    const blob = Buffer.concat([account.owner.toBuffer(), lamports, Buffer.from([Number(account.executable)]), account.data]);
    fs.writeFileSync(path.join(OUT, `${keys[i]}.acct`), blob);
  });
  const time = (await conn.getBlockTime(context.slot)) ?? Math.floor(Date.now() / 1000);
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
  log(`${keys.length} accounts`, `slot ${context.slot}, ${OUT}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
