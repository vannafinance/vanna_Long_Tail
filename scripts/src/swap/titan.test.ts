import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { BN } from "@coral-xyz/anchor";
import { Keypair, PublicKey } from "@solana/web3.js";
import { JUP, USDC } from "../config/solana";
import { ata } from "../lib/cli";
import { ATLAS, TITAN } from "../protocols/titan";
import { TitanAdapter } from "./titan";

const owner = Keypair.generate().publicKey;
const payer = Keypair.generate().publicKey;
const stranger = Keypair.generate().publicKey;
const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const request = { inputMint: JUP.mint, outputMint: USDC.mint, amountIn: new BN(1_000_000), slippageBps: 100, owner };
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Titan's API answering one route: a 24-byte header, then the route, over the accounts a real call has. */
function answer({ header = {}, user = owner, out = (amount: number) => Math.floor(amount / 10) }: { header?: Record<number, number>; user?: PublicKey; out?: (amount: number) => number } = {}): void {
  globalThis.fetch = (async (url: string) => {
    const data = Buffer.alloc(30);
    Object.entries({ 0: 42, 1: 2, 20: 1, ...header }).forEach(([at, byte]) => (data[Number(at)] = byte));
    const keys = [user, user, ATLAS, ata(user, JUP.mint), ata(user, USDC.mint), TOKEN_PROGRAM, TOKEN_PROGRAM, TITAN, TITAN, TITAN, TITAN, stranger, ata(ATLAS, JUP.mint), JUP.mint];
    const swap = { p: TITAN.toBase58(), a: keys.map((key, i) => ({ p: key.toBase58(), s: i < 2, w: i === 11 })), d: data.toString("base64") };
    const amount = Number(new URL(url).searchParams.get("amount"));
    const quote = { outAmount: out(amount), instructions: [{ p: "ComputeBudget111111111111111111111111111111", a: [], d: "" }, swap], addressLookupTables: [stranger.toBase58()] };
    return { ok: true, json: async () => ({ quotes: { Titan: quote }, metadata: { ExpectedWinner: "Titan" } }) };
  }) as any;
}

const conn = (atlasExists: boolean) => ({ getMultipleAccountsInfo: async () => [atlasExists ? {} : null, { owner: TOKEN_PROGRAM }] }) as any;
const adapter = (atlasExists = true) => new TitanAdapter(conn(atlasExists), "key");

test("a route is rewritten to what the validator allows a margin to run", async () => {
  answer();
  const quote = await adapter().quote(request);
  assert.deepEqual([quote.outAmount.toString(), quote.minOut.toString(), quote.priceImpactBps], ["100000", "99000", 0]);
  const { swap, lookupTables, ixs } = await adapter().buildSwapIxs(quote, owner, payer);
  assert.equal(swap.data[1], 3);
  for (const i of [9, 10, 11]) assert.deepEqual([swap.keys[i].pubkey.toBase58(), swap.keys[i].isWritable], [TITAN.toBase58(), false]);
  assert.equal(swap.keys[0].isSigner, true);
  assert.deepEqual(lookupTables.map(String), [stranger.toBase58()]);
  assert.equal(ixs.length, 2);
});

test("the atlas account a route lacks is opened by the payer", async () => {
  answer();
  const { ixs } = await adapter(false).buildSwapIxs(await adapter().quote(request), owner, payer);
  assert.equal(ixs.length, 3);
  assert.deepEqual([ixs[1].keys[0].pubkey.toBase58(), ixs[1].keys[1].pubkey.toBase58()], [payer.toBase58(), ata(ATLAS, JUP.mint).toBase58()]);
});

test("the price impact is measured against a much smaller swap", async () => {
  answer({ out: (amount) => (amount > 1_000 ? 98_000 : 100) });
  assert.equal((await adapter().quote(request)).priceImpactBps, 200);
});

test("a route the validator would refuse is refused before it is sent", async () => {
  for (const [header, reason] of [
    [{ 0: 41 }, /swap_route_v3 only/],
    [{ 1: 0 }, /route config 0/],
    [{ 21: 5 }, /provider fee/],
  ] as const) {
    answer({ header });
    await assert.rejects(adapter().quote(request), reason);
  }
  answer({ user: stranger });
  await assert.rejects(adapter().quote(request), /not built for the owner/);
});

test("a quote cannot be built for another owner, nor asked for without a key", async () => {
  answer();
  await assert.rejects(adapter().buildSwapIxs(await adapter().quote(request), stranger), /another owner/);
  await assert.rejects(new TitanAdapter(conn(true), "").quote(request), /TITAN_API_KEY is not set/);
});
