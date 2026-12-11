/** `config/pools.json`, as `npm run find-pools` wrote it: the Raydium pools swaps go through and prices are checked against. */
import * as fs from "node:fs";
import * as path from "node:path";
import { PublicKey } from "@solana/web3.js";
import { SCRIPTS_DIR } from "../lib/chain";
import { PoolType } from "./solana";

export const POOLS_FILE = path.join(SCRIPTS_DIR, "config", "pools.json");

export interface PoolEntry {
  mint: string;
  /** For display only. */
  symbol: string;
  poolType: PoolType;
  program: string;
  pool: string;
  quoteMint: string;
  /** The value of both of the pool's vaults, read on chain, and of the smaller one. */
  reserveUsd: number;
  thinSideUsd: number;
  updatedAt: string;
}

/** A token with no usable pool against the quotes asked for. */
export interface NoPool {
  mint: string;
  symbol: string;
  pool: null;
  note: string;
  updatedAt: string;
}

export function loadPools(file = POOLS_FILE): PoolEntry[] {
  const entries = JSON.parse(fs.readFileSync(file, "utf8")) as (PoolEntry | NoPool)[];
  return entries.filter((entry): entry is PoolEntry => entry.pool !== null);
}

/** The pool for a pair, in either direction. */
export function findPool(pools: readonly PoolEntry[], a: PublicKey, b: PublicKey): PoolEntry | undefined {
  const pair = [a.toBase58(), b.toBase58()];
  return pools.find((p) => pair.includes(p.mint) && pair.includes(p.quoteMint) && p.mint !== p.quoteMint);
}
