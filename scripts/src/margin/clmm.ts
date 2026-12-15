/**
 * Concentrated liquidity for a margin account: a position in a Raydium CLMM pool, between two prices. The margin holds the
 * position's NFT, and the position is collateral like a token, at what the oracle's own prices say it holds.
 *
 * The owner opens it without liquidity, with the NFT going to the margin. From then on every step is the pool's own
 * instruction through `margin_execute`: liquidity in, liquidity out with the fees earned, and closing it once it is empty.
 */
import { BN } from "@coral-xyz/anchor";
import { Keypair, PublicKey } from "@solana/web3.js";
import { fetchLiquidity, fetchMargin, LiquidityPosition, positionMintsOf, PositionRef } from "../devnet/positions";
import { AddToRangeQuote, buildAddToRange, buildClose, buildOpen, buildTakeFromRange, ClmmPool, heldIn, pendingFees, poolPrice, quoteAddToRange, quoteTakeFromRange, rangeAround, readClmmPool, TickRange } from "../lp/clmm";
import { LiquidityIxs, Pair } from "../lp/raydium";
import { DEFAULT_SLIPPAGE_BPS } from "../swap/types";
import { MarginClientOptions } from "./client";
import { executeIx } from "./instructions";
import { runSteps, Sent, Step } from "./steps";

/** The most of each of the pool's tokens, in its own order, that the margin puts in. One may be missing. */
interface Amounts {
  amountA?: BN;
  amountB?: BN;
  /** How far the pool's price may move. */
  slippageBps?: number;
}

/** Two ticks, or how far the range reaches from the pool's price each way, in percent. */
export type RangeRequest = TickRange | { aroundPct: number };

export type OpenPositionParams = { marginAccount: PublicKey; pool: PublicKey; range: RangeRequest } & Amounts;

interface PositionParams {
  marginAccount: PublicKey;
  /** The mint of the position's NFT. */
  nftMint: PublicKey;
  slippageBps?: number;
}

/** A position as an app shows it. Prices are whole second tokens for one whole first token of the pool. */
export interface PositionView extends LiquidityPosition {
  price: number;
  priceLower: number;
  priceUpper: number;
  /** Whether the pool's price is in the range: the position earns fees only then. */
  inRange: boolean;
  amounts: Pair<BN>;
  fees: Pair<BN>;
}

const ALL_BPS = 10_000;

export class ClmmClient {
  constructor(private readonly options: Pick<MarginClientOptions, "conn" | "wallet" | "program">) {}

  /** A pool as it is now. */
  pool(address: PublicKey): Promise<ClmmPool> {
    return readClmmPool(this.options.conn, address);
  }

  /** What `open` would put in now. Sends nothing. */
  async quoteOpen(params: Omit<OpenPositionParams, "marginAccount">): Promise<AddToRangeQuote & TickRange> {
    const pool = await this.pool(params.pool);
    const range = rangeOf(pool, params.range);
    return { ...range, ...quote(pool, range, params) };
  }

  /** Opens a position with tokens the margin holds. `nftMint` names it from then on. */
  async open({ marginAccount, pool: address, range: request, ...amounts }: OpenPositionParams): Promise<Sent & { nftMint: PublicKey } & TickRange> {
    const pool = await this.pool(address);
    const range = rangeOf(pool, request);
    // Checked before anything is sent.
    quote(pool, range, amounts);
    const nft = Keypair.generate();
    const position = { ...range, nftMint: nft.publicKey, pool: address, mints: pool.mints };
    const { setup, call } = buildOpen(pool, range, nft.publicKey, marginAccount, this.options.wallet.publicKey);
    const sent = await runSteps(this.options, [
      { name: `open position ${nft.publicKey.toBase58()}`, build: async () => ({ ixs: [...setup, call], signers: [nft] }) },
      this.addStep(marginAccount, position, amounts),
    ]);
    return { ...sent, nftMint: nft.publicKey, ...range };
  }

