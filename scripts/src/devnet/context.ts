/** What every `npm run devnet` command shares: its context, account reads and live debts. */
import * as anchor from "@coral-xyz/anchor";
import { PublicKey } from "@solana/web3.js";
import { agentAs, log } from "../lib/chain";
import { ata, toBigInt, tokenBalance } from "../lib/cli";
import { accrue, debtSharesToAssetsUp, RateCurve, ReserveLike } from "../lib/math";
import { debtPositionPda, priceBookPda, reservePda } from "../lib/pda";
import { refreshPricesOnFork } from "../fork/prices";

export interface Ctx {
  args: Record<string, string>;
  conn: anchor.web3.Connection;
  wallet: anchor.web3.Keypair;
  anchorWallet: anchor.Wallet;
  program: anchor.Program;
}

export type Command = (ctx: Ctx) => Promise<void>;

export const U128_MAX = new anchor.BN("340282366920938463463374607431768211455");
export const MODE_NAMES = ["Normal", "BorrowPaused", "WithdrawOnly", "Halted"];
export const RESERVE_STATUS_NAMES = ["Active", "SupplyOnly", "RepayOnly", "Frozen"];

/**
 * Makes the price of every asset in `config/fork.json` fresh on the fork. Only the feeds' keeper can post: with another
 * wallet, run `npm run keeper` next to it. `--no-refresh` skips this.
 */
export async function refreshOracles(ctx: Ctx): Promise<void> {
  if (ctx.args["no-refresh"]) return;
  log("refreshing oracles");
  await refreshPricesOnFork(ctx.conn, ctx.anchorWallet);
}

export async function fetchAccount(program: anchor.Program, name: string, address: PublicKey): Promise<any> {
  return (program.account as Record<string, { fetch(a: PublicKey): Promise<any> }>)[name].fetch(address);
}

export function rateCurveFromAccount(curve: any): RateCurve {
  return {
    linearCoeffWad: toBigInt(curve.linearCoeffWad),
    jumpCoeffWad: toBigInt(curve.jumpCoeffWad),
    rateMultiplierWad: toBigInt(curve.rateMultiplierWad),
  };
}

function reserveFromAccount(reserveAcc: any): ReserveLike {
  return {
    accountedLiquidityAssets: toBigInt(reserveAcc.accountedLiquidityAssets),
    totalBorrowAssets: toBigInt(reserveAcc.totalBorrowAssets),
    accruedProtocolFees: toBigInt(reserveAcc.accruedProtocolFees),
    interestRemainderWad: toBigInt(reserveAcc.interestRemainderWad),
    feeRemainder: toBigInt(reserveAcc.feeRemainder),
    lastUpdateTimestamp: toBigInt(reserveAcc.lastUpdateTimestamp),
    rateCurve: rateCurveFromAccount(reserveAcc.rateCurve),
    reserveFactorBps: reserveAcc.reserveFactorBps,
  };
}

/** The pool as the program would book it now: interest accrued up to the wall clock. */
export function liveAccrual(reserveAcc: any) {
  return accrue(reserveFromAccount(reserveAcc), BigInt(Math.floor(Date.now() / 1000)));
}

/** What a margin owes in `debt`'s token now, rounded up as the program rounds it. */
export async function liveDebt(program: anchor.Program, margin: PublicKey, mint: PublicKey): Promise<bigint> {
  const [reserve] = reservePda(mint);
  const reserveAcc = await fetchAccount(program, "reserve", reserve);
  const position = await fetchAccount(program, "debtPosition", debtPositionPda(margin, reserve)[0]);
  return debtSharesToAssetsUp(toBigInt(position.borrowShares), toBigInt(reserveAcc.totalBorrowShares), liveAccrual(reserveAcc).newTotalBorrowAssets);
}

/**
 * Warns before a close-out the liquidator may be unable to pay for: it repays every debt in full, from its account for
 * each debt token after the margin's own balance of that token. The transaction is simulated before it is sent, so a
 * short liquidator only gets a failed simulation; this says which token is short first.
 */
export async function warnIfShort(ctx: Ctx, margin: PublicKey, debts: { mint: PublicKey; tokenProgram: PublicKey }[]): Promise<void> {
  const { conn, program, wallet } = ctx;
  const balance = async (account: PublicKey) => ((await conn.getAccountInfo(account)) ? tokenBalance(conn, account) : 0n);
  for (const debt of debts) {
    const owed = await liveDebt(program, margin, debt.mint);
    const fromMargin = await balance(ata(margin, debt.mint, debt.tokenProgram));
    const held = await balance(ata(wallet.publicKey, debt.mint, debt.tokenProgram));
    const needed = owed > fromMargin ? owed - fromMargin : 0n;
    if (held < needed) {
      log("warning", `${debt.mint.toBase58()}: the liquidator holds ${held} base units; repaying this debt in full needs up to ${needed} more than the margin's own ${fromMargin}`);
    }
  }
}

/** The price book's entry for `mint`, as the CLI prints it. */
export async function priceSourceOf(ctx: Ctx, mint: PublicKey) {
  const oracle = agentAs(ctx.conn, ctx.wallet, "vanna_oracle");
  const book: any = await (oracle.account as any).priceBook.fetchNullable(priceBookPda());
  const source = book?.sources.slice(0, book.count).find((s: any) => s.mint.equals(mint));
  if (!source) return null;
  const c = source.config;
  return {
    kind: ["none", "pyth", "kamino", "coingecko", "lp"][source.kind] ?? `unknown ${source.kind}`,
    decimals: source.decimals,
    pythPrice: c.pythPrice.toBase58(),
    receiptAccount: c.receiptAccount.toBase58(),
    receiptProgram: c.receiptProgram.toBase58(),
    maxAgeSecs: c.maxAgeSecs,
    maxTwapDivergenceBps: c.maxTwapDivergenceBps,
    maxConfidenceBps: c.maxConfidenceBps,
  };
}
