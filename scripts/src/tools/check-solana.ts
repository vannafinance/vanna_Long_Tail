/**
 * Runs the startup checks of `config/solana.ts` against mainnet, read-only:
 *
 *   npm run check-solana
 *
 * Exits 1 when a program ID differs from its SDK's or a mint's decimals differ from the config.
 */
import { checkMints, checkProgramIds, DEX_PROGRAMS, TOKENS } from "../config/solana";
import { log } from "../lib/chain";
import { mainnetConnection } from "../lib/env";

async function main(): Promise<void> {
  checkProgramIds();
  for (const { poolType, program } of DEX_PROGRAMS) log(`raydium ${poolType}`, `${program.toBase58()} matches its SDK`);
  await checkMints(mainnetConnection());
  for (const { symbol, mint, decimals } of TOKENS) log(symbol, `${mint.toBase58()}, ${decimals} decimals on chain`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
