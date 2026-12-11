/**
 * Raydium's AMM v4, CPMM and CLMM pools as a swap venue: a pair swaps through its pool in `config/pools.json`. Pool
 * state is read from the RPC for every quote, never from Raydium's API, and each swap is the single instruction the
 * validator lets a margin run.
 */
import { BN } from "@coral-xyz/anchor";
import {
  ClmmInstrument,
  getLiquidityAssociatedAuthority,
  makeSwapCpmmBaseInInstruction,
  MAX_SQRT_PRICE_X64,
  MIN_SQRT_PRICE_X64,
  PoolUtils,
  Raydium,
  swapBaseInV2Instruction,
  toAmmComputePoolInfo,
} from "@raydium-io/raydium-sdk-v2";
import { Connection, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { findPool, loadPools, PoolEntry } from "../config/pools";
import { PoolType } from "../config/solana";
import { ata } from "../lib/cli";
import { verifyPool } from "../lib/pools";
import { DEFAULT_SLIPPAGE_BPS, feeInOutput, minOutOf, Quote, QuoteRequest, SwapAdapter, SwapInstructions, swapInstructions } from "./types";

/** A pool's answer to a quote: the amounts, and how to build the swap for the least output it may pay. */
interface PoolQuote extends Pick<Quote, "outAmount" | "feeAmount" | "priceImpactBps"> {
  build(owner: PublicKey, minOut: BN): TransactionInstruction;
}

const QUOTE: Record<PoolType, (raydium: Raydium, pool: string, request: QuoteRequest) => Promise<PoolQuote>> = {
  amm_v4: quoteAmmV4,
  cpmm: quoteCpmm,
  clmm: quoteClmm,
};

export class RaydiumAdapter implements SwapAdapter {
  readonly venue = "raydium";
  private loading?: Promise<Raydium>;
  /** The pools whose owner program and mints were found right on chain. Neither can change. */
  private readonly verified = new Map<string, Promise<unknown>>();

  constructor(
    private readonly conn: Connection,
    private readonly pools: readonly PoolEntry[] = loadPools(),
  ) {}

  async quote(request: QuoteRequest): Promise<Quote | null> {
    const { inputMint, outputMint, amountIn } = request;
    const entry = findPool(this.pools, inputMint, outputMint);
    if (!entry) return null;
    const raydium = await (this.loading ??= Raydium.load({ connection: this.conn, disableLoadToken: true, disableFeatureCheck: true }));
    const [answer] = await Promise.all([QUOTE[entry.poolType](raydium, entry.pool, request), this.verify(entry)]);
    if (answer.outAmount.isZero()) return null;
    return {
      venue: this.venue,
      inputMint,
      outputMint,
      amountIn,
      outAmount: answer.outAmount,
      minOut: minOutOf(answer.outAmount, slippageOf(request, entry, answer.priceImpactBps)),
      priceImpactBps: answer.priceImpactBps,
      feeAmount: answer.feeAmount,
      pool: new PublicKey(entry.pool),
      poolType: entry.poolType,
      raw: answer,
    };
  }

  async buildSwapIxs(quote: Quote, owner: PublicKey, payer = owner): Promise<SwapInstructions> {
    return swapInstructions(quote, (quote.raw as PoolQuote).build(owner, quote.minOut), owner, payer);
  }

  private verify(entry: PoolEntry): Promise<unknown> {
    const known = this.verified.get(entry.pool);
    if (known) return known;
    const check = verifyPool(this.conn, entry);
    this.verified.set(entry.pool, check);
    // A failure can be the RPC's, so the next quote checks again.
    check.catch(() => this.verified.delete(entry.pool));
    return check;
  }
}

/**
 * The request's own slippage, always. Without one, a CLMM swap gets the default on top of its price impact: a swap
 * that crosses several ticks often misses a tighter minimum.
 */
function slippageOf(request: QuoteRequest, entry: PoolEntry, priceImpactBps: number): number {
  return request.slippageBps ?? DEFAULT_SLIPPAGE_BPS + (entry.poolType === "clmm" ? priceImpactBps : 0);
}

async function quoteAmmV4(raydium: Raydium, pool: string, { inputMint, outputMint, amountIn }: QuoteRequest): Promise<PoolQuote> {
  const state = await raydium.liquidity.getRpcPoolInfo(pool);
  const poolInfo = toAmmComputePoolInfo({ [pool]: state })[pool];
  const { amountOut, fee, priceImpact } = raydium.liquidity.computeAmountOut({ poolInfo, amountIn, mintIn: inputMint, mintOut: outputMint, slippage: 0 });
  return {
    outAmount: amountOut,
    feeAmount: feeInOutput(fee, amountIn, amountOut),
    priceImpactBps: Math.round(priceImpact.toNumber() * 100),
    // `SwapBaseInV2`, not `swap_base_in`: the same swap without the order book's eight accounts.
    build: (owner, minOut) =>
      swapBaseInV2Instruction(
        state.programId,
        new PublicKey(pool),
        getLiquidityAssociatedAuthority({ programId: state.programId }).publicKey,
        state.baseVault,
        state.quoteVault,
        ata(owner, inputMint),
        ata(owner, outputMint),
        owner,
        amountIn,
        minOut,
      ),
  };
}

async function quoteCpmm(raydium: Raydium, pool: string, { inputMint, outputMint, amountIn }: QuoteRequest): Promise<PoolQuote> {
  const { rpcData: state, poolKeys, computePoolInfo } = await raydium.cpmm.getPoolInfoFromRpc(pool);
  const { amountOut, swapResult } = raydium.cpmm.computeSwapAmount({ pool: computePoolInfo, amountIn, outputMint, slippage: 0 });
  const inputIsA = state.mintA.equals(inputMint);
  const ordered = <T>(a: T, b: T): [T, T] => (inputIsA ? [a, b] : [b, a]);
  const [reserveIn, reserveOut] = ordered(state.baseReserve, state.quoteReserve);
  const [vaultIn, vaultOut] = ordered(state.vaultA, state.vaultB);
  const [programIn, programOut] = ordered(state.mintProgramA, state.mintProgramB);
  const fee = amountIn.sub(swapResult.newInputVaultAmount.sub(reserveIn));
  // The output before the creator's fee, which some pools take from it.
  const paidOut = reserveOut.sub(swapResult.newOutputVaultAmount);
  return {
    outAmount: amountOut,
    feeAmount: feeInOutput(fee, amountIn, paidOut).add(paidOut.sub(amountOut)),
    priceImpactBps: constantProductImpactBps(amountIn.sub(fee), reserveIn),
    build: (owner, minOut) =>
      makeSwapCpmmBaseInInstruction(
        state.programId,
        owner,
        new PublicKey(poolKeys.authority),
        state.configId,
        new PublicKey(pool),
        ata(owner, inputMint, programIn),
        ata(owner, outputMint, programOut),
        vaultIn,
        vaultOut,
        programIn,
        programOut,
        inputMint,
        outputMint,
        state.observationId,
        amountIn,
        minOut,
      ),
  };
}

/** Worked out here: the SDK's own CPMM impact compares prices without the swap's direction or the mints' decimals. */
function constantProductImpactBps(amountIn: BN, reserveIn: BN): number {
  return Math.round(Number(amountIn.muln(1_000_000).div(reserveIn.add(amountIn)).toString()) / 100);
}

async function quoteClmm(raydium: Raydium, pool: string, { inputMint, outputMint, amountIn }: QuoteRequest): Promise<PoolQuote> {
  const [{ poolInfo, poolKeys, computePoolInfo, tickData }, epochInfo] = await Promise.all([raydium.clmm.getPoolInfoFromRpc(pool), raydium.fetchEpochInfo()]);
  const inputIsA = poolInfo.mintA.address === inputMint.toBase58();
  const { amountOut, fee, priceImpact, remainingAccounts, allTrade } = PoolUtils.computeAmountOutFormat({
    poolInfo: computePoolInfo,
    tickarrayBitmapExtension: computePoolInfo.exBitmapInfo,
    tickArrayCache: tickData[pool],
    amountIn,
    tokenOut: inputIsA ? poolInfo.mintB : poolInfo.mintA,
    slippage: 0,
    epochInfo,
    blockTimestamp: Math.floor(Date.now() / 1000),
  });
  if (!allTrade) throw new Error(`pool ${pool} cannot take the whole amount`);
  const outAmount = amountOut.amount.raw;
  return {
    outAmount,
    feeAmount: feeInOutput(fee.raw, amountIn, outAmount),
    priceImpactBps: Math.round(Number(priceImpact.toSignificant(8)) * 100),
    build: (owner, minOut) => {
      const [tokenAccountA, tokenAccountB] = [poolInfo.mintA, poolInfo.mintB].map((mint) => ata(owner, new PublicKey(mint.address), new PublicKey(mint.programId)));
      return ClmmInstrument.makeSwapBaseInInstructions({
        poolInfo,
        poolKeys,
        observationId: new PublicKey(poolKeys.observationId),
        ownerInfo: { wallet: owner, tokenAccountA, tokenAccountB },
        inputMint,
        amountIn,
        amountOutMin: minOut,
        sqrtPriceLimitX64: inputIsA ? MIN_SQRT_PRICE_X64.addn(1) : MAX_SQRT_PRICE_X64.subn(1),
        remainingAccounts,
      }).instructions[0];
    },
  };
}
