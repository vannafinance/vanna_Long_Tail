/** Titan's swap API, held to what the validator lets a margin run: one `swap_route_v3`, with no provider fee. */
import { createAssociatedTokenAccountIdempotentInstruction } from "@solana/spl-token";
import { AccountMeta, Connection, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { ata } from "../lib/cli";

export const TITAN = new PublicKey("T1TANpTeScyeqVzzgNViGDNrkQ6qHz9KrSBS4aNXvGT");
export const ATLAS = PublicKey.findProgramAddressSync([Buffer.from("atlas")], TITAN)[0];
const API = process.env.TITAN_API_URL ?? "https://portal.api.titan.exchange/api/v1";
const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";

const SWAP_ROUTE_V3 = 42;
const CONFIG = 1;
const KEEP_INPUT_ACCOUNT = 2;
/** `KEEP_OUTPUT_WSOL | KEEP_INPUT_ACCOUNT`: closes neither of the owner's token accounts. */
const KEEP_ACCOUNTS = 3;
const MINT_COUNT = 20;
const PROVIDER_FEE = 21;
const FIXED_LEN = 24;
const FIXED_ACCOUNTS = 12;
/** The fee account, the ledger and the slippage receiver: optional, and unset when they are Titan's own id. */
const OPTIONAL_ACCOUNTS = [9, 10, 11];

export interface TitanRoute {
  data: Buffer;
  accounts: AccountMeta[];
  lookupTables: PublicKey[];
  quotedOut: bigint;
}

interface TitanInstruction {
  p: string;
  a: { p: string; s: boolean; w: boolean }[];
  d: string;
}

interface TitanQuote {
  outAmount: number | string;
  instructions: TitanInstruction[];
  addressLookupTables?: string[];
}

export async function titanRoute(opts: {
  inputMint: PublicKey;
  outputMint: PublicKey;
  amount: bigint;
  owner: PublicKey;
  slippageBps: number;
  apiKey: string;
}): Promise<TitanRoute> {
  const params = new URLSearchParams({
    inputMint: opts.inputMint.toBase58(),
    outputMint: opts.outputMint.toBase58(),
    amount: opts.amount.toString(),
    userPublicKey: opts.owner.toBase58(),
    slippageBps: String(opts.slippageBps),
    providers: process.env.TITAN_PROVIDERS ?? "Titan",
    titanSwapVersion: "3",
    closeInputTokenAccount: "false",
    createOutputTokenAccount: "false",
    outputWsol: "true",
    numQuotes: "1",
  });
  const response = await fetch(`${API}/quote/swap?${params}`, { headers: { "x-api-key": opts.apiKey, Accept: "application/json" } });
  if (!response.ok) throw new Error(`Titan answered ${response.status}: ${await response.text()}`);
  const body = (await response.json()) as any;
  const quotes = (body.quotes ?? {}) as Record<string, TitanQuote>;
  const winner = body.metadata?.expectedWinner ?? body.metadata?.ExpectedWinner;
  const quote = quotes[winner] ?? Object.values(quotes)[0];
  if (!quote) throw new Error(`Titan returned no route: ${JSON.stringify(body.metadata ?? body)}`);

  const swaps = quote.instructions.filter((ix) => ix.p !== COMPUTE_BUDGET);
  if (swaps.length !== 1 || swaps[0].p !== TITAN.toBase58()) {
    throw new Error(`Titan returned ${swaps.map((ix) => ix.p).join(", ")}; a margin can run only one Titan swap instruction`);
  }
  const data = Buffer.from(swaps[0].d, "base64");
  if (data.length < FIXED_LEN || data[0] !== SWAP_ROUTE_V3) throw new Error(`Titan returned instruction ${data[0]}; the validator allows swap_route_v3 only`);
  if (data[CONFIG] !== KEEP_INPUT_ACCOUNT && data[CONFIG] !== KEEP_ACCOUNTS) throw new Error(`Titan route config ${data[CONFIG]}; the validator allows ${KEEP_ACCOUNTS} only`);
  if (data.readUInt16LE(PROVIDER_FEE) !== 0) throw new Error("Titan's route has a provider fee; the validator allows none");
  data[CONFIG] = KEEP_ACCOUNTS;

  const accounts = swaps[0].a.map((a) => ({ pubkey: new PublicKey(a.p), isSigner: false, isWritable: a.w }));
  if (accounts.length < FIXED_ACCOUNTS || !accounts[0].pubkey.equals(opts.owner) || !accounts[1].pubkey.equals(opts.owner)) {
    throw new Error("Titan's route is not built for the owner as payer and user");
  }
  // Titan names an account to receive what the swap gains over its quote; the owner keeps it when none is set.
  for (const i of OPTIONAL_ACCOUNTS) accounts[i] = { pubkey: TITAN, isSigner: false, isWritable: false };
  return {
    data,
    accounts,
    lookupTables: (quote.addressLookupTables ?? []).map((table) => new PublicKey(table)),
    quotedOut: BigInt(String(quote.outAmount)),
  };
}

/** Opens the token accounts of Titan's own atlas that a route passes through and that do not exist yet. */
export async function missingAtlasAccounts(conn: Pick<Connection, "getMultipleAccountsInfo">, payer: PublicKey, route: TitanRoute): Promise<TransactionInstruction[]> {
  const count = route.data[MINT_COUNT];
  const keys = (from: number) => route.accounts.slice(FIXED_ACCOUNTS + from, FIXED_ACCOUNTS + from + count).map((meta) => meta.pubkey);
  const [accounts, mints] = [keys(0), keys(count)];
  const infos = await conn.getMultipleAccountsInfo([...accounts, ...mints]);
  return accounts.flatMap((account, i) => {
    const mint = infos[count + i];
    if (infos[i] || !mint || !ata(ATLAS, mints[i], mint.owner).equals(account)) return [];
    return [createAssociatedTokenAccountIdempotentInstruction(payer, account, ATLAS, mints[i], mint.owner)];
  });
}
