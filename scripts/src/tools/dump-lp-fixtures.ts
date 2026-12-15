/**
 * Snapshots what the LP tests need (`tests/fixtures/lp`): Raydium's two programs whose pools have an LP token, pools of
 * each with every account a deposit, a withdrawal or a swap reads, and CoinGecko's prices at that moment. The tests then
 * run the real programs on real pools:
 *
 *   npm run dump-lp-fixtures
 *
 * Read-only. Each `.acct` file is the owner, lamports, the executable flag, then the data, as the other fixtures.
 */
import { Connection, PublicKey } from "@solana/web3.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { DEX_PROGRAMS, PoolType } from "../config/solana";
import { log, REPO_DIR } from "../lib/chain";
import { CoinGecko } from "../lib/coingecko";
import { mainnetConnection } from "../lib/env";
import { usdE9 } from "../lib/feeds";
import { readPool } from "../lib/pools";
import { FIXTURE_TOKENS } from "./fixture-tokens";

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

/** An upgradeable program's code: its program data account without the 45-byte header. */
async function programElf(conn: Connection, program: PublicKey): Promise<Buffer> {
  const account = await conn.getAccountInfo(program);
  if (!account) throw new Error(`${program.toBase58()} does not exist`);
  const data = await conn.getAccountInfo(new PublicKey(account.data.subarray(4, 36)));
  if (!data) throw new Error(`${program.toBase58()} has no program data`);
  return data.data.subarray(45);
}

async function main(): Promise<void> {
  const conn = mainnetConnection();
  fs.mkdirSync(OUT, { recursive: true });
  for (const { poolType, program } of DEX_PROGRAMS.filter((dex) => ALSO[dex.poolType])) {
    const file = path.join(OUT, `${poolType}.so.gz`);
    if (fs.existsSync(file) && !process.argv.includes("--programs")) continue;
    const elf = await programElf(conn, program);
    fs.writeFileSync(file, gzipSync(elf, { level: 9 }));
    log(poolType, `${elf.length} bytes of code`);
  }
  const keys = new Map<string, PublicKey>();
  for (const key of FIXTURE_TOKENS.map((t) => t.mint)) keys.set(key.toBase58(), key);
  for (const pool of POOLS) for (const key of await accountsOf(conn, pool)) keys.set(key.toBase58(), key);
  const prices = await new CoinGecko().tokenPrices(FIXTURE_TOKENS.map((t) => t.mint));
  const list = [...keys.values()];
  const { context, value } = await conn.getMultipleAccountsInfoAndContext(list);
  for (const file of fs.readdirSync(OUT)) if (file.endsWith(".acct")) fs.unlinkSync(path.join(OUT, file));
  let saved = 0;
  value.forEach((account, i) => {
    if (!account) throw new Error(`${list[i].toBase58()} does not exist`);
    const lamports = Buffer.alloc(8);
    lamports.writeBigUInt64LE(BigInt(account.lamports));
    const blob = Buffer.concat([account.owner.toBuffer(), lamports, Buffer.from([Number(account.executable)]), account.data]);
    fs.writeFileSync(path.join(OUT, `${list[i].toBase58()}.acct`), blob);
    saved += 1;
  });
  const time = (await conn.getBlockTime(context.slot)) ?? Math.floor(Date.now() / 1000);
  const rows = FIXTURE_TOKENS.map(({ symbol, mint }) => {
    const price = prices.get(mint.toBase58());
    if (!price) throw new Error(`no price for ${symbol}`);
    return `    ("${mint.toBase58()}", ${usdE9(price)}), // ${symbol}`;
  });
  const snapshot = [
    "// Written by `npm run dump-lp-fixtures`: the accounts' slot and block time, and CoinGecko's price of each token then.",
    `pub const LP_SNAPSHOT_SLOT: u64 = ${context.slot};`,
    `pub const LP_SNAPSHOT_UNIX_TIMESTAMP: i64 = ${time};`,
    `pub const LP_PRICES_E9: [(&str, u64); ${rows.length}] = [`,
    ...rows,
    "];",
    "",
  ];
  fs.writeFileSync(path.join(OUT, "snapshot.rs"), snapshot.join("\n"));
  log(`${saved} accounts`, `slot ${context.slot}, ${OUT}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
