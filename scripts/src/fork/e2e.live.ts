/**
 * `npm run test:e2e`: twelve whole stories on a local mainnet fork (see `harness.ts`), from the price feeds to a closed
 * position: is every price right, what can a long-tail token borrow, and what can be done with the loan. Each opens a
 * margin of its own, and between them they use all five long-tail tokens as collateral, and Raydium and Jupiter.
 */
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { BN } from "@coral-xyz/anchor";
import { PublicKey } from "@solana/web3.js";
import { BOME, JUP, POPCAT, RAY, runStartupChecks, Token, tokenByMint, TOKENS, USDC, WIF, WSOL } from "../config/solana";
import { LENDING } from "../devnet/lending";
import { agentAs, chainTime, EXPONENT_OFFSET, PRICE_OFFSET, programAs } from "../lib/chain";
import { ata, tokenBalance } from "../lib/cli";
import { lpAssetsOf } from "../lib/config";
import { feedState, fetchPriceFeed } from "../lib/feeds";
import { priceFeedPda } from "../lib/pda";
import { RaydiumLp } from "../lp/raydium";
import { MarginClient } from "../margin/client";
import { Balances, fetchBalances, priceBalances } from "../margin/health";
import { closeOut } from "../margin/liquidate";
import { JupiterAdapter } from "../swap/jupiter";
import { adapters, admin, assetOf, balance, cfg, coingecko, conn, ctxOf, freshPrices, fund, movePrice, movePrices, moveSol, newWallet, openMargin, printTransaction, pythAccountOf, quietly, refused, restorePrices, SLIPPAGE_BPS, units } from "./harness";
import { syncPoolsOnFork } from "./pools";
import { forkClientOptions, forkRouter } from "./swaps";

type Margin = Awaited<ReturnType<typeof openMargin>>;
type Venue = keyof typeof adapters;

const LONG_TAIL = [BOME, WIF, JUP, POPCAT, RAY];
const LP_TOKENS = lpAssetsOf(cfg);
const oracle = agentAs(conn, admin, "vanna_oracle");
const raydium = new RaydiumLp(conn);
/** Every registered asset and the accounts its price is read from. */
let registry: Pick<Balances, "authority" | "book">;

before(async () => {
  await runStartupChecks(conn);
  await fund(admin.publicKey, USDC, 100_000);
  await fund(admin.publicKey, WSOL, 1_000);
  await quietly(() => LENDING["supply-liquidity"](ctxOf(admin, { asset: "usdc", amount: "20000" })));
  await quietly(() => LENDING["supply-liquidity"](ctxOf(admin, { asset: "wsol", amount: "500" })));
  await syncPoolsOnFork(conn);
  await freshPrices(true);
  const { program, margin } = await openMargin();
  registry = await fetchBalances(program, margin);
  console.log(`prices come from the ${coingecko.source}`);
});

/** What the oracle program itself says `amount` base units are worth in dollars: what a margin holding them is counted. */
async function oracleUsd(mint: PublicKey, amount: bigint): Promise<number> {
  const { authority, book } = registry;
  const [position] = await priceBalances(programAs(conn, admin), { authority, balances: [{ asset: book.byMint(mint), amount, isDebt: false }], oracles: book.priceAccounts(mint)! });
  return Number(position.value) / 1e9;
}
/** The price of one token, from a thousand of them: a billionth of a dollar is coarse for the cheapest. */
const priceOf = async ({ mint, decimals }: Token) => (await oracleUsd(mint, 1_000n * 10n ** BigInt(decimals))) / 1_000;
/** How many tokens `usd` dollars buy at the oracle's price. */
const worth = async (token: Token, usd: number) => Number((usd / (await priceOf(token))).toFixed(Math.min(token.decimals, 6)));
const decimal = ({ decimals }: Token, raw: bigint) => `${raw / 10n ** BigInt(decimals)}.${(raw % 10n ** BigInt(decimals)).toString().padStart(decimals, "0")}`;
const apart = (a: number, b: number) => Math.abs(a / b - 1);
const percent = (share: number) => `${(share * 100).toFixed(2)}%`;
const state = async (token: Token) => feedState((await fetchPriceFeed(oracle, token.mint))!, await chainTime(conn));

