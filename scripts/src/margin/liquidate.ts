/** What a liquidator sends: the close-out of a whole margin. */
import { PublicKey } from "@solana/web3.js";
import { buildCloseOutAccounts, ChainAsset, LiquidityPosition } from "../devnet/positions";
import { eventAuthorityPda, PROGRAM_ID, protocolConfigPda } from "../lib/pda";
import { sendV0 } from "../lib/send";
import { MarginClientOptions } from "./client";

/**
 * The liquidator takes every token the margin holds, a pool's LP token like any other, and the NFT of every liquidity
 * position, and repays every debt in full. What an LP token or a position is a share of is then the liquidator's to take out
 * of the pool (`src/lp/`) and sell.
 */
export async function closeOut({ conn, wallet, program }: Pick<MarginClientOptions, "conn" | "wallet" | "program">, margin: PublicKey): Promise<{ signature: string; seized: ChainAsset[]; debts: ChainAsset[]; liquidity: LiquidityPosition[] }> {
  const { groups, settlement, oracles, createAccounts, seized, debts, liquidity } = await buildCloseOutAccounts(program, margin, wallet.publicKey);
  const ix = await program.methods
    .publicLiquidate(settlement.length)
    .accounts({ liquidator: wallet.publicKey, protocolConfig: protocolConfigPda()[0], marginAccount: margin, eventAuthority: eventAuthorityPda(), program: PROGRAM_ID } as any)
    .remainingAccounts([...groups, ...settlement, ...oracles])
    .instruction();
  // Sent first and on their own: next to the largest margin's accounts, the two programs that open the liquidator's token
  // accounts would not fit (`worstLiquidationAccounts`).
  if (createAccounts.length > 0) await sendV0(conn, wallet, createAccounts);
  const signature = await sendV0(conn, wallet, [ix]);
  return { signature, seized, debts, liquidity };
}
