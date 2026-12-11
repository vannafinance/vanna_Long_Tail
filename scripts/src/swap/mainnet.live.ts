/**
 * `npm run test:mainnet`: quote, build and simulate, against mainnet as it is now. Nothing is signed or sent. Each
 * simulation wraps a little SOL of the current slot leader's, an account that always holds some, then swaps.
 */
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { BN } from "@coral-xyz/anchor";
import { createAssociatedTokenAccountIdempotentInstruction, createSyncNativeInstruction } from "@solana/spl-token";
import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { loadPools, PoolEntry } from "../config/pools";
import { BOME, DEX_PROGRAMS, JUP, POPCAT, RAY, runStartupChecks, Token, tokenByMint, USDC, WIF, WSOL } from "../config/solana";
import { ata } from "../lib/cli";
import { mainnetConnection } from "../lib/env";
import { JupiterAdapter } from "./jupiter";
import { RaydiumAdapter } from "./raydium";
import { createRouter } from "./router";
import { Quote, SwapAdapter, SwapInstructions } from "./types";

const conn = mainnetConnection();
/** About 30 cents, which the thinnest pool in the file takes without a visible price change. */
const LAMPORTS = new BN(5_000_000);
const SLIPPAGE_BPS = 100;
/** A round trip simulates two swaps in one transaction, so each route may take no more than its share of it. */
const MAX_ACCOUNTS = 24;
let owner: PublicKey;

before(async () => {
  await runStartupChecks(conn);
  owner = new PublicKey(await conn.getSlotLeader());
});

/** Runs `swaps` after wrapping `LAMPORTS`, and returns what the owner's `output` account gains over the last one. */
async function simulate(swaps: SwapInstructions[], output: Token): Promise<bigint> {
  const wsol = ata(owner, WSOL.mint);
  const account = ata(owner, output.mint);
  const ixs: TransactionInstruction[] = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
    createAssociatedTokenAccountIdempotentInstruction(owner, wsol, owner, WSOL.mint),
    SystemProgram.transfer({ fromPubkey: owner, toPubkey: wsol, lamports: LAMPORTS.toNumber() }),
    createSyncNativeInstruction(wsol),
  ];
  const tables = await Promise.all(swaps.flatMap((swap) => swap.lookupTables).map((table) => conn.getAddressLookupTable(table)));
  const run = async (instructions: TransactionInstruction[]) => {
    const message = new TransactionMessage({ payerKey: owner, recentBlockhash: PublicKey.default.toBase58(), instructions }).compileToV0Message(
      tables.flatMap((table): AddressLookupTableAccount[] => (table.value ? [table.value] : [])),
    );
    const { value } = await conn.simulateTransaction(new VersionedTransaction(message), {
      sigVerify: false,
      replaceRecentBlockhash: true,
      accounts: { encoding: "base64", addresses: [account.toBase58()] },
    });
    assert.equal(value.err, null, `${JSON.stringify(value.err)}\n${value.logs?.slice(-8).join("\n")}`);
    const data = value.accounts?.[0]?.data;
    return data ? Buffer.from(data[0], "base64").readBigUInt64LE(64) : 0n;
  };
  const last = swaps[swaps.length - 1];
  const earlier = swaps.slice(0, -1).flatMap((swap) => swap.ixs);
  const open = last.ixs.filter((ix) => ix !== last.swap);
  return (await run([...ixs, ...earlier, ...open, last.swap])) - (await run([...ixs, ...earlier, ...open]));
}

async function quoteAndBuild(adapter: SwapAdapter, input: Token, output: Token, amountIn: BN): Promise<[Quote, SwapInstructions]> {
  const quote = await adapter.quote({ inputMint: input.mint, outputMint: output.mint, amountIn, slippageBps: SLIPPAGE_BPS, owner, maxAccounts: MAX_ACCOUNTS });
  assert.ok(quote, `${adapter.venue} gave no quote for ${input.symbol} to ${output.symbol}`);
  return [quote, await adapter.buildSwapIxs(quote, owner)];
}

