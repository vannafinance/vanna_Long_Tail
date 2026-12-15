/**
 * Snapshots what the concentrated-liquidity tests need (`tests/fixtures/clmm`): Raydium's CLMM program, the GLDx/USDC
 * pool with every account a position's liquidity calls and a swap read, and both tokens' CoinGecko prices at that moment:
 *
 *   npm run dump-clmm-fixtures
 *
 * Read-only. The tick arrays are the ones within `ARRAYS` of the pool's price; a position further out opens its own.
 */
import { getPdaExBitmapAccount, getPdaTickArrayAddress, PoolInfoLayout, TICK_ARRAY_SIZE } from "@raydium-io/raydium-sdk-v2";
import { PublicKey } from "@solana/web3.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { DEX_PROGRAMS, GLDX, USDC } from "../config/solana";
import { REPO_DIR } from "../lib/chain";
import { CoinGecko } from "../lib/coingecko";
import { mainnetConnection } from "../lib/env";
import { fetchPrices, usdE9 } from "../lib/feeds";
import { saveAccounts, saveProgram } from "./fixtures";

const OUT = path.join(REPO_DIR, "tests", "fixtures", "clmm");
const POOL = new PublicKey("78ReVNMLGRWmjtf2HmBoHUe2pRcsctXTTbxJnbhchyze");
const ARRAYS = 4;
const TOKENS = [GLDX, USDC];

async function main(): Promise<void> {
  const conn = mainnetConnection();
  fs.mkdirSync(OUT, { recursive: true });
  const { program } = DEX_PROGRAMS.find((dex) => dex.poolType === "clmm")!;
  await saveProgram(conn, OUT, "clmm", program);

  const account = await conn.getAccountInfo(POOL);
  if (!account?.owner.equals(program)) throw new Error(`${POOL.toBase58()} is not a CLMM pool`);
  const state = PoolInfoLayout.decode(account.data);
  const span = state.tickSpacing * TICK_ARRAY_SIZE;
  const at = Math.floor(state.tickCurrent / span);
  const nearby = Array.from({ length: 2 * ARRAYS + 1 }, (_, i) => getPdaTickArrayAddress(program, POOL, (at - ARRAYS + i) * span).publicKey);
  const found = await conn.getMultipleAccountsInfo(nearby);
  const arrays = nearby.filter((_, i) => found[i] !== null);
  const keys = [POOL, state.configId, state.observationId, getPdaExBitmapAccount(program, POOL).publicKey, state.mintA, state.mintB, state.vaultA, state.vaultB, ...arrays];

  const prices = await fetchPrices(new CoinGecko(), conn, TOKENS.map(({ mint }) => mint), Math.floor(Date.now() / 1000));
  const { slot, time } = await saveAccounts(conn, OUT, keys);
  const snapshot = [
    "// Written by `npm run dump-clmm-fixtures`: the accounts' slot and block time, and CoinGecko's price of each token then.",
    `pub const CLMM_SNAPSHOT_SLOT: u64 = ${slot};`,
    `pub const CLMM_SNAPSHOT_UNIX_TIMESTAMP: i64 = ${time};`,
    `pub const CLMM_PRICES_E9: [(&str, u64); ${TOKENS.length}] = [`,
    ...TOKENS.map(({ symbol, mint }) => `    ("${mint.toBase58()}", ${usdE9(prices.get(mint.toBase58())!)}), // ${symbol}`),
    "];",
    "",
  ];
  fs.writeFileSync(path.join(OUT, "snapshot.rs"), snapshot.join("\n"));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
