/**
 * What the fork tests share: a fork that `npm run deploy` has set up from `config/fork.json`, with ANCHOR_WALLET that
 * deploy's admin (the feeds' keeper, and the liquidator here), prices a test can move, and margins with funds the fork
 * hands out.
 */
import assert from "node:assert/strict";
import * as anchor from "@coral-xyz/anchor";
import { getPdaTickArrayAddress, TICK_ARRAY_SIZE, TickArrayLayout } from "@raydium-io/raydium-sdk-v2";
import { createAssociatedTokenAccountIdempotentInstruction, TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import { Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { loadPools } from "../config/pools";
import { Token, tokenByMint, TOKENS, WSOL } from "../config/solana";
import { Ctx } from "../devnet/context";
import { MARGIN } from "../devnet/margin";
import { PriceKeeper } from "../keeper/keeper";
import { chainTime, EMA_PRICE_OFFSET, forkConnection, loadKeypair, PRICE_OFFSET, programAs, pythFeedAccount } from "../lib/chain";
import { ata, tokenBalance } from "../lib/cli";
import { CoinGecko } from "../lib/coingecko";
import { loadConfig, pythSpecOf } from "../lib/config";
import { loadEnv } from "../lib/env";
import { deepestPool, fetchPrices } from "../lib/feeds";
import { marginPda } from "../lib/pda";
import { PoolVaults, readPool } from "../lib/pools";
import { sendV0 } from "../lib/send";
import { MarginClient } from "../margin/client";
import { getHealth } from "../margin/health";
import { LpClient } from "../margin/lp";
import { JupiterAdapter } from "../swap/jupiter";
import { RaydiumAdapter } from "../swap/raydium";
import { SwapRouter } from "../swap/router";
import { SwapAdapter } from "../swap/types";
import { syncPricesOnFork } from "./prices";
import { callForkCheatcode, setAccount } from "./pyth";
import { forkClientOptions, JUPITER_DEXES } from "./swaps";

const { BN } = anchor;
export const conn = forkConnection();
export const admin = loadKeypair();
export const cfg = loadConfig("fork");
loadEnv();
/** The API itself when `.env` has a key, as the keeper runs, and its keyless public one otherwise. */
export const coingecko = new CoinGecko();
export const SLIPPAGE_BPS = 100;
/** Prices are good for 120 seconds; a test that needs them starts with at least half of that left. */
const REFRESH_AFTER_MS = 60_000;
const TOKEN_AMOUNT = 64;
/** Where a CLMM pool keeps its tick spacing, its active liquidity, the square root of its price and its tick. */
const CLMM = { tickSpacing: 235, liquidity: 237, sqrtPriceX64: 253, tick: 269 };

/** What a test multiplies a token's price by: at CoinGecko, in its deepest pool, and at Pyth. */
export interface Factors {
  coingecko?: number;
  pool?: number;
  pyth?: number;
}
const moved = new Map<string, Factors>();
const keeper = new PriceKeeper({
  conn,
  signer: admin,
  mints: TOKENS.map((token) => token.mint),
  now: () => chainTime(conn),
  log: () => {},
  coingecko: {
    tokenPrices: async (mints) => {
      const prices = await fetchPrices(coingecko, conn, mints, await chainTime(conn));
      for (const [mint, { coingecko: factor = 1 }] of moved) prices.set(mint, (Number(prices.get(mint)) * factor).toFixed(12));
      return prices;
    },
    marketPrices: () => assert.fail("every token has a price"),
    coinId: () => assert.fail("only the cross-check asks"),
    simplePrices: () => assert.fail("only the cross-check asks"),
  },
  crossCheck: false,
});
let pricedAt = 0;

export async function freshPrices(force = false): Promise<void> {
  if (!force && Date.now() - pricedAt < REFRESH_AFTER_MS) return;
  await quietly(() => syncPricesOnFork(conn, new anchor.Wallet(admin), cfg));
  for (const [mint, { pool = 1, pyth = 1 }] of moved) {
    const token = tokenByMint(new PublicKey(mint));
    if (pool !== 1) await movePool(token, pool);
    if (pyth !== 1) await movePyth(token, pyth);
  }
  const { missed } = await keeper.round();
  assert.deepEqual(missed, []);
  pricedAt = Date.now();
}

/** Sets a token's price, at CoinGecko and in its pool alike unless told otherwise. */
export async function movePrice(token: Token, factor: number, poolFactor = factor): Promise<void> {
  await movePrices([[token, { coingecko: factor, pool: poolFactor }]]);
}

/** Sets several prices at once, each source on its own. */
export async function movePrices(changes: [Token, Factors][]): Promise<void> {
  for (const [token, factors] of changes) moved.set(token.mint.toBase58(), factors);
  await freshPrices(true);
}

/** Moves SOL alone, against USDC. The pools the other tokens have against SOL stay as they are. */
export async function moveSol(factor: number): Promise<void> {
  await movePrices([[WSOL, { coingecko: factor, pool: factor, pyth: factor }]]);
}

export async function restorePrices(): Promise<void> {
  moved.clear();
  await freshPrices(true);
}

/** Moves a token's deepest pool to `factor` times its price. */
export async function movePool(token: Token, factor: number): Promise<void> {
  const address = new PublicKey(deepestPool(loadPools(), token.mint)!.pool);
  const pool = readPool(await conn.getAccountInfo(address))!;
  if (pool.dex.poolType === "clmm") await moveClmm(address, pool, pool.mints[0].equals(token.mint) ? factor : 1 / factor);
  else await moveConstantProduct(pool, token, factor);
}

/** As trades up or down to the new price would: every tick on the way adds its liquidity to the pool's, or takes it out. */
async function moveClmm(address: PublicKey, pool: PoolVaults, factor: number): Promise<void> {
  const account = (await conn.getAccountInfo(address))!;
  const data = Buffer.from(account.data);
  const u128 = (at: number) => data.readBigUInt64LE(at) + (data.readBigUInt64LE(at + 8) << 64n);
  const write = (value: bigint, at: number) => {
    data.writeBigUInt64LE(value & ((1n << 64n) - 1n), at);
    data.writeBigUInt64LE(value >> 64n, at + 8);
  };
  const sqrtPriceX64 = (u128(CLMM.sqrtPriceX64) * BigInt(Math.round(Math.sqrt(factor) * 1e15))) / 1_000_000_000_000_000n;
  const from = data.readInt32LE(CLMM.tick);
  const to = Math.floor((2 * Math.log(Number(sqrtPriceX64) / 2 ** 64)) / Math.log(1.0001));
  const [low, high] = [Math.min(from, to), Math.max(from, to)];

  const span = data.readUInt16LE(CLMM.tickSpacing) * TICK_ARRAY_SIZE;
  const arrays: PublicKey[] = [];
  for (let start = Math.floor(low / span) * span; start <= high; start += span) arrays.push(getPdaTickArrayAddress(pool.dex.program, address, start).publicKey);
  let crossed = 0n;
  for (let i = 0; i < arrays.length; i += 100) {
    for (const array of await conn.getMultipleAccountsInfo(arrays.slice(i, i + 100))) {
      if (!array) continue;
      for (const { tick, liquidityNet } of TickArrayLayout.decode(array.data).ticks) if (tick > low && tick <= high) crossed += BigInt(liquidityNet.toString());
    }
  }
  write(u128(CLMM.liquidity) + (to > from ? crossed : -crossed), CLMM.liquidity);
  write(sqrtPriceX64, CLMM.sqrtPriceX64);
  data.writeInt32LE(to, CLMM.tick);
  await setAccount(conn, address, account.lamports, data, account.owner);
}

/** As traders would: less of one token, more of the other. */
async function moveConstantProduct(pool: PoolVaults, token: Token, factor: number): Promise<void> {
  for (const [side, vault] of pool.vaults.entries()) {
    const isToken = pool.mints[side].equals(token.mint);
    const account = (await conn.getAccountInfo(vault))!;
    const held = account.data.readBigUInt64LE(TOKEN_AMOUNT);
    // Rounded up: an AMM v4 pool refuses to work once the product of its reserves has shrunk.
    const next = (held * BigInt(Math.ceil(Math.sqrt(isToken ? 1 / factor : factor) * 1e12))) / 1_000_000_000_000n + 1n;
    const data = Buffer.from(account.data);
    data.writeBigUInt64LE(next, TOKEN_AMOUNT);
    // A wrapped SOL account holds its balance in lamports too.
    const lamports = pool.mints[side].equals(WSOL.mint) ? account.lamports - Number(held - next) : account.lamports;
    await setAccount(conn, vault, lamports, data, account.owner);
  }
}

/** The Pyth account a token's feed is checked against. */
export function pythAccountOf(token: Token): PublicKey | undefined {
  const asset = Object.values(cfg.assets).find(({ mint }) => mint === token.mint.toBase58())!;
  const { pyth } = pythSpecOf(cfg, asset.oracle);
  return pyth ? pythFeedAccount(pyth) : undefined;
}

async function movePyth(token: Token, factor: number): Promise<void> {
  const address = pythAccountOf(token)!;
  const account = (await conn.getAccountInfo(address))!;
  const data = Buffer.from(account.data);
  for (const at of [PRICE_OFFSET, EMA_PRICE_OFFSET]) data.writeBigInt64LE(BigInt(Math.round(Number(data.readBigInt64LE(at)) * factor)), at);
  await setAccount(conn, address, account.lamports, data, account.owner);
}

/** Runs something whose progress lines would drown the tests'. */
export async function quietly<T>(run: () => Promise<T>): Promise<T> {
  const [log, warn] = [console.log, console.warn];
  console.log = console.warn = () => {};
  try {
    return await run();
  } finally {
    [console.log, console.warn] = [log, warn];
  }
}

export async function fund(owner: PublicKey, token: Token, amount: number): Promise<void> {
  if (token.tokenProgram?.equals(TOKEN_2022_PROGRAM_ID)) return fundToken2022(owner, token, amount);
  await callForkCheatcode(conn.rpcEndpoint, "surfnet_setTokenAccount", [owner.toBase58(), token.mint.toBase58(), { amount: Math.round(amount * 10 ** token.decimals) }]);
}

/** The token's own program opens the account, since each of the mint's extensions adds to it. Then its balance is set. */
async function fundToken2022(owner: PublicKey, { mint, decimals, tokenProgram }: Token, amount: number): Promise<void> {
  const address = ata(owner, mint, tokenProgram);
  if (!(await conn.getAccountInfo(address))) await sendV0(conn, admin, [createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, address, owner, mint, tokenProgram)]);
  const account = (await conn.getAccountInfo(address))!;
  const data = Buffer.from(account.data);
  data.writeBigUInt64LE(BigInt(Math.round(amount * 10 ** decimals)), TOKEN_AMOUNT);
  await setAccount(conn, address, account.lamports, data, account.owner);
}

export async function newWallet(): Promise<Keypair> {
  const wallet = Keypair.generate();
  await conn.confirmTransaction(await conn.requestAirdrop(wallet.publicKey, 10 * LAMPORTS_PER_SOL), "confirmed");
  return wallet;
}

export const balance = (owner: PublicKey, token: Token) => tokenBalance(conn, ata(owner, token.mint, token.tokenProgram)).catch(() => 0n);
export const units = (token: Token, amount: number) => new BN(Math.round(amount * 10 ** token.decimals));
export const ctxOf = (wallet: Keypair, args: Record<string, string>): Ctx => ({ args: { ...args, "no-refresh": "true" }, conn, wallet, anchorWallet: new anchor.Wallet(wallet), program: programAs(conn, wallet) });

/** A margin and the CLI's own commands on it, so these tests send what a user would. */
export async function openMargin(router?: SwapRouter) {
  const wallet = await newWallet();
  const program = programAs(conn, wallet);
  const [margin] = marginPda(wallet.publicKey);
  const run = (command: string, args: Record<string, string> = {}) => quietly(() => MARGIN[command](ctxOf(wallet, args)));
  await run("create-margin");
  const deposit = async (token: Token, amount: number) => {
    await fund(wallet.publicKey, token, amount);
    await run("deposit-collateral", { asset: assetOf(token), amount: String(amount) });
  };
  const options = forkClientOptions(conn, wallet, program, router);
  return { wallet, program, margin, run, deposit, options, client: new MarginClient(options), lp: new LpClient(options), health: () => getHealth(program, margin) };
}
export const assetOf = (token: Token) => token.symbol.toLowerCase();

/** Fails unless `action` does, for the reason given. Looks in the program's logs, where Anchor names its errors. */
export async function refused(action: Promise<unknown>, reason: RegExp): Promise<void> {
  const error: any = await action.then(
    () => assert.fail(`expected ${reason}, and it went through`),
    (caught) => caught,
  );
  const text = [error.message, ...(error.logs ?? error.transactionLogs ?? [])].join("\n");
  assert.match(text, reason);
}

const programNames = new Map<string, string>([
  ["JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4", "Jupiter v6"],
  ["675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8", "Raydium AMM v4"],
  ["CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK", "Raydium CLMM"],
  ["CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C", "Raydium CPMM"],
  ["whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc", "Orca Whirlpool"],
  ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "Token Program"],
  ["ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", "Associated Token Program"],
  ["ComputeBudget111111111111111111111111111111", "Compute Budget"],
  ["11111111111111111111111111111111", "System Program"],
  ["2vApxAFwQD3qJURRFMK9HAvgTeUm5EZQizRCmqybdoJs", "Vanna credit layer"],
  ["DTejwb1dbspgxadC9AWbtydYEMYTpAQGPrFLxbwGW2Rb", "Vanna oracle"],
  ["AYCQpHukxSvz4bsGWpyZwGB8fYx59g7ydQ7hjdvoLtFR", "Vanna validator"],
]);

