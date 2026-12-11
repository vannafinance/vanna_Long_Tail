/** A margin account's life: open, deposit, borrow, withdraw, repay, reclaim rent, close, and a liquidation close-out. */
import * as anchor from "@coral-xyz/anchor";
import { ASSOCIATED_TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { ComputeBudgetProgram, PublicKey, SystemProgram } from "@solana/web3.js";
import { log } from "../lib/chain";
import { ata, optionalArg, requireArg, toBaseUnits } from "../lib/cli";
import { loadConfig, lpAssetsOf } from "../lib/config";
import { formatHealthFactorWad } from "../lib/math";
import { assetConfigPda, debtPositionPda, marginPda, protocolConfigPda, reservePda } from "../lib/pda";
import { sendV0 } from "../lib/send";
import { AssetKey, ASSET_DECIMALS, ASSET_MINTS, assetKeyFromString, tokenProgramFor } from "../lib/tokens";
import { syncPoolsOnFork } from "../fork/pools";
import { forkMarginClient } from "../fork/swaps";
import { getHealth } from "../margin/health";
import { borrowIx, repayIx } from "../margin/instructions";
import { closeOut } from "../margin/liquidate";
import { Command, refreshOracles, warnIfShort } from "./context";
import { depositAccounts, heldPositions, ownerAccounts } from "./positions";

/** `--asset` and `--amount` (in whole tokens) with the token's mint, program and the margin's vault for it. */
function tokenArgs(args: Record<string, string>, owner: PublicKey, withAmount = true) {
  const asset: AssetKey = assetKeyFromString(requireArg(args, "asset"));
  const mint = ASSET_MINTS[asset];
  const tokenProgram = tokenProgramFor(asset);
  const [margin] = marginPda(owner);
  const amount = withAmount ? toBaseUnits(requireArg(args, "amount"), ASSET_DECIMALS[asset]) : new anchor.BN(0);
  return { asset, mint, tokenProgram, margin, amount, marginVault: ata(margin, mint, tokenProgram), assetConfig: assetConfigPda(mint)[0] };
}

/** A token the margin may have a vault for: one of the assets above, or an LP token by its name in `config/fork.json`. */
function vaultToken(name: string): { mint: PublicKey; tokenProgram: PublicKey } {
  const lp = lpAssetsOf(loadConfig("fork")).find((asset) => asset.name === name.toLowerCase());
  if (lp) return { mint: lp.mint, tokenProgram: TOKEN_PROGRAM_ID };
  const asset = assetKeyFromString(name);
  return { mint: ASSET_MINTS[asset], tokenProgram: tokenProgramFor(asset) };
}

const computeBudget = (units: number) => ComputeBudgetProgram.setComputeUnitLimit({ units });

export const MARGIN: Record<string, Command> = {
  "create-margin": async ({ wallet, program }) => {
    const [margin] = marginPda(wallet.publicKey);
    const sig = await program.methods
      .userCreateMargin()
      .accounts({ authority: wallet.publicKey, payer: wallet.publicKey, marginAccount: margin, systemProgram: SystemProgram.programId })
      .rpc();
    log("user_create_margin", `margin=${margin.toBase58()} tx=${sig}`);
  },

  "close-margin": async ({ wallet, program }) => {
    const [margin] = marginPda(wallet.publicKey);
    const sig = await program.methods.userCloseMargin().accounts({ authority: wallet.publicKey, marginAccount: margin }).rpc();
    log("user_close_margin", `margin=${margin.toBase58()} rent reclaimed tx=${sig}`);
  },

  "deposit-collateral": async ({ args, wallet, program, conn }) => {
    const { asset, mint, tokenProgram, margin, amount, marginVault, assetConfig } = tokenArgs(args, wallet.publicKey);
    const ix = await program.methods
      .userDepositCollateral(amount)
      .accounts({
        authority: wallet.publicKey,
        protocolConfig: protocolConfigPda()[0],
        marginAccount: margin,
        assetConfig,
        mint,
        sourceTokenAccount: ata(wallet.publicKey, mint, tokenProgram),
        marginVault,
        tokenProgram,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .remainingAccounts(await depositAccounts(program, margin, mint))
      .instruction();
    // A new token on a margin with loans names every position, which can take a lookup table.
    const sig = await sendV0(conn, wallet, [ix]);
    log("user_deposit_collateral", `${asset} amount=${amount.toString()} marginVault=${marginVault.toBase58()} tx=${sig}`);
  },

  "withdraw-collateral": async (ctx) => {
    const { args, wallet, program } = ctx;
    const { asset, mint, tokenProgram, margin, amount, marginVault, assetConfig } = tokenArgs(args, wallet.publicKey);
    const minHealthFactor = new anchor.BN(optionalArg(args, "min-health-factor", "0"));
    const destination = ata(wallet.publicKey, mint, tokenProgram);
    await refreshOracles(ctx);
    const { metas, tokens } = await ownerAccounts(program, margin, { excludeToken: asset, priced: [asset] });
    const ix = await program.methods
      .userWithdrawCollateral(amount, minHealthFactor, tokens)
      .accounts({
        authority: wallet.publicKey,
        protocolConfig: protocolConfigPda()[0],
        marginAccount: margin,
        assetConfig,
        mint,
        destinationTokenAccount: destination,
        marginVault,
        tokenProgram,
      })
      .remainingAccounts(metas)
      .instruction();
    // The margin can hold a token the wallet never did: a swap inside it bought one.
    const openDestination = createAssociatedTokenAccountIdempotentInstruction(wallet.publicKey, destination, wallet.publicKey, mint, tokenProgram);
    const sig = await sendV0(ctx.conn, wallet, [computeBudget(1_000_000), openDestination, ix]);
    log("user_withdraw_collateral", `${asset} amount=${amount.toString()} tx=${sig}`);
  },

  "reclaim-rent": async ({ args, wallet, program, conn }) => {
    const asset = requireArg(args, "asset");
    const { mint, tokenProgram } = vaultToken(asset);
    const [margin] = marginPda(wallet.publicKey);
    const marginVault = ata(margin, mint, tokenProgram);
    const [debtPosition] = debtPositionPda(margin, reservePda(mint)[0]);
    const vault = await conn.getTokenAccountBalance(marginVault, "confirmed").catch(() => null);
    const debt: any = await (program.account as any).debtPosition.fetchNullable(debtPosition);
    const closeVault = vault?.value.amount === "0";
    const closeDebt = !!debt && debt.borrowShares.isZero();
    const sig = await program.methods
      .userReclaimRent()
      .accounts({
        authority: wallet.publicKey,
        marginAccount: margin,
        assetConfig: assetConfigPda(mint)[0],
        mint,
        marginVault: closeVault ? marginVault : null,
        debtPosition: closeDebt ? debtPosition : null,
        tokenProgram,
      } as any)
      .rpc();
    log("user_reclaim_rent", `${asset} vault=${closeVault} debtPosition=${closeDebt} tx=${sig}`);
  },

  borrow: async (ctx) => {
    const { args, wallet, program } = ctx;
    const { asset, mint, tokenProgram, margin, amount } = tokenArgs(args, wallet.publicKey);
    const maxDebtShares = args["max-debt-shares"] ? new anchor.BN(args["max-debt-shares"]) : undefined;
    await refreshOracles(ctx);
    const ix = await borrowIx({ program, owner: wallet.publicKey, margin }, { mint, tokenProgram }, amount, maxDebtShares);
    const sig = await sendV0(ctx.conn, wallet, [computeBudget(1_000_000), ix]);
    log("user_borrow", `${asset} amount=${amount.toString()} tx=${sig}`);
  },

  "repay-from-margin": async ({ args, wallet, program, conn }) => {
    const repayAll = args["repay-all"] === "true";
    const { asset, mint, tokenProgram, margin, amount } = tokenArgs(args, wallet.publicKey, !repayAll);
    const sig = await sendV0(conn, wallet, [await repayIx({ program, owner: wallet.publicKey, margin }, { mint, tokenProgram }, repayAll ? "all" : amount)]);
    log("user_repay_from_margin", `${asset} ${repayAll ? "repay_all" : `amount=${amount.toString()}`} tx=${sig}`);
  },

  swap: async (ctx) => {
    const { args, wallet, program, conn } = ctx;
    const [from, to] = [assetKeyFromString(requireArg(args, "from")), assetKeyFromString(requireArg(args, "to"))];
    const [marginAccount] = marginPda(wallet.publicKey);
    const mode = optionalArg(args, "mode", "user");
    if (mode !== "user" && mode !== "liquidation") throw new Error(`--mode is user or liquidation, not "${mode}"`);
    await syncPoolsOnFork(conn);
    await refreshOracles(ctx);
    const before = await getHealth(program, marginAccount);
    const { best, signature } = await forkMarginClient(conn, wallet, program).swap({
      marginAccount,
      inputMint: ASSET_MINTS[from],
      outputMint: ASSET_MINTS[to],
      amountIn: toBaseUnits(requireArg(args, "amount"), ASSET_DECIMALS[from]),
      slippageBps: args["slippage-bps"] ? Number(args["slippage-bps"]) : undefined,
      mode,
    });
    const after = await getHealth(program, marginAccount);
    log("health factor", `${formatHealthFactorWad(before.hfWad)} before, ${formatHealthFactorWad(after.hfWad)} after`);
    log("margin_execute", `${args.amount} ${from} to ${to} on ${best.venue} tx=${signature}`);
  },

  liquidate: async (ctx) => {
    const { args, wallet, program, conn } = ctx;
    const marginOwner = new PublicKey(requireArg(args, "margin-owner"));
    const [margin] = marginPda(marginOwner);
    await refreshOracles(ctx);
    const health = await getHealth(program, margin);
    log("health factor", `${formatHealthFactorWad(health.hfWad)}${health.liquidatable ? "" : " (not liquidatable)"}`);

    await warnIfShort(ctx, margin, (await heldPositions(program, margin)).debts);
    const { signature, seized, debts } = await closeOut({ conn, wallet, program }, margin);
    const names = (assets: { mint: PublicKey }[]) => assets.map((a) => a.mint.toBase58().slice(0, 6)).join(",") || "none";
    log("public_liquidate", `margin_owner=${marginOwner.toBase58()} seized [${names(seized)}] repaid [${names(debts)}] tx=${signature}`);
  },
};
