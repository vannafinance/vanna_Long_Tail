/** Titan as a swap venue. It finds its own route, multi-hop included, and needs `TITAN_API_KEY`. */
import { BN } from "@coral-xyz/anchor";
import { Connection, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { missingAtlasAccounts, TITAN, TitanRoute, titanRoute } from "../protocols/titan";
import { DEFAULT_SLIPPAGE_BPS, minOutOf, Quote, QuoteRequest, SwapAdapter, SwapInstructions, swapInstructions } from "./types";

/** The part of the amount a second quote uses to learn the price before the swap moves it. */
const SPOT_SHARE = 1_000;

export class TitanAdapter implements SwapAdapter {
  readonly venue = "titan";

  constructor(
    private readonly conn: Pick<Connection, "getMultipleAccountsInfo">,
    private readonly apiKey = process.env.TITAN_API_KEY,
  ) {}

  async quote(request: QuoteRequest): Promise<Quote> {
    const { apiKey } = this;
    if (!apiKey) throw new Error("TITAN_API_KEY is not set");
    const { inputMint, outputMint, amountIn, slippageBps = DEFAULT_SLIPPAGE_BPS, owner } = request;
    const ask = (amount: BN) => titanRoute({ inputMint, outputMint, amount: BigInt(amount.toString()), owner, slippageBps, apiKey });
    const small = BN.max(amountIn.divn(SPOT_SHARE), new BN(1));
    const [raw, spot] = await Promise.all([ask(amountIn), ask(small)]);
    const outAmount = new BN(raw.quotedOut.toString());
    return {
      venue: this.venue,
      inputMint,
      outputMint,
      amountIn,
      outAmount,
      minOut: minOutOf(outAmount, slippageBps),
      priceImpactBps: impactBps(amountIn, outAmount, small, new BN(spot.quotedOut.toString())),
      // The route is refused when it has a provider fee, and Titan does not itemize its pools' fees.
      feeAmount: new BN(0),
      raw,
    };
  }

  async buildSwapIxs(quote: Quote, owner: PublicKey, payer = owner): Promise<SwapInstructions> {
    const { data, accounts, lookupTables } = quote.raw as TitanRoute;
    if (!accounts[0].pubkey.equals(owner)) throw new Error("the Titan quote was made for another owner");
    const keys = accounts.map((meta) => ({ ...meta, isSigner: meta.pubkey.equals(owner) }));
    const setup = await missingAtlasAccounts(this.conn, payer, quote.raw as TitanRoute);
    return swapInstructions(quote, new TransactionInstruction({ programId: TITAN, keys, data }), owner, payer, { setup, lookupTables });
  }
}

/** Titan reports no price impact: how much worse the swap's rate is than a much smaller one's. */
function impactBps(amountIn: BN, out: BN, smallIn: BN, smallOut: BN): number {
  if (smallOut.isZero()) return 0;
  const kept = out.mul(smallIn).muln(10_000).div(smallOut.mul(amountIn)).toNumber();
  return Math.max(0, 10_000 - kept);
}
