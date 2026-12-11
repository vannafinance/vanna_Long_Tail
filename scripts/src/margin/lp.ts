/**
 * Liquidity for a margin account: add to a pool, take it out, and the two flows built from them, `openLeveraged` and
 * `closeLeveraged`. Each step is the pool's own instruction through `margin_execute`, and what it leaves in the margin is
 * the pool's LP token, collateral like any other. Everything a flow does goes in one transaction when it fits, so it all
 * happens or none of it. When it does not fit, the steps go one at a time, and the program itself holds the margin to its
 * limits after each.
 */
import * as anchor from "@coral-xyz/anchor";
import { AddressLookupTableAccount, PublicKey, TransactionInstruction, TransactionMessage } from "@solana/web3.js";
import { tokenByMint, USDC, USDT, WSOL } from "../config/solana";
import { fetchAccount } from "../devnet/context";
import { ChainAsset, RemainingOptions } from "../devnet/positions";
import { ata, tokenBalance } from "../lib/cli";
import { assetConfigPda } from "../lib/pda";
import { PoolVaults, readPool } from "../lib/pools";
import { sendV0, SimulationFailed, withUnitLimit } from "../lib/send";
import { AddQuote, Pair, RaydiumLp } from "../lp/raydium";
import { DEFAULT_SLIPPAGE_BPS, Quote } from "../swap/types";
import { lookupTables, MarginClient, MarginClientOptions, MAX_ACCOUNTS } from "./client";
import { Balance, fetchBalances, fetchLimits, getHealth, Health, priceBalances } from "./health";
import { borrowIx, executeIx, MarginRef, repayIx } from "./instructions";
import { LeveragedLpPreview, previewOf, UnitPrices } from "./preview";

const { BN } = anchor;
type BN = anchor.BN;
type Asset = Pick<ChainAsset, "mint" | "tokenProgram">;

const ZERO = new BN(0);

/** A pool with an LP token, as the chain has it. */
type Pool = Pick<PoolVaults, "mints"> & { pool: PublicKey; lpMint: PublicKey };

export interface AddLiquidityParams {
  marginAccount: PublicKey;
  pool: PublicKey;
  /** The most of each of the pool's tokens, in its own order, that the margin puts in. One may be missing. */
  amountA?: BN;
  amountB?: BN;
  slippageBps?: number;
}

export interface OpenLeveragedParams {
  marginAccount: PublicKey;
  pool: PublicKey;
  /** The token to borrow: USDC, USDT or wSOL. */
  debtMint: PublicKey;
  /** How much of that same token the margin already holds and puts in as its own. */
  equity: BN;
  /** Total liquidity over equity, from 1 to 3. */
  leverage: number;
  slippageBps?: number;
}

export interface CloseLeveragedParams {
  marginAccount: PublicKey;
  pool: PublicKey;
  /** The debt to repay, and the token everything that came out is swapped into. */
  debtMint: PublicKey;
  slippageBps?: number;
}

/** One thing a flow does. Built again right before it is sent when the steps go one at a time. */
interface Step {
  name: string;
  build(): Promise<Built>;
}

interface Built {
  ixs: TransactionInstruction[];
  tables?: PublicKey[];
}

export interface Sent {
  /** The names of the steps in each transaction, and its signature. */
  transactions: { steps: string[]; signature: string }[];
}

interface OpenPlan extends Omit<OpenLeveragedParams, "pool"> {
  pool: Pool;
  borrow: BN;
  swaps: Quote[];
  limits: Pair<BN>;
  deposit: AddQuote;
}

const BPS = 10_000;
/** What is left of a token is worth selling from here up: less would hardly pay for the transaction. */
const MIN_SALE_USD = 0.1;
/** What one transaction may weigh. */
const MAX_BYTES = 1_232;

export class LpClient {
  private readonly swaps: MarginClient;
  private readonly raydium: RaydiumLp;

  constructor(private readonly options: MarginClientOptions) {
    this.swaps = new MarginClient(options);
    this.raydium = new RaydiumLp(options.conn);
  }

  /** Adds liquidity with tokens the margin holds. The pool's LP tokens come into the margin. */
  async add({ marginAccount, pool, amountA, amountB, slippageBps = DEFAULT_SLIPPAGE_BPS }: AddLiquidityParams): Promise<Sent> {
    return this.run([this.addStep(marginAccount, await this.poolAt(pool), { amountA, amountB, slippageBps })]);
  }

