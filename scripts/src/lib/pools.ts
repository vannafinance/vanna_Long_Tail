/** What a pool holds, read from the chain. A listing API's own reserve figure can be months out of date. */
import { AccountInfo, Connection, PublicKey } from "@solana/web3.js";
import type { PoolEntry } from "../config/pools";
import { DEX_PROGRAMS, DexProgram, PoolType, Token } from "../config/solana";

/**
 * Where each pool account keeps its two mints and its two vaults, in the same order, and for a pool with an LP token its
 * mint.
 */
interface Layout {
  mints: [number, number];
  vaults: [number, number];
  lp?: number;
  fees?: number;
}
const LAYOUT: Record<PoolType, Layout> = {
  amm_v4: { mints: [400, 432], vaults: [336, 368], lp: 464, fees: 592 },
  cpmm: { mints: [168, 200], vaults: [72, 104], lp: 136 },
  clmm: { mints: [73, 105], vaults: [137, 169] },
};
const TOKEN_ACCOUNT_AMOUNT = 64;
/** The most accounts one `getMultipleAccounts` call takes. */
const BATCH = 100;

export interface PoolVaults {
  dex: DexProgram;
  mints: [PublicKey, PublicKey];
  vaults: [PublicKey, PublicKey];
  /** The LP token, for a pool that has one. */
  lpMint?: PublicKey;
  /** An AMM v4 pool's `target_orders`, where it keeps what its fees are reckoned from. */
  fees?: PublicKey;
}

export interface RankedPool extends PoolVaults {
  address: PublicKey;
  quote: Token;
  /** The value of both vaults. */
  reserveUsd: number;
  /** The value of the smaller vault: a swap drains one side, so this is the depth it can rely on. */
  thinSideUsd: number;
}

type Accounts = Pick<Connection, "getMultipleAccountsInfo">;

/** A pool's mints and vaults, or nothing when the account's owner is not one of Raydium's programs. */
export function readPool(account: AccountInfo<Buffer> | null): PoolVaults | undefined {
  const dex = account ? DEX_PROGRAMS.find((d) => account.owner.equals(d.program)) : undefined;
  if (!account || !dex) return undefined;
  const { mints, vaults, lp, fees } = LAYOUT[dex.poolType];
  if (account.data.length < Math.max(...mints, ...vaults, lp ?? 0, fees ?? 0) + 32) return undefined;
  const key = (at: number) => new PublicKey(account.data.subarray(at, at + 32));
  return {
    dex,
    mints: [key(mints[0]), key(mints[1])],
    vaults: [key(vaults[0]), key(vaults[1])],
    lpMint: lp ? key(lp) : undefined,
    fees: fees ? key(fees) : undefined,
  };
}

/**
 * Throws unless a pool of `config/pools.json` is, on this cluster, owned by the program the file names and trading the
 * pair it names.
 */
export async function verifyPool(conn: Pick<Connection, "getAccountInfo">, entry: Pick<PoolEntry, "pool" | "program" | "poolType" | "mint" | "quoteMint">): Promise<PoolVaults> {
  const pool = readPool(await conn.getAccountInfo(new PublicKey(entry.pool)));
  if (!pool || pool.dex.poolType !== entry.poolType || pool.dex.program.toBase58() !== entry.program) {
    throw new Error(`${entry.pool} is not a ${entry.poolType} pool owned by ${entry.program}`);
  }
  const mints = pool.mints.map((mint) => mint.toBase58());
  if (![entry.mint, entry.quoteMint].every((mint) => mints.includes(mint))) throw new Error(`pool ${entry.pool} trades ${mints.join(" and ")}`);
  return pool;
}

async function accountsOf(conn: Accounts, keys: PublicKey[]): Promise<(AccountInfo<Buffer> | null)[]> {
  const accounts: (AccountInfo<Buffer> | null)[] = [];
  for (let i = 0; i < keys.length; i += BATCH) accounts.push(...(await conn.getMultipleAccountsInfo(keys.slice(i, i + BATCH))));
  return accounts;
}

/**
 * The pools of `token` against one of `quotes`, the one with the most on its thin side first. `addresses` are only
 * suggestions: a pool counts when its owner is one of Raydium's programs and its own mints are the pair.
 */
export async function rankPools(
  conn: Accounts,
  addresses: readonly string[],
  token: Token,
  quotes: readonly Token[],
  usd: ReadonlyMap<string, number>,
): Promise<RankedPool[]> {
  const keys = addresses.map((address) => new PublicKey(address));
  const accounts = await accountsOf(conn, keys);
  const pools = keys.flatMap((address, i) => {
    const pool = readPool(accounts[i]);
    const side = pool ? pool.mints.findIndex((mint) => mint.equals(token.mint)) : -1;
    const quote = pool && side >= 0 ? quotes.find((q) => q.mint.equals(pool.mints[1 - side])) : undefined;
    return pool && quote ? [{ pool, address, quote, sides: side === 0 ? [token, quote] : [quote, token] }] : [];
  });
  const vaults = await accountsOf(conn, pools.flatMap(({ pool }) => pool.vaults));
  const valueOf = ({ mint, decimals }: Token, vault: AccountInfo<Buffer> | null): number => {
    const price = usd.get(mint.toBase58());
    if (price === undefined) throw new Error(`no price for ${mint.toBase58()}`);
    return vault ? (Number(vault.data.readBigUInt64LE(TOKEN_ACCOUNT_AMOUNT)) / 10 ** decimals) * price : 0;
  };
  return pools
    .map(({ pool, address, quote, sides }, i) => {
      const values = sides.map((side, k) => valueOf(side, vaults[2 * i + k]));
      return { ...pool, address, quote, reserveUsd: values[0] + values[1], thinSideUsd: Math.min(...values) };
    })
    .sort((a, b) => b.thinSideUsd - a.thinSideUsd);
}
