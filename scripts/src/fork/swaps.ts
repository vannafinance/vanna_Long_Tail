/** The swap router and the margin's clients on a local fork, whose pools are copies of mainnet's. */
import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair } from "@solana/web3.js";
import { MarginClient, MarginClientOptions } from "../margin/client";
import { JupiterAdapter } from "../swap/jupiter";
import { RaydiumAdapter } from "../swap/raydium";
import { createRouter, RouterOptions, SwapRouter } from "../swap/router";
import { TitanAdapter } from "../swap/titan";
import { syncSwapOnFork } from "./pools";

/** Jupiter quotes mainnet. These venues keep their whole state in accounts a fork can copy; market makers' do not. */
export const JUPITER_DEXES = "Raydium,Raydium CLMM,Raydium CP,Whirlpool";
/** A fork answers slower than an RPC node: it fetches what it has not seen from mainnet. */
const TIMEOUT_MS = 20_000;

export function forkRouter(conn: Connection, options: Partial<RouterOptions> = {}): SwapRouter {
  const adapters = [new JupiterAdapter({ dexes: JUPITER_DEXES }), new TitanAdapter(conn), new RaydiumAdapter(conn)];
  return createRouter(conn, { adapters, timeoutMs: TIMEOUT_MS, ...options });
}

/** What the margin's clients need on a fork. */
export function forkClientOptions(conn: Connection, wallet: Keypair, program: anchor.Program, router = forkRouter(conn)): MarginClientOptions {
  return {
    conn,
    wallet,
    program,
    router,
    // An aggregator quotes mainnet's pools, so the fork needs them as they are there. A direct quote read the fork's own.
    beforeSend: async ({ venue }, swaps, owner) => {
      if (venue === "jupiter" || venue === "titan") await syncSwapOnFork(conn, swaps, owner);
    },
  };
}

export function forkMarginClient(...args: Parameters<typeof forkClientOptions>): MarginClient {
  return new MarginClient(forkClientOptions(...args));
}
