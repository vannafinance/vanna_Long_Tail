/**
 * Liquidity in Raydium's pools end to end, on a local mainnet fork (see `harness.ts`): the pools' own instructions from a
 * wallet, then the same from a margin through `margin_execute`, where the LP token is collateral like any other. Part of
 * `npm run test:fork`.
 */
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { BN } from "@coral-xyz/anchor";
import { ComputeBudgetProgram, Keypair, PublicKey } from "@solana/web3.js";
import { loadPools } from "../config/pools";
import { runStartupChecks, Token, tokenByMint, USDC, WSOL } from "../config/solana";
import { LENDING } from "../devnet/lending";
import { chainTime, programAs, PUBLISH_TIME_OFFSET } from "../lib/chain";
import { ata, tokenBalance } from "../lib/cli";
import { lpAssetsOf } from "../lib/config";
import { fetchPrices } from "../lib/feeds";
import { readPool } from "../lib/pools";
import { sendV0 } from "../lib/send";
import { LiquidityIxs, Pair, RaydiumLp } from "../lp/raydium";
import { fetchPositions } from "../margin/health";
import { executeIx } from "../margin/instructions";
import { closeOut } from "../margin/liquidate";
import { adapters, admin, balance, cfg, coingecko, conn, ctxOf, freshPrices, fund, moveSol, newWallet, openMargin, printTransaction, pythAccountOf, quietly, refused, restorePrices, SLIPPAGE_BPS, units } from "./harness";
import { syncPoolsOnFork } from "./pools";
import { forkRouter } from "./swaps";

const LISTED = lpAssetsOf(cfg);
const poolOf = (name: string) => new PublicKey(LISTED.find((asset) => asset.name === name)!.lp.pool);
/** How a pool's program refuses to take more, or pay less, than its instruction names. */
const AMM_V4_SLIPPAGE = /custom program error: 0x1e/;
/** Every pool of the config, and one of Raydium's other kind with an LP token, which no configured token uses. */
const POOLS = [...LISTED.map(({ name, lp }) => ({ name, pool: new PublicKey(lp.pool), refusal: AMM_V4_SLIPPAGE })), { name: "cpmm sol-usdc", pool: new PublicKey("47hq28mcL7q5GhBg7epyGF2dnuJd4MKFt8QhT7CzYUp4"), refusal: /ExceededSlippage/ }];
const raydium = new RaydiumLp(conn);
const program = programAs(conn, admin);
/** What each side of a test deposit is worth, in dollars. The CPMM pool holds about a hundred. */
const SIDE_USD = 2;
let usd: ReadonlyMap<string, string>;

before(async () => {
  await runStartupChecks(conn);
  await fund(admin.publicKey, USDC, 100_000);
  await quietly(() => LENDING["supply-liquidity"](ctxOf(admin, { asset: "usdc", amount: "20000" })));
  await syncPoolsOnFork(conn);
  usd = await fetchPrices(coingecko, conn, [WSOL, USDC, ...LISTED.flatMap(({ lp }) => lp.tokens.map((name) => ({ mint: new PublicKey(cfg.assets[name].mint) })))].map(({ mint }) => mint), await chainTime(conn));
});

const inUsd = (token: Token, dollars: number) => Number((dollars / Number(usd.get(token.mint.toBase58()))).toFixed(token.decimals));
const send = (wallet: Keypair, { setup, call }: LiquidityIxs) => sendV0(conn, wallet, [ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), ...setup, call]);

