/** What a margin's flows share: steps that go in one transaction when they fit, so they all happen or none of them. */
import { AddressLookupTableAccount, Keypair, PublicKey, TransactionInstruction, TransactionMessage } from "@solana/web3.js";
import { sendV0, SimulationFailed, withUnitLimit } from "../lib/send";
import { lookupTables, MarginClientOptions, MAX_ACCOUNTS } from "./client";

/** What one transaction may weigh. */
const MAX_BYTES = 1_232;

/** One thing a flow does. Built again right before it is sent when the steps go one at a time. */
export interface Step {
  name: string;
  build(): Promise<Built>;
}

export interface Built {
  ixs: TransactionInstruction[];
  tables?: PublicKey[];
  /** Keys of accounts it creates. They sign its transaction next to the wallet. */
  signers?: Keypair[];
}

export interface Sent {
  /** The names of the steps in each transaction, and its signature. */
  transactions: { steps: string[]; signature: string }[];
}

/** Sends the steps in one transaction when they fit, and one at a time when they do not. */
export async function runSteps({ conn, wallet }: Pick<MarginClientOptions, "conn" | "wallet">, steps: Step[]): Promise<Sent> {
  const ixsOf = (built: Built[]) => once(built.flatMap(({ ixs }) => ixs));
  const send = async (batch: Step[], built: Built[]) => {
    const signature = await sendV0(conn, wallet, ixsOf(built), await lookupTables(conn, built.flatMap(({ tables = [] }) => tables)), built.flatMap(({ signers = [] }) => signers));
    return { steps: batch.map(({ name }) => name), signature };
  };
  const built: Built[] = [];
  for (const step of steps) built.push(await step.build());
  if (steps.length === 1 || fitsOneTransaction(wallet.publicKey, withUnitLimit(ixsOf(built)))) {
    try {
      return { transactions: [await send(steps, built)] };
    } catch (error) {
      if (steps.length === 1 || !(error instanceof SimulationFailed && error.outOfUnits)) throw error;
    }
  }
  const transactions: Sent["transactions"] = [];
  for (const step of steps) {
    try {
      transactions.push(await send([step], [await step.build()]));
    } catch (error) {
      const done = transactions.flatMap((transaction) => transaction.steps).join(", ") || "nothing";
      throw Object.assign(new Error(`"${step.name}" failed after these went through: ${done}. The margin is within its limits. ${(error as Error).message}`), { cause: error, logs: (error as any).logs, transactions });
    }
  }
  return { transactions };
}

/** Without repeats: several steps may open the same token account. */
function once(ixs: TransactionInstruction[]): TransactionInstruction[] {
  const seen = new Set<string>();
  return ixs.filter((ix) => {
    const id = [ix.programId.toBase58(), ...ix.keys.map(({ pubkey }) => pubkey.toBase58()), ix.data.toString("hex")].join();
    return !seen.has(id) && seen.add(id);
  });
}

/** Whether one transaction can hold all of `ixs`, with every account a lookup table can hold in one. */
export function fitsOneTransaction(payer: PublicKey, ixs: TransactionInstruction[]): boolean {
  const keys = new Map([payer, ...ixs.flatMap((ix) => [ix.programId, ...ix.keys.map(({ pubkey }) => pubkey)])].map((key) => [key.toBase58(), key]));
  if (keys.size > MAX_ACCOUNTS) return false;
  const state = { deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, addresses: [...keys.values()] };
  const table = new AddressLookupTableAccount({ key: PublicKey.default, state });
  const message = new TransactionMessage({ payerKey: payer, recentBlockhash: PublicKey.default.toBase58(), instructions: ixs }).compileToV0Message([table]);
  try {
    return 1 + 64 * message.header.numRequiredSignatures + message.serialize().length <= MAX_BYTES;
  } catch {
    return false;
  }
}