/** What an explorer's page shows for a transaction: the calls in it, and whose token balances moved. */
export async function printTransaction(title: string, signature: string, owner: PublicKey): Promise<void> {
  const tx = await conn.getTransaction(signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
  assert.ok(tx?.meta, `transaction ${signature} not found`);
  console.log(`\n  ── ${title}\n  Signature  ${signature}\n  Block      ${tx.slot}\n  Result     ${tx.meta.err ? JSON.stringify(tx.meta.err) : "Success"}`);
  console.log(`  Fee        ${tx.meta.fee / LAMPORTS_PER_SOL} SOL, ${tx.meta.computeUnitsConsumed} compute units\n  Programs`);
  for (const line of tx.meta.logMessages ?? []) {
    const call = /^Program (\w+) invoke \[(\d+)\]$/.exec(line);
    const instruction = /^Program log: Instruction: (\w+)$/.exec(line);
    if (call) console.log(`  ${"  ".repeat(Number(call[2]))}${programNames.get(call[1]) ?? call[1]}`);
    else if (instruction) console.log(`             · ${instruction[1]}`);
  }
  console.log("  Token balance changes");
  const { preTokenBalances: pre, postTokenBalances: post } = tx.meta;
  for (const after of post ?? []) {
    const earlier = pre?.find((entry) => entry.accountIndex === after.accountIndex);
    // Surfpool mixes up the decimals of earlier balances when the transaction opens an account. The amounts are right.
    const change = BigInt(after.uiTokenAmount.amount) - BigInt(earlier?.uiTokenAmount.amount ?? 0);
    const token = TOKENS.find((t) => t.mint.toBase58() === after.mint);
    if (change === 0n || !token) continue;
    console.log(`    ${after.owner === owner.toBase58() ? "margin account" : after.owner}  ${change > 0n ? "+" : ""}${Number(change) / 10 ** token.decimals} ${token.symbol}`);
  }
}

export const adapters: Record<"raydium" | "jupiter", SwapAdapter> = {
  raydium: new RaydiumAdapter(conn),
  jupiter: new JupiterAdapter({ dexes: JUPITER_DEXES }),
};
