/**
 * Concentrated liquidity end to end, on a local mainnet fork (see `harness.ts`): a margin holds positions in Raydium's CLMM
 * pools by their NFTs, and they back its loans like a token. Part of `npm run test:fork`.
 */
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { BN } from "@coral-xyz/anchor";
import { ComputeBudgetProgram, Keypair, PublicKey } from "@solana/web3.js";
import { GLDX, runStartupChecks, SPYX, Token, tokenByMint, TOKENS, USDC } from "../config/solana";
import { LENDING } from "../devnet/lending";
import { fetchLiquidity, fetchMargin, nftAccountOf, positionMintsOf } from "../devnet/positions";
import { chainTime, programAs } from "../lib/chain";
import { tokenBalance } from "../lib/cli";
import { fetchPrices } from "../lib/feeds";
import { sendV0 } from "../lib/send";
import { buildClose, buildTakeFromRange, pendingFees, quoteTakeFromRange, readClmmPool } from "../lp/clmm";
import { Pair } from "../lp/raydium";
import { executeIx } from "../margin/instructions";
import { closeOut } from "../margin/liquidate";
import { adapters, admin, assetOf, balance, cfg, coingecko, conn, ctxOf, freshPrices, fund, movePrice, newWallet, openMargin, printTransaction, quietly, refused, restorePrices, SLIPPAGE_BPS, units } from "./harness";
import { syncPoolsOnFork } from "./pools";

type Margin = Awaited<ReturnType<typeof openMargin>>;

const POOLS = Object.entries(cfg.clmmPools).map(([name, { pool, tokens }]) => ({ name, pool: new PublicKey(pool), tokens: tokens.map((token) => tokenByMint(new PublicKey(cfg.assets[token].mint))) as Pair<Token> }));
const poolOf = (name: string) => POOLS.find((pool) => pool.name === name)!;
const program = programAs(conn, admin);
/** How Raydium's program refuses to pay less than a call names. */
const CLMM_SLIPPAGE = /PriceSlippageCheck/;
let usd: ReadonlyMap<string, string>;

before(async () => {
  await runStartupChecks(conn);
  await fund(admin.publicKey, USDC, 100_000);
  await quietly(() => LENDING["supply-liquidity"](ctxOf(admin, { asset: "usdc", amount: "20000" })));
  await syncPoolsOnFork(conn);
  await freshPrices(true);
  usd = await fetchPrices(coingecko, conn, TOKENS.map(({ mint }) => mint), await chainTime(conn));
});

const inUsd = (token: Token, dollars: number) => Number((dollars / Number(usd.get(token.mint.toBase58()))).toFixed(token.decimals));
const heldBy = (owner: PublicKey, tokens: Pair<Token>) => Promise.all(tokens.map((token) => balance(owner, token)));
const listed = async (margin: PublicKey) => positionMintsOf(await fetchMargin(program, margin)).map(String);
const valueOf = async ({ health }: Margin, nftMint: PublicKey) => Number((await health()).positions.find(({ mint }) => mint.equals(nftMint))!.value) / 1e9;

/** Puts `sides` dollars of a pool's two tokens into a new position, from tokens the margin holds. */
async function openPosition({ margin, clmm }: Margin, name: string, dollars: number, aroundPct = 10) {
  const { pool, tokens } = poolOf(name);
  const [amountA, amountB] = tokens.map((token) => units(token, inUsd(token, dollars)));
  return clmm.open({ marginAccount: margin, pool, range: { aroundPct }, amountA, amountB, slippageBps: SLIPPAGE_BPS });
}

