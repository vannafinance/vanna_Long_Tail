/**
 * Snapshots what the LP tests need (`tests/fixtures/lp`): Raydium's two programs whose pools have an LP token, pools of
 * each with every account a deposit, a withdrawal or a swap reads, and CoinGecko's prices at that moment. The tests then
 * run the real programs on real pools:
 *
 *   npm run dump-lp-fixtures
 *
 * Read-only.
 */
import { Connection, PublicKey } from "@solana/web3.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { DEX_PROGRAMS, PoolType } from "../config/solana";
import { REPO_DIR } from "../lib/chain";
import { CoinGecko } from "../lib/coingecko";
import { mainnetConnection } from "../lib/env";
import { usdE9 } from "../lib/feeds";
import { readPool } from "../lib/pools";
import { FIXTURE_TOKENS } from "./fixture-tokens";
import { saveAccounts, saveProgram } from "./fixtures";

const OUT = path.join(REPO_DIR, "tests", "fixtures", "lp");

const POOLS = [
  "DSUvc5qf5LJHHV5e2tD184ixotSnCnwj7i4jJa4Xsrmt", // AMM v4, BOME/SOL
  "6UmmUiYoBjSrhakAobJw8BvkmJtDVxaeBtbt7rxWo1mg", // AMM v4, RAY/USDC
  "EP2ib6dYdEeqD8MfE2ezHCxX3kP3K2eLKkirfPm5eyMx", // AMM v4, WIF/SOL: 99.7% of its LP is burned
  "FRhB8L7Y9Qq41qZXYLtC2nw8An1RJfLLxRF2x9RwLLMo", // AMM v4, POPCAT/SOL: 99.2% is burned
  "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2", // AMM v4, SOL/USDC
  "47hq28mcL7q5GhBg7epyGF2dnuJd4MKFt8QhT7CzYUp4", // CPMM, SOL/USDC
].map((key) => new PublicKey(key));

/** Accounts a pool names besides its mints and vaults, by their place in the pool account. */
const ALSO: Partial<Record<PoolType, number[]>> = { amm_v4: [464, 592], cpmm: [8, 136, 296] };

async function accountsOf(conn: Connection, pool: PublicKey): Promise<PublicKey[]> {
  const account = await conn.getAccountInfo(pool);
  const found = readPool(account);
  const also = found && ALSO[found.dex.poolType];
  if (!account || !also) throw new Error(`${pool.toBase58()} is not a pool with an LP token`);
  return [pool, ...found.mints, ...found.vaults, ...also.map((at) => new PublicKey(account.data.subarray(at, at + 32)))];
}

async function main(): Promise<void> {
  const conn = mainnetConnection();
  fs.mkdirSync(OUT, { recursive: true });
  for (const { poolType, program } of DEX_PROGRAMS.filter((dex) => ALSO[dex.poolType])) await saveProgram(conn, OUT, poolType, program);
  const keys = FIXTURE_TOKENS.map((t) => t.mint);
  for (const pool of POOLS) keys.push(...(await accountsOf(conn, pool)));
  const prices = await new CoinGecko().tokenPrices(FIXTURE_TOKENS.map((t) => t.mint));
  const { slot, time } = await saveAccounts(conn, OUT, keys);
  const rows = FIXTURE_TOKENS.map(({ symbol, mint }) => {
    const price = prices.get(mint.toBase58());
    if (!price) throw new Error(`no price for ${symbol}`);
    return `    ("${mint.toBase58()}", ${usdE9(price)}), // ${symbol}`;
  });
  const snapshot = [
    "// Written by `npm run dump-lp-fixtures`: the accounts' slot and block time, and CoinGecko's price of each token then.",
    `pub const LP_SNAPSHOT_SLOT: u64 = ${slot};`,
    `pub const LP_SNAPSHOT_UNIX_TIMESTAMP: i64 = ${time};`,
    `pub const LP_PRICES_E9: [(&str, u64); ${rows.length}] = [`,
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