async function depositUsd(opened: Margin, token: Token, usd: number): Promise<number> {
  const amount = await worth(token, usd);
  await opened.deposit(token, amount);
  return amount;
}

/** Borrows `usd` dollars of a token into the margin. */
async function borrowUsd({ run }: Margin, token: Token, usd: number): Promise<void> {
  await run("borrow", { asset: assetOf(token), amount: String(await worth(token, usd)) });
}

/** Swaps inside a margin through one venue, and holds the swap to its minimum and the margin to the borrow line. */
async function swapOn(venue: Venue, { wallet, program, margin, health }: Margin, input: Token, output: Token, amountIn: BN): Promise<string> {
  const client = new MarginClient(forkClientOptions(conn, wallet, program, forkRouter(conn, { adapters: [adapters[venue]], log: () => {} })));
  const before = await balance(margin, output);
  const { best, signature } = await client.swap({ marginAccount: margin, inputMint: input.mint, outputMint: output.mint, amountIn, slippageBps: SLIPPAGE_BPS });
  const received = (await balance(margin, output)) - before;
  const { hf } = await health();
  console.log(`  ${venue}: ${decimal(input, BigInt(amountIn.toString()))} ${input.symbol} for ${decimal(output, received)} ${output.symbol}, at least ${decimal(output, BigInt(best.minOut.toString()))}; health factor ${hf.toFixed(3)}`);
  assert.ok(received >= BigInt(best.minOut.toString()) && hf >= 1.45);
  return signature;
}
const allOf = async (margin: PublicKey, token: Token) => new BN((await balance(margin, token)).toString());

/** Repays a whole debt. What the margin is short of, after fees and rounding, is bought with `from` first. */
async function repayAll(opened: Margin, debt: Token, from: Token, venue: Venue): Promise<void> {
  const owed = (await opened.health()).positions.find(({ isDebt, mint }) => isDebt && mint.equals(debt.mint))!.amount;
  // With room for the interest until the repayment lands.
  const short = (owed * 1_001n) / 1_000n - (await balance(opened.margin, debt));
  if (short > 0n) {
    const usd = (Number(short) / 10 ** debt.decimals) * (await priceOf(debt)) * 1.02;
    await swapOn(venue, opened, from, debt, units(from, await worth(from, Math.max(usd, 0.5))));
  }
  await opened.run("repay-from-margin", { asset: assetOf(debt), "repay-all": "true" });
  assert.ok(!(await opened.health()).positions.some(({ isDebt, mint }) => isDebt && mint.equals(debt.mint)), `${debt.symbol} is still owed`);
}

/** Takes everything out to the wallet, and says what it is worth. */
async function withdrawAll({ wallet, margin, run, health }: Margin): Promise<number> {
  let usd = 0;
  for (const { mint, amount } of (await health()).positions) {
    const token = tokenByMint(mint);
    const before = await balance(wallet.publicKey, token);
    await run("withdraw-collateral", { asset: assetOf(token), amount: decimal(token, amount) });
    assert.equal((await balance(wallet.publicKey, token)) - before, amount);
    usd += await oracleUsd(mint, amount);
  }
  assert.equal((await health()).positions.length, 0);
  return usd;
}

// Prices

