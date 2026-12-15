/** What a leveraged liquidity position would look like, before anything is sent. Pure, so an app can ask for any amount. */
import { PublicKey } from "@solana/web3.js";
import { AddQuote } from "../lp/raydium";
import { healthOf, Limits, Position } from "./health";

export interface LeveragedLpPreview {
  equityUsd: number;
  borrowedUsd: number;
  /** What the oracle will count the liquidity for: a little under what went in, when the pool is off the fed prices. */
  lpUsd: number;
  /** What stays in the margin as tokens: the most the swaps and the deposit may slip, kept as collateral. */
  idleUsd: number;
  healthFactor: number;
  leverage: number;
  /** The price of the pool's volatile token at which the margin can be liquidated, all other prices unchanged. */
  liquidation: { mint: PublicKey; priceUsd: number; changePct: number } | null;
  /** How the liquidity does against just holding its two tokens, when the volatile one halves or doubles. */
  impermanentLoss: { halvedPct: number; doubledPct: number; note: string };
}

/** What a deposit puts in of each of a pool's two tokens, in the pool's order. */
type Amounts = AddQuote["amounts"];
/** Dollars per base unit of each of a pool's two tokens, in the pool's order. */
export type UnitPrices = [number, number];

/**
 * What the oracle will value the LP tokens of a deposit at once the tokens trade at `prices`, whatever the pool's own
 * price is then: its fair-value formula, `2 * sqrt(r0 * r1 * p0 * p1)`, for the deposit's share of the reserves.
 */
export function depositWorth(amounts: Amounts, [priceA, priceB]: UnitPrices): number {
  const [a, b] = amounts.map(Number);
  return 2 * Math.sqrt(a * priceA * b * priceB);
}

/** The deposit over its two tokens just held, less one, when token `volatile` (0 or 1) trades at `change` times its price. */
export function impermanentLoss(amounts: Amounts, prices: UnitPrices, volatile: 0 | 1, change: number): number {
  const moved = prices.map((price, side) => (side === volatile ? price * change : price)) as UnitPrices;
  const holding = Number(amounts[0]) * moved[0] + Number(amounts[1]) * moved[1];
  return depositWorth(amounts, moved) / holding - 1;
}

/** How many times its value a position has once the volatile token trades at `change` times its price. */
export type Reaction = (position: Position, change: number) => number;

/** How far a price is searched each way. */
const LOWEST_CHANGE = 1e-6;
const HIGHEST_CHANGE = 1e3;

/**
 * The change of the volatile token's price that makes the margin liquidatable: under 1 when it has to fall, over 1 when
 * it has to rise (the debt is in that token). Null when no change of that one price does.
 */
export function liquidationChange(positions: Position[], limits: Limits, reaction: Reaction): number | null {
  const liquidatable = (change: number) => {
    const moved = (position: Position, value: bigint) => BigInt(Math.round(Number(value) * reaction(position, change)));
    return healthOf(positions.map((position) => ({ ...position, value: moved(position, position.value), borrowValue: moved(position, position.borrowValue) })), limits).liquidatable;
  };
  if (liquidatable(1)) return 1;
  const side = [LOWEST_CHANGE, HIGHEST_CHANGE].find(liquidatable);
  if (side === undefined) return null;
  let [bad, good] = [side, 1];
  for (let i = 0; i < 60; i++) {
    const middle = Math.sqrt(bad * good);
    if (liquidatable(middle)) bad = middle;
    else good = middle;
  }
  return bad;
}

export interface PreviewInput {
  equityUsd: number;
  borrowedUsd: number;
  /** The margin as the open leaves it, priced. The LP tokens are one of its positions, `liquidity`. */
  after: Position[];
  liquidity: Position;
  limits: Limits;
  quote: Pick<AddQuote, "mints" | "amounts">;
  prices: UnitPrices;
  volatile: 0 | 1;
  /** The volatile token's and the other one's name, for the note. */
  symbols: [string, string];
  /** Dollars per whole volatile token. */
  volatilePriceUsd: number;
}

export function previewOf({ equityUsd, borrowedUsd, after, liquidity, limits, quote, prices, volatile, symbols, volatilePriceUsd }: PreviewInput): LeveragedLpPreview {
  const health = healthOf(after, limits);
  const mint = quote.mints[volatile];
  const now = depositWorth(quote.amounts, prices);
  const worthAt = (change: number) => depositWorth(quote.amounts, prices.map((price, side) => (side === volatile ? price * change : price)) as UnitPrices) / now;
  const change = liquidationChange(after, limits, (position, by) => {
    if (position === liquidity) return worthAt(by);
    // A price range of another pool with the same token: it never loses more than the token itself does.
    if (position.liquidity?.mints.some((token) => token.equals(mint))) return Math.min(by, 1);
    return position.mint.equals(mint) ? by : 1;
  });
  const [halvedPct, doubledPct] = [0.5, 2].map((by) => impermanentLoss(quote.amounts, prices, volatile, by) * 100);
  const lpUsd = Number(liquidity.value) / 1e9;
  const [name, other] = symbols;
  return {
    equityUsd,
    borrowedUsd,
    lpUsd,
    idleUsd: Math.max(0, equityUsd + borrowedUsd - quote.amounts.reduce((sum, amount, side) => sum + Number(amount) * prices[side], 0)),
    healthFactor: health.hf,
    leverage: health.leverage,
    liquidation: change === null ? null : { mint, priceUsd: volatilePriceUsd * change, changePct: (change - 1) * 100 },
    impermanentLoss: {
      halvedPct,
      doubledPct,
      note:
        `Impermanent loss: if ${name} halves against ${other}, this liquidity is worth ${Math.abs(halvedPct).toFixed(1)}% less than holding the two tokens; ` +
        `if it doubles, ${Math.abs(doubledPct).toFixed(1)}% less. Trading fees earn some of that back.`,
    },
  };
}