for (const { name, pool, refusal } of POOLS) {
  test(`${name}: a wallet adds liquidity and takes it out, and the pool holds both to their minimums`, async () => {
    const wallet = await newWallet();
    const owner = wallet.publicKey;
    const { mints, lpMint } = await raydium.quoteAdd({ pool, amountA: new BN(1_000_000), slippageBps: SLIPPAGE_BPS });
    const tokens = mints.map(tokenByMint);
    const sides = tokens.map((token) => units(token, inUsd(token, SIDE_USD))) as Pair<BN>;
    for (const token of tokens) await fund(owner, token, inUsd(token, SIDE_USD * 1.05));
    const held = () => Promise.all(tokens.map((token) => balance(owner, token)));

    const start = await held();
    const quote = await raydium.quoteAdd({ pool, amountA: sides[0], amountB: sides[1], slippageBps: SLIPPAGE_BPS });
    // As if the pool had moved 2% since the quote. AMM v4 takes its base token as given, so only the other side can.
    const moved = quote.maxAmounts.map((amount, side) => (side === quote.base ? amount : amount.muln(97).divn(100))) as Pair<BN>;
    await refused(send(wallet, raydium.buildAdd({ ...quote, maxAmounts: moved }, owner)), refusal);
    await send(wallet, raydium.buildAdd(quote, owner));
    const added = await held();
    const lp = await tokenBalance(conn, ata(owner, lpMint));
    const spent = added.map((amount, i) => start[i] - amount);
    console.log(`  in: quoted ${quote.amounts.join(" + ")}, at most ${quote.maxAmounts.join(" + ")}, took ${spent.join(" + ")} for ${lp} LP tokens, at least ${quote.minLiquidity}`);
    spent.forEach((amount, i) => assert.ok(amount <= BigInt(quote.maxAmounts[i].toString()) && amount <= BigInt(sides[i].toString())));
    assert.ok(lp >= BigInt(quote.minLiquidity.toString()));

    const out = await raydium.quoteRemove({ pool, owner, bps: 10_000, slippageBps: SLIPPAGE_BPS });
    const more = out.amounts.map((amount) => amount.muln(102).divn(100)) as Pair<BN>;
    await refused(send(wallet, raydium.buildRemove({ ...out, minAmounts: more }, owner)), refusal);
    await send(wallet, raydium.buildRemove(out, owner));
    const received = (await held()).map((amount, i) => amount - added[i]);
    console.log(`  out: quoted ${out.amounts.join(" + ")}, at least ${out.minAmounts.join(" + ")}, received ${received.join(" + ")}`);
    received.forEach((amount, i) => assert.ok(amount >= BigInt(out.minAmounts[i].toString())));
    assert.equal(await tokenBalance(conn, ata(owner, lpMint)), 0n);
  });
}

// From a margin.

/** Raydium's own adapter only: what a swap quotes is then what the fork's pools pay. */
const direct = () => forkRouter(conn, { adapters: [adapters.raydium], log: () => {} });

/** A margin with 100 USDC in, and `leverage` of it in a pool. */
async function leveraged(pool: PublicKey, leverage = 2.95) {
  const opened = await openMargin(direct());
  await opened.deposit(USDC, 100);
  const result = await opened.lp.openLeveraged({ marginAccount: opened.margin, pool, debtMint: USDC.mint, equity: units(USDC, 100), leverage, slippageBps: SLIPPAGE_BPS });
  return { ...opened, result };
}

