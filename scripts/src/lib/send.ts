import {
  AddressLookupTableAccount,
  AddressLookupTableProgram,
  ComputeBudgetInstruction,
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";

const PACKET_DATA_SIZE = 1232;
/** The most compute units one transaction may use. */
export const MAX_UNITS = 1_400_000;
/**
 * What accruing interest can add to a simulated transaction: about 9,300 units a loan. A simulation skips it when the pool
 * was already brought up to date in the same second, and the transaction itself lands later.
 */
const ACCRUAL_UNITS = 30_000;

/** A transaction that a simulation refused, so it was never sent. */
export class SimulationFailed extends Error {
  constructor(reason: unknown, readonly logs: string[]) {
    super([`simulation failed: ${JSON.stringify(reason)}`, ...logs].join("\n"));
  }

  /** It needs more compute units than one transaction may use. */
  get outOfUnits(): boolean {
    return this.logs.some((line) => line.includes("exceeded CUs meter"));
  }

  /** A program other than `ours` refused it: a swap venue whose pools have moved since its quote, for one. */
  failedOutside(ours: readonly PublicKey[]): boolean {
    const failed = this.logs.flatMap((line) => /^Program (\w+) failed: /.exec(line)?.[1] ?? []);
    return failed.some((id) => !ours.some((program) => program.toBase58() === id));
  }
}

const isUnitLimit = (ix: TransactionInstruction) => ix.programId.equals(ComputeBudgetProgram.programId) && ComputeBudgetInstruction.decodeInstructionType(ix) === "SetComputeUnitLimit";

export function withUnitLimit(ixs: TransactionInstruction[], units = MAX_UNITS): TransactionInstruction[] {
  return ixs.some(isUnitLimit) ? ixs : [ComputeBudgetProgram.setComputeUnitLimit({ units }), ...ixs];
}

/**
 * The compute limit to send `tx` with: what a simulation of it uses and a fifth more, since the state may move meanwhile,
 * and room for the interest.
 */
async function unitsFor(conn: Connection, tx: VersionedTransaction): Promise<number> {
  const { value } = await conn.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true });
  if (value.err) throw new SimulationFailed(value.err, value.logs ?? []);
  return Math.min(MAX_UNITS, Math.ceil(value.unitsConsumed! * 1.2) + ACCRUAL_UNITS);
}

/**
 * Sends `ixs` in one transaction, with a lookup table of its own when they do not fit without. Its compute limit is what a
 * simulation says it needs, unless `ixs` set one. `extraSigners` sign only the transaction carrying `ixs` (e.g. a fresh
 * account an instruction creates).
 */
export async function sendV0(conn: Connection, wallet: Keypair, ixs: TransactionInstruction[], existing: AddressLookupTableAccount[] = [], extraSigners: Keypair[] = []): Promise<string> {
  const build = async (instructions: TransactionInstruction[], tables: AddressLookupTableAccount[], signers: Keypair[] = []) => {
    const message = new TransactionMessage({
      payerKey: wallet.publicKey,
      recentBlockhash: (await conn.getLatestBlockhash()).blockhash,
      instructions,
    }).compileToV0Message(tables);
    const tx = new VersionedTransaction(message);
    tx.sign([wallet, ...signers]);
    return tx;
  };
  const send = async (tx: VersionedTransaction) => {
    const sig = await conn.sendTransaction(tx);
    const result = await conn.confirmTransaction(sig, "confirmed");
    if (result.value.err) throw new Error(`transaction ${sig} failed: ${JSON.stringify(result.value.err)}`);
    return sig;
  };

  const limited = withUnitLimit(ixs);
  const finish = async (tables: AddressLookupTableAccount[]) => {
    const tx = await build(limited, tables, extraSigners);
    return send(limited === ixs ? tx : await build(withUnitLimit(ixs, await unitsFor(conn, tx)), tables, extraSigners));
  };
  const direct = await build(limited, existing, extraSigners).catch(() => null);
  if (direct && direct.serialize().length <= PACKET_DATA_SIZE) return finish(existing);

  const inExisting = (k: PublicKey) => existing.some((t) => t.state.addresses.some((a) => a.equals(k)));
  const keys: PublicKey[] = [];
  for (const ix of limited) {
    for (const k of [ix.programId, ...ix.keys.map((m) => m.pubkey)]) {
      if (!k.equals(wallet.publicKey) && !inExisting(k) && !keys.some((e) => e.equals(k))) keys.push(k);
    }
  }
  const [create, table] = AddressLookupTableProgram.createLookupTable({
    authority: wallet.publicKey,
    payer: wallet.publicKey,
    recentSlot: (await conn.getSlot("confirmed")) - 1,
  });
  await send(await build([create], []));
  for (let i = 0; i < keys.length; i += 25) {
    const extend = AddressLookupTableProgram.extendLookupTable({
      lookupTable: table,
      authority: wallet.publicKey,
      payer: wallet.publicKey,
      addresses: keys.slice(i, i + 25),
    });
    await send(await build([extend], []));
  }

  const extendedAt = await conn.getSlot("confirmed");
  while ((await conn.getSlot("confirmed")) <= extendedAt) await new Promise((r) => setTimeout(r, 200));
  const account = (await conn.getAddressLookupTable(table)).value;
  if (!account) throw new Error("lookup table not found");
  return finish([...existing, account]);
}
