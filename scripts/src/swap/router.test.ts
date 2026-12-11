import assert from "node:assert/strict";
import { test } from "node:test";
import { BN } from "@coral-xyz/anchor";
import { Keypair, PublicKey } from "@solana/web3.js";
import { BOME, Token, USDC, USDT, WIF, WSOL } from "../config/solana";
import { RouteResult, RouterOptions, SwapRouter } from "./router";
import { minOutOf, Quote, QuoteRequest, SwapAdapter, SwapInstructions, Venue } from "./types";

const owner = Keypair.generate().publicKey;
const TOKENS = [BOME, USDC, USDT, WIF, WSOL];
const pairOf = (input: PublicKey, output: PublicKey) => [input, output].map((mint) => TOKENS.find((t) => t.mint.equals(mint))!.symbol).join(" to ");

/** What a stub venue answers for a pair: the output per 1,000 of input, or something else that happens. */
type Answer = number | "hangs" | "fails" | { rate: number; impactBps: number };

class StubAdapter implements SwapAdapter {
  readonly asked: string[] = [];
  constructor(readonly venue: Venue, private readonly answers: Record<string, Answer>) {}

  async quote({ inputMint, outputMint, amountIn, slippageBps = 0 }: QuoteRequest): Promise<Quote | null> {
    const pair = pairOf(inputMint, outputMint);
    this.asked.push(pair);
    const answer = this.answers[pair];
    if (answer === undefined) return null;
    if (answer === "fails") throw new Error("HTTP 500");
    if (answer === "hangs") return new Promise(() => {});
    const { rate, impactBps } = typeof answer === "number" ? { rate: answer, impactBps: 10 } : answer;
    const outAmount = amountIn.muln(rate).divn(1_000);
    return { venue: this.venue, inputMint, outputMint, amountIn, outAmount, minOut: minOutOf(outAmount, slippageBps), priceImpactBps: impactBps, feeAmount: outAmount.divn(100), raw: null };
  }

  async buildSwapIxs(quote: Quote): Promise<SwapInstructions> {
    return { ixs: [], swap: `${this.venue} ${pairOf(quote.inputMint, quote.outputMint)} ${quote.amountIn}` as any, lookupTables: [] };
  }
}

function setup(answers: Partial<Record<Venue, Record<string, Answer>>>, options: Partial<RouterOptions> = {}) {
  const lines: string[] = [];
  const adapters = (["jupiter", "titan", "raydium"] as const).map((venue) => new StubAdapter(venue, answers[venue] ?? {}));
  const router = new SwapRouter({ adapters, timeoutMs: 30, log: (line) => lines.push(line), ...options });
  const asked = Object.fromEntries(adapters.map((adapter) => [adapter.venue, adapter.asked]));
  const route = (input: Token, output: Token, mode?: "user" | "liquidation") =>
    router.route({ inputMint: input.mint, outputMint: output.mint, amountIn: new BN(1_000_000), slippageBps: 100, owner }, mode);
  return { router, route, asked, lines };
}

test("the most paid out wins, and the quotes come best first", async () => {
  const { route } = setup({ jupiter: { "BOME to USDC": 900 }, titan: { "BOME to USDC": 950 }, raydium: { "BOME to USDC": 940 } });
  const { best, all, dropped } = await route(BOME, USDC);
  assert.equal(best?.venue, "titan");
  assert.deepEqual(all.map((quote) => quote.venue), ["titan", "raydium", "jupiter"]);
  assert.deepEqual(dropped, []);
});

test("a venue that times out, fails or has no route is skipped, and the log says why", async () => {
  const { route, lines } = setup({ jupiter: { "BOME to USDC": "hangs", "BOME to WIF": 800 }, titan: { "BOME to USDC": "fails" }, raydium: { "BOME to USDC": 800 } });
  const reasons = ({ dropped }: RouteResult) => Object.fromEntries(dropped.map(({ venue, reason }) => [venue, reason]));
  const toUsdc = await route(BOME, USDC);
  assert.equal(toUsdc.best?.venue, "raydium");
  assert.deepEqual(reasons(toUsdc), { jupiter: "no answer in 30 ms", titan: "HTTP 500" });
  assert.match(lines.join("\n"), /✔ raydium.*\n.*skipped[\s\S]*using raydium/);
  const toWif = await route(BOME, WIF);
  assert.equal(toWif.best?.venue, "jupiter");
  assert.deepEqual(reasons(toWif), { titan: "no route", raydium: "no route" });
});