  /** Turns `bps` of the margin's LP tokens back into the pool's two tokens, which come into the margin. */
  async remove({ marginAccount, pool, bps, slippageBps = DEFAULT_SLIPPAGE_BPS }: { marginAccount: PublicKey; pool: PublicKey; bps: number; slippageBps?: number }): Promise<Sent> {
    return this.run([(await this.removeStep(marginAccount, await this.poolAt(pool), bps, slippageBps)).step]);
  }

  /** What `openLeveraged` would leave behind at the prices and the pool's state now. Sends nothing. */
  async previewLeveraged(params: OpenLeveragedParams): Promise<LeveragedLpPreview> {
    return this.preview(await this.planOpen(params));
  }

  /**
   * Borrows `leverage - 1` times the equity, swaps it all to the pool's two tokens in the pool's own ratio, and adds them.
   * The program refuses the borrow over 3x, and the liquidity if it leaves the health factor under 1.45.
   */
  async openLeveraged(params: OpenLeveragedParams): Promise<Sent & { preview: LeveragedLpPreview; health: Health }> {
    const plan = await this.planOpen(params);
    const { marginAccount, debtMint, borrow, swaps, pool, limits, slippageBps = DEFAULT_SLIPPAGE_BPS } = plan;
    const preview = await this.preview(plan);
    const { program } = this.options;
    const debt = await this.assetOf(debtMint);
    const owed = borrow.isZero() ? {} : { owed: [debtMint] };
    const steps: Step[] = [];
    if (!borrow.isZero()) steps.push({ name: "borrow", build: async () => ({ ixs: [await borrowIx(this.ref(marginAccount), debt, borrow)] }) });
    steps.push(...swaps.map((quote) => this.swapStep(marginAccount, quote, owed)));
    steps.push(this.addStep(marginAccount, pool, { amountA: limits[0], amountB: limits[1], slippageBps }, owed));
    const sent = await this.run(steps);
    return { ...sent, preview, health: await getHealth(program, marginAccount) };
  }

  /**
   * Takes the liquidity out of the pool, swaps both tokens to the debt's, and repays. What is left stays in the margin as
   * collateral. A pool only promises its amounts to within the slippage, so the first swaps sell what is sure to come
   * out. Once the debt is gone, a second round sells what came on top of that.
   *
   * When the pool paid some of the debt's own token, that repays first: it raises the health factor, which a swap, with its
   * fee, must leave at the borrow line or above. Taking liquidity out loses nothing, so it also works under that line.
   */
  async closeLeveraged({ marginAccount, pool: address, debtMint, slippageBps = DEFAULT_SLIPPAGE_BPS }: CloseLeveragedParams): Promise<Sent & { health: Health; debtLeft: bigint }> {
    const { program } = this.options;
    const pool = await this.poolAt(address);
    const { hub, other } = sidesOf(pool, debtMint);
    const [hubMint, otherMint] = [pool.mints[hub], pool.mints[other]];
    const debt = await this.assetOf(debtMint);
    const { step, sure } = await this.removeStep(marginAccount, pool, BPS, slippageBps);
    const steps = [step];
    const before = await fetchBalances(program, marginAccount);

    // Kept up to date as the steps are planned: what is sure to be in the margin's vault of the debt's token, and the
    // debt, with room for the interest until the transaction lands.
    let vault = await this.balanceOf(marginAccount, debt);
    const owed = await this.owedBy(marginAccount, debtMint);
    let due = owed > 0n ? new BN(((owed * 10_001n) / 10_000n + 1n).toString()) : ZERO;
    const repay = () => {
      if (due.isZero() || vault.isZero()) return;
      const all = vault.gte(due);
      const amount = all ? "all" : vault;
      steps.push({ name: "repay", build: async () => ({ ixs: [await repayIx(this.ref(marginAccount), debt, amount)] }) });
      [vault, due] = all ? [vault.sub(due), ZERO] : [ZERO, due.sub(vault)];
    };
    const swap = async (from: PublicKey, to: PublicKey, amount: BN): Promise<BN> => {
      if (amount.isZero()) return ZERO;
      const quote = await this.quote(marginAccount, from, to, amount, slippageBps);
      // A debt repaid by an earlier step is not among the margin's any more.
      steps.push(this.swapStep(marginAccount, quote, { emptied: [pool.lpMint], ...(due.isZero() ? { excludeDebt: debtMint } : {}) }));
      return quote.minOut;
    };

    if (hubMint.equals(debtMint)) {
      vault = vault.add(sure[hub]);
      repay();
      vault = vault.add(await swap(otherMint, debtMint, sure[other]));
    } else {
      const inHub = sure[hub].add(await swap(otherMint, hubMint, sure[other]));
      vault = vault.add(await swap(hubMint, debtMint, inHub));
    }
    repay();
    const { transactions } = await this.run(steps);
    const debtLeft = await this.owedBy(marginAccount, debtMint);
    let health = await getHealth(program, marginAccount);
    if (debtLeft === 0n) {
      const rest = gains(before.balances, health, pool.mints.filter((mint) => !mint.equals(debtMint)));
      const quotes = await Promise.all(rest.map(({ mint, amount }) => this.quote(marginAccount, mint, debtMint, amount, slippageBps)));
      if (quotes.length > 0) {
        transactions.push(...(await this.run(quotes.map((quote) => this.swapStep(marginAccount, quote, {})))).transactions);
        health = await getHealth(program, marginAccount);
      }
    }
    return { transactions, health, debtLeft };
  }