test("1. prices: every token's on-chain price is CoinGecko's, Pyth's and what Jupiter trades it for", async () => {
  await freshPrices(true);
  const jupiter = new JupiterAdapter();
  const listed = await coingecko.tokenPrices(TOKENS.map(({ mint }) => mint));
  const usdc = await priceOf(USDC);
  for (const token of TOKENS) {
    const onChain = await priceOf(token);
    const checks: [string, number, number][] = [["CoinGecko", Number(listed.get(token.mint.toBase58())), 0.01]];
    const pyth = pythAccountOf(token);
    if (pyth) {
      const { data } = (await conn.getAccountInfo(pyth))!;
      checks.push(["Pyth", Number(data.readBigInt64LE(PRICE_OFFSET)) * 10 ** data.readInt32LE(EXPONENT_OFFSET), 0.03]);
    }
    if (token !== USDC) {
      // $100 there and back on mainnet: halfway between the two rates, the fees cancel out.
      const pair = { slippageBps: SLIPPAGE_BPS, owner: admin.publicKey };
      const { outAmount: bought } = await jupiter.quote({ ...pair, inputMint: USDC.mint, outputMint: token.mint, amountIn: units(USDC, 100) });
      const { outAmount: back } = await jupiter.quote({ ...pair, inputMint: token.mint, outputMint: USDC.mint, amountIn: bought });
      checks.push(["Jupiter", (usdc * Math.sqrt(100 * (Number(back) / 1e6))) / (Number(bought) / 10 ** token.decimals), 0.03]);
    }
    console.log(`  ${token.symbol.padEnd(6)} $${onChain.toPrecision(6).padEnd(12)} ${checks.map(([source, price]) => `${source} $${price.toPrecision(6)} (${percent(price / onChain - 1)})`).join("  ")}`);
    assert.equal(await state(token), "live");
    for (const [source, price, limit] of checks) assert.ok(apart(price, onChain) < limit, `${token.symbol}: ${onChain} on chain, ${price} at ${source}`);
  }
});

test("2. prices: every LP token is worth the two tokens its pool pays for it", async () => {
  await freshPrices(true);
  const { publicKey: owner } = await newWallet();
  for (const { name, mint, lp } of LP_TOKENS) {
    const { decimals } = cfg.assets[name];
    await fund(owner, { symbol: name, mint, decimals }, 1);
    const { mints, amounts } = await raydium.quoteRemove({ pool: new PublicKey(lp.pool), owner, bps: 10_000, slippageBps: SLIPPAGE_BPS });
    const paid = (await Promise.all(mints.map((own, side) => oracleUsd(own, BigInt(amounts[side].toString()))))).reduce((sum, usd) => sum + usd);
    const counted = await oracleUsd(mint, 10n ** BigInt(decimals));
    console.log(`  ${name.padEnd(13)} the oracle says $${counted.toFixed(6)}, the pool pays $${paid.toFixed(6)} (${percent(counted / paid - 1)})`);
    // Never more than it pays, and a little less while the pool's price is not exactly the market's.
    assert.ok(counted <= paid * 1.0001 && counted >= paid * 0.99);
  }
});

test("3. prices: one wrong price, or two that agree with each other, back no loan", async () => {
  try {
    await freshPrices(true);
    const opened = await openMargin();
    await depositUsd(opened, BOME, 100);
    const stranger = await newWallet();
    const post = agentAs(conn, stranger, "vanna_oracle")
      .methods.updatePrice(BOME.mint, new BN(1_000_000_000), new BN(await chainTime(conn)))
      .accounts({ authority: stranger.publicKey, priceFeed: priceFeedPda(BOME.mint) });
    await refused(post.rpc(), /UnauthorizedKeeper/);

    await movePrices([[BOME, { coingecko: 2 }]]);
    assert.equal(await state(BOME), "paused (poolDeviation)");
    await refused(borrowUsd(opened, USDC, 10), /PricePaused/);
    // BOME's pool is quoted in SOL, so a keeper with a stolen key would post both at double.
    await movePrices([[WSOL, { coingecko: 2 }]]);
    assert.deepEqual([await state(WSOL), await state(BOME)], ["paused (referenceDeviation)", "paused (poolDeviation)"]);
    await refused(borrowUsd(opened, USDC, 10), /PricePaused/);

    await restorePrices();
    assert.deepEqual([await state(WSOL), await state(BOME)], ["live", "live"]);
    await borrowUsd(opened, USDC, 10);
  } finally {
    await restorePrices();
  }
});

// A long-tail token as collateral for a SOL loan

