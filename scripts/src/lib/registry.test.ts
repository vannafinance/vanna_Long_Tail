import assert from "node:assert/strict";
import { test } from "node:test";
import { PublicKey } from "@solana/web3.js";
import { fetchEvery, registryHooks } from "./registry";

/** A program whose scans and reads are counted, with `live` as its accounts. */
function fakeProgram(live: Map<string, number>) {
  const calls = { scans: 0, reads: 0, broken: false };
  const connection = {
    rpcEndpoint: PublicKey.unique().toBase58(),
    getProgramAccounts: async () => {
      calls.scans += 1;
      if (calls.broken) throw new Error("429");
      return [...live.keys()].map((key) => ({ pubkey: new PublicKey(key) }));
    },
  };
  const fetchMultiple = async (keys: PublicKey[]) => {
    calls.reads += 1;
    return keys.map((key) => (live.has(key.toBase58()) ? { value: live.get(key.toBase58()) } : null));
  };
  const program = { provider: { connection }, programId: PublicKey.unique(), coder: { accounts: { memcmp: () => ({ offset: 0, bytes: "1" }) } }, account: { assetConfig: { fetchMultiple } } };
  const values = async (now: number) => (await fetchEvery(program as any, "assetConfig", now)).map(({ account }) => account.value);
  return { calls, values };
}

test("one scan serves a minute of reads, and every read is of the accounts as they are now", async () => {
  const [first, second] = [PublicKey.unique().toBase58(), PublicKey.unique().toBase58()];
  const live = new Map([[first, 1]]);
  const { calls, values } = fakeProgram(live);
  assert.deepEqual(await values(0), [1]);
  live.set(first, 2).set(second, 3);
  assert.deepEqual(await values(59_999), [2]);
  assert.deepEqual([calls.scans, calls.reads], [1, 2]);
  assert.deepEqual(await values(60_000), [2, 3]);
  assert.equal(calls.scans, 2);
});

test("a refused scan falls back to the last one, and fails only when there is none", async () => {
  const live = new Map([[PublicKey.unique().toBase58(), 7]]);
  const { calls, values } = fakeProgram(live);
  calls.broken = true;
  await assert.rejects(() => values(0), /429/);
  calls.broken = false;
  assert.deepEqual(await values(0), [7]);
  calls.broken = true;
  assert.deepEqual(await values(120_000), [7]);
});

test("a refused scan with none kept reads the addresses known without one, those that exist", async () => {
  const [made, notYet] = [PublicKey.unique(), PublicKey.unique()];
  const { calls, values } = fakeProgram(new Map([[made.toBase58(), 5]]));
  calls.broken = true;
  registryHooks.known.assetConfig = () => [made, notYet];
  try {
    assert.deepEqual(await values(0), [5]);
  } finally {
    delete registryHooks.known.assetConfig;
  }
});