for (const { name, mint, lp: { pool: address, tokens: names } } of LISTED) {
  test(`margin, ${name}: adds and takes out through margin_execute, and the LP token counts in its health`, async () => {
    await freshPrices();
    await syncPoolsOnFork(conn);
    const pool = new PublicKey(address);
    const tokens = names.map((token) => tokenByMint(new PublicKey(cfg.assets[token].mint)));
    const { wallet, margin, deposit, lp, health } = await openMargin(direct());
    for (const token of tokens) await deposit(token, inUsd(token, 20));
    const held = () => Promise.all(tokens.map((token) => balance(margin, token)));
    const target = { marginAccount: margin, pool, slippageBps: SLIPPAGE_BPS };

    const [start, worth] = [await held(), (await health()).collateralUsd];
    const half = start.map((amount) => new BN((amount / 2n).toString())) as Pair<BN>;
    const { transactions } = await lp.add({ ...target, amountA: half[0], amountB: half[1] });
    await printTransaction(`${name}: add liquidity`, transactions[0].signature, margin);
    const [added, after] = [await held(), await health()];
    added.forEach((amount, i) => assert.ok(amount < start[i] && start[i] - amount <= BigInt(half[i].toString())));
    const liquidity = after.positions.find((position) => position.mint.equals(mint))!;
    console.log(`  the LP tokens count $${(Number(liquidity.value) / 1e9).toFixed(4)}; the margin $${worth.toFixed(4)} before, $${after.collateralUsd.toFixed(4)} after`);
    assert.ok(liquidity.isCollateral && liquidity.amount === (await tokenBalance(conn, ata(margin, mint))));
    assert.ok(Math.abs(after.collateralUsd / worth - 1) < 0.005);

    // The pool's own minimum holds inside a margin too.
    const out = await raydium.quoteRemove({ pool, owner: margin, bps: 5_000, slippageBps: SLIPPAGE_BPS });
    const more = { ...out, minAmounts: out.amounts.map((amount) => amount.muln(102).divn(100)) as Pair<BN> };
    const { setup, call } = raydium.buildRemove(more, margin, wallet.publicKey);
    const ix = await executeIx({ program: programAs(conn, wallet), owner: wallet.publicKey, margin }, call, { priced: [...out.mints, mint] });
    await refused(sendV0(conn, wallet, [...setup, ix]), AMM_V4_SLIPPAGE);

    await lp.remove({ ...target, bps: 5_000 });
    (await held()).forEach((amount, i) => assert.ok(amount - added[i] >= BigInt(out.minAmounts[i].toString())));
    await lp.remove({ ...target, bps: 10_000 });
    const kept = (await held()).map((amount, i) => Number(amount) / Number(start[i]));
    console.log(`  back with ${kept.map((share, i) => `${(share * 100).toFixed(3)}% of the ${tokens[i].symbol}`).join(" and ")}`);
    const value = kept.reduce((sum, share) => sum + share / 2, 0);
    assert.ok(value > 0.997 && value < 1.003, `${value}`);
    assert.equal(await tokenBalance(conn, ata(margin, mint)), 0n);
  });
}

for (const { name } of LISTED) {
  test(`leverage, ${name}: 100 USDC opens 2.95x in one call and closes back to USDC; 3.1x is refused`, async () => {
    await freshPrices();
    await syncPoolsOnFork(conn);
    const { margin, lp, health, run, result } = await leveraged(poolOf(name));
    const { preview, transactions } = result;
    const opened = await health();
    for (const { steps, signature } of transactions) await printTransaction(steps.join(", "), signature, margin);
    const { mint } = LISTED.find((asset) => asset.name === name)!;
    const lpUsd = Number(opened.positions.find((position) => position.mint.equals(mint))!.value) / 1e9;
    console.log(`  health factor ${opened.hf.toFixed(4)} (preview ${preview.healthFactor.toFixed(4)}), ${opened.leverage.toFixed(3)}x; liquidity $${lpUsd.toFixed(2)} (preview $${preview.lpUsd.toFixed(2)})`);
    console.log(`  liquidated if ${tokenByMint(preview.liquidation!.mint).symbol} moves ${preview.liquidation!.changePct.toFixed(1)}%. ${preview.impermanentLoss.note}`);
    assert.ok(opened.hf >= 1.45 && Math.abs(opened.hf - preview.healthFactor) < 0.01, `${opened.hf}`);
    assert.ok(Math.abs(lpUsd / preview.lpUsd - 1) < 0.02 && lpUsd > 275);
    // 195 USDC, at whatever USDC trades for.
    assert.ok(Math.abs(inUsd(USDC, opened.debtUsd) - 195) < 0.5, `${opened.debtUsd}`);

    const closed = await lp.closeLeveraged({ marginAccount: margin, pool: poolOf(name), debtMint: USDC.mint, slippageBps: SLIPPAGE_BPS });
    const left = Number(await balance(margin, USDC)) / 1e6;
    console.log(`  closed in ${closed.transactions.length} transaction(s): ${closed.transactions.flatMap(({ steps }) => steps).join(", ")}; $${left.toFixed(2)} of USDC and $${(closed.health.collateralUsd - left).toFixed(2)} of other tokens left`);
    assert.equal(closed.debtLeft, 0n);
    assert.ok(closed.health.collateralUsd > 96 && left > 90, `${closed.health.collateralUsd}`);
    assert.ok(!closed.health.positions.some((position) => position.mint.equals(mint)));

    await run("withdraw-collateral", { asset: "usdc", amount: String(Math.floor(left)) });
    await refused(leveraged(poolOf(name), 3.1), /LeverageTooHigh/);
  });
}