for (const { name, pool, tokens } of POOLS) {
  test(`position, ${name}: opens, grows, halves and closes inside a margin, and counts in its health`, async () => {
    await freshPrices();
    await syncPoolsOnFork(conn);
    const opened = await openMargin();
    const { wallet, margin, deposit, clmm, health } = opened;
    for (const token of tokens) await deposit(token, inUsd(token, 40));
    const [start, worth] = [await heldBy(margin, tokens), (await health()).collateralUsd];

    const { nftMint, transactions } = await openPosition(opened, name, 20);
    await printTransaction(`${name}: ${transactions[0].steps.join(", ")}`, transactions[0].signature, margin);
    assert.equal(await tokenBalance(conn, nftAccountOf(margin, nftMint)), 1n);
    assert.deepEqual(await listed(margin), [nftMint.toBase58()]);
    const after = await health();
    const counted = await valueOf(opened, nftMint);
    console.log(`  the position counts $${counted.toFixed(4)}; the margin $${worth.toFixed(4)} before, $${after.collateralUsd.toFixed(4)} after`);
    assert.ok(Math.abs(after.collateralUsd / worth - 1) < 0.01 && counted > 25 && counted < 40.5);
    assert.ok(after.positions.find(({ mint }) => mint.equals(nftMint))!.isCollateral);

    const [view] = await clmm.positions(margin);
    assert.ok(view.inRange && view.priceLower <= view.price * 0.9 && view.priceUpper >= view.price * 1.1);
    await clmm.add({ marginAccount: margin, nftMint, amountA: units(tokens[0], inUsd(tokens[0], 5)), slippageBps: SLIPPAGE_BPS });
    const [grown] = await fetchLiquidity(conn, [nftMint]);
    assert.ok(grown.liquidity > view.liquidity);

    // The pool's own minimum holds inside a margin too.
    const state = await readClmmPool(conn, pool);
    const half = quoteTakeFromRange(state, grown, 5_000, SLIPPAGE_BPS);
    const more = { ...half, minAmounts: half.amounts.map((amount) => amount.muln(102).divn(100)) as Pair<BN> };
    const { setup, call } = buildTakeFromRange(state, grown, more, margin, wallet.publicKey);
    const ix = await executeIx({ program: programAs(conn, wallet), owner: wallet.publicKey, margin }, call, { priced: state.mints });
    await refused(sendV0(conn, wallet, [...setup, ix]), CLMM_SLIPPAGE);

    const between = await heldBy(margin, tokens);
    await clmm.remove({ marginAccount: margin, nftMint, bps: 5_000, slippageBps: SLIPPAGE_BPS });
    (await heldBy(margin, tokens)).forEach((amount, side) => assert.ok(amount - between[side] >= BigInt(half.minAmounts[side].toString())));
    const closed = await clmm.remove({ marginAccount: margin, nftMint, bps: 10_000, slippageBps: SLIPPAGE_BPS });
    console.log(`  closed: ${closed.transactions.map(({ steps }) => steps.join(", ")).join("; ")}`);
    const back = (await heldBy(margin, tokens)).map((amount, side) => Number(amount) / Number(start[side]));
    console.log(`  back with ${back.map((share, side) => `${(share * 100).toFixed(4)}% of the ${tokens[side].symbol}`).join(" and ")}`);
    assert.ok(back.every((share) => share > 0.9999 && share < 1.0001), back.join());
    assert.deepEqual(await listed(margin), []);
    assert.ok((await clmm.positions(margin)).length === 0);
    assert.equal(await conn.getAccountInfo(nftAccountOf(margin, nftMint)), null);
  });
}

test("a position earns fees from other people's swaps, and its value does not follow the pool's price", async () => {
  try {
    await freshPrices(true);
    await syncPoolsOnFork(conn);
    const opened = await openMargin();
    const { margin, deposit, clmm } = opened;
    const { pool, tokens } = poolOf("gldx-usdc");
    for (const token of tokens) await deposit(token, inUsd(token, 2_000));
    const { nftMint } = await openPosition(opened, "gldx-usdc", 2_000);
    const before = { value: await valueOf(opened, nftMint), price: (await clmm.positions(margin))[0].price };

    const whale = await newWallet();
    const paid = 30_000;
    await fund(whale.publicKey, USDC, paid);
    const quote = (await adapters.raydium.quote({ inputMint: USDC.mint, outputMint: GLDX.mint, amountIn: units(USDC, paid), owner: whale.publicKey, slippageBps: 5_000 }))!;
    await sendV0(conn, whale, [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_000_000 }), ...(await adapters.raydium.buildSwapIxs(quote, whale.publicKey)).ixs]);

    const [after] = await clmm.positions(margin);
    const [pushed, followed] = [after.price / before.price - 1, (await valueOf(opened, nftMint)) / before.value - 1];
    console.log(`  $${paid} of USDC moved the pool's price ${(pushed * 100).toFixed(2)}%; the oracle's value ${(followed * 100).toFixed(4)}%`);
    assert.ok(pushed > 0.001 && Math.abs(followed) < 1e-6, `${pushed} ${followed}`);

    const earned = await pendingFees(conn, await readClmmPool(conn, pool), after);
    const held = await heldBy(margin, tokens);
    const { transactions } = await clmm.collect({ marginAccount: margin, nftMint });
    await printTransaction("the fees come into the margin", transactions[0].signature, margin);
    const received = (await heldBy(margin, tokens)).map((amount, side) => amount - held[side]);
    console.log(`  earned ${earned.join(" + ")} base units, received ${received.join(" + ")}`);
    assert.ok(received[1] > 0n);
    assert.deepEqual(received.map(String), earned.map(String));
    assert.equal((await fetchLiquidity(conn, [nftMint]))[0].liquidity, after.liquidity);
  } finally {
    await syncPoolsOnFork(conn);
  }
});

