/**
 * Every account of one of the core's types: the assets it knows, the pools it lists. Only a scan of the whole program
 * finds them, which RPCs limit harder than any other call, and only the admin ever adds one. So the addresses of a scan
 * are kept for a minute, and each call reads just those accounts again.
 */
import * as anchor from "@coral-xyz/anchor";
import { PublicKey } from "@solana/web3.js";

const KEEP_MS = 60_000;
const scans = new Map<string, { at: number; addresses: PublicKey[] }>();

async function addressesOf(program: anchor.Program, type: string, now: number): Promise<PublicKey[]> {
  const { connection } = program.provider;
  const key = [connection.rpcEndpoint, program.programId.toBase58(), type].join();
  const kept = scans.get(key);
  if (kept && now - kept.at < KEEP_MS) return kept.addresses;
  const { offset, bytes } = program.coder.accounts.memcmp(type);
  try {
    const found = await connection.getProgramAccounts(program.programId, { dataSlice: { offset: 0, length: 0 }, filters: [{ memcmp: { offset, bytes } }] });
    const addresses = found.map(({ pubkey }) => pubkey);
    scans.set(key, { at: now, addresses });
    return addresses;
  } catch (error) {
    // What was there a while ago still is: the core closes none of these accounts.
    if (kept) return kept.addresses;
    throw error;
  }
}

export async function fetchEvery(program: anchor.Program, type: string, now = Date.now()): Promise<{ publicKey: PublicKey; account: any }[]> {
  const addresses = await addressesOf(program, type, now);
  const accounts: any[] = await (program.account as Record<string, { fetchMultiple(addresses: PublicKey[]): Promise<any[]> }>)[type].fetchMultiple(addresses);
  return accounts.flatMap((account, i) => (account ? [{ publicKey: addresses[i], account }] : []));
}