test("the value of an LP token does not follow a large swap in its pool", async () => {
  await freshPrices(true);
  const { name, mint } = LISTED.find((asset) => asset.name === "sol-usdc-lp")!;
  const pool = poolOf(name);
  const { margin, deposit, lp } = await openMargin(direct());
  await deposit(USDC, inUsd(USDC, 50));
  await deposit(WSOL, inUsd(WSOL, 50));
  await lp.add({ marginAccount: margin, pool, amountA: units(WSOL, inUsd(WSOL, 40)), slippageBps: SLIPPAGE_BPS });
  const read = async () => {
    const { mints, vaults } = readPool(await conn.getAccountInfo(pool))!;
    const sol = await tokenBalance(conn, vaults[mints.findIndex((own) => own.equals(WSOL.mint))]);
    return { value: Number((await fetchPositions(program, margin)).find((position) => position.mint.equals(mint))!.value), sol: Number(sol) };
  };
  const before = await read();
  const whale = await newWallet();
  await fund(whale.publicKey, WSOL, before.sol / 2 / 1e9);
  const quote = (await adapters.raydium.quote({ inputMint: WSOL.mint, outputMint: USDC.mint, amountIn: new BN(Math.round(before.sol / 2).toString()), owner: whale.publicKey }))!;
  await sendV0(conn, whale, (await adapters.raydium.buildSwapIxs(quote, whale.publicKey)).ixs);
  const after = await read();
  const [value, spot] = [after.value / before.value - 1, after.sol / before.sol - 1];
  console.log(`  the pool's SOL, which a spot value would follow: ${(spot * 100).toFixed(1)}%; the oracle's value: ${(value * 100).toFixed(3)}%`);
  // The swap's own fee stays with the pool's owners, and raises what their share is worth.
  assert.ok(spot > 0.45 && value >= 0 && value < 0.002, `${value}`);
  await syncPoolsOnFork(conn);
});

test("the LP token flows refuse a pool without one", async () => {
  const { margin, lp } = await openMargin(direct());
  const pools = loadPools().filter(({ poolType }) => poolType === "clmm");
  assert.ok(pools.length > 0);
  for (const entry of pools) {
    await assert.rejects(() => lp.add({ marginAccount: margin, pool: new PublicKey(entry.pool), amountA: new BN(1), slippageBps: SLIPPAGE_BPS }), /not a pool with an LP token/);
  }
});

