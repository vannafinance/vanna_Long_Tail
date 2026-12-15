import assert from "node:assert/strict";
import { test } from "node:test";
import { BN } from "@coral-xyz/anchor";
import { PoolInfoLayout, TickUtil } from "@raydium-io/raydium-sdk-v2";
import { Keypair, PublicKey } from "@solana/web3.js";
import { GLDX, USDC } from "../config/solana";
import { withPositions } from "../fork/pools";
import { ClmmPool, heldIn, poolPrice, quoteAddToRange, quoteTakeFromRange, rangeAround } from "./clmm";

const SPACING = 10;
/** 300 USDC for one GLDx, which has two decimals more. */
const TICK = Math.floor(Math.log(300 / 100) / Math.log(1.0001));

/** A pool whose price is at `tick`. */
function poolAt(tick: number): ClmmPool {
  const state = PoolInfoLayout.decode(Buffer.alloc(PoolInfoLayout.span));
  const decimals: [number, number] = [GLDX.decimals, USDC.decimals];
  return { address: Keypair.generate().publicKey, mints: [GLDX.mint, USDC.mint], decimals, state: { ...state, tickSpacing: SPACING, tickCurrent: tick, sqrtPriceX64: TickUtil.getSqrtPriceAtTick(tick) } };
}

const pool = poolAt(TICK);
const range = rangeAround(pool, 10);
const plenty = new BN("1000000000000");
const position = (liquidity: BN, ticks = range) => ({ ...ticks, nftMint: PublicKey.default, pool: pool.address, mints: pool.mints, liquidity: BigInt(liquidity.toString()) });

test("a range around the price reaches at least as far as asked, on ticks the pool uses", () => {
  const [low, now, high] = [poolPrice(pool, range.tickLower), poolPrice(pool), poolPrice(pool, range.tickUpper)];
  assert.ok(Math.abs(now - 300) < 0.1, `${now}`);
  assert.ok(low <= now * 0.9 && low > now * 0.898, `${low}`);
  assert.ok(high >= now * 1.1 && high < now * 1.102, `${high}`);
  assert.deepEqual([range.tickLower % SPACING, range.tickUpper % SPACING].map(Math.abs), [0, 0]);
  assert.throws(() => rangeAround(pool, 100), /under 100/);
});

test("an add never asks for more than its limits, wherever the price goes within the slippage", () => {
  const max: [BN, BN] = [new BN(1_00000000), new BN(300_000000)];
  const { liquidity, amounts, maxAmounts } = quoteAddToRange(pool, range, max, 100);
  for (const side of [0, 1]) {
    assert.ok(maxAmounts[side].lte(max[side]), `${maxAmounts[side]} of ${max[side]}`);
    assert.ok(amounts[side].lte(maxAmounts[side]));
  }
  // A tick is a hundredth of a percent, so these stay inside the 1%.
  for (const change of [0.9902, 0.995, 1.005, 1.0098]) {
    const elsewhere = poolAt(TickUtil.getTickAtSqrtPrice(pool.state.sqrtPriceX64.muln(Math.sqrt(change) * 1e6).divn(1e6)));
    heldIn(elsewhere, position(liquidity)).forEach((amount, side) => assert.ok(amount.lte(maxAmounts[side]), `${change}: ${amount} over ${maxAmounts[side]}`));
  }
});

test("one amount alone takes whatever the range needs of the other", () => {
  const { amounts } = quoteAddToRange(pool, range, [undefined, new BN(300_000000)], 50);
  const dollars = amounts.map((amount, side) => Number(amount) * (side === 0 ? 300 / 1e8 : 1 / 1e6));
  assert.ok(Math.abs(dollars[0] / dollars[1] - 1) < 0.1, dollars.join());
});

test("a range over the price takes only the first token, one under it only the second", () => {
  const over = { tickLower: range.tickUpper, tickUpper: range.tickUpper + 1_000 };
  const under = { tickLower: range.tickLower - 1_000, tickUpper: range.tickLower };
  const first = quoteAddToRange(pool, over, [new BN(1_00000000), undefined], 50);
  assert.ok(first.amounts[0].gtn(0) && first.amounts[1].isZero());
  // The validator wants a limit on both.
  assert.equal(first.maxAmounts[1].toNumber(), 1);
  const second = quoteAddToRange(pool, under, [undefined, new BN(300_000000)], 50);
  assert.ok(second.amounts[0].isZero() && second.amounts[1].gtn(0));
  assert.throws(() => quoteAddToRange(pool, over, [undefined, plenty], 50), /too little to add/);
});

test("what comes out has a floor that holds within the slippage, and 0 bps takes only the fees", () => {
  const { liquidity } = quoteAddToRange(pool, range, [new BN(1_00000000), undefined], 50);
  const all = quoteTakeFromRange(pool, position(liquidity), 10_000, 100);
  assert.ok(all.liquidity.eq(liquidity));
  for (const side of [0, 1]) assert.ok(all.minAmounts[side].gtn(0) && all.minAmounts[side].lt(all.amounts[side]));
  assert.ok(quoteTakeFromRange(pool, position(liquidity), 5_000, 100).liquidity.eq(liquidity.divn(2)));
  const fees = quoteTakeFromRange(pool, position(liquidity), 0, 0);
  assert.deepEqual([fees.liquidity, ...fees.minAmounts].map(Number), [0, 0, 0]);
  assert.throws(() => quoteTakeFromRange(pool, position(liquidity), 10_001, 50), /0 to 10000/);
});

test("ticks the pool does not use are refused", () => {
  for (const [tickLower, tickUpper] of [[range.tickLower + 1, range.tickUpper], [range.tickUpper, range.tickLower], [0, 0]]) {
    assert.throws(() => quoteAddToRange(pool, { tickLower, tickUpper }, [plenty, plenty], 50), /multiples of 10/);
  }
});

test("a fork's copy of a pool keeps the liquidity and the tick arrays of its own positions", () => {
  const data = Buffer.alloc(PoolInfoLayout.span);
  data.writeUInt16LE(SPACING, 235);
  data.writeInt32LE(TICK, 269);
  data.writeBigUInt64LE(500n, 237);
  const elsewhere = { tickLower: -1_200, tickUpper: 1_200 };
  const { liquidity, tickArrayBitmap } = PoolInfoLayout.decode(withPositions(data, [position(new BN(70)), position(new BN(9), elsewhere)]));
  assert.equal(liquidity.toNumber(), 570);
  const bits = [...Array(1024).keys()].filter((bit) => (tickArrayBitmap[bit >> 3] >> (bit & 7)) & 1);
  const arrays = [range, elsewhere].flatMap(({ tickLower, tickUpper }) => [tickLower, tickUpper].map((tick) => Math.floor(tick / 600) + 512));
  assert.deepEqual(bits, [...new Set(arrays)].sort((a, b) => a - b));
});
