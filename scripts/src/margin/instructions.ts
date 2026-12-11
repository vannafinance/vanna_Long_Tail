/** The margin instructions more than one flow sends, each with the accounts it needs. */
import * as anchor from "@coral-xyz/anchor";
import { ASSOCIATED_TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { U128_MAX } from "../devnet/context";
import { ChainAsset, ownerAccounts, RemainingOptions } from "../devnet/positions";
import { ata } from "../lib/cli";
import { assetConfigPda, debtPositionPda, eventAuthorityPda, integrationPda, marginPda, PROGRAM_ID, protocolConfigPda, reservePda, VALIDATOR } from "../lib/pda";

type Asset = Pick<ChainAsset, "mint" | "tokenProgram">;

/** A margin and its owner, who signs for it. */
export interface MarginRef {
  program: anchor.Program;
  owner: PublicKey;
  margin: PublicKey;
}

/** The margin `owner` opened with this program. */
export const marginOf = (program: anchor.Program, owner: PublicKey): MarginRef => ({ program, owner, margin: marginPda(owner)[0] });

/**
 * `margin_execute`: runs `call`, any registered program's own instruction, as the margin. It is how a margin swaps, adds
 * and takes out liquidity, and farms. `options.priced` names every token the call moves. The least the call may pay out is in its own data: the venue enforces it, and the program only checks
 * the margin's health after it.
 */
export async function executeIx({ program, owner, margin }: MarginRef, call: TransactionInstruction, options: RemainingOptions): Promise<TransactionInstruction> {
  const { metas, tokens } = await ownerAccounts(program, margin, options);
  return program.methods
    .marginExecute(call.data, call.keys.length, tokens)
    .accounts({
      authority: owner,
      protocolConfig: protocolConfigPda()[0],
      marginAccount: margin,
      integration: integrationPda(call.programId)[0],
      targetProgram: call.programId,
      validator: VALIDATOR,
      eventAuthority: eventAuthorityPda(),
      program: PROGRAM_ID,
    } as any)
    // The margin signs inside the program, so none of the call's accounts signs the transaction.
    .remainingAccounts([...call.keys.map((meta) => ({ ...meta, isSigner: false })), ...metas])
    .instruction();
}

/** Borrows into the margin's own vault, opened when missing. `options` says what the same transaction does before it. */
export async function borrowIx({ program, owner, margin }: MarginRef, { mint, tokenProgram }: Asset, amount: anchor.BN, maxDebtShares = U128_MAX, options: RemainingOptions = {}): Promise<TransactionInstruction> {
  const [reserve] = reservePda(mint);
  const { metas, tokens } = await ownerAccounts(program, margin, { ...options, excludeToken: mint, excludeDebt: mint, priced: [mint, ...(options.priced ?? [])] });
  return program.methods
    .userBorrow(amount, maxDebtShares, tokens)
    .accounts({
      authority: owner,
      protocolConfig: protocolConfigPda()[0],
      marginAccount: margin,
      borrowed: { assetConfig: assetConfigPda(mint)[0] },
      reserve,
      debtPosition: debtPositionPda(margin, reserve)[0],
      mint,
      reserveVault: ata(reserve, mint, tokenProgram),
      marginVault: ata(margin, mint, tokenProgram),
      tokenProgram,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    } as any)
    .remainingAccounts(metas)
    .instruction();
}

/** Repays from the margin's own vault: at most `amount`, or all of the debt. Never depends on a price. */
export function repayIx({ program, owner, margin }: MarginRef, { mint, tokenProgram }: Asset, amount: anchor.BN | "all"): Promise<TransactionInstruction> {
  const [reserve] = reservePda(mint);
  return program.methods
    .userRepayFromMargin(amount === "all" ? new anchor.BN(0) : amount, amount === "all")
    .accounts({
      authority: owner,
      marginAccount: margin,
      assetConfig: assetConfigPda(mint)[0],
      reserve,
      debtPosition: debtPositionPda(margin, reserve)[0],
      mint,
      marginVault: ata(margin, mint, tokenProgram),
      reserveVault: ata(reserve, mint, tokenProgram),
      tokenProgram,
    })
    .instruction();
}
