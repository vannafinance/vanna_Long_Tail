/**
 * Asks every venue for a quote and picks one. Jupiter and Titan route multi-hop themselves; for Raydium, which swaps
 * through one pool, this joins two swaps through SOL when the pair has no pool of its own.
 */
import { Connection, PublicKey } from "@solana/web3.js";
import { tokenByMint, WSOL } from "../config/solana";
import { JupiterAdapter } from "./jupiter";
import { RaydiumAdapter } from "./raydium";
import { TitanAdapter } from "./titan";
import { Quote, QuoteRequest, SwapAdapter, SwapInstructions, Venue } from "./types";

/** `user`: the best price wins. `liquidation`: Jupiter, then Titan, and Raydium directly only when both fail. */
export type SwapMode = "user" | "liquidation";

export const QUOTE_TIMEOUT_MS = 1_500;
export const MAX_PRICE_IMPACT_BPS = 300;

const AGGREGATORS: readonly Venue[] = ["jupiter", "titan"];
const DIRECT: readonly Venue[] = ["raydium"];

export interface RouterOptions {
  adapters: readonly SwapAdapter[];
  timeoutMs?: number;
  maxPriceImpactBps?: number;
  log?: (message: string) => void;
}

export interface RouteResult {
  best: Quote | null;
  /** Every quote that may be used, the best first. */
  all: Quote[];
  /** The venues asked that gave none of those, and why. */
  dropped: { venue: Venue; reason: string }[];
}

export class SwapRouter {
  private readonly timeoutMs: number;
  private readonly maxPriceImpactBps: number;
  private readonly log: (message: string) => void;

  constructor(private readonly options: RouterOptions) {
    this.timeoutMs = options.timeoutMs ?? QUOTE_TIMEOUT_MS;
    this.maxPriceImpactBps = options.maxPriceImpactBps ?? MAX_PRICE_IMPACT_BPS;
    this.log = options.log ?? console.log;
  }

  async route(request: QuoteRequest, mode: SwapMode = "user"): Promise<RouteResult> {
    const found: RouteResult = { best: null, all: [], dropped: [] };
    const ask = async (venues: readonly Venue[]) => {
      const asked = this.options.adapters.filter((adapter) => venues.includes(adapter.venue));
      await Promise.all(asked.map((adapter) => this.collect(adapter, request, found)));
    };
    if (mode === "liquidation") {
      for (const venue of AGGREGATORS) if (found.all.length === 0) await ask([venue]);
      if (found.all.length === 0) await ask(DIRECT);
    } else {
      await ask([...AGGREGATORS, ...DIRECT]);
    }
    // `outAmount` is already net of fees, so the most paid out is the best price.
    found.all.sort((a, b) => b.outAmount.cmp(a.outAmount));
    found.best = found.all[0] ?? null;
    this.report(request, mode, found);
    return found;
  }

  /** The swaps to run for a quote, in order: one, or two when it goes through SOL. */
  async build(quote: Quote, owner: PublicKey, payer = owner): Promise<SwapInstructions[]> {
    const swaps: SwapInstructions[] = [];
    for (const leg of quote.legs ?? [quote]) swaps.push(await this.adapter(leg.venue).buildSwapIxs(leg, owner, payer));
    return swaps;
  }

  private adapter(venue: Venue): SwapAdapter {
    const found = this.options.adapters.find((adapter) => adapter.venue === venue);
    if (!found) throw new Error(`the router has no ${venue} adapter`);
    return found;
  }

  private async collect(adapter: SwapAdapter, request: QuoteRequest, found: RouteResult): Promise<void> {
    const { venue } = adapter;
    try {
      const quote = (await this.ask(adapter, request)) ?? (await this.throughSol(adapter, request));
      if (!quote) found.dropped.push({ venue, reason: "no route" });
      else if (quote.priceImpactBps > this.maxPriceImpactBps) {
        found.dropped.push({ venue, reason: `price impact of ${quote.priceImpactBps} bps, the most allowed is ${this.maxPriceImpactBps}` });
      } else found.all.push(quote);
    } catch (error) {
      found.dropped.push({ venue, reason: (error instanceof Error ? error.message : String(error)).split("\n")[0] });
    }
  }

  private async ask(adapter: SwapAdapter, request: QuoteRequest): Promise<Quote | null> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer in ${this.timeoutMs} ms`)), this.timeoutMs);
    });
    try {
      return await Promise.race([adapter.quote(request), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Two pools joined through SOL. The second swap spends only what the first is sure to pay, its `minOut`, so it cannot
   * fail for lack of SOL; what the first pays above that stays with the owner as wSOL.
   */
  private async throughSol(adapter: SwapAdapter, request: QuoteRequest): Promise<Quote | null> {
    const { inputMint, outputMint } = request;
    if (AGGREGATORS.includes(adapter.venue) || [inputMint, outputMint].some((mint) => mint.equals(WSOL.mint))) return null;
    const first = await this.ask(adapter, { ...request, outputMint: WSOL.mint });
    if (!first) return null;
    const second = await this.ask(adapter, { ...request, inputMint: WSOL.mint, amountIn: first.minOut });
    if (!second) return null;
    const kept = (1 - first.priceImpactBps / 10_000) * (1 - second.priceImpactBps / 10_000);
    return {
      venue: adapter.venue,
      inputMint,
      outputMint,
      amountIn: request.amountIn,
      outAmount: second.outAmount,
      minOut: second.minOut,
      priceImpactBps: Math.round((1 - kept) * 10_000),
      feeAmount: second.feeAmount.add(first.feeAmount.mul(second.outAmount).div(first.minOut)),
      raw: null,
      legs: [first, second],
    };
  }

  private report({ inputMint, outputMint, amountIn }: QuoteRequest, mode: SwapMode, { best, all, dropped }: RouteResult): void {
    const [input, output] = [tokenByMint(inputMint), tokenByMint(outputMint)];
    const human = (amount: Quote["outAmount"], decimals: number) => Number(amount.toString()) / 10 ** decimals;
    this.log(`${human(amountIn, input.decimals)} ${input.symbol} to ${output.symbol} (${mode})`);
    for (const quote of all) {
      const pools = (quote.legs ?? [quote]).flatMap((leg) => (leg.poolType ? `${leg.venue} ${leg.poolType}` : [])).join(" + ");
      this.log(
        `  ${quote === best ? "✔" : " "} ${quote.venue}: ${human(quote.outAmount, output.decimals)} ${output.symbol}, at least ${human(quote.minOut, output.decimals)}, ` +
          `impact ${quote.priceImpactBps} bps, fee ${human(quote.feeAmount, output.decimals)}${pools ? ` (${pools})` : ""}`,
      );
    }
    for (const { venue, reason } of dropped) this.log(`    ${venue}: skipped, ${reason}`);
    this.log(best ? `  using ${best.venue}` : "  no venue can make this swap");
  }
}

/** The three venues, with the limits from the environment when it sets them (see `.env.example`). */
export function createRouter(conn: Connection, options: Partial<RouterOptions> = {}): SwapRouter {
  const limit = process.env.MAX_PRICE_IMPACT_BPS;
  return new SwapRouter({
    adapters: [new JupiterAdapter(), new TitanAdapter(conn), new RaydiumAdapter(conn)],
    maxPriceImpactBps: limit ? Number(limit) : undefined,
    ...options,
  });
}
