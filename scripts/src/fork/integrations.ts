#!/usr/bin/env node
import * as anchor from "@coral-xyz/anchor";
import { createAssociatedTokenAccountIdempotentInstruction, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  Connection,
  PublicKey,
  TransactionInstruction,
} from "@solana/web3.js";
import { forkConnection, loadKeypair, log, programAs } from "../lib/chain";
import { ata, optionalArg, parseArgs, requireArg, toBaseUnits } from "../lib/cli";
import { sendV0 } from "../lib/send";
import { ASSET_DECIMALS, ASSET_MINTS, assetKeyFromString, tokenProgramFor } from "../lib/tokens";
import { executeIx, marginOf } from "../margin/instructions";
import { JUPITER, jupiterRouteForMargin } from "../protocols/jupiter";
import { CTOKEN_DECIMALS, KAMINO_RECEIPTS, KaminoCall, kaminoCallAccounts, kaminoCallData, KLEND, receiptKeyFromString } from "../protocols/kamino";
import { refreshPricesOnFork } from "./prices";
import { callForkCheatcode } from "./pyth";

type Ctx = {
  args: Record<string, string>;
  conn: Connection;
  wallet: anchor.web3.Keypair;
  program: anchor.Program;
};

const commands: Record<string, (ctx: Ctx) => Promise<void>> = {
  "fund-sol": async ({ args, conn }) => {
    const to = new PublicKey(requireArg(args, "to"));
    const amount = Number(optionalArg(args, "amount", "10"));
    const sig = await conn.requestAirdrop(to, amount * 1e9);
    await conn.confirmTransaction(sig, "confirmed");
    log("fund-sol", `${amount} SOL to ${to.toBase58()} tx=${sig}`);
  },

  fund: async ({ args, conn }) => {
    const asset = assetKeyFromString(requireArg(args, "asset"));
    const to = new PublicKey(requireArg(args, "to"));
    const amount = requireArg(args, "amount");
    const raw = toBaseUnits(amount, ASSET_DECIMALS[asset]);
    await callForkCheatcode(conn.rpcEndpoint, "surfnet_setTokenAccount", [
      to.toBase58(),
      ASSET_MINTS[asset].toBase58(),
      { amount: Number(raw.toString()) },
      tokenProgramFor(asset).toBase58(),
    ]);
    log("fund", `${amount} ${asset} to ${to.toBase58()}`);
  },

  "fund-usdc": async (ctx) => commands.fund({ ...ctx, args: { asset: "usdc", amount: "1000", ...ctx.args } }),

  "kamino-deposit": async (ctx) => kaminoCall(ctx, "deposit"),
  "kamino-redeem": async (ctx) => kaminoCall(ctx, "redeem"),

  "jupiter-swap": async ({ args, wallet, program, conn }) => {
    const from = assetKeyFromString(requireArg(args, "from"));
    const to = assetKeyFromString(requireArg(args, "to"));
    const amount = BigInt(toBaseUnits(requireArg(args, "amount"), ASSET_DECIMALS[from]).toString());
    const ref = marginOf(program, wallet.publicKey);
    const { margin } = ref;
    const swap = await jupiterRouteForMargin({
      inputMint: ASSET_MINTS[from],
      outputMint: ASSET_MINTS[to],
      amount,
      margin,
      slippageBps: Number(optionalArg(args, "slippage-bps", "50")),
      dexes: args.dexes,
    });
    await refreshPricesOnFork(conn, new anchor.Wallet(wallet));
    const ix = await executeIx(ref, new TransactionInstruction({ programId: JUPITER, keys: swap.accounts, data: swap.data }), { priced: [from, to] });
    const vault = createVault(wallet.publicKey, margin, ASSET_MINTS[to], tokenProgramFor(to));

    const tables = await Promise.all(swap.lookupTables.map((t) => conn.getAddressLookupTable(t)));
    const jupiterTables = tables.map((t) => t.value).filter((t): t is AddressLookupTableAccount => t !== null);
    const sig = await sendV0(conn, wallet, [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_000_000 }), vault, ix], jupiterTables);
    log("jupiter-swap", `${args.amount} ${from} -> ${to} (quoted ${swap.quotedOut}) tx=${sig}`);
  },
};

function createVault(payer: PublicKey, owner: PublicKey, mint: PublicKey, tokenProgram: PublicKey): TransactionInstruction {
  return createAssociatedTokenAccountIdempotentInstruction(payer, ata(owner, mint, tokenProgram), owner, mint, tokenProgram);
}

async function kaminoCall({ args, wallet, program, conn }: Ctx, call: KaminoCall): Promise<void> {
  const key = receiptKeyFromString(requireArg(args, "symbol"));
  const receipt = KAMINO_RECEIPTS[key];
  const underlying = receipt.underlying;
  const spentDecimals = call === "deposit" ? ASSET_DECIMALS[underlying] : CTOKEN_DECIMALS;
  const amount = BigInt(toBaseUnits(requireArg(args, "amount"), spentDecimals).toString());
  const ref = marginOf(program, wallet.publicKey);
  const { margin } = ref;
  const received = call === "deposit"
    ? { mint: receipt.collateralMint, tokenProgram: TOKEN_PROGRAM_ID }
    : { mint: ASSET_MINTS[underlying], tokenProgram: tokenProgramFor(underlying) };

  await refreshPricesOnFork(conn, new anchor.Wallet(wallet));
  const ix = await executeIx(ref, new TransactionInstruction({ programId: KLEND, keys: kaminoCallAccounts(call, receipt, margin), data: kaminoCallData(call, amount) }), { priced: [underlying, key] });
  const vault = createVault(wallet.publicKey, margin, received.mint, received.tokenProgram);
  const sig = await sendV0(conn, wallet, [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_000_000 }), vault, ix]);
  log(`kamino-${call}`, `${key} amount=${args.amount} tx=${sig}`);
}

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0];
  if (!command || !commands[command]) {
    console.log("Usage: npm run integrations-fork -- <command> [--flag value]   (open a margin with `npm run devnet -- create-margin`)");
    console.log("Commands:", Object.keys(commands).join(", "));
    process.exit(command ? 1 : 0);
  }
  const args = parseArgs(argv.slice(1));
  const wallet = loadKeypair(args.wallet);
  const conn = forkConnection();
  const program = programAs(conn, wallet);
  await commands[command]({ args, conn, wallet, program });
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
