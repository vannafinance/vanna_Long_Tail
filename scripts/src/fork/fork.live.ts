/**
 * `npm run test:fork`: the swaps, the margin rules and the price feeds end to end, on a local mainnet fork (see
 * `harness.ts`). Each test opens a margin of its own.
 */
import assert from "node:assert/strict";
import { before, test } from "node:test";
import * as anchor from "@coral-xyz/anchor";
import { createAssociatedTokenAccountIdempotentInstruction } from "@solana/spl-token";
import { ComputeBudgetProgram, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { loadPools } from "../config/pools";
import { CRCLX, GLDX, JUP, runStartupChecks, SPYX, Token, tokenByMint, TOKENS, USDC, WSOL, X_STOCKS } from "../config/solana";
import { LENDING } from "../devnet/lending";
import { MARGIN } from "../devnet/margin";
import { agentAs, chainTime } from "../lib/chain";
import { ata } from "../lib/cli";
import { feedState, fetchPriceFeed } from "../lib/feeds";
import { sendV0 } from "../lib/send";
import { executeIx } from "../margin/instructions";
import { SwapRouter } from "../swap/router";
import { Quote, SwapAdapter, Venue } from "../swap/types";
import { adapters, admin, balance, conn, ctxOf, freshPrices, fund, movePrice, newWallet, openMargin, POSTED, printTransaction, quietly, refused, restorePrices, SLIPPAGE_BPS, units } from "./harness";
import { syncPoolsOnFork, syncSwapOnFork } from "./pools";
import { forkRouter } from "./swaps";

before(async () => {
  await runStartupChecks(conn);
  await fund(admin.publicKey, USDC, 100_000);
  await quietly(() => LENDING["supply-liquidity"](ctxOf(admin, { asset: "usdc", amount: "20000" })));
  await syncPoolsOnFork(conn);
  await freshPrices();
});

/** Sells and buys `amount` worth of a token from a wallet, and holds each swap to its minimum. */
async function swapFromWallet(adapter: SwapAdapter, input: Token, output: Token, amountIn: anchor.BN, minOut?: (quote: Quote) => anchor.BN): Promise<void> {
  const wallet = await newWallet();
  await fund(wallet.publicKey, input, Number(amountIn.toString()) / 10 ** input.decimals);
  const quote = await adapter.quote({ inputMint: input.mint, outputMint: output.mint, amountIn, slippageBps: SLIPPAGE_BPS, owner: wallet.publicKey });
  assert.ok(quote, `${adapter.venue} has no quote`);
  const built = await adapter.buildSwapIxs(minOut ? { ...quote, minOut: minOut(quote) } : quote, wallet.publicKey);
  if (adapter.venue === "jupiter") await syncSwapOnFork(conn, [built], wallet.publicKey);
  const tables = await Promise.all(built.lookupTables.map((table) => conn.getAddressLookupTable(table)));
  await sendV0(conn, wallet, [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_000_000 }), ...built.ixs], tables.flatMap((table) => (table.value ? [table.value] : [])));
  const received = await balance(wallet.publicKey, output);
  console.log(`  ${adapter.venue} ${quote.poolType ?? ""} ${input.symbol} to ${output.symbol}: quoted ${quote.outAmount}, at least ${quote.minOut}, received ${received}`);
  assert.ok(received >= BigInt(quote.minOut.toString()));
}

for (const entry of loadPools()) {
  const [token, quote] = [entry.mint, entry.quoteMint].map((mint) => tokenByMint(new PublicKey(mint)));
  test(`raydium ${entry.poolType}: a wallet swaps ${token.symbol} and ${quote.symbol} both ways`, async () => {
    const amountIn = units(quote, quote === USDC ? 1 : 0.01);
    await swapFromWallet(adapters.raydium, quote, token, amountIn);
    const worthIn = await adapters.raydium.quote({ inputMint: quote.mint, outputMint: token.mint, amountIn, owner: admin.publicKey });
    await swapFromWallet(adapters.raydium, token, quote, worthIn!.outAmount);
  });
}

for (const token of [...X_STOCKS, JUP]) {
  test(`jupiter: a wallet swaps ${token.symbol} and USDC both ways`, async () => {
    await swapFromWallet(adapters.jupiter, USDC, token, units(USDC, 5));
    const worthIn = await adapters.jupiter.quote({ inputMint: USDC.mint, outputMint: token.mint, amountIn: units(USDC, 5), owner: admin.publicKey });
    await swapFromWallet(adapters.jupiter, token, USDC, worthIn!.outAmount);
  });
}