  /** The amounts and the swaps of a leveraged open. Reads the pool and asks the router, and sends nothing. */
  private async planOpen(params: OpenLeveragedParams): Promise<OpenPlan> {
    const { marginAccount, debtMint, equity, leverage, slippageBps = DEFAULT_SLIPPAGE_BPS } = params;
    const pool = await this.poolAt(params.pool);
    if (!(leverage >= 1)) throw new Error(`leverage of ${leverage}x: it starts at 1`);
    const held = await this.balanceOf(marginAccount, await this.assetOf(debtMint));
    if (held.lt(equity)) throw new Error(`the margin holds ${held} base units of ${tokenByMint(debtMint).symbol}, less than the equity of ${equity}: deposit first`);
    const borrow = equity.muln(Math.round(leverage * BPS) - BPS).divn(BPS);
    const total = equity.add(borrow);

    // Everything goes to one of the pool's tokens first, then a part of that to the other: never more than two swaps.
    const { hub, other } = sidesOf(pool, debtMint);
    const swaps: Quote[] = [];
    let hubAmount = total;
    if (!pool.mints[hub].equals(debtMint)) {
      swaps.push(await this.quote(marginAccount, debtMint, pool.mints[hub], total, slippageBps));
      hubAmount = swaps[0].minOut;
    }
    const request = { pool: pool.pool, slippageBps };
    const half = hubAmount.divn(2);
    const [probe, trial] = await Promise.all([
      this.raydium.quoteAdd({ ...request, [hub === 0 ? "amountA" : "amountB"]: half }),
      this.quote(marginAccount, pool.mints[hub], pool.mints[other], half, slippageBps),
    ]);
    // The part x to swap leaves hub and other tokens in the pool's ratio: x * rate / (1 - x) = ratio.
    const ratio = Number(probe.amounts[other]) / Number(probe.amounts[hub]);
    const rate = Number(trial.minOut) / Number(half);
    const swapped = hubAmount.muln(Math.round((ratio / (ratio + rate)) * 1e6)).divn(1e6);
    const toOther = await this.quote(marginAccount, pool.mints[hub], pool.mints[other], swapped, slippageBps);
    swaps.push(toOther);
    const sides = [hubAmount.sub(swapped), toOther.minOut];
    const limits: Pair<BN> = hub === 0 ? [sides[0], sides[1]] : [sides[1], sides[0]];
    const deposit = await this.raydium.quoteAdd({ ...request, amountA: limits[0], amountB: limits[1] });
    return { ...params, pool, borrow, swaps, limits, deposit };
  }

