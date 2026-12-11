import assert from "node:assert/strict";
import { test } from "node:test";
import { AccountInfo, PublicKey } from "@solana/web3.js";
import { PoolInfoLayout } from "@raydium-io/raydium-sdk-v2";
import { DEX_PROGRAMS } from "../config/solana";
import { readPool } from "./pools";

const clmm = DEX_PROGRAMS.find(({ poolType }) => poolType === "clmm")!;

test("a CLMM pool's tokens and vaults are read where Raydium keeps them, and it has no LP token", () => {
  const [a, b, vaultA, vaultB] = Array.from({ length: 4 }, () => PublicKey.unique());
  const data = Buffer.alloc(PoolInfoLayout.span);
  for (const [at, key] of Object.entries({ 73: a, 105: b, 137: vaultA, 169: vaultB })) key.toBuffer().copy(data, Number(at));
  const account: AccountInfo<Buffer> = { data, owner: clmm.program, executable: false, lamports: 0 };
  const decoded = PoolInfoLayout.decode(data);
  const pool = readPool(account)!;
  assert.deepEqual([pool.mints, pool.vaults, pool.lpMint], [[a, b], [vaultA, vaultB], undefined]);
  assert.deepEqual([decoded.mintA, decoded.mintB, decoded.vaultA, decoded.vaultB].map(String), [a, b, vaultA, vaultB].map(String));
  assert.equal(readPool({ ...account, owner: PublicKey.unique() }), undefined);
});