test("a swap that would pay less than its minimum fails, in every pool", async () => {
  for (const entry of loadPools()) {
    const [token, quote] = [entry.mint, entry.quoteMint].map((mint) => tokenByMint(new PublicKey(mint)));
    const tooMuch = (q: Quote) => q.outAmount.muln(102).divn(100);
    await refused(swapFromWallet(adapters.raydium, quote, token, units(quote, quote === USDC ? 1 : 0.01), tooMuch), /slippage|custom program error|insufficient/i);
  }
});

test("the router picks the highest output and skips a venue that hangs", async () => {
  const hung: SwapAdapter = { venue: "titan", quote: () => new Promise(() => {}), buildSwapIxs: () => assert.fail("never quoted") };
  const router = new SwapRouter({ adapters: [...Object.values(adapters), hung], timeoutMs: 10_000 });
  const { best, all, dropped } = await router.route({ inputMint: SPYX.mint, outputMint: USDC.mint, amountIn: units(SPYX, 0.02), owner: admin.publicKey });
  assert.ok(best && all.length >= 2 && all.every((quote) => quote.outAmount.lte(best.outAmount)));
  assert.deepEqual(dropped, [{ venue: "titan", reason: "no answer in 10000 ms" }]);
});

test("a liquidation asks Jupiter, then Titan, then Raydium", async () => {
  const asked: Venue[] = [];
  const watch = (adapter: SwapAdapter, works: boolean): SwapAdapter => ({
    venue: adapter.venue,
    quote: async (request) => {
      if (!asked.includes(adapter.venue)) asked.push(adapter.venue);
      if (!works) throw new Error("down");
      return adapter.quote(request);
    },
    buildSwapIxs: (quote, owner, payer) => adapter.buildSwapIxs(quote, owner, payer),
  });
  const titan: SwapAdapter = { venue: "titan", quote: async () => null, buildSwapIxs: () => assert.fail("never quoted") };
  const request = { inputMint: SPYX.mint, outputMint: USDC.mint, amountIn: units(SPYX, 0.02), owner: admin.publicKey };
  const route = (jupiterWorks: boolean) =>
    forkRouter(conn, { adapters: [watch(adapters.raydium, true), watch(titan, false), watch(adapters.jupiter, jupiterWorks)] }).route(request, "liquidation");
  assert.equal((await route(true)).best?.venue, "jupiter");
  assert.deepEqual(asked, ["jupiter"]);
  asked.length = 0;
  assert.equal((await route(false)).best?.venue, "raydium");
  assert.deepEqual(asked, ["jupiter", "titan", "raydium"]);
});

for (const venue of ["raydium", "jupiter"] as const) {
  test(`margin: SPYx to USDC, then USDC to GLDx and CRCLx, through ${venue}`, async () => {
    await freshPrices();
    const router = forkRouter(conn, { adapters: [adapters[venue]] });
    const { margin, deposit, run, client, health } = await openMargin(router);
    await deposit(SPYX, 0.1);
    await run("borrow", { asset: "usdc", amount: "20" });
    const swap = async (input: Token, output: Token, amount: number) => {
      const { best: quote } = await router.route({ inputMint: input.mint, outputMint: output.mint, amountIn: units(input, amount), slippageBps: SLIPPAGE_BPS, owner: margin });
      assert.ok(quote, `${venue} has no route`);
      const before = await balance(margin, output);
      const signature = await client.swapWith(quote, margin);
      const received = (await balance(margin, output)) - before;
      assert.ok(received >= BigInt(quote.minOut.toString()), `${received} received, at least ${quote.minOut} expected`);
      const { hf } = await health();
      assert.ok(hf >= 1.45, `health factor ${hf}`);
      await printTransaction(`${venue}: ${amount} ${input.symbol} to ${output.symbol}, health factor ${hf.toFixed(4)}`, signature, margin);
    };
    await swap(SPYX, USDC, 0.015);
    await swap(USDC, GLDX, 5);
    await swap(USDC, CRCLX, 5);
  });
}

