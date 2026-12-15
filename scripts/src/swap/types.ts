/** What every swap venue answers to: a quote for an exact input, then the instructions that perform it. */
import { BN } from "@coral-xyz/anchor";
import { createAssociatedTokenAccountIdempotentInstruction } from "@solana/spl-token";
import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { tokenProgramOfMint } from "../config/solana";
import { ata } from "../lib/cli";

export type Venue = "jupiter" | "titan" | "raydium";

/** The slippage of a request that names none. */
export const DEFAULT_SLIPPAGE_BPS = 50;

export interface QuoteRequest {
  inputMint: PublicKey;
  outputMint: PublicKey;
  amountIn: BN;
  /** How far under the quote the swap may settle. `DEFAULT_SLIPPAGE_BPS` when missing. */
  slippageBps?: number;
  /** Whose tokens are swapped: a wallet, or a margin account. Titan quotes for one owner only. */
  owner: PublicKey;
  /** The most accounts the route may use, where it shares a transaction with others'. Only Jupiter takes it. */
  maxAccounts?: number;
}

export interface Quote {
  venue: Venue;
  inputMint: PublicKey;
  outputMint: PublicKey;
  amountIn: BN;
  /** What the swap pays out, after every fee. */
  outAmount: BN;
  minOut: BN;
  priceImpactBps: number;
  /** The pool's fee in the output token, at the quote's own rate. It is already out of `outAmount`. */
  feeAmount: BN;
  pool?: PublicKey;
  poolType?: string;
  /** What the adapter that made the quote needs to build the swap. */
  raw: unknown;
  /** The two swaps of a quote that goes through SOL; `outAmount` is then the second one's, for the first one's `minOut`. */
  legs?: [Quote, Quote];
}

export interface SwapInstructions {
  /** Everything to send, in order: the token accounts `payer` opens for `owner`, then the swap. */
  ixs: TransactionInstruction[];
  /** The swap alone, the last of `ixs`. */
  swap: TransactionInstruction;
  lookupTables: PublicKey[];
}

export interface SwapAdapter {
  readonly venue: Venue;
  /** Null when the venue has no market for the pair. */
  quote(request: QuoteRequest): Promise<Quote | null>;
  /** Swaps from and to the owner's associated token accounts, so SOL is swapped as wSOL. `payer` defaults to the owner. */
  buildSwapIxs(quote: Quote, owner: PublicKey, payer?: PublicKey): Promise<SwapInstructions>;
}

/** `swap` with what it needs opened first. */
export function swapInstructions(
  quote: Quote,
  swap: TransactionInstruction,
  owner: PublicKey,
  payer: PublicKey,
  { setup = [], lookupTables = [] }: { setup?: TransactionInstruction[]; lookupTables?: PublicKey[] } = {},
): SwapInstructions {
  const tokenProgram = tokenProgramOfMint(quote.outputMint);
  const openOutput = createAssociatedTokenAccountIdempotentInstruction(payer, ata(owner, quote.outputMint, tokenProgram), owner, quote.outputMint, tokenProgram);
  return { ixs: [openOutput, ...setup, swap], swap, lookupTables };
}

/** The least a swap may pay out, rounded down. */
export function minOutOf(outAmount: BN, slippageBps: number): BN {
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps >= 10_000) throw new Error(`slippage of ${slippageBps} bps`);
  return outAmount.muln(10_000 - slippageBps).divn(10_000);
}

/** A fee charged on the input, as the output it cost. */
export function feeInOutput(fee: BN, amountIn: BN, outAmount: BN): BN {
  const swapped = amountIn.sub(fee);
  return swapped.gtn(0) ? outAmount.mul(fee).div(swapped) : new BN(0);
}
