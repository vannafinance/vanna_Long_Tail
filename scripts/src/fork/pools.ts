/**
 * Pools on a local fork. Surfpool copies an account from mainnet when something first reads it and then keeps that
 * copy, so the accounts of a pool drift apart in time. These helpers copy what a swap touches again, all at once.
 */
import { Raydium, TickArrayUtil } from "@raydium-io/raydium-sdk-v2";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { loadPools, PoolEntry } from "../config/pools";
import { TOKENS } from "../config/solana";
import { fetchLiquidity, LiquidityPosition, positionMintsOf } from "../devnet/positions";
import { chainTime, MAINNET_RPC_URL, programAs } from "../lib/chain";
import { ata } from "../lib/cli";
import { readPool } from "../lib/pools";
import { tickArray } from "../lp/clmm";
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

/** Where a CLMM pool keeps its tick spacing, its active liquidity, its tick and one bit for each tick array with a tick in use. */
export const CLMM_POOL = { tickSpacing: 235, liquidity: 237, sqrtPriceX64: 253, tick: 269, arrayBits: 904 };
/** The pool's own bits are for this many tick arrays each side of tick 0. */
const ARRAY_BITS_SIDE = 512;

/**
 * The CLMM positions margins hold on the fork, which mainnet knows nothing of, and the tick arrays they start and end in.
 * A copy of such an array would wipe the position out, so it stays as it is: its other ticks keep the liquidity mainnet
 * had when the fork first read them. A position anyone else holds, a liquidator for one, is not protected.
 */
async function localPositions(conn: Connection): Promise<{ positions: LiquidityPosition[]; arrays: Set<string> }> {
  const margins = await marginAccounts(conn);
  const positions = await fetchLiquidity(conn, margins.flatMap((account) => positionMintsOf(account)));
  const pools = positions.length > 0 ? await conn.getMultipleAccountsInfo(positions.map(({ pool }) => pool)) : [];
  const arrays = positions.flatMap(({ pool, tickLower, tickUpper }, i) => {
    const state = { tickSpacing: pools[i]!.data.readUInt16LE(CLMM_POOL.tickSpacing) };
    return [tickLower, tickUpper].map((tick) => tickArray({ address: pool, state }, tick).toBase58());
  });
  return { positions, arrays: new Set(arrays) };
}

type MarginData = Parameters<typeof positionMintsOf>[0];

/**
 * Every margin account on the fork. A fork answers a scan of a program by asking its mainnet upstream too, and an upstream
 * can refuse every scan (the hosted fork's did on 2026-12-15, which stopped its deploy): then the fork's own accounts are
 * listed with surfpool's `surfnet_exportSnapshot`, and the margins picked out by owner and discriminator.
 */
export async function marginAccounts(conn: Connection): Promise<MarginData[]> {
  const program = programAs(conn, Keypair.generate());
  try {
    const all: { account: MarginData }[] = await (program.account as any).marginAccount.all();
    return all.map(({ account }) => account);
  } catch (scanError) {
    const response = await fetch(conn.rpcEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "surfnet_exportSnapshot", params: [] }),
    });
    const body = (await response.json()) as { result?: { value: Record<string, { owner: string; data: string }> }; error?: { message: string } };
    if (!body.result) throw new Error(`no margin accounts: the scan failed (${(scanError as Error).message}) and so did the fork's snapshot (${body.error?.message ?? response.status})`);
    const owner = program.programId.toBase58();
    const idlAccount = program.idl.accounts?.find(({ name }) => name === "marginAccount" || name === "MarginAccount");
    if (!idlAccount) throw new Error("the core's IDL has no MarginAccount");
    const discriminator = Buffer.from(idlAccount.discriminator);
    return Object.values(body.result.value).flatMap((account) => {
      if (account?.owner !== owner) return [];
      const data = Buffer.from(account.data, "base64");
      if (!data.subarray(0, discriminator.length).equals(discriminator)) return [];
      return [program.coder.accounts.decode(idlAccount.name, data) as MarginData];
    });
  }
}

/** A CLMM pool's account from mainnet, with what the fork's own positions in it add: their liquidity, and their ticks' bits. */
export function withPositions(data: Buffer, positions: Pick<LiquidityPosition, "tickLower" | "tickUpper" | "liquidity">[]): Buffer {
  const copy = Buffer.from(data);
  const tick = copy.readInt32LE(CLMM_POOL.tick);
  const tickSpacing = copy.readUInt16LE(CLMM_POOL.tickSpacing);
  for (const { tickLower, tickUpper, liquidity } of positions) {
    if (tick >= tickLower && tick < tickUpper) writeU128(copy, CLMM_POOL.liquidity, readU128(copy, CLMM_POOL.liquidity) + liquidity);
    for (const end of [tickLower, tickUpper]) {
      const bit = TickArrayUtil.getTickArrayStartIndex(end, tickSpacing) / TickArrayUtil.tickCount(tickSpacing) + ARRAY_BITS_SIDE;
      if (bit >= 0 && bit < 2 * ARRAY_BITS_SIDE) copy[CLMM_POOL.arrayBits + (bit >> 3)] |= 1 << (bit & 7);
    }
  }
  return copy;
}

export const readU128 = (data: Buffer, at: number) => data.readBigUInt64LE(at) + (data.readBigUInt64LE(at + 8) << 64n);
export function writeU128(data: Buffer, at: number, value: bigint): void {
  data.writeBigUInt64LE(value & ((1n << 64n) - 1n), at);
  data.writeBigUInt64LE(value >> 64n, at + 8);
}

/** Copies accounts from mainnet, read together so that a pool matches its vaults. Missing ones are left out. */
export async function copyFromMainnet(conn: Connection, keys: readonly PublicKey[]): Promise<void> {
  const mainnet = new Connection(MAINNET_RPC_URL, "confirmed");
  const { positions, arrays } = await localPositions(conn);
  const unique = [...new Set(keys.map((key) => key.toBase58()))].map((key) => new PublicKey(key));
  for (let i = 0; i < unique.length; i += BATCH) {
    const batch = unique.slice(i, i + BATCH);
    for (const [k, account] of (await mainnet.getMultipleAccountsInfo(batch)).entries()) {
      if (!account || account.executable || arrays.has(batch[k].toBase58())) continue;
      const own = positions.filter(({ pool }) => pool.equals(batch[k]));
      await setAccount(conn, batch[k], account.lamports, own.length > 0 ? withPositions(account.data, own) : account.data, account.owner);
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