  /** Puts more into a position. The fees it has earned stay in it until they are collected. */
  async add({ marginAccount, nftMint, ...amounts }: PositionParams & Amounts): Promise<Sent> {
    const [position] = await fetchLiquidity(this.options.conn, [nftMint]);
    return runSteps(this.options, [this.addStep(marginAccount, position, amounts)]);
  }

  /**
   * Takes `bps` of a position's liquidity out, with the fees it has earned. All of it, 10,000, also closes the position,
   * which frees one of the margin's places for a token or a position.
   */
  async remove({ marginAccount, nftMint, bps, slippageBps = DEFAULT_SLIPPAGE_BPS }: PositionParams & { bps: number }): Promise<Sent> {
    const [position] = await fetchLiquidity(this.options.conn, [nftMint]);
    const close: Step = { name: "close position", build: async () => ({ ixs: await this.execute(marginAccount, position, { setup: [], call: buildClose(nftMint, marginAccount) }) }) };
    // One that never got its liquidity only has to be closed.
    if (position.liquidity === 0n) return runSteps(this.options, [close]);
    return runSteps(this.options, [this.takeStep("remove liquidity", marginAccount, position, bps, slippageBps), ...(bps === ALL_BPS ? [close] : [])]);
  }

  /** Brings the fees a position has earned into the margin, where they count as collateral. */
  async collect({ marginAccount, nftMint }: Omit<PositionParams, "slippageBps">): Promise<Sent> {
    const [position] = await fetchLiquidity(this.options.conn, [nftMint]);
    return runSteps(this.options, [this.takeStep("collect fees", marginAccount, position, 0, 0)]);
  }

  /** The positions a margin holds. */
  async positions(marginAccount: PublicKey): Promise<PositionView[]> {
    const { conn, program } = this.options;
    const positions = await fetchLiquidity(conn, positionMintsOf(await fetchMargin(program, marginAccount)));
    return Promise.all(
      positions.map(async (position) => {
        const pool = await this.pool(position.pool);
        const { tickLower, tickUpper } = position;
        const tick = pool.state.tickCurrent;
        return {
          ...position,
          price: poolPrice(pool),
          priceLower: poolPrice(pool, tickLower),
          priceUpper: poolPrice(pool, tickUpper),
          inRange: tick >= tickLower && tick < tickUpper,
          amounts: heldIn(pool, position),
          fees: await pendingFees(conn, pool, position),
        };
      }),
    );
  }

  private addStep(margin: PublicKey, position: PositionRef & TickRange, amounts: Amounts): Step {
    return {
      name: "add liquidity",
      build: async () => {
        const pool = await this.pool(position.pool);
        return { ixs: await this.execute(margin, position, buildAddToRange(pool, position, quote(pool, position, amounts), margin, this.options.wallet.publicKey)) };
      },
    };
  }

  private takeStep(name: string, margin: PublicKey, position: LiquidityPosition, bps: number, slippageBps: number): Step {
    return {
      name,
      build: async () => {
        const pool = await this.pool(position.pool);
        const taken = quoteTakeFromRange(pool, position, bps, slippageBps);
        return { ixs: await this.execute(margin, position, buildTakeFromRange(pool, position, taken, margin, this.options.wallet.publicKey)) };
      },
    };
  }

  private async execute(margin: PublicKey, position: PositionRef, { setup, call }: LiquidityIxs) {
    const { program, wallet } = this.options;
    return [...setup, await executeIx({ program, owner: wallet.publicKey, margin }, call, { position, priced: position.mints })];
  }
}

const rangeOf = (pool: ClmmPool, request: RangeRequest): TickRange => ("aroundPct" in request ? rangeAround(pool, request.aroundPct) : request);

const quote = (pool: ClmmPool, range: TickRange, { amountA, amountB, slippageBps = DEFAULT_SLIPPAGE_BPS }: Amounts) => quoteAddToRange(pool, range, [amountA, amountB], slippageBps);