test("margin: a swap that would leave the health factor under 1.45 fails", async () => {
  await freshPrices();
  // Raydium's JUP pool holds tens of thousands of dollars, so a large swap loses more than the margin can spare.
  const router = forkRouter(conn, { adapters: [adapters.raydium], maxPriceImpactBps: 9_999 });
  const { margin, deposit, run, client, health } = await openMargin(router);
  await deposit(USDC, 3_000);
  await run("borrow", { asset: "usdc", amount: "5990" });
  const jupPrice = (await fetchPriceFeed(agentAs(conn, admin, "vanna_oracle"), JUP.mint))!.price;
  for (const amount of [8_900, 7_000, 5_000, 4_000, 3_000]) {
    const { best: quote } = await router.route({ inputMint: USDC.mint, outputMint: JUP.mint, amountIn: units(USDC, amount), slippageBps: SLIPPAGE_BPS, owner: margin });
    const worth = quote ? (Number(quote.outAmount.toString()) / 10 ** JUP.decimals) * jupPrice : 0;
    // $8,990 held for $5,990 owed: 1.45 is $305 away.
    if (!quote || amount - worth < 400) continue;
    console.log(`  $${amount} of USDC for $${worth.toFixed(2)} of JUP, from a health factor of ${(await health()).hf.toFixed(4)}`);
    await refused(client.swapWith(quote, margin), /HealthTooLow/);
    assert.equal(await balance(margin, USDC), 8_990_000_000n);
    return;
  }
  assert.fail("no swap loses enough to test with");
});

test("margin: only a registered program runs, only the margin is paid, and the pool holds the swap to its minimum", async () => {
  await freshPrices();
  const { wallet, margin, program, deposit } = await openMargin();
  await deposit(WSOL, 1);
  const quote = (await adapters.raydium.quote({ inputMint: WSOL.mint, outputMint: USDC.mint, amountIn: units(WSOL, 0.1), owner: margin }))!;
  const execute = async (minOut: anchor.BN, change: (swap: TransactionInstruction) => Partial<TransactionInstruction> = () => ({})) => {
    const { ixs, swap } = await adapters.raydium.buildSwapIxs({ ...quote, minOut }, margin, wallet.publicKey);
    const call = new TransactionInstruction({ programId: swap.programId, keys: swap.keys, data: swap.data, ...change(swap) });
    const openOwn = createAssociatedTokenAccountIdempotentInstruction(wallet.publicKey, ata(wallet.publicKey, USDC.mint), wallet.publicKey, USDC.mint);
    const ix = await executeIx({ program, owner: wallet.publicKey, margin }, call, { priced: [WSOL.mint, USDC.mint] });
    return sendV0(conn, wallet, [...ixs.filter((other) => other !== swap), openOwn, ix]);
  };
  // Orca is a real DEX, but no admin registered it, so it has no integration account.
  await refused(execute(quote.minOut, () => ({ programId: new PublicKey("whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc") })), /AccountNotInitialized/);
  const toOwner = ({ keys }: TransactionInstruction) => ({ keys: keys.map((meta) => (meta.pubkey.equals(ata(margin, USDC.mint)) ? { ...meta, pubkey: ata(wallet.publicKey, USDC.mint) } : meta)) });
  await refused(execute(quote.minOut, toOwner), /InvalidCallAccounts/);
  await refused(execute(quote.outAmount.muln(102).divn(100)), /custom program error: 0x1e/);
  await execute(quote.minOut);
  assert.ok((await balance(margin, USDC)) >= BigInt(quote.minOut.toString()));
});

// Pyth counts what is held at the lower of the price and its average, and what is owed at the higher: exactly 3x fits only while they meet.
test("leverage: 100 USDC borrows 199, and not 201", async () => {
  await freshPrices();
  const { deposit, run, health } = await openMargin();
  await deposit(USDC, 100);
  await run("borrow", { asset: "usdc", amount: "199" });
  const { hf, leverage } = await health();
  assert.ok(leverage > 2.98 && leverage <= 3 && Math.abs(hf - 1.5) < 0.01, `${leverage}x at ${hf}`);
  await refused(run("borrow", { asset: "usdc", amount: "2" }), /LeverageTooHigh/);
});

