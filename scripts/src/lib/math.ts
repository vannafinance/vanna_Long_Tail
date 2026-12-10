export const WAD = 10n ** 18n;
/** Mirrors `ProtocolConfig::health_line_wad`: the liquidation line `initialize_protocol` stored, in WAD. */
export function healthLineWad(healthLineBps: number): bigint {
  return BigInt(healthLineBps) * 100_000_000_000_000n;
}
/**
 * Mirrors `ProtocolConfig::borrow_line_wad`: the borrow line, in WAD. A config from before the borrow line reads 0
 * and gets `defaultBps` (`DEFAULT_BORROW_LINE_BPS`), or the liquidation line if that is higher.
 */
export function borrowLineWad(borrowLineBps: number, healthLineBps: number, defaultBps: number): bigint {
  const bps = borrowLineBps === 0 ? Math.max(defaultBps, healthLineBps) : borrowLineBps;
  return BigInt(bps) * 100_000_000_000_000n;
}
export const USD_VALUE_DECIMALS = 9;
export const BASIS_POINTS = 10_000n;
export const SECONDS_PER_YEAR = 31_556_952n;
export const U128_MAX = (1n << 128n) - 1n;

export function mulDivFloor(a: bigint, b: bigint, c: bigint): bigint {
  return (a * b) / c;
}

export function mulDivCeil(a: bigint, b: bigint, c: bigint): bigint {
  return (a * b + (c - 1n)) / c;
}

function pow10(n: number): bigint {
  return 10n ** BigInt(n);
}

export interface RateCurve {
  linearCoeffWad: bigint;
  jumpCoeffWad: bigint;
  rateMultiplierWad: bigint;
}

export function utilizationWad(accountedLiquidityAssets: bigint, totalBorrowAssets: bigint): bigint {
  const gross = accountedLiquidityAssets + totalBorrowAssets;
  if (gross === 0n) return 0n;
  return mulDivFloor(totalBorrowAssets, WAD, gross);
}

function wadPow(base: bigint, exp: number): bigint {
  if (base === 0n) return exp === 0 ? WAD : 0n;
  const half = WAD / 2n;
  let result = exp % 2 === 1 ? base : WAD;
  for (let e = Math.floor(exp / 2); e > 0; e = Math.floor(e / 2)) {
    base = (base * base + half) / WAD;
    if (e % 2 === 1) result = (result * base + half) / WAD;
  }
  return result;
}

export function borrowRatePerSecondWad(curve: RateCurve, utilWad: bigint): bigint {
  const polynomial =
    mulDivFloor(utilWad, curve.linearCoeffWad, WAD) +
    mulDivFloor(wadPow(utilWad, 32), curve.linearCoeffWad, WAD) +
    mulDivFloor(wadPow(utilWad, 64), curve.jumpCoeffWad, WAD);
  return mulDivFloor(curve.rateMultiplierWad, polynomial, SECONDS_PER_YEAR * WAD);
}

export interface ReserveLike {
  accountedLiquidityAssets: bigint;
  totalBorrowAssets: bigint;
  accruedProtocolFees: bigint;
  interestRemainderWad: bigint;
  feeRemainder: bigint;
  lastUpdateTimestamp: bigint;
  rateCurve: RateCurve;
  reserveFactorBps: number;
}

export interface AccrualResult {
  newTotalBorrowAssets: bigint;
  newAccruedProtocolFees: bigint;
  interestAccrued: bigint;
}

const U64_MAX = (1n << 64n) - 1n;

/**
 * Mirrors `state::reserve::accrue`: utilization over the lenders' cash (cash minus fees), interest rounded down with
 * the remainder carried, and the fee likewise, so the CLI shows what the program will book.
 */
export function accrue(reserve: ReserveLike, now: bigint): AccrualResult {
  const elapsed = now - reserve.lastUpdateTimestamp;
  if (elapsed <= 0n || reserve.totalBorrowAssets === 0n) {
    return { newTotalBorrowAssets: reserve.totalBorrowAssets, newAccruedProtocolFees: reserve.accruedProtocolFees, interestAccrued: 0n };
  }
  const fees = reserve.accruedProtocolFees;
  const cash = reserve.accountedLiquidityAssets > fees ? reserve.accountedLiquidityAssets - fees : 0n;
  const growthWad = borrowRatePerSecondWad(reserve.rateCurve, utilizationWad(cash, reserve.totalBorrowAssets)) * elapsed;
  const scaled = reserve.totalBorrowAssets * growthWad + reserve.interestRemainderWad;
  const headroom = U64_MAX - reserve.totalBorrowAssets;
  const interest = scaled / WAD > headroom ? headroom : scaled / WAD;
  const protocolFee = (interest * BigInt(reserve.reserveFactorBps) + reserve.feeRemainder) / BASIS_POINTS;
  return {
    newTotalBorrowAssets: reserve.totalBorrowAssets + interest,
    newAccruedProtocolFees: fees + protocolFee,
    interestAccrued: interest,
  };
}

export function debtSharesToAssetsUp(borrowShares: bigint, totalBorrowShares: bigint, totalBorrowAssets: bigint): bigint {
  if (totalBorrowShares === 0n) return 0n;
  return mulDivCeil(borrowShares, totalBorrowAssets, totalBorrowShares);
}

export function formatHealthFactorWad(wad: bigint): string {
  if (wad === U128_MAX) return "∞ (no debt)";
  const whole = wad / WAD;
  const frac = (wad % WAD) * 10000n / WAD;
  return `${whole}.${frac.toString().padStart(4, "0")}`;
}

export function formatUsd(nanoUsd: bigint): string {
  const scale = pow10(USD_VALUE_DECIMALS);
  const whole = nanoUsd / scale;
  const frac = (nanoUsd % scale) * 100n / scale;
  return `$${whole}.${frac.toString().padStart(2, "0")}`;
}

export function formatTokenAmount(raw: bigint, decimals: number): string {
  const scale = pow10(decimals);
  const whole = raw / scale;
  const frac = raw % scale;
  return frac === 0n ? whole.toString() : `${whole}.${frac.toString().padStart(decimals, "0").replace(/0+$/, "")}`;
}
