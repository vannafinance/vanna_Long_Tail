/**
 * Pools on a local fork. Surfpool copies an account from mainnet when something first reads it and then keeps that
 * copy, so the accounts of a pool drift apart in time. These helpers copy what a swap touches again, all at once.
 */
import { Raydium } from "@raydium-io/raydium-sdk-v2";
import { Connection, PublicKey } from "@solana/web3.js";
import { loadPools, PoolEntry } from "../config/pools";
import { TOKENS } from "../config/solana";
import { chainTime, MAINNET_RPC_URL } from "../lib/chain";
import { ata } from "../lib/cli";
import { readPool } from "../lib/pools";
import { SwapInstructions } from "../swap/types";
import { callForkCheatcode, setAccount } from "./pyth";

/** The most accounts one `getMultipleAccounts` call takes. */
const BATCH = 100;
const CLOCK_SLACK_S = 1;

/**
 * Moves the fork's clock to the present. It stops while the computer sleeps, and a pool copied from mainnet after that
 * was last updated in the fork's future, which Orca's program refuses to swap with.
 */
async function catchUpClock(conn: Connection): Promise<void> {
  if (Date.now() / 1000 - (await chainTime(conn)) <= CLOCK_SLACK_S) return;
  await callForkCheatcode(conn.rpcEndpoint, "surfnet_timeTravel", [{ absoluteTimestamp: Date.now() }]);
  // Surfpool puts the right slot in the clock with the next block.
  const jumpedAt = await conn.getSlot("processed");
  while ((await conn.getSlot("processed")) <= jumpedAt + 1) await new Promise((resolve) => setTimeout(resolve, 200));
}

/** Copies accounts from mainnet, read together so that a pool matches its vaults. Missing ones are left out. */
export async function copyFromMainnet(conn: Connection, keys: readonly PublicKey[]): Promise<void> {
  const mainnet = new Connection(MAINNET_RPC_URL, "confirmed");
  const unique = [...new Set(keys.map((key) => key.toBase58()))].map((key) => new PublicKey(key));
  for (let i = 0; i < unique.length; i += BATCH) {
    const batch = unique.slice(i, i + BATCH);
    for (const [k, account] of (await mainnet.getMultipleAccountsInfo(batch)).entries()) {
      if (account && !account.executable) await setAccount(conn, batch[k], account.lamports, account.data, account.owner);
    }
  }
  await catchUpClock(conn);
}

/** Copies pools with their vaults and fee records: all a constant-product pool's program and the oracle's check read. */
export async function copyPools(conn: Connection, pools: readonly PoolEntry[]): Promise<void> {
  const keys = pools.map((entry) => new PublicKey(entry.pool));
  const accounts = await new Connection(MAINNET_RPC_URL, "confirmed").getMultipleAccountsInfo(keys);
  const parts = accounts.flatMap((account, i) => {
    const pool = readPool(account);
    if (!pool) throw new Error(`${pools[i].pool} is not a pool of a supported program on mainnet`);
    return [...pool.vaults, ...(pool.fees ? [pool.fees] : [])];
  });
  await copyFromMainnet(conn, [...keys, ...parts]);
}

/** Copies every pool of `config/pools.json` with the tick arrays near its price: all a direct swap reads. */
export async function syncPoolsOnFork(conn: Connection): Promise<void> {
  const mainnet = new Connection(MAINNET_RPC_URL, "confirmed");
  const pools = loadPools();
  const arrays: PublicKey[] = [];
  for (const { pool } of pools.filter(({ poolType }) => poolType === "clmm")) {
    const raydium = await Raydium.load({ connection: mainnet, disableLoadToken: true, disableFeatureCheck: true });
    arrays.push(...(await raydium.clmm.getPoolInfoFromRpc(pool)).tickArrays.map((array) => array.address));
  }
  await copyFromMainnet(conn, arrays);
  await copyPools(conn, pools);
}

/** Copies every account `swaps` write to but `owner`'s own, so the fork has them as they were when the swap was quoted. */
export async function syncSwapOnFork(conn: Connection, swaps: readonly SwapInstructions[], owner: PublicKey): Promise<void> {
  const own = [owner, ...TOKENS.map((token) => ata(owner, token.mint, token.tokenProgram))];
  const written = swaps.flatMap(({ swap }) => swap.keys.filter((meta) => meta.isWritable).map((meta) => meta.pubkey));
  await copyFromMainnet(conn, written.filter((key) => !own.some((mine) => mine.equals(key))));
}