test("2.35x into CRCLx, then the price falls: new risk stops, repaying still works, and a liquidation follows", async () => {
  try {
    await freshPrices(true);
    const { wallet, margin, deposit, run, client, health } = await openMargin();
    await deposit(USDC, 100);
    await run("borrow", { asset: "usdc", amount: "135" });
    const { best } = await client.swap({ marginAccount: margin, inputMint: USDC.mint, outputMint: CRCLX.mint, amountIn: units(USDC, 235), slippageBps: SLIPPAGE_BPS });
    const opened = await health();
    console.log(`  235 USDC to CRCLx on ${best.venue}: ${opened.leverage.toFixed(2)}x, health factor ${opened.hf.toFixed(4)}`);
    assert.ok(opened.hf >= 1.45);

    // The pool falls 2% further than CoinGecko, which is within what the oracle accepts: selling into it loses value.
    await movePrice(CRCLX, 1.38 / opened.hf, (1.38 / opened.hf) * 0.98);
    const low = await health();
    console.log(`  CRCLx down ${((1 - 1.38 / opened.hf) * 100).toFixed(1)}%: health factor ${low.hf.toFixed(4)}`);
    assert.ok(low.hf < 1.45 && low.hf > 1.1 && !low.liquidatable && low.maxBorrowUsd === 0);
    await refused(run("borrow", { asset: "usdc", amount: "1" }), /HealthTooLow|LeverageTooHigh/);
    await refused(run("withdraw-collateral", { asset: "crclx", amount: "0.01" }), /HealthTooLow/);
    // Selling CRCLx still works, even into a pool 2% under its price: USDC counts in full and CRCLx at 85%. Buying it back
    // would lower the health factor, so that is refused.
    const through = async (from: Token, to: Token, amount: bigint) => (await adapters.raydium.quote({ inputMint: from.mint, outputMint: to.mint, amountIn: new anchor.BN(amount.toString()), owner: margin }))!;
    await client.swapWith(await through(CRCLX, USDC, (await balance(margin, CRCLX)) / 50n), margin);
    assert.ok((await health()).hf > low.hf);
    await refused(client.swapWith(await through(USDC, CRCLX, await balance(margin, USDC)), margin), /HealthTooLow/);
    await refused(liquidate(wallet.publicKey), /PositionHealthy/);
    await deposit(USDC, 10);
    await run("repay-from-margin", { asset: "usdc", amount: "10" });
    const repaid = await health();
    assert.ok(repaid.hf > low.hf);

    await movePrice(CRCLX, ((1.38 / opened.hf) * 1.07) / repaid.hf);
    const under = await health();
    console.log(`  CRCLx down further: health factor ${under.hf.toFixed(4)}`);
    assert.ok(under.hf <= 1.1 && under.liquidatable);
    await fund(admin.publicKey, CRCLX, 0);
    await liquidate(wallet.publicKey);
    assert.equal(await balance(margin, CRCLX), 0n);
    assert.ok((await balance(admin.publicKey, CRCLX)) > 0n);
    assert.equal((await health()).debtUsd, 0);
  } finally {
    await restorePrices();
  }
});
const liquidate = (owner: PublicKey) => quietly(() => MARGIN.liquidate(ctxOf(admin, { "margin-owner": owner.toBase58() })));

test("prices: the keeper posts every CoinGecko one, and a manipulated pool pauses its feed", async () => {
  const oracle = agentAs(conn, admin, "vanna_oracle");
  try {
    await freshPrices(true);
    const now = await chainTime(conn);
    for (const token of POSTED) {
      const feed = await fetchPriceFeed(oracle, token.mint);
      console.log(`  ${token.symbol}: $${feed!.price}, ${feedState(feed!, now)}`);
      assert.equal(feedState(feed!, now), "live");
    }
    const { deposit, run } = await openMargin();
    await deposit(SPYX, 0.1);
    await run("borrow", { asset: "usdc", amount: "5" });

    await movePrice(SPYX, 1, 1.1);
    const paused = (await fetchPriceFeed(oracle, SPYX.mint))!;
    assert.deepEqual([paused.paused, paused.pauseReason], [true, "poolDeviation"]);
    await refused(run("borrow", { asset: "usdc", amount: "5" }), /PricePaused/);
    await refused(run("withdraw-collateral", { asset: "spyx", amount: "0.001" }), /PricePaused/);
    await run("repay-from-margin", { asset: "usdc", amount: "1" });
    await deposit(SPYX, 0.001);
  } finally {
    await restorePrices();
  }
  assert.equal((await fetchPriceFeed(oracle, SPYX.mint))!.paused, false);
});

test("prices: a stale one blocks a borrow and not a repayment", async () => {
  await freshPrices(true);
  const { deposit, run } = await openMargin();
  await deposit(SPYX, 0.1);
  await run("borrow", { asset: "usdc", amount: "5" });
  const { updatedAt, config } = (await fetchPriceFeed(agentAs(conn, admin, "vanna_oracle"), SPYX.mint))!;
  while ((await chainTime(conn)) <= updatedAt + config.maxStalenessS) await new Promise((resolve) => setTimeout(resolve, 2_000));
  await refused(run("borrow", { asset: "usdc", amount: "5" }), /PriceStale/);
  await refused(run("withdraw-collateral", { asset: "spyx", amount: "0.001" }), /PriceStale/);
  await run("repay-from-margin", { asset: "usdc", amount: "1" });
  await deposit(SPYX, 0.001);
});