  private async preview({ marginAccount, pool, debtMint, equity, borrow, swaps, deposit }: OpenPlan): Promise<LeveragedLpPreview> {
    const { program } = this.options;
    const [{ authority, balances, book, oracles }, limits] = await Promise.all([fetchBalances(program, marginAccount), fetchLimits(program)]);
    const after: Balance[] = balances.map((balance) => ({ ...balance }));
    const change = (mint: PublicKey, amount: BN, isDebt = false) => {
      let entry = after.find((balance) => balance.isDebt === isDebt && balance.asset.mint.equals(mint));
      if (!entry) after.push((entry = { asset: book.byMint(mint), amount: 0n, isDebt }));
      entry.amount += BigInt(amount.toString());
    };
    if (!borrow.isZero()) change(debtMint, borrow, true);
    change(debtMint, borrow);
    for (const { inputMint, outputMint, amountIn, outAmount } of swaps) {
      change(inputMint, amountIn.neg());
      change(outputMint, outAmount);
    }
    deposit.amounts.forEach((amount, side) => change(deposit.mints[side], amount.neg()));
    change(pool.lpMint, deposit.liquidity);

    const everyPrice = [...oracles, ...after.flatMap(({ asset }) => book.priceAccounts(asset.mint) ?? [])];
    const positions = await priceBalances(program, { authority, balances: after, oracles: everyPrice });
    // Prices of a thousand of each token: a billionth of a dollar is too coarse for one of the cheapest.
    const sample = [...pool.mints, debtMint].map((mint) => ({ asset: book.byMint(mint), isDebt: false }));
    const priced = await Promise.all(
      sample.map(async (token) => {
        const amount = 1_000n * 10n ** BigInt(token.asset.decimals);
        const [position] = await priceBalances(program, { authority, balances: [{ ...token, amount }], oracles: book.priceAccounts(token.asset.mint) ?? [] });
        return { unit: Number(position.value) / 1e9 / Number(amount), whole: Number(position.value) / 1e12 };
      }),
    );
    const prices: UnitPrices = [priced[0].unit, priced[1].unit];
    const volatile = (1 - quoteSide(pool)) as 0 | 1;
    return previewOf({
      equityUsd: Number(equity) * priced[2].unit,
      borrowedUsd: Number(borrow) * priced[2].unit,
      after: positions,
      liquidity: positions.find(({ mint }) => mint.equals(pool.lpMint))!,
      limits,
      quote: deposit,
      prices,
      volatile,
      symbols: [tokenByMint(pool.mints[volatile]).symbol, tokenByMint(pool.mints[1 - volatile]).symbol],
      volatilePriceUsd: priced[volatile].whole,
    });
  }

  private addStep(margin: PublicKey, pool: Pool, request: Pick<AddLiquidityParams, "amountA" | "amountB"> & { slippageBps: number }, options: RemainingOptions = {}): Step {
    return {
      name: "add liquidity",
      build: async () => {
        const quote = await this.raydium.quoteAdd({ pool: pool.pool, ...request });
        const { setup, call } = this.raydium.buildAdd(quote, margin, this.options.wallet.publicKey);
        return { ixs: [...setup, await executeIx(this.ref(margin), call, { ...options, priced: [...pool.mints, pool.lpMint] })] };
      },
    };
  }

  /** The step, and what it is sure to pay of each of the pool's tokens. */
  private async removeStep(margin: PublicKey, pool: Pool, bps: number, slippageBps: number): Promise<{ step: Step; sure: Pair<BN> }> {
    const quote = await this.raydium.quoteRemove({ pool: pool.pool, owner: margin, bps, slippageBps });
    const build = async () => {
      const { setup, call } = this.raydium.buildRemove(quote, margin, this.options.wallet.publicKey);
      return { ixs: [...setup, await executeIx(this.ref(margin), call, { priced: [...pool.mints, pool.lpMint] })] };
    };
    return { step: { name: "remove liquidity", build }, sure: quote.minAmounts };
  }

  private swapStep(margin: PublicKey, quote: Quote, options: RemainingOptions): Step {
    const { router, wallet, beforeSend } = this.options;
    const [input, output] = [quote.inputMint, quote.outputMint].map((mint) => tokenByMint(mint).symbol);
    return {
      name: `swap ${input} to ${output} on ${quote.venue}`,
      build: async () => {
        const built = await router.build(quote, margin, wallet.publicKey);
        await beforeSend?.(quote, built, margin);
        return { ixs: await this.swaps.swapIxs(quote, built, margin, options), tables: built.flatMap((swap) => swap.lookupTables) };
      },
    };
  }

