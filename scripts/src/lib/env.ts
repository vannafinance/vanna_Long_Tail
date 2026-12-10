/**
 * The server-side settings in the repository's `.env` (see `.env.example`). The deploy does not load it: that reads
 * `RPC_URL` from its own environment, and must not pick up a mainnet one from here.
 */
import { Connection } from "@solana/web3.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { MAINNET_RPC_URL, REPO_DIR } from "./chain";

/** Loads `.env` when there is one. Variables already set in the environment win. */
export function loadEnv(): void {
  const file = path.join(REPO_DIR, ".env");
  if (fs.existsSync(file)) process.loadEnvFile(file);
}

export function mainnetConnection(): Connection {
  loadEnv();
  return new Connection(process.env.RPC_URL || MAINNET_RPC_URL, "confirmed");
}
