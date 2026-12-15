#!/usr/bin/env node
/**
 * `npm run keeper -- [--network fork] [--once]`: posts the CoinGecko price of every token with a price feed to the oracle every 30
 * seconds, and alerts a webhook when a token goes three rounds without a post or its feed is paused.
 *
 * Server-side only. From the environment or `.env`: `CG_KEY` (required unless the network is a fork), `RPC_URL`,
 * `KEEPER_KEYPAIR` (the feeds' authority), `KEEPER_WEBHOOK_URL`, `KEEPER_PRIORITY_FEE` (micro-lamports per unit).
 * On a fork, `--no-sync` leaves the pools and the Pyth prices as they are instead of copying mainnet's again.
 */
import * as anchor from "@coral-xyz/anchor";
import { Connection, PublicKey } from "@solana/web3.js";
import { runStartupChecks } from "../config/solana";
import { chainTime, loadKeypair, log } from "../lib/chain";
import { parseArgs } from "../lib/cli";
import { CoinGecko } from "../lib/coingecko";
import { loadConfig, resolveOracle } from "../lib/config";
import { loadEnv } from "../lib/env";
import { syncPricesOnFork } from "../fork/prices";
import { PriceKeeper } from "./keeper";

const ROUND_MS = 30_000;

/** Posts an alert to a webhook. Slack reads `text` and Discord reads `content`. */
function webhook(url: string): (message: string) => Promise<void> {
  return async (message) => {
    const text = `Vanna price keeper: ${message}`;
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, content: text }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`the webhook answered HTTP ${response.status}`);
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2), ["once", "no-sync"]);
  loadEnv();
  const network = args.network ?? "fork";
  const cfg = loadConfig(network, args.config);
  const coingecko = new CoinGecko({ attempts: 3 });
  if (!coingecko.keyed && !cfg.fork) throw new Error("CG_KEY is not set: the keeper needs a CoinGecko API key on any network but a fork");
  // `.env` holds a mainnet RPC, which a fork's keeper must not post to.
  const conn = new Connection(cfg.fork ? cfg.rpc : process.env.RPC_URL || cfg.rpc, "confirmed");
  const signer = loadKeypair(args.keypair ?? (process.env.KEEPER_KEYPAIR || undefined));
  const alertUrl = process.env.KEEPER_WEBHOOK_URL;
  const mints = Object.values(cfg.assets)
    .filter((asset) => resolveOracle(cfg, asset.oracle).coingecko && !asset.oracle.receipt)
    .map((asset) => new PublicKey(asset.mint));

  await runStartupChecks(conn);
  log("keeper", `${mints.length} mints on ${network}, posting as ${signer.publicKey.toBase58()}`);
  log("prices", coingecko.source);
  if (!alertUrl) console.warn("! KEEPER_WEBHOOK_URL is not set: alerts only go to this log");

  const keeper = new PriceKeeper({
    conn,
    signer,
    mints,
    coingecko,
    now: cfg.fork ? () => chainTime(conn) : undefined,
    priorityMicroLamports: Number(process.env.KEEPER_PRIORITY_FEE) || 0,
    alert: alertUrl ? webhook(alertUrl) : undefined,
  });
  let stopped = false;
  const stop = () => {
    stopped = true;
    wake();
  };
  let wake = () => {};
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  while (!stopped) {
    const started = Date.now();
    if (cfg.fork && !args["no-sync"]) await syncPricesOnFork(conn, new anchor.Wallet(signer), cfg).catch((error) => console.error(`✘ fork sync: ${error.message}`));
    const { posted, missed } = await keeper.round();
    log(`${posted.length} of ${mints.length} posted`, posted.map((feed) => `$${feed.price}${feed.paused ? " (paused)" : ""} ${feed.mint.toBase58().slice(0, 4)}…`).join(", "));
    if (args.once) {
      if (missed.length > 0) process.exitCode = 1;
      break;
    }
    // A round that overran its 30 seconds is followed at once by the next.
    const rest = ROUND_MS - (Date.now() - started);
    if (rest > 0 && !stopped) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, rest);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  }
}

main()
  .then(() => process.exit())
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
