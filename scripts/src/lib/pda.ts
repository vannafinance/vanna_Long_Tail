import { PublicKey } from "@solana/web3.js";
import { IDL, loadIdl } from "./chain";

/** The programs' ids, from their built IDLs (`declare_id!`), so no script restates them. */
export const PROGRAM_ID = new PublicKey(IDL.address);
export const ORACLE = new PublicKey(loadIdl("vanna_oracle").address);
export const VALIDATOR = new PublicKey(loadIdl("vanna_validator").address);

const enc = (s: string) => Buffer.from(s, "utf8");

export function protocolConfigPda(): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([enc("protocol")], PROGRAM_ID);
}

export function assetConfigPda(mint: PublicKey): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([enc("asset"), mint.toBuffer()], PROGRAM_ID);
}

export function reservePda(mint: PublicKey): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([enc("reserve"), mint.toBuffer()], PROGRAM_ID);
}

export function shareMintPda(mint: PublicKey): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([enc("share_mint"), mint.toBuffer()], PROGRAM_ID);
}

export function marginPda(authority: PublicKey): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([enc("margin"), authority.toBuffer()], PROGRAM_ID);
}

export function debtPositionPda(margin: PublicKey, reserve: PublicKey): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([enc("debt"), margin.toBuffer(), reserve.toBuffer()], PROGRAM_ID);
}

export function integrationPda(programId: PublicKey): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([enc("integration"), programId.toBuffer()], PROGRAM_ID);
}

/** The settings of a concentrated-liquidity pool whose positions count as collateral. */

export function programDataPda(): PublicKey {
  const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
  return PublicKey.findProgramAddressSync([PROGRAM_ID.toBuffer()], loader)[0];
}

export function eventAuthorityPda(): PublicKey {
  return PublicKey.findProgramAddressSync([enc("__event_authority")], PROGRAM_ID)[0];
}

export function priceBookPda(): PublicKey {
  return PublicKey.findProgramAddressSync([enc("price_book")], ORACLE)[0];
}

export function priceFeedPda(mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([enc("price"), mint.toBuffer()], ORACLE)[0];
}
