import assert from "node:assert/strict";
import { test } from "node:test";
import { BN } from "@coral-xyz/anchor";
import { PublicKey } from "@solana/web3.js";
import { JUP, USDC } from "../config/solana";
import { Limits, Position } from "./health";
import { depositWorth, impermanentLoss, liquidationChange, previewOf, UnitPrices } from "./preview";

const WAD = 10n ** 18n;
const LIMITS: Limits = { liquidationWad: (WAD * 110n) / 100n, borrowWad: (WAD * 145n) / 100n, maxLeverageBps: 30_000 };
/** A base unit of each token is worth a dollar, so amounts are dollars. */
const PRICES: UnitPrices = [1, 1];

const near = (actual: number, expected: number, within = 1e-6) => assert.ok(Math.abs(actual - expected) <= within, `${actual}, not ${expected}`);
const usd = (value: number) => BigInt(Math.round(value * 1e9));
const position = (value: number, isDebt: boolean, mint: PublicKey = USDC.mint): Position => ({
  mint,
  decimals: 6,
  amount: 1n,
  isDebt,
  value: usd(value),
  borrowValue: usd(value),
  weightBps: 10_000,
  isCollateral: true,
  checks: 0b1_1111,
});
/** Equal worth of each token, as a constant-product pool takes it. */
const EVEN: [BN, BN] = [new BN(150), new BN(150)];

test("an LP deposit is worth its two sides at the pool's price, and the square root of one token's move after that", () => {
  near(depositWorth(EVEN, PRICES), 300);
  near(depositWorth(EVEN, [4, 1]), 600);
  near(depositWorth(EVEN, [0.25, 1]), 150);
});

test("impermanent loss is 5.72% when one token of an LP token halves or doubles", () => {
  const expected = (2 * Math.SQRT2) / 3 - 1;
  for (const volatile of [0, 1] as const) {
    near(impermanentLoss(EVEN, PRICES, volatile, 0.5), expected);
    near(impermanentLoss(EVEN, PRICES, volatile, 2), expected);
  }
  near(impermanentLoss(EVEN, PRICES, 0, 1), 0);
});

test("3x into an LP token is liquidated once the volatile token falls 46.2%, as its value follows the square root", () => {
  const change = liquidationChange([position(300, false), position(200, true)], LIMITS, ({ isDebt }, by) => (isDebt ? 1 : Math.sqrt(by)));
  near(change!, (1.1 / 1.5) ** 2);
});

test("a debt in the volatile token is liquidated by a rise instead", () => {
  const change = liquidationChange([position(300, false), position(200, true)], LIMITS, ({ isDebt }, by) => (isDebt ? by : Math.sqrt(by)));
  near(change!, (1.5 / 1.1) ** 2);
});

test("without a debt no price liquidates a margin, and one that is already under the line needs no change", () => {
  assert.equal(liquidationChange([position(300, false)], LIMITS, (_, by) => Math.sqrt(by)), null);
  assert.equal(liquidationChange([position(220, false), position(200, true)], LIMITS, () => 1), 1);
});

test("a preview shows the equity, the loan, the health it leaves and the price that ends it", () => {
  const liquidity = position(296, false, PublicKey.unique());
  const preview = previewOf({
    equityUsd: 100,
    borrowedUsd: 200,
    after: [liquidity, position(2, false, JUP.mint), position(2, false), position(200, true)],
    liquidity,
    limits: LIMITS,
    quote: { mints: [JUP.mint, USDC.mint], amounts: [new BN(148), new BN(148)] },
    prices: PRICES,
    volatile: 0,
    symbols: ["JUP", "USDC"],
    volatilePriceUsd: 0.5,
  });
  assert.deepEqual([preview.equityUsd, preview.borrowedUsd, preview.lpUsd, preview.idleUsd], [100, 200, 296, 4]);
  near(preview.healthFactor, 1.5);
  near(preview.leverage, 3);
  // The liquidity follows the square root of JUP's price and the JUP left over follows the price: 296√x + 2x + 2 = 220.
  const x = ((-296 + Math.sqrt(296 ** 2 + 4 * 2 * 218)) / 4) ** 2;
  assert.ok(preview.liquidation!.mint.equals(JUP.mint));
  near(preview.liquidation!.priceUsd, 0.5 * x);
  near(preview.liquidation!.changePct, (x - 1) * 100, 1e-4);
  assert.match(preview.impermanentLoss.note, /if JUP halves against USDC, this liquidity is worth 5\.7% less/);
});
