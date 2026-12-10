/** Jupiter as a swap venue. It finds its own route, multi-hop included. */
import { BN } from "@coral-xyz/anchor";
import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { JUPITER, jupiterQuote, JupiterQuote, jupiterSwap } from "../protocols/jupiter";
import { DEFAULT_SLIPPAGE_BPS, Quote, QuoteRequest, SwapAdapter, SwapInstructions, swapInstructions } from "./types";

export class JupiterAdapter implements SwapAdapter {
  readonly venue = "jupiter";

  /** `dexes`: the only venues Jupiter may route through, comma-separated, for a fork whose other pools are stale. */
  constructor(private readonly options: { dexes?: string } = {}) {}

  async quote(request: QuoteRequest): Promise<Quote> {
    const { inputMint, outputMint, amountIn, slippageBps = DEFAULT_SLIPPAGE_BPS, maxAccounts } = request;
    const raw = await jupiterQuote({ inputMint, outputMint, amount: BigInt(amountIn.toString()), slippageBps, maxAccounts, dexes: this.options.dexes });
    return {
      venue: this.venue,
      inputMint,
      outputMint,
      amountIn,
      outAmount: new BN(raw.outAmount),
      minOut: new BN(raw.otherAmountThreshold),
      // Named a percentage, but a fraction: 0.016 is 1.6%.
      priceImpactBps: Math.round(Number(raw.priceImpactPct) * 10_000),
      // Jupiter does not itemize its pools' fees. Its own would be here, in the output token.
      feeAmount: new BN(raw.platformFee?.amount ?? 0),
      raw,
    };
  }

  async buildSwapIxs(quote: Quote, owner: PublicKey, payer = owner): Promise<SwapInstructions> {
    const { data, accounts, lookupTables } = await jupiterSwap(quote.raw as JupiterQuote, owner);
    const keys = accounts.map((meta) => ({ ...meta, isSigner: meta.pubkey.equals(owner) }));
    return swapInstructions(quote, new TransactionInstruction({ programId: JUPITER, keys, data }), owner, payer, { lookupTables });
  }
}