test("a quote that moves the price too far is dropped, even when it is the best", async () => {
  const answers = { jupiter: { "BOME to USDC": { rate: 990, impactBps: 301 } }, titan: { "BOME to USDC": { rate: 900, impactBps: 300 } } };
  const { best, dropped } = await setup(answers).route(BOME, USDC);
  assert.equal(best?.venue, "titan");
  assert.match(dropped.find(({ venue }) => venue === "jupiter")!.reason, /price impact of 301 bps/);
  assert.equal((await setup(answers, { maxPriceImpactBps: 500 }).route(BOME, USDC)).best?.venue, "jupiter");
});

test("no usable quote is an answer, not an error", async () => {
  const { route, lines } = setup({});
  assert.equal((await route(BOME, USDC)).best, null);
  assert.match(lines.at(-1)!, /no venue can make this swap/);
});

test("a liquidation takes Jupiter, even when another venue pays more", async () => {
  const { route, asked } = setup({ jupiter: { "BOME to USDC": 900 }, titan: { "BOME to USDC": 950 }, raydium: { "BOME to USDC": 990 } });
  assert.equal((await route(BOME, USDC, "liquidation")).best?.venue, "jupiter");
  assert.deepEqual([asked.titan, asked.raydium], [[], []]);
});

test("a liquidation falls back to Titan, then to Raydium", async () => {
  const raydium = { "BOME to USDC": 800 };
  const titan = setup({ jupiter: { "BOME to USDC": "hangs" }, titan: { "BOME to USDC": 700 }, raydium });
  assert.equal((await titan.route(BOME, USDC, "liquidation")).best?.venue, "titan");
  assert.deepEqual(titan.asked.raydium, []);
  const direct = setup({ jupiter: { "BOME to USDC": "fails" }, titan: { "BOME to USDC": "fails" }, raydium });
  const { best, dropped } = await direct.route(BOME, USDC, "liquidation");
  assert.equal(best?.venue, "raydium");
  assert.deepEqual(dropped.map(({ venue }) => venue), ["jupiter", "titan"]);
  assert.match(direct.lines.at(-1)!, /using raydium/);
});

test("a pair without a pool of its own goes through SOL", async () => {
  const { router, route, asked } = setup({ raydium: { "wSOL to USDC": 500, "WIF to wSOL": { rate: 1_000, impactBps: 100 } } });
  const { best } = await route(WIF, USDC);
  assert.equal(best?.venue, "raydium");
  assert.deepEqual(asked.raydium, ["WIF to USDC", "WIF to wSOL", "wSOL to USDC"]);
  const second = best!.legs![1];
  // 1,000,000 sells for 1,000,000 and at least 990,000, which is all the second swap spends.
  assert.equal(second.amountIn.toString(), "990000");
  assert.deepEqual([best!.outAmount.toString(), best!.minOut.toString()], ["495000", "490050"]);
  assert.equal(best!.priceImpactBps, 110);
  // Each leg's fee is a hundredth of what it pays: 10,000 of 990,000 wSOL, worth 5,000, and 4,950.
  assert.equal(best!.feeAmount.toString(), "9950");
  const built = await router.build(best!, owner);
  assert.deepEqual(built.map(({ swap }) => String(swap)), ["raydium WIF to wSOL 1000000", "raydium wSOL to USDC 990000"]);
});

test("a pair with SOL in it has no detour, and an unreachable one has no route", async () => {
  const { route, asked } = setup({ raydium: { "wSOL to USDC": 500, "USDC to wSOL": 2_000 } });
  assert.equal((await route(WIF, WSOL)).best, null);
  assert.deepEqual(asked.raydium, ["WIF to wSOL"]);
  assert.equal((await route(USDC, USDT)).best, null);
});

test("a minimum is rounded down, and a slippage that is no slippage is refused", () => {
  assert.equal(minOutOf(new BN(105), 1_000).toString(), "94");
  for (const bps of [-1, 10_000, 0.5, NaN]) assert.throws(() => minOutOf(new BN(1), bps), /slippage/);
});