test("4. collateral: each long-tail token borrows SOL up to 3x, and the loan leaves only down to a health factor of 1.45", async () => {
  for (const token of LONG_TAIL) {
    await freshPrices();
    const opened = await openMargin();
    const { wallet, health, run } = opened;
    await depositUsd(opened, token, 100);
    await borrowUsd(opened, WSOL, 199);
    const { hf, leverage } = await health();
    console.log(`  $100 of ${token.symbol} borrows $199 of SOL: ${leverage.toFixed(2)}x, health factor ${hf.toFixed(3)}`);
    assert.ok(apart(leverage, 2.99) < 0.005 && apart(hf, 299 / 199) < 0.005);
    await refused(borrowUsd(opened, WSOL, 3), /LeverageTooHigh/);
    const withdraw = async (usd: number) => run("withdraw-collateral", { asset: "wsol", amount: String(await worth(WSOL, usd)) });
    await refused(withdraw(15), /HealthTooLow|LeverageTooHigh/);
    const before = await balance(wallet.publicKey, WSOL);
    await run("repay-from-margin", { asset: "wsol", amount: String(await worth(WSOL, 99)) });
    await withdraw(50);
    assert.ok((await balance(wallet.publicKey, WSOL)) > before && (await health()).hf >= 1.45);
    await refused(withdraw(20), /HealthTooLow|LeverageTooHigh/);
  }
});

const STORIES: { token: Token; pair: Token; venue: Venue; pool: string }[] = [
  { token: BOME, pair: WSOL, venue: "raydium", pool: "bome-sol-lp" },
  { token: POPCAT, pair: WSOL, venue: "jupiter", pool: "popcat-sol-lp" },
  { token: RAY, pair: USDC, venue: "raydium", pool: "ray-usdc-lp" },
];
for (const [i, { token, pair, venue, pool: name }] of STORIES.entries()) {
  const swaps = pair === WSOL ? `a ${venue} swap pays what the loan is short of` : `${venue} swaps the SOL there and back`;
  test(`${5 + i}. liquidity: $100 of ${token.symbol} borrows SOL, provides liquidity in Raydium's ${token.symbol}/${pair.symbol} pool, and comes back; ${swaps}`, async () => {
    await freshPrices(true);
    await syncPoolsOnFork(conn);
    const opened = await openMargin();
    const { margin, lp, health } = opened;
    const { mint: lpMint, lp: spec } = LP_TOKENS.find((asset) => asset.name === name)!;
    const pool = new PublicKey(spec.pool);
    await depositUsd(opened, token, 100);
    await borrowUsd(opened, WSOL, 60);
    if (pair !== WSOL) await swapOn(venue, opened, WSOL, pair, await allOf(margin, WSOL));

    const before = await health();
    const sides = new Map([[pair.mint.toBase58(), await allOf(margin, pair)], [token.mint.toBase58(), units(token, await worth(token, 65))]]);
    const [amountA, amountB] = spec.tokens.map((own) => sides.get(cfg.assets[own].mint)!);
    const { transactions } = await lp.add({ marginAccount: margin, pool, amountA, amountB, slippageBps: SLIPPAGE_BPS });
    await printTransaction(`${token.symbol} and borrowed ${pair.symbol} into the pool`, transactions[0].signature, margin);
    const inPool = await health();
    const liquidity = inPool.positions.find(({ mint }) => mint.equals(lpMint))!;
    console.log(`  $${(Number(liquidity.value) / 1e9).toFixed(2)} of liquidity on $${inPool.debtUsd.toFixed(2)} of debt: health factor ${inPool.hf.toFixed(3)}`);
    assert.ok(liquidity.isCollateral && Number(liquidity.value) / 1e9 > 110 && inPool.hf >= 1.45);
    assert.ok(apart(inPool.collateralUsd, before.collateralUsd) < 0.01);

    await freshPrices();
    await lp.remove({ marginAccount: margin, pool, bps: 5_000, slippageBps: SLIPPAGE_BPS });
    await lp.remove({ marginAccount: margin, pool, bps: 10_000, slippageBps: SLIPPAGE_BPS });
    assert.equal(await tokenBalance(conn, ata(margin, lpMint)), 0n);
    if (pair !== WSOL) await swapOn(venue, opened, pair, WSOL, await allOf(margin, pair));
    await repayAll(opened, WSOL, token, venue);
    const back = await withdrawAll(opened);
    console.log(`  the loan is repaid, and $${back.toFixed(2)} of the $100 is back in the wallet`);
    assert.ok(back > 98.5 && back < 101, `${back}`);
  });
}