  /** Sends the steps in one transaction when they fit, and one at a time when they do not. */
  private async run(steps: Step[]): Promise<Sent> {
    const { conn, wallet } = this.options;
    const ixsOf = (built: Built[]) => once(built.flatMap(({ ixs }) => ixs));
    const send = async (batch: Step[], built: Built[]) => {
      const signature = await sendV0(conn, wallet, ixsOf(built), await lookupTables(conn, built.flatMap(({ tables = [] }) => tables)));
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

  private ref(margin: PublicKey): MarginRef {
    const { program, wallet } = this.options;
    return { program, owner: wallet.publicKey, margin };
  }

  /** Reads a pool's account. Its owner is checked: only a DEX program of `config/solana.ts` is one. */
  private async poolAt(pool: PublicKey): Promise<Pool> {
    const found = readPool(await this.options.conn.getAccountInfo(pool));
    if (!found?.lpMint) throw new Error(`${pool.toBase58()} is not a pool with an LP token: a margin can only swap through the other kinds`);
    return { pool, mints: found.mints, lpMint: found.lpMint };
  }

  private async assetOf(mint: PublicKey): Promise<Asset> {
    const { tokenProgram } = await fetchAccount(this.options.program, "assetConfig", assetConfigPda(mint)[0]);
    return { mint, tokenProgram };
  }

  /** The margin's own balance of a token. */
  private async balanceOf(margin: PublicKey, { mint, tokenProgram }: Asset): Promise<BN> {
    const amount = await tokenBalance(this.options.conn, ata(margin, mint, tokenProgram)).catch(() => 0n);
    return new BN(amount.toString());
  }

  /** What the margin owes of a token now, interest included. */
  private async owedBy(margin: PublicKey, mint: PublicKey): Promise<bigint> {
    const { balances } = await fetchBalances(this.options.program, margin);
    return balances.find(({ asset, isDebt }) => isDebt && asset.mint.equals(mint))?.amount ?? 0n;
  }

  private async quote(owner: PublicKey, inputMint: PublicKey, outputMint: PublicKey, amountIn: BN, slippageBps: number): Promise<Quote> {
    const maxAccounts = await this.swaps.routeAccounts(owner, [inputMint, outputMint]);
    const { best, dropped } = await this.options.router.route({ inputMint, outputMint, amountIn, slippageBps, owner, maxAccounts });
    if (!best) throw new Error(`no venue can swap ${tokenByMint(inputMint).symbol} to ${tokenByMint(outputMint).symbol}: ${dropped.map(({ venue, reason }) => `${venue}: ${reason}`).join("; ")}`);
    return best;
  }
}

/** How much more of each of `mints` a margin holds now than it did, where that is worth selling. */
function gains(before: Balance[], { positions }: Health, mints: PublicKey[]): { mint: PublicKey; amount: BN }[] {
  return mints.flatMap((mint) => {
    const now = positions.find((position) => !position.isDebt && position.mint.equals(mint));
    const gained = (now?.amount ?? 0n) - (before.find(({ asset, isDebt }) => !isDebt && asset.mint.equals(mint))?.amount ?? 0n);
    if (!now || gained <= 0n) return [];
    const usd = (Number(now.value) / 1e9) * (Number(gained) / Number(now.amount));
    return usd < MIN_SALE_USD ? [] : [{ mint, amount: new BN(gained.toString()) }];
  });
}

/** The side prices are quoted in: USDC or USDT when the pool has one, wSOL next. The other side is the one that moves. */
function quoteSide({ mints }: Pool): 0 | 1 {
  const quote = [USDC, USDT, WSOL].find((token) => mints.some((mint) => mint.equals(token.mint)));
  return quote && mints[0].equals(quote.mint) ? 0 : 1;
}

/** The pool's token that swaps to and from the debt go through, the debt's own when the pool has it, and the other one. */
function sidesOf(pool: Pool, debtMint: PublicKey): { hub: 0 | 1; other: 0 | 1 } {
  const own = pool.mints.findIndex((mint) => mint.equals(debtMint));
  const hub = own >= 0 ? (own as 0 | 1) : quoteSide(pool);
  return { hub, other: (1 - hub) as 0 | 1 };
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
