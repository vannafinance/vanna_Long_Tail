/** Swaps for a margin account: the router picks a venue, and the venue's own swap runs through `margin_execute`. */
import * as anchor from "@coral-xyz/anchor";
import { AddressLookupTableAccount, Connection, Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { ownerAccounts, RemainingOptions } from "../devnet/positions";
import { ORACLE, PROGRAM_ID, VALIDATOR } from "../lib/pda";
import { sendV0, SimulationFailed } from "../lib/send";
import { RouteResult, SwapMode, SwapRouter } from "../swap/router";
import { Quote, SwapInstructions } from "../swap/types";
import { executeIx } from "./instructions";

/** What one transaction may lock. */
export const MAX_ACCOUNTS = 64;
/**
 * Of those, what a margin's swap takes besides its positions and the route: the programs, the protocol's and the margin's
 * own accounts, the output's mint, and the debt that a loan in the same transaction adds.
 */
const SWAP_ACCOUNTS = 16;

export interface SwapParams {
  marginAccount: PublicKey;
  inputMint: PublicKey;
  outputMint: PublicKey;
  amountIn: anchor.BN;
  slippageBps?: number;
  mode?: SwapMode;
}

export interface MarginClientOptions {
  conn: Connection;
  /** The margin's owner. It signs, and pays for the token accounts a swap opens. */
  wallet: Keypair;
  program: anchor.Program;
  router: SwapRouter;
  /** Runs between building a quote's swaps and sending them. */
  beforeSend?: (quote: Quote, swaps: SwapInstructions[], marginAccount: PublicKey) => Promise<void>;
}

export async function lookupTables(conn: Connection, keys: PublicKey[]): Promise<AddressLookupTableAccount[]> {
  const tables = await Promise.all(keys.map((key) => conn.getAddressLookupTable(key)));
  return tables.flatMap(({ value }) => (value ? [value] : []));
}

export class MarginClient {
  constructor(private readonly options: MarginClientOptions) {}

  /**
   * Swaps what the margin holds at the best route. The venue holds each swap to its quote's `minOut`, and the program the
   * margin to the lowest health factor that new risk allows, so a bad price or a stale one fails the transaction.
   *
   * A route can go out of date between its quote and its simulation, when a pool's price leaves the part of the pool the
   * route names. Nothing was sent then, so the swap is quoted again, once.
   */
  async swap(params: SwapParams): Promise<RouteResult & { best: Quote; signature: string }> {
    try {
      return await this.swapOnce(params);
    } catch (error) {
      if (!(error instanceof SimulationFailed && error.failedOutside([PROGRAM_ID, ORACLE, VALIDATOR]))) throw error;
      return this.swapOnce(params);
    }
  }

  private async swapOnce({ marginAccount, mode, ...request }: SwapParams): Promise<RouteResult & { best: Quote; signature: string }> {
    const maxAccounts = await this.routeAccounts(marginAccount, [request.inputMint, request.outputMint]);
    const route = await this.options.router.route({ ...request, maxAccounts, owner: marginAccount }, mode);
    if (!route.best) throw new Error(`no venue can make this swap: ${route.dropped.map(({ venue, reason }) => `${venue}: ${reason}`).join("; ")}`);
    return { ...route, best: route.best, signature: await this.swapWith(route.best, marginAccount) };
  }

  /** How many accounts a swap of `mints` leaves for its route: the more the margin holds and owes, the fewer. */
  async routeAccounts(marginAccount: PublicKey, mints: PublicKey[]): Promise<number> {
    const { metas } = await ownerAccounts(this.options.program, marginAccount, { priced: mints });
    const positions = new Set(metas.map(({ pubkey }) => pubkey.toBase58())).size;
    return Math.max(1, MAX_ACCOUNTS - SWAP_ACCOUNTS - positions);
  }

  /** Runs one quote, whichever venue it is from. Two swaps through SOL go in one transaction: both happen or neither. */
  async swapWith(quote: Quote, marginAccount: PublicKey): Promise<string> {
    const { conn, wallet, router, beforeSend } = this.options;
    const swaps = await router.build(quote, marginAccount, wallet.publicKey);
    await beforeSend?.(quote, swaps, marginAccount);
    return sendV0(conn, wallet, await this.swapIxs(quote, swaps, marginAccount), await lookupTables(conn, swaps.flatMap((swap) => swap.lookupTables)));
  }

  /**
   * Every instruction of a quote's swaps, in order: the token accounts each needs, then its `margin_execute`. `options`
   * says what the same transaction does before them.
   */
  async swapIxs(quote: Quote, swaps: SwapInstructions[], marginAccount: PublicKey, options: RemainingOptions = {}): Promise<TransactionInstruction[]> {
    const { program, wallet } = this.options;
    const ref = { program, owner: wallet.publicKey, margin: marginAccount };
    const ixs: TransactionInstruction[] = [];
    for (const [i, { inputMint, outputMint }] of (quote.legs ?? [quote]).entries()) {
      const { swap } = swaps[i];
      ixs.push(...swaps[i].ixs.filter((ix) => ix !== swap), await executeIx(ref, swap, { ...options, priced: [inputMint, outputMint, ...(options.priced ?? [])] }));
    }
    return ixs;
  }
}