// A long-tail token as margin for a leveraged trade

test("8. leveraged long on Raydium: WIF borrows USDC to buy more WIF, and a 10% rise earns over 20%", async () => {
  try {
    await freshPrices(true);
    await syncPoolsOnFork(conn);
    const opened = await openMargin();
    const { margin, health } = opened;
    await depositUsd(opened, WIF, 100);
    await borrowUsd(opened, USDC, 150);
    await printTransaction("the long opens", await swapOn("raydium", opened, USDC, WIF, await allOf(margin, USDC)), margin);
    const open = await health();
    assert.ok(open.leverage > 2.4 && open.leverage < 2.7, `${open.leverage}`);

    await movePrice(WIF, 1.1);
    const up = await health();
    await repayAll(opened, USDC, WIF, "raydium");
    const { collateralUsd: equity } = await health();
    console.log(`  ${open.leverage.toFixed(2)}x: health factor ${open.hf.toFixed(3)}, ${up.hf.toFixed(3)} after the rise; $100 became $${equity.toFixed(2)}, and would be $110 without the loan`);
    assert.ok(equity > 120 && equity < 126, `${equity}`);
  } finally {
    await restorePrices();
  }
});

test("9. leveraged long on Jupiter: JUP borrows SOL to buy more JUP, and closes for little more than the fees", async () => {
  await freshPrices(true);
  const opened = await openMargin();
  const { margin, health } = opened;
  await depositUsd(opened, JUP, 100);
  await borrowUsd(opened, WSOL, 150);
  await printTransaction("the long opens", await swapOn("jupiter", opened, WSOL, JUP, await allOf(margin, WSOL)), margin);
  const open = await health();
  assert.ok(open.leverage > 2.4 && open.leverage < 2.8, `${open.leverage}`);
  await freshPrices();
  await repayAll(opened, WSOL, JUP, "jupiter");
  const back = await withdrawAll(opened);
  console.log(`  ${open.leverage.toFixed(2)}x, health factor ${open.hf.toFixed(3)}; $${back.toFixed(2)} of the $100 is back after $300 of trading`);
  assert.ok(back > 95 && back < 102, `${back}`);
});

test("10. short: POPCAT borrows SOL and sells it on Raydium, and a 10% fall of SOL is the profit", async () => {
  try {
    await freshPrices(true);
    await syncPoolsOnFork(conn);
    const opened = await openMargin();
    const { margin, health } = opened;
    await depositUsd(opened, POPCAT, 100);
    await borrowUsd(opened, WSOL, 100);
    await swapOn("raydium", opened, WSOL, USDC, await allOf(margin, WSOL));
    const open = await health();

    await moveSol(0.9);
    for (const token of TOKENS) assert.equal(await state(token), "live", token.symbol);
    const down = await health();
    await repayAll(opened, WSOL, USDC, "raydium");
    const profit = (await oracleUsd(USDC.mint, await balance(margin, USDC))) + (await oracleUsd(WSOL.mint, (await balance(margin, WSOL)) || 1n));
    console.log(`  health factor ${open.hf.toFixed(3)}, ${down.hf.toFixed(3)} after the fall; the short is closed with $${profit.toFixed(2)} left over, and the POPCAT untouched`);
    assert.ok(down.hf > open.hf && profit > 8.5 && profit < 10.5, `${profit}`);
  } finally {
    await restorePrices();
  }
});

