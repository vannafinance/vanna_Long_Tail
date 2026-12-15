import assert from "node:assert/strict";
import { test } from "node:test";
import { SPYX, USDC } from "../config/solana";
import { healthOf, Limits, Position } from "./health";

const WAD = 10n ** 18n;
const LIMITS: Limits = { liquidationWad: (WAD * 110n) / 100n, borrowWad: (WAD * 145n) / 100n, maxLeverageBps: 30_000 };
const LIVE = 0b1_1111;
const PAUSED = 0b0_1111;
const STALE = 0b1_1110;

const usd = (value: number) => BigInt(Math.round(value * 1e9));
const position = (value: number, isDebt: boolean, changes: Partial<Position> = {}): Position => ({
  mint: USDC.mint,
  decimals: 6,
  amount: 1n,
  isDebt,
  value: usd(value),
  borrowValue: usd(value),
  weightBps: 10_000,
  isCollateral: true,
  checks: LIVE,
  ...changes,
});
const held = (value: number, changes?: Partial<Position>) => position(value, false, changes);
const owed = (value: number, changes?: Partial<Position>) => position(value, true, changes);

test("a margin with no debt has an infinite health factor and can borrow twice its value", () => {
  const health = healthOf([held(100)], LIMITS);
  assert.deepEqual([health.hf, health.leverage, health.collateralUsd, health.debtUsd], [Infinity, 1, 100, 0]);
  assert.equal(health.maxBorrowUsd, 200);
  assert.equal(healthOf([], LIMITS).maxBorrowUsd, 0);
});

test("3x leverage is a health factor of 1.5, with nothing left to borrow", () => {
  const health = healthOf([held(300), owed(200)], LIMITS);
  assert.deepEqual([health.hf, health.leverage, health.maxBorrowUsd, health.liquidatable], [1.5, 3, 0, false]);
});

test("borrowing the maximum lands exactly on a limit", () => {
  for (const positions of [[held(100)], [held(250), owed(100)], [held(100, { weightBps: 8_000 })], [held(180, { weightBps: 9_000 }), owed(60)]]) {
    const { maxBorrowUsd } = healthOf(positions, LIMITS);
    const after = healthOf([...positions, held(maxBorrowUsd), owed(maxBorrowUsd)], LIMITS);
    const atLimit = Math.abs(after.leverage - 3) < 0.001 || Math.abs(after.hf - 1.45) < 0.001;
    assert.ok(atLimit, `borrowing ${maxBorrowUsd} leaves ${after.leverage}x and ${after.hf}`);
    assert.ok(after.leverage <= 3.0001 && after.hf >= 1.4499);
  }
});

test("a lower weight lowers the health factor and not the leverage", () => {
  const health = healthOf([held(300, { weightBps: 5_000 }), owed(100)], LIMITS);
  assert.deepEqual([health.hf, health.leverage], [1.5, 1.5]);
  assert.equal(health.maxBorrowUsd, 11.111111111);
});

test("a health factor at or under the liquidation line is liquidatable", () => {
  assert.equal(healthOf([held(110), owed(100)], LIMITS).liquidatable, true);
  assert.equal(healthOf([held(110.01), owed(100)], LIMITS).liquidatable, false);
  assert.equal(healthOf([held(90), owed(100)], LIMITS).leverage, Infinity);
});

test("a paused or stale price stops new risk, and only a stale one stops counting toward a liquidation", () => {
  const paused = healthOf([held(150), held(50, { mint: SPYX.mint, checks: PAUSED }), owed(100)], LIMITS);
  assert.deepEqual([paused.pricesUsable, paused.hf, paused.liquidatable], [false, 1.5, false]);
  const pausedOnly = healthOf([held(200, { checks: PAUSED }), owed(100)], LIMITS);
  assert.deepEqual([pausedOnly.pricesUsable, pausedOnly.maxBorrowUsd, pausedOnly.liquidatable], [false, 0, false]);
  const stale = healthOf([held(105), held(50, { checks: STALE }), owed(100)], LIMITS);
  assert.deepEqual([stale.pricesUsable, stale.liquidatable], [false, true]);
});

test("a token that is not collateral counts toward nothing but a liquidation", () => {
  const health = healthOf([held(100), held(50, { isCollateral: false, checks: STALE }), owed(40)], LIMITS);
  assert.deepEqual([health.collateralUsd, health.pricesUsable], [100, true]);
});