function check(quote: Quote, received: bigint, input: Token, output: Token): void {
  const line = `${quote.venue} ${quote.poolType ?? ""} ${input.symbol} to ${output.symbol}: quoted ${quote.outAmount}, at least ${quote.minOut}, simulated ${received}`;
  console.log(`  ${line}; impact ${quote.priceImpactBps} bps, fee ${quote.feeAmount}`);
  assert.ok(received >= BigInt(quote.minOut.toString()), line);
  assert.ok(quote.minOut.lte(quote.outAmount) && quote.feeAmount.lt(quote.outAmount));
}

/**
 * One of a pool's tokens into the other and back, each held to its quote's minimum. `LAMPORTS` buy the first of them in
 * `through` when it is not SOL.
 */
async function roundTrip(adapter: SwapAdapter, token: Token, start = WSOL, through = adapter): Promise<void> {
  const [bought, boughtIxs] = start === WSOL ? [LAMPORTS, []] : await quoteAndBuild(through, WSOL, start, LAMPORTS).then(([quote, ixs]) => [quote.minOut, [ixs]] as const);
  const [buy, buyIxs] = await quoteAndBuild(adapter, start, token, bought);
  check(buy, await simulate([...boughtIxs, buyIxs], token), start, token);
  const [sell, sellIxs] = await quoteAndBuild(adapter, token, start, buy.minOut);
  check(sell, await simulate([...boughtIxs, buyIxs, sellIxs], start), token, start);
}

const pools = loadPools();
for (const entry of pools) {
  const pair = [entry.mint, entry.quoteMint].map((mint) => tokenByMint(new PublicKey(mint)));
  test(`raydium ${entry.poolType}, ${pair.map(({ symbol }) => symbol).join("/")} in pools.json`, async () => {
    const start = pair.includes(WSOL) ? WSOL : pair[1];
    await roundTrip(new RaydiumAdapter(conn, [entry]), pair.find((token) => token !== start)!, start, new RaydiumAdapter(conn, pools));
  });
}

/** The pool type no configured token has as its deepest pool. */
test("raydium cpmm, a small SOL/USDC pool", async () => {
  const entry: PoolEntry = {
    mint: WSOL.mint.toBase58(),
    symbol: WSOL.symbol,
    poolType: "cpmm",
    program: DEX_PROGRAMS.find((dex) => dex.poolType === "cpmm")!.program.toBase58(),
    pool: "47hq28mcL7q5GhBg7epyGF2dnuJd4MKFt8QhT7CzYUp4",
    quoteMint: USDC.mint.toBase58(),
    reserveUsd: 0,
    thinSideUsd: 0,
    updatedAt: "",
  };
  await roundTrip(new RaydiumAdapter(conn, [entry]), USDC);
});

for (const token of [BOME, WIF, JUP, POPCAT, RAY, USDC]) {
  test(`jupiter, ${token.symbol}`, () => roundTrip(new JupiterAdapter(), token));
}

const router = createRouter(conn, { timeoutMs: 15_000 });
for (const { mint, symbol } of [BOME, WIF, JUP, POPCAT, RAY]) {
  test(`the router compares every venue for ${symbol} against USDC, both ways`, async () => {
    const buy = await router.route({ inputMint: USDC.mint, outputMint: mint, amountIn: new BN(10_000_000), owner });
    const sell = await router.route({ inputMint: mint, outputMint: USDC.mint, amountIn: buy.best!.minOut, owner });
    for (const { best, all } of [buy, sell]) {
      assert.ok(best && all.every((quote) => quote.outAmount.lte(best.outAmount)));
      assert.ok(all.some((quote) => quote.venue === "jupiter") && all.some((quote) => quote.venue === "raydium"));
    }
  });
}