test("a price crash: taking liquidity out and repaying works under 1.45, and a liquidator takes the LP tokens and redeems them", async () => {
  const pool = poolOf("sol-usdc-lp");
  const { mint } = LISTED.find(({ name }) => name === "sol-usdc-lp")!;
  try {
    await freshPrices(true);
    const { margin, deposit, run, client, lp, health } = await leveraged(pool);
    const target = { marginAccount: margin, pool, slippageBps: SLIPPAGE_BPS };
    const opened = await health();
    await deposit(WSOL, 0.02);
    /** Moves SOL so that the health factor lands on `hf`: liquidity is worth the square root of one token's price. */
    let factor = 1;
    const crashTo = async (hf: number) => {
      for (let i = 0; i < 5; i++) {
        const now = (await health()).hf;
        if (Math.abs(now - hf) < 0.004) return;
        factor *= (hf / now) ** 2;
        await moveSol(factor);
      }
      const now = (await health()).hf;
      assert.ok(Math.abs(now - hf) < 0.01, `${now}, not ${hf}`);
    };
    await crashTo(1.2);
    const low = await health();
    await lp.remove({ ...target, bps: 2_000 });
    const removed = await health();
    console.log(`  opened at ${opened.hf.toFixed(4)}; SOL ${((factor - 1) * 100).toFixed(1)}%: ${low.hf.toFixed(4)}, after taking a fifth out ${removed.hf.toFixed(4)}`);
    assert.ok(Math.abs(removed.hf - low.hf) < 0.01);
    // A swap costs its fee, so under the borrow line it is refused. Not always one out of SOL: while SOL trades above its
    // average it counts for less than it sells for. Money brought in can always repay.
    await refused(client.swap({ marginAccount: margin, inputMint: USDC.mint, outputMint: WSOL.mint, amountIn: units(USDC, 5), slippageBps: 1_000 }), /HealthTooLow/);
    await deposit(USDC, 10);
    await run("repay-from-margin", { asset: "usdc", amount: "10" });
    assert.ok((await health()).hf > removed.hf);
    const liquidator = { conn, wallet: admin, program };
    await refused(closeOut(liquidator, margin), /PositionHealthy/);

    await crashTo(1.08);
    assert.ok((await health()).liquidatable);
    await refused(lp.remove({ ...target, bps: 2_000 }), /HealthTooLow/);
    const lpTokens = await tokenBalance(conn, ata(margin, mint));
    const { signature, seized } = await closeOut(liquidator, margin);
    await printTransaction("the close-out", signature, margin);
    assert.ok(seized.some((asset) => asset.mint.equals(mint)));
    assert.equal(await tokenBalance(conn, ata(admin.publicKey, mint)), lpTokens);
    const after = await health();
    assert.deepEqual([after.debtUsd, after.positions.length], [0, 0]);

    const out = await raydium.quoteRemove({ pool, owner: admin.publicKey, bps: 10_000, slippageBps: SLIPPAGE_BPS });
    const before = await balance(admin.publicKey, WSOL);
    await send(admin, raydium.buildRemove(out, admin.publicKey));
    console.log(`  SOL ${((factor - 1) * 100).toFixed(1)}%: closed out, and the liquidator's ${lpTokens} LP tokens paid ${out.amounts.join(" + ")}`);
    assert.ok((await balance(admin.publicKey, WSOL)) > before);
  } finally {
    await restorePrices();
  }
});

test("a stale price stops a margin's calls while it owes something, and not a repayment", async () => {
  await freshPrices(true);
  const { margin, lp, run, deposit } = await leveraged(poolOf("sol-usdc-lp"), 2);
  const publishedAt = Number((await conn.getAccountInfo(pythAccountOf(WSOL)!))!.data.readBigInt64LE(PUBLISH_TIME_OFFSET));
  while ((await chainTime(conn)) <= publishedAt + cfg.assets.wsol.oracle.maxAgeSecs!) await new Promise((resolve) => setTimeout(resolve, 2_000));
  const target = { marginAccount: margin, pool: poolOf("sol-usdc-lp"), slippageBps: SLIPPAGE_BPS };
  await refused(lp.remove({ ...target, bps: 5_000 }), /PriceStale/);
  await refused(lp.add({ ...target, amountA: units(WSOL, 0.001) }), /PriceStale/);
  // The owner can still bring money in and pay with it.
  const before = await balance(margin, USDC);
  await deposit(USDC, 5);
  await run("repay-from-margin", { asset: "usdc", amount: "5" });
  assert.equal(await balance(margin, USDC), before);
  // Once the price is back, the liquidity comes out.
  await freshPrices(true);
  await lp.remove({ ...target, bps: 5_000 });
});
