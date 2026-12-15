/**
 * Liquidity in Raydium's CLMM pools. A share of one is a position with its own price range, and whoever holds its NFT owns
 * it: a wallet or a margin account. This file reads a pool, quotes an amount between two ticks, and builds the pool's own
 * instructions, those `vanna_validator` lets a margin make among them. A pair is always in the pool's own order.
 *
 * Slippage here is how far the pool's price may move before the instruction fails. In a price range that changes how much
 * of each token is in it by more than the price itself moves, so each limit is worked out at that price.
 */
import { BN } from "@coral-xyz/anchor";
import {
  ClmmInstrument,
  getPdaExBitmapAccount,
  getPdaProtocolPositionAddress,
  getPdaTickArrayAddress,
  LiquidityMathUtil,
  PersonalPositionLayout,
  PoolInfoLayout,
  PositionUtils,
  TickArrayLayout,
  TickArrayUtil,
  TickUtil,
} from "@raydium-io/raydium-sdk-v2";
import { Connection, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { CLMM, tokenProgramOfMint } from "../config/solana";
import { LiquidityPosition, nftAccountOf, personalPositionPda } from "../devnet/positions";
import { ata } from "../lib/cli";
import { readPool } from "../lib/pools";
import { checkBps, LiquidityIxs, Pair, tokenAccounts } from "./raydium";

export type TickRange = Pick<LiquidityPosition, "tickLower" | "tickUpper">;

/** A pool as it is on chain now. */
export interface ClmmPool {
  address: PublicKey;
  mints: Pair<PublicKey>;
  decimals: Pair<number>;
  state: ReturnType<typeof PoolInfoLayout.decode>;
}

export interface AddToRangeQuote {
  liquidity: BN;
  /** What goes in at the pool's price now. */
  amounts: Pair<BN>;
  /** The most the pool may take: never over the request's own amounts. */
  maxAmounts: Pair<BN>;
}

export interface TakeFromRangeQuote {
  liquidity: BN;
  /** What comes out at the pool's price now, without the fees earned, and the least that may. */
  amounts: Pair<BN>;
  minAmounts: Pair<BN>;
}

const BPS = 10_000;
const ZERO = new BN(0);

/** Reads a pool. Its owner is checked, and a pool that pays rewards is refused: a margin could not collect them. */
export async function readClmmPool(conn: Connection, address: PublicKey): Promise<ClmmPool> {
  const account = await conn.getAccountInfo(address);
  const pool = readPool(account);
  if (!account || pool?.dex.poolType !== "clmm") throw new Error(`${address.toBase58()} is not a Raydium CLMM pool`);
  const state = PoolInfoLayout.decode(account.data);
  if (state.rewardInfos.some(({ mint }) => !mint.equals(PublicKey.default))) throw new Error(`pool ${address.toBase58()} pays rewards besides its fees, which a margin cannot collect`);
  return { address, mints: pool.mints, decimals: [state.mintDecimalsA, state.mintDecimalsB], state };
}

/** Whole second tokens for one whole first token, at a tick or, without one, at the pool's price now. */
export function poolPrice({ state, decimals }: ClmmPool, tick?: number): number {
  const price = tick === undefined ? TickUtil.sqrtPriceX64ToPrice(state.sqrtPriceX64, ...decimals) : TickUtil.tickToPrice(tick, ...decimals);
  return Number(price);
}

/** The narrowest range the pool allows that reaches `pct` percent under its price and `pct` percent over it. */
export function rangeAround(pool: ClmmPool, pct: number): TickRange {
  if (!(pct > 0 && pct < 100)) throw new Error(`a range of ${pct}%: it must be over 0 and under 100`);
  const { tickSpacing, sqrtPriceX64 } = pool.state;
  const tickAt = (change: number) => TickUtil.getTickAtSqrtPrice(scaled(sqrtPriceX64, change));
  const tickLower = TickUtil.toTickIndex(tickAt(1 - pct / 100), tickSpacing);
  return { tickLower, tickUpper: TickUtil.toTickIndex(tickAt(1 + pct / 100), tickSpacing) + tickSpacing };
}

/** The most liquidity `max` of the two tokens pay for, even after the pool's price has moved by the slippage. One may be missing. */
export function quoteAddToRange(pool: ClmmPool, range: TickRange, max: [BN | undefined, BN | undefined], slippageBps: number): AddToRangeQuote {
  checkBps(slippageBps);
  checkRange(pool, range);
  const [lower, upper] = sqrtPrices(range);
  // The pool takes the most of its first token at its lowest price, and the most of its second at its highest.
  const [low, high] = moved(pool, slippageBps);
  const limits: BN[] = [];
  if (max[0] && low.lt(upper)) limits.push(LiquidityMathUtil.getLiquidityFromAmountA(BN.max(low, lower), upper, max[0]));
  if (max[1] && high.gt(lower)) limits.push(LiquidityMathUtil.getLiquidityFromAmountB(lower, BN.min(high, upper), max[1]));
  const liquidity = limits.length > 0 ? limits.reduce((a, b) => BN.min(a, b)) : ZERO;
  if (!liquidity.gtn(0)) {
    throw new Error(`${max.map((limit) => limit?.toString() ?? "any").join(" and ")} is too little to add from tick ${range.tickLower} to ${range.tickUpper}, with the pool at ${pool.state.tickCurrent}: a range over its price takes the first token, one under it the second`);
  }
  // At least 1 of each: the validator asks for a limit on both.
  const maxAmounts: Pair<BN> = [amountsAt(low, range, liquidity, true)[0], amountsAt(high, range, liquidity, true)[1]];
  return { liquidity, amounts: amountsAt(pool.state.sqrtPriceX64, range, liquidity, true), maxAmounts: maxAmounts.map((amount) => BN.max(amount, new BN(1))) as Pair<BN> };
}

/** `bps` of a position's liquidity, 10,000 for all of it and 0 for only the fees it has earned. */
export function quoteTakeFromRange(pool: ClmmPool, position: LiquidityPosition, bps: number, slippageBps: number): TakeFromRangeQuote {
  checkBps(slippageBps);
  if (!Number.isInteger(bps) || bps < 0 || bps > BPS) throw new Error(`${bps} bps of the liquidity: it must be from 0 to ${BPS}`);
  const liquidity = new BN(position.liquidity.toString()).muln(bps).divn(BPS);
  const [low, high] = moved(pool, slippageBps);
  return {
    liquidity,
    amounts: amountsAt(pool.state.sqrtPriceX64, position, liquidity, false),
    minAmounts: [amountsAt(high, position, liquidity, false)[0], amountsAt(low, position, liquidity, false)[1]],
  };
}

/** What a position holds of each token at the pool's price now, without its fees. */
export const heldIn = (pool: ClmmPool, position: LiquidityPosition): Pair<BN> => amountsAt(pool.state.sqrtPriceX64, position, new BN(position.liquidity.toString()), false);

/** The fees a position has earned and not collected. The oracle does not count them until they are. */
export async function pendingFees(conn: Connection, pool: ClmmPool, position: LiquidityPosition): Promise<Pair<BN>> {
  const ticks = [position.tickLower, position.tickUpper];
  const [personal, ...arrays] = await conn.getMultipleAccountsInfo([personalPositionPda(position.nftMint), ...ticks.map((tick) => tickArray(pool, tick))]);
  const [lower, upper] = arrays.map((array, i) => array && TickArrayLayout.decode(array.data).ticks.find(({ tick }) => tick === ticks[i]));
  if (!personal || !lower || !upper) throw new Error(`position ${position.nftMint.toBase58()} is not open in pool ${pool.address.toBase58()}`);
  const { tokenFeeAmountA, tokenFeeAmountB } = PositionUtils.GetPositionFees(pool.state, PersonalPositionLayout.decode(personal.data), lower, upper);
  return [tokenFeeAmountA, tokenFeeAmountB];
}

/**
 * `payer` opens a position without liquidity, whose NFT goes to `owner`. `nftMint` is a new key that signs too. Raydium has
 * its signer pay for the new accounts, so a margin cannot open its own: its owner does.
 */
export function buildOpen(pool: ClmmPool, range: TickRange, nftMint: PublicKey, owner: PublicKey, payer: PublicKey): LiquidityIxs {
  checkRange(pool, range);
  const { tickLower, tickUpper } = range;
  const { vaultA, vaultB, tickSpacing } = pool.state;
  const [startLower, startUpper] = [tickLower, tickUpper].map((tick) => TickArrayUtil.getTickArrayStartIndex(tick, tickSpacing));
  const call = ClmmInstrument.openPositionWithToken22NftInstruction(
    CLMM, payer, pool.address, owner, nftMint, nftAccountOf(owner, nftMint), ...rangeAccounts(pool, range),
    personalPositionPda(nftMint), ...ownAccounts(pool, owner), vaultA, vaultB, ...pool.mints,
    tickLower, tickUpper, startLower, startUpper, ZERO, ZERO, ZERO, false, null, bitmap(pool),
  );
  return { setup: tokenAccounts(payer, owner, pool.mints), call };
}

export function buildAddToRange(pool: ClmmPool, position: TickRange & { nftMint: PublicKey }, { liquidity, maxAmounts }: AddToRangeQuote, owner: PublicKey, payer = owner): LiquidityIxs {
  const { vaultA, vaultB } = pool.state;
  const call = ClmmInstrument.increaseLiquidityV2Instruction(
    CLMM, owner, nftAccountOf(owner, position.nftMint), personalPositionPda(position.nftMint), pool.address, ...rangeAccounts(pool, position),
    ...ownAccounts(pool, owner), vaultA, vaultB, ...pool.mints, liquidity, ...maxAmounts, null, bitmap(pool),
  );
  return { setup: tokenAccounts(payer, owner, pool.mints), call };
}

/** Takes liquidity out, with every fee the position has earned. */
export function buildTakeFromRange(pool: ClmmPool, position: LiquidityPosition, { liquidity, minAmounts }: TakeFromRangeQuote, owner: PublicKey, payer = owner): LiquidityIxs {
  const { vaultA, vaultB } = pool.state;
  const call = ClmmInstrument.decreaseLiquidityV2Instruction(
    CLMM, owner, nftAccountOf(owner, position.nftMint), personalPositionPda(position.nftMint), pool.address, ...rangeAccounts(pool, position),
    ...ownAccounts(pool, owner), vaultA, vaultB, ...pool.mints, [], liquidity, ...minAmounts, bitmap(pool),
  );
  return { setup: tokenAccounts(payer, owner, pool.mints), call };
}

/** Burns the NFT of a position without liquidity or fees. The rent of its accounts goes to `owner`. */
export function buildClose(nftMint: PublicKey, owner: PublicKey): TransactionInstruction {
  return ClmmInstrument.closePositionInstruction(CLMM, owner, nftMint, nftAccountOf(owner, nftMint), personalPositionPda(nftMint), true);
}

/** The account that keeps a tick. */
export function tickArray({ address, state }: Pick<ClmmPool, "address"> & { state: { tickSpacing: number } }, tick: number): PublicKey {
  return getPdaTickArrayAddress(CLMM, address, TickArrayUtil.getTickArrayStartIndex(tick, state.tickSpacing)).publicKey;
}

const bitmap = ({ address }: ClmmPool) => getPdaExBitmapAccount(CLMM, address).publicKey;
const ownAccounts = ({ mints }: ClmmPool, owner: PublicKey) => mints.map((mint) => ata(owner, mint, tokenProgramOfMint(mint))) as Pair<PublicKey>;

/** The account named for the liquidity of everyone in the range, which Raydium no longer reads, and the two ticks'. */
const rangeAccounts = (pool: ClmmPool, { tickLower, tickUpper }: TickRange): [PublicKey, PublicKey, PublicKey] => [
  getPdaProtocolPositionAddress(CLMM, pool.address, tickLower, tickUpper).publicKey,
  tickArray(pool, tickLower),
  tickArray(pool, tickUpper),
];

const sqrtPrices = ({ tickLower, tickUpper }: TickRange): Pair<BN> => [TickUtil.getSqrtPriceAtTick(tickLower), TickUtil.getSqrtPriceAtTick(tickUpper)];

/** The square root of a price that is `change` times the one `sqrtPriceX64` stands for. */
const scaled = (sqrtPriceX64: BN, change: number): BN => sqrtPriceX64.mul(new BN(Math.round(Math.sqrt(change) * 1e12))).div(new BN(1e12));

const moved = ({ state }: ClmmPool, slippageBps: number): Pair<BN> => [scaled(state.sqrtPriceX64, 1 - slippageBps / BPS), scaled(state.sqrtPriceX64, 1 + slippageBps / BPS)];

function amountsAt(sqrtPriceX64: BN, range: TickRange, liquidity: BN, roundUp: boolean): Pair<BN> {
  const { amountA, amountB } = LiquidityMathUtil.getAmountsForLiquidity(sqrtPriceX64, ...sqrtPrices(range), liquidity, roundUp);
  return [amountA, amountB];
}

function checkRange({ state: { tickSpacing } }: ClmmPool, { tickLower, tickUpper }: TickRange): void {
  const usable = [tickLower, tickUpper].every((tick) => Number.isInteger(tick) && TickUtil.isValidTick(tick) && tick % tickSpacing === 0);
  if (!usable || tickLower >= tickUpper) throw new Error(`ticks ${tickLower} to ${tickUpper}: this pool takes multiples of ${tickSpacing}, the lower one first`);
}