test("a margin holds three positions and no more, and a fork's pool copies leave them whole", async () => {
  await freshPrices(true);
  const opened = await openMargin();
  const { margin, deposit, clmm } = opened;
  const tokens = poolOf("spyx-usdc").tokens;
  for (const token of tokens) await deposit(token, inUsd(token, 100));
  const nfts = [];
  for (const pct of [5, 20, 60]) nfts.push((await openPosition(opened, "spyx-usdc", 10, pct)).nftMint);
  await refused(openPosition(opened, "spyx-usdc", 10), /TooManyPositions/);
  assert.deepEqual(await listed(margin), nfts.map(String));
  await syncPoolsOnFork(conn);
  for (const nftMint of nfts) await clmm.remove({ marginAccount: margin, nftMint, bps: 10_000, slippageBps: SLIPPAGE_BPS });
  assert.deepEqual(await listed(margin), []);
  for (const token of tokens) assert.ok(Number(await balance(margin, token)) / 10 ** token.decimals > inUsd(token, 100) * 0.9999, token.symbol);
});

/** Takes everything out of a position a wallet holds the NFT of, and closes it. */
async function redeem(wallet: Keypair, nftMint: PublicKey): Promise<void> {
  const [position] = await fetchLiquidity(conn, [nftMint]);
  const pool = await readClmmPool(conn, position.pool);
  const { setup, call } = buildTakeFromRange(pool, position, quoteTakeFromRange(pool, position, 10_000, SLIPPAGE_BPS), wallet.publicKey);
  await sendV0(conn, wallet, [...setup, call, buildClose(nftMint, wallet.publicKey)]);
}

test("a leveraged position through a crash: liquidity comes out under 1.45, and a liquidator takes the NFT and redeems it", async () => {
  try {
    await freshPrices(true);
    await syncPoolsOnFork(conn);
    const opened = await openMargin();
    const { margin, deposit, run, clmm, health } = opened;
    await deposit(SPYX, inUsd(SPYX, 100));
    await run("borrow", { asset: "usdc", amount: "130" });
    const { nftMint } = await openPosition(opened, "spyx-usdc", 100);
    const open = await health();
    assert.ok(open.hf >= 1.45 && open.leverage > 2.2, `${open.hf} ${open.leverage}`);

    let factor = 1;
    /** Moves SPYx so that the health factor lands on `hf`. */
    const crashTo = async (hf: number) => {
      for (let i = 0; i < 10; i++) {
        const now = (await health()).hf;
        if (Math.abs(now - hf) < 0.01) return;
        factor *= hf / now;
        await movePrice(SPYX, factor);
      }
      assert.fail(`${(await health()).hf}, not ${hf}`);
    };
    await crashTo(1.25);
    const low = await health();
    const [view] = await clmm.positions(margin);
    assert.ok(!view.inRange && view.amounts[1].isZero(), "all of it is SPYx under the range");
    await refused(run("borrow", { asset: "usdc", amount: "1" }), /HealthTooLow|LeverageTooHigh/);
    await clmm.remove({ marginAccount: margin, nftMint, bps: 2_000, slippageBps: SLIPPAGE_BPS });
    const removed = await health();
    console.log(`  opened at ${open.hf.toFixed(3)} and ${open.leverage.toFixed(2)}x; SPYx ${((factor - 1) * 100).toFixed(1)}%: ${low.hf.toFixed(3)}, after taking a fifth out ${removed.hf.toFixed(3)}`);
    assert.ok(Math.abs(removed.hf - low.hf) < 0.01);
    const liquidator = { conn, wallet: admin, program };
    await refused(closeOut(liquidator, margin), /PositionHealthy/);

    await crashTo(1.08);
    const under = await health();
    assert.ok(under.liquidatable);
    for (const token of [SPYX, USDC]) await fund(admin.publicKey, token, token === USDC ? 1_000 : 0);
    const { signature, liquidity } = await closeOut(liquidator, margin);
    await printTransaction("the close-out", signature, margin);
    assert.deepEqual(liquidity.map(({ nftMint: mint }) => mint.toBase58()), [nftMint.toBase58()]);
    assert.equal(await tokenBalance(conn, nftAccountOf(admin.publicKey, nftMint)), 1n);
    assert.deepEqual(await listed(margin), []);
    const after = await health();
    assert.deepEqual([after.debtUsd, after.positions.length], [0, 0]);

    const direct = await balance(admin.publicKey, SPYX);
    await redeem(admin, nftMint);
    const redeemed = (await balance(admin.publicKey, SPYX)) - direct;
    console.log(`  SPYx ${((factor - 1) * 100).toFixed(1)}%: closed out at ${under.hf.toFixed(3)}, and the position's NFT paid the liquidator ${Number(redeemed) / 10 ** SPYX.decimals} ${assetOf(SPYX)}`);
    assert.ok(redeemed > 0n);
  } finally {
    await restorePrices();
  }
});