test("11. short squeezed: SOL rises, new risk stops at 1.45, and under 1.1 anyone may liquidate", async () => {
  try {
    await freshPrices(true);
    const opened = await openMargin();
    const { margin, health } = opened;
    await depositUsd(opened, WIF, 100);
    await borrowUsd(opened, WSOL, 150);
    await swapOn("jupiter", opened, WSOL, USDC, await allOf(margin, WSOL));
    const liquidator = { conn, wallet: admin, program: programAs(conn, admin) };

    await moveSol(1.25);
    const low = await health();
    assert.ok(low.hf < 1.45 && low.hf > 1.1 && !low.liquidatable, `${low.hf}`);
    await refused(borrowUsd(opened, WSOL, 1), /HealthTooLow|LeverageTooHigh/);
    await refused(closeOut(liquidator, margin), /PositionHealthy/);

    await moveSol(1.55);
    const under = await health();
    console.log(`  health factor ${low.hf.toFixed(3)} with SOL up 25%, ${under.hf.toFixed(3)} with it up 55%`);
    assert.ok(under.hf <= 1.1 && under.hf > 1 && under.liquidatable, `${under.hf}`);
    await fund(admin.publicKey, WSOL, 50);
    for (const token of [WIF, USDC]) await fund(admin.publicKey, token, 0);
    const { signature } = await closeOut(liquidator, margin);
    await printTransaction("the close-out", signature, margin);
    const paid = await oracleUsd(WSOL.mint, 50n * 10n ** 9n - (await balance(admin.publicKey, WSOL)));
    const seized = (await oracleUsd(WIF.mint, await balance(admin.publicKey, WIF))) + (await oracleUsd(USDC.mint, await balance(admin.publicKey, USDC)));
    console.log(`  the liquidator paid $${paid.toFixed(2)} of SOL and took $${seized.toFixed(2)} of WIF and USDC`);
    assert.ok(apart(paid, under.debtUsd) < 0.001 && seized > paid);
    assert.equal((await health()).positions.length, 0);
  } finally {
    await restorePrices();
  }
});

test("12. everything at once: two loans, liquidity and a trade in one margin, through both venues, until it is empty and closed", async () => {
  await freshPrices(true);
  await syncPoolsOnFork(conn);
  const opened = await openMargin();
  const { program, margin, lp, health, run, deposit } = opened;
  const { mint: lpMint, lp: spec } = LP_TOKENS.find(({ name }) => name === "wif-sol-lp")!;
  const pool = new PublicKey(spec.pool);
  await depositUsd(opened, WIF, 200);
  await borrowUsd(opened, WSOL, 60);
  await borrowUsd(opened, USDC, 60);
  const sides = new Map([[WSOL.mint.toBase58(), units(WSOL, await worth(WSOL, 55))], [WIF.mint.toBase58(), units(WIF, await worth(WIF, 60))]]);
  const [amountA, amountB] = spec.tokens.map((own) => sides.get(cfg.assets[own].mint)!);
  await lp.add({ marginAccount: margin, pool, amountA, amountB, slippageBps: SLIPPAGE_BPS });
  await freshPrices();
  await swapOn("jupiter", opened, USDC, POPCAT, units(USDC, 50));

  const open = await health();
  const held = open.positions.filter(({ isDebt }) => !isDebt);
  console.log(`  ${held.length} tokens worth $${open.collateralUsd.toFixed(2)} and ${open.positions.length - held.length} loans of $${open.debtUsd.toFixed(2)}: ${open.leverage.toFixed(2)}x, health factor ${open.hf.toFixed(3)}`);
  assert.deepEqual([held.length, open.positions.length], [5, 7]);
  assert.ok(held.some(({ mint }) => mint.equals(lpMint)));
  await refused(deposit(JUP, 1), /TooManyTokensHeld/);

  await freshPrices();
  await swapOn("raydium", opened, POPCAT, USDC, await allOf(margin, POPCAT));
  await repayAll(opened, USDC, WIF, "jupiter");
  await freshPrices();
  await lp.remove({ marginAccount: margin, pool, bps: 10_000, slippageBps: SLIPPAGE_BPS });
  await repayAll(opened, WSOL, WIF, "raydium");
  const back = await withdrawAll(opened);
  console.log(`  everything is unwound, and $${back.toFixed(2)} of the $200 is back in the wallet`);
  assert.ok(back > 196 && back < 203, `${back}`);

  for (const asset of ["wif", "wsol", "usdc", "popcat", "wif-sol-lp"]) await run("reclaim-rent", { asset });
  await run("close-margin");
  assert.equal(await program.provider.connection.getAccountInfo(margin), null);
});
