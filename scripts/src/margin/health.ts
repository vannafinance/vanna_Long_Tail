/**
 * A margin's health as the program computes it (`valuation.rs`), for an app to show before every action. The oracle
 * program itself prices the positions, in a simulated `get_price`, so every kind of price source reads as on chain.
 */
import * as anchor from "@coral-xyz/anchor";
import { PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { fetchAccount, liveDebt } from "../devnet/context";
import { Book, ChainAsset, fetchMargin, heldPositions, LiquidityPosition } from "../devnet/positions";
import { coreConstant, loadIdl } from "../lib/chain";
import { toBigInt } from "../lib/cli";
import { borrowLineWad, healthLineWad, mulDivFloor, U128_MAX, USD_VALUE_DECIMALS, WAD } from "../lib/math";
import { oracleSegment } from "../lib/oracle";
import { protocolConfigPda } from "../lib/pda";

const BPS = 10_000n;
const POSITION_WEIGHT_BPS = Number(coreConstant("POSITION_WEIGHT_BPS"));
/** `PriceChecks`: fresh and not paused, and every check a token must pass to count toward new risk. */
const USABLE = 0b1_0001;
const ALL_CHECKS = 0b1_0111;

/**
 * A token the margin holds, a pool's LP token among them, or one it owes; or a concentrated-liquidity position, by its
 * NFT. Values are in billionths of a dollar.
 */
export interface Position {
  mint: PublicKey;
  decimals: number;
  /** Base units of the token, or 1 for a position: its NFT. */
  amount: bigint;
  /** For a concentrated-liquidity position: its pool and its price range. */
  liquidity?: LiquidityPosition;
  isDebt: boolean;
  /** At the oracle's price: what a liquidation counts. */
  value: bigint;
  /** At the cautious price, within the per-margin cap: what a borrow, withdrawal or swap counts. */
  borrowValue: bigint;
  weightBps: number;
  isCollateral: boolean;
  /** The `PriceChecks` its price passed. */
  checks: number;
}

/** The limits in force, as `ProtocolConfig` holds them. */
export interface Limits {
  liquidationWad: bigint;
  borrowWad: bigint;
  maxLeverageBps: number;
}

export interface Health {
  /** Weighted collateral over debt; `Infinity` without debt. */
  hf: number;
  /** Assets over assets less debt; 1 without debt, `Infinity` once the debt takes up every asset. */
  leverage: number;
  collateralUsd: number;
  debtUsd: number;
  /** How much more the margin can borrow and hold as a token of weight 1, by both the leverage and the borrow line. */
  maxBorrowUsd: number;
  /** False while a price the margin depends on is stale or paused: borrowing, withdrawing and swapping are refused. */
  pricesUsable: boolean;
  liquidatable: boolean;
  hfWad: bigint;
  /** The health factor a liquidation goes by: every holding with a fresh price, paused or not, at its full value. */
  closeOutHfWad: bigint;
  positions: Position[];
  limits: Limits;
}

const sum = (values: bigint[]) => values.reduce((a, b) => a + b, 0n);
const max0 = (value: bigint) => (value > 0n ? value : 0n);
const usd = (value: bigint) => Number(value) / 10 ** USD_VALUE_DECIMALS;
const has = (checks: number, required: number) => (checks & required) === required;

/** The health of `positions`. Pure, so an app can also ask what an action would leave behind. */
export function healthOf(positions: Position[], limits: Limits): Health {
  const held = positions.filter((p) => !p.isDebt);
  const debts = positions.filter((p) => p.isDebt);
  const counted = held.filter((p) => p.isCollateral && has(p.checks, ALL_CHECKS));
  const weigh = (value: bigint, p: Position) => mulDivFloor(value, BigInt(p.weightBps), BPS);

  const collateral = sum(counted.map((p) => p.borrowValue));
  const weighted = sum(counted.map((p) => weigh(p.borrowValue, p)));
  const debt = sum(debts.map((p) => p.borrowValue));
  const equity = collateral - debt;
  const hfWad = debt === 0n ? U128_MAX : mulDivFloor(weighted, WAD, debt);

  // Borrowing x adds x to both the collateral and the debt: assets may reach `maxLeverage` times the equity, and the
  // weighted collateral must stay at the borrow line or above.
  const byLeverage = max0(mulDivFloor(max0(equity), BigInt(limits.maxLeverageBps), BPS) - collateral);
  const byHealth = max0(weighted * WAD - debt * limits.borrowWad) / (limits.borrowWad - WAD);

  // A liquidation counts every holding with a fresh price, at its full value, paused or not.
  const closeOut = sum(held.filter((p) => has(p.checks, 1)).map((p) => weigh(p.value, p)));
  const owed = sum(debts.map((p) => p.value));
  const closeOutHfWad = owed === 0n ? U128_MAX : mulDivFloor(closeOut, WAD, owed);
  return {
    hf: debt === 0n ? Infinity : Number(mulDivFloor(weighted, 1_000_000n, debt)) / 1_000_000,
    leverage: debt === 0n ? 1 : equity <= 0n ? Infinity : Number(mulDivFloor(collateral, BPS, equity)) / Number(BPS),
    collateralUsd: usd(collateral),
    debtUsd: usd(debt),
    maxBorrowUsd: usd(byLeverage < byHealth ? byLeverage : byHealth),
    pricesUsable: positions.every((p) => !(p.isDebt || p.isCollateral) || has(p.checks, USABLE)),
    liquidatable: owed > 0n && closeOutHfWad <= limits.liquidationWad,
    hfWad,
    closeOutHfWad,
    positions,
    limits,
  };
}

export async function fetchLimits(program: anchor.Program): Promise<Limits> {
  const config = await fetchAccount(program, "protocolConfig", protocolConfigPda()[0]);
  return {
    liquidationWad: healthLineWad(config.healthLineBps),
    borrowWad: borrowLineWad(config.borrowLineBps, config.healthLineBps, Number(coreConstant("DEFAULT_BORROW_LINE_BPS"))),
    maxLeverageBps: config.maxLeverageBps || Number(coreConstant("DEFAULT_MAX_LEVERAGE_BPS")),
  };
}

type Query = { asset: PublicKey; amount: anchor.BN; liability: boolean };

/** The oracle's answers, read from a simulated `get_price`. `PriceResult` is two u128 and the checks byte. */
async function askOracle(program: anchor.Program, payer: PublicKey, queries: Query[], accounts: PublicKey[]) {
  const conn = program.provider.connection;
  const oracle = new anchor.Program(loadIdl("vanna_oracle"), program.provider);
  const [, ...metas] = oracleSegment(accounts);
  const ix = await oracle.methods.getPrice(queries).remainingAccounts(metas).instruction();
  const message = new TransactionMessage({ payerKey: payer, recentBlockhash: PublicKey.default.toBase58(), instructions: [ix] });
  const { value } = await conn.simulateTransaction(new VersionedTransaction(message.compileToV0Message()), {
    sigVerify: false,
    replaceRecentBlockhash: true,
  });
  const answer = value.returnData;
  if (value.err || !answer) throw new Error(`the oracle did not price the margin: ${JSON.stringify(value.err)} ${value.logs?.slice(-2).join(" ") ?? ""}`);
  // The runtime drops trailing zero bytes of return data.
  const data = Buffer.concat([Buffer.from(answer.data[0], "base64"), Buffer.alloc(4 + 33 * queries.length)]);
  const u128 = (at: number) => data.readBigUInt64LE(at) + (data.readBigUInt64LE(at + 8) << 64n);
  return queries.map((_, i) => {
    const at = 4 + 33 * i;
    return { value: u128(at), borrowValue: u128(at + 16), checks: data[at + 32] };
  });
}

/** An amount of a token the margin holds or owes, before it is priced. */
export interface Balance {
  asset: ChainAsset;
  amount: bigint;
  isDebt: boolean;
}

/** All a margin has and owes, and what it takes to price it. */
export interface Balances {
  authority: PublicKey;
  balances: Balance[];
  /** Its concentrated-liquidity positions. */
  liquidity: LiquidityPosition[];
  book: Book;
  oracles: PublicKey[];
}

/** What `margin` holds and owes now, interest included. */
export async function fetchBalances(program: anchor.Program, margin: PublicKey): Promise<Balances> {
  const [{ book, tokens, debts, liquidity, vaults, oracles }, { authority }] = await Promise.all([heldPositions(program, margin), fetchMargin(program, margin)]);
  const accounts = await program.provider.connection.getMultipleAccountsInfo(vaults);
  const held = tokens.map((asset, i) => ({ asset, isDebt: false, amount: accounts[i] ? accounts[i].data.readBigUInt64LE(64) : 0n }));
  const owed = await Promise.all(debts.map(async (asset) => ({ asset, isDebt: true, amount: await liveDebt(program, margin, asset.mint) })));
  return { authority, balances: [...held, ...owed], liquidity, book, oracles };
}

/** Prices balances as the program would, whether a margin has them yet or not. */
export async function priceBalances(program: anchor.Program, { authority, balances, liquidity = [], oracles }: Omit<Balances, "book" | "liquidity"> & Partial<Pick<Balances, "liquidity">>): Promise<Position[]> {
  const holdings = balances.filter(({ amount }) => amount > 0n);
  if (holdings.length + liquidity.length === 0) return [];
  const queries = [
    ...holdings.map(({ asset, amount, isDebt }) => ({ asset: asset.mint, amount: new anchor.BN(amount.toString()), liability: isDebt })),
    ...liquidity.map(({ nftMint }) => ({ asset: nftMint, amount: new anchor.BN(1), liability: false })),
  ];
  const [answers, configs] = await Promise.all([
    askOracle(program, authority, queries, oracles),
    Promise.all(holdings.map(({ asset }) => fetchAccount(program, "assetConfig", asset.assetConfig))),
  ]);
  const tokens = holdings.map(({ asset, amount, isDebt }, i): Position => {
    const cap = toBigInt(configs[i].maxCollateralPerMargin);
    const { value, borrowValue, checks } = answers[i];
    return {
      mint: asset.mint,
      decimals: asset.decimals,
      amount,
      isDebt,
      value,
      borrowValue: isDebt || amount <= cap ? borrowValue : mulDivFloor(borrowValue, cap, amount),
      weightBps: configs[i].weightBps || Number(BPS),
      isCollateral: configs[i].collateralEnabled,
      checks,
    };
  });
  const positions = liquidity.map((range, i): Position => ({
    mint: range.nftMint,
    decimals: 0,
    amount: 1n,
    liquidity: range,
    isDebt: false,
    weightBps: POSITION_WEIGHT_BPS,
    isCollateral: true,
    ...answers[holdings.length + i],
  }));
  return [...tokens, ...positions];
}

/** Everything `margin` holds and owes, priced now, interest included. */
export async function fetchPositions(program: anchor.Program, margin: PublicKey): Promise<Position[]> {
  return priceBalances(program, await fetchBalances(program, margin));
}

/** `get_health`: a margin's health factor, leverage, collateral, debt and how much more it can borrow. */
export async function getHealth(program: anchor.Program, margin: PublicKey): Promise<Health> {
  const [positions, limits] = await Promise.all([fetchPositions(program, margin), fetchLimits(program)]);
  return healthOf(positions, limits);
}
