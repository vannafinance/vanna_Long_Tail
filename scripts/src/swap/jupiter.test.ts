import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { BN } from "@coral-xyz/anchor";
import { Keypair } from "@solana/web3.js";
import { USDC, WIF } from "../config/solana";
import { JupiterAdapter } from "./jupiter";

const request = { inputMint: WIF.mint, outputMint: USDC.mint, amountIn: new BN(1_000_000), slippageBps: 100, owner: Keypair.generate().publicKey };
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Answers every quote with the same one, and keeps what was asked. */
function answer(): URLSearchParams[] {
  const asked: URLSearchParams[] = [];
  globalThis.fetch = (async (url: string) => {
    asked.push(new URL(url).searchParams);
    return { ok: true, json: async () => ({ outAmount: "100000", otherAmountThreshold: "99000", priceImpactPct: "0.016" }) };
  }) as any;
  return asked;
}

test("Jupiter is told how many accounts its route may use, and only when there is a limit", async () => {
  const asked = answer();
  await new JupiterAdapter().quote({ ...request, maxAccounts: 28 });
  await new JupiterAdapter().quote(request);
  assert.deepEqual(asked.map((params) => params.get("maxAccounts")), ["28", null]);
});

test("a quote is read in the protocol's units", async () => {
  answer();
  const quote = await new JupiterAdapter().quote(request);
  assert.deepEqual([quote.outAmount.toString(), quote.minOut.toString(), quote.priceImpactBps, quote.feeAmount.toString()], ["100000", "99000", 160, "0"]);
});
