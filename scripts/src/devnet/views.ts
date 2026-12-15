/** Read-only views: the protocol, an asset, a pool, a margin, a debt, balances and health, printed as JSON. */
import { PublicKey } from "@solana/web3.js";
import { ata, describeCap, optionalArg, requireArg, toBigInt, tokenBalance } from "../lib/cli";
import { getHealth, Position } from "../margin/health";
import { borrowRatePerSecondWad, formatHealthFactorWad, formatTokenAmount, formatUsd, SECONDS_PER_YEAR, utilizationWad, WAD } from "../lib/math";
import { assetConfigPda, debtPositionPda, marginPda, protocolConfigPda, reservePda, shareMintPda } from "../lib/pda";
import { ASSET_DECIMALS, ASSET_MINTS, assetKeyFromString, tokenProgramFor } from "../lib/tokens";
import {
  Command,
  fetchAccount,
  liveAccrual,
  liveDebt,
  MODE_NAMES,
  priceSourceOf,
  rateCurveFromAccount,
  RESERVE_STATUS_NAMES,
} from "./context";
import { EMPTY_ASSET_INDEX, registeredAssets } from "./positions";

const print = (value: object) => console.log(JSON.stringify(value, null, 2));
const ownerArg = (args: Record<string, string>, fallback: PublicKey) => new PublicKey(optionalArg(args, "owner", fallback.toBase58()));

/** A token account's balance, 0 when it does not exist, with the human amount beside the raw one. */
async function balanceOf(conn: Parameters<typeof tokenBalance>[0], account: PublicKey, decimals: number) {
  const raw = await tokenBalance(conn, account).catch(() => 0n);
  return { tokenAccount: account.toBase58(), balance: formatTokenAmount(raw, decimals), balanceRaw: raw.toString() };
}

/** Health and the lines in force, as `get-health-factor` and `get-position-summary` print them. */
async function healthView(ctx: Parameters<Command>[0]) {
  const owner = ownerArg(ctx.args, ctx.wallet.publicKey);
  const health = await getHealth(ctx.program, marginPda(owner)[0]);
  const { limits } = health;
  const dollars = (value: number) => `$${value.toFixed(2)}`;
  const summary = {
    healthFactor: formatHealthFactorWad(health.hfWad),
    leverage: `${health.leverage.toFixed(2)}x`,
    collateral: dollars(health.collateralUsd),
    debt: dollars(health.debtUsd),
    maxBorrow: dollars(health.maxBorrowUsd),
    borrowLine: formatHealthFactorWad(limits.borrowWad),
    liquidationLine: formatHealthFactorWad(limits.liquidationWad),
    maxLeverage: `${limits.maxLeverageBps / 10_000}x`,
    pricesUsable: health.pricesUsable,
    isLiquidatable: health.liquidatable,
  };
  return { owner, positions: health.positions, summary };
}

export const VIEWS: Record<string, Command> = {
  "get-protocol-config": async ({ program }) => {
    const [protocolConfig] = protocolConfigPda();
    const acc = await fetchAccount(program, "protocolConfig", protocolConfig);
    const byIndex = new Map((await registeredAssets(program)).map(({ index, key }) => [index, key]));
    print({
      address: protocolConfig.toBase58(),
      admin: acc.admin.toBase58(),
      pendingAdmin: acc.pendingAdmin.toBase58(),
      treasury: acc.treasury.toBase58(),
      operatingMode: `${acc.operatingMode} (${MODE_NAMES[acc.operatingMode]})`,
      maxAssetsPerMargin: acc.maxAssetsPerMargin,
      maxDebtsPerMargin: acc.maxDebtsPerMargin,
      maxTokensPerMargin: acc.maxTokensPerMargin,
      nextAssetIndex: acc.nextAssetIndex,
      allowedTokens: (acc.allowedTokens as number[]).filter((i) => i !== EMPTY_ASSET_INDEX).map((i) => byIndex.get(i) ?? `index ${i}`),
    });
  },

  "get-asset-config": async (ctx) => {
    const asset = assetKeyFromString(requireArg(ctx.args, "asset"));
    const [assetConfig] = assetConfigPda(ASSET_MINTS[asset]);
    const acc = await fetchAccount(ctx.program, "assetConfig", assetConfig);
    print({
      address: assetConfig.toBase58(),
      asset,
      mint: acc.mint.toBase58(),
      reserve: acc.reserve.toBase58(),
      assetIndex: acc.assetIndex,
      decimals: acc.decimals,
      oracle: acc.oracle.toBase58(),
      priceSource: await priceSourceOf(ctx, acc.mint),
      maxCollateralPerMargin: describeCap(acc.maxCollateralPerMargin, (raw) => raw.toString()),
      collateralEnabled: acc.collateralEnabled,
      depositsEnabled: acc.depositsEnabled,
    });
  },

  "get-reserve": async ({ args, program }) => {
    const asset = assetKeyFromString(requireArg(args, "asset"));
    const decimals = ASSET_DECIMALS[asset];
    const [reserve] = reservePda(ASSET_MINTS[asset]);
    const acc = await fetchAccount(program, "reserve", reserve);
    const live = liveAccrual(acc);
    // As the program: utilization over the lenders' cash, the vault's cash minus the treasury's fees.
    const cash = toBigInt(acc.accountedLiquidityAssets);
    const util = utilizationWad(cash > live.newAccruedProtocolFees ? cash - live.newAccruedProtocolFees : 0n, live.newTotalBorrowAssets);
    const borrowAprWad = borrowRatePerSecondWad(rateCurveFromAccount(acc.rateCurve), util) * SECONDS_PER_YEAR;
    const percent = (v: bigint) => `${(Number((v * 10_000n) / WAD) / 100).toFixed(2)}%`;
    print({
      address: reserve.toBase58(),
      asset,
      status: RESERVE_STATUS_NAMES[acc.status] ?? acc.status,
      accountedLiquidityAssets: formatTokenAmount(cash, decimals),
      totalBorrowAssets_onChain: formatTokenAmount(toBigInt(acc.totalBorrowAssets), decimals),
      totalBorrowAssets_liveNow: formatTokenAmount(live.newTotalBorrowAssets, decimals),
      accruedProtocolFees_liveNow: formatTokenAmount(live.newAccruedProtocolFees, decimals),
      utilization: percent(util),
      borrowApr: percent(borrowAprWad),
      supplyCap: describeCap(acc.supplyCap, (raw) => formatTokenAmount(raw, decimals)),
      borrowCap: describeCap(acc.borrowCap, (raw) => formatTokenAmount(raw, decimals)),
      liquidityVault: acc.liquidityVault.toBase58(),
      shareMint: acc.shareMint.toBase58(),
    });
  },

  "get-margin-account": async ({ args, wallet, program }) => {
    const owner = ownerArg(args, wallet.publicKey);
    const [margin] = marginPda(owner);
    const acc = await fetchAccount(program, "marginAccount", margin);
    const byIndex = new Map((await registeredAssets(program)).map(({ index, key }) => [index, key]));
    print({
      address: margin.toBase58(),
      owner: owner.toBase58(),
      activeDebt: (acc.debtAssetIndexes as number[]).filter((i) => i !== EMPTY_ASSET_INDEX).map((i) => byIndex.get(i) ?? `unknown index ${i}`),
      eventSequence: acc.eventSequence.toString(),
    });
  },

  "get-debt-position": async ({ args, wallet, program }) => {
    const asset = assetKeyFromString(requireArg(args, "asset"));
    const owner = ownerArg(args, wallet.publicKey);
    const [margin] = marginPda(owner);
    const [debtPosition] = debtPositionPda(margin, reservePda(ASSET_MINTS[asset])[0]);
    const debtAcc = await fetchAccount(program, "debtPosition", debtPosition);
    const currentDebtRaw = await liveDebt(program, margin, ASSET_MINTS[asset]);
    print({
      address: debtPosition.toBase58(),
      owner: owner.toBase58(),
      asset,
      borrowShares: debtAcc.borrowShares.toString(),
      currentDebt: formatTokenAmount(currentDebtRaw, ASSET_DECIMALS[asset]),
      currentDebtRaw: currentDebtRaw.toString(),
    });
  },

  "get-balance": async ({ args, wallet, conn }) => {
    const asset = assetKeyFromString(requireArg(args, "asset"));
    const owner = ownerArg(args, wallet.publicKey);
    print({ owner: owner.toBase58(), asset, ...(await balanceOf(conn, ata(owner, ASSET_MINTS[asset], tokenProgramFor(asset)), ASSET_DECIMALS[asset])) });
  },

  "get-margin-vault-balance": async ({ args, wallet, conn }) => {
    const asset = assetKeyFromString(requireArg(args, "asset"));
    const owner = ownerArg(args, wallet.publicKey);
    const [margin] = marginPda(owner);
    print({ owner: owner.toBase58(), margin: margin.toBase58(), asset, ...(await balanceOf(conn, ata(margin, ASSET_MINTS[asset], tokenProgramFor(asset)), ASSET_DECIMALS[asset])) });
  },

  "get-share-balance": async ({ args, wallet, conn }) => {
    const asset = assetKeyFromString(requireArg(args, "asset"));
    const owner = ownerArg(args, wallet.publicKey);
    const [shareMint] = shareMintPda(ASSET_MINTS[asset]);
    const { tokenAccount, balance, balanceRaw } = await balanceOf(conn, ata(owner, shareMint), ASSET_DECIMALS[asset]);
    print({ owner: owner.toBase58(), asset, shareMint: shareMint.toBase58(), tokenAccount, shareBalance: balance, shareBalanceRaw: balanceRaw });
  },

  "get-health-factor": async (ctx) => {
    const { owner, summary } = await healthView(ctx);
    print({ owner: owner.toBase58(), ...summary });
  },

  "get-position-summary": async (ctx) => {
    const { owner, positions, summary } = await healthView(ctx);
    const byMint = new Map((await registeredAssets(ctx.program)).map(({ mint, key }) => [mint.toBase58(), key]));
    const nameOf = (mint: PublicKey) => byMint.get(mint.toBase58()) ?? mint.toBase58();
    const rows = (list: Position[]) =>
      list.map((p) => {
        const asset = p.liquidity ? `${p.liquidity.mints.map(nameOf).join("/")} position ${p.mint.toBase58()}` : nameOf(p.mint);
        return { asset, amount: formatTokenAmount(p.amount, p.decimals), valueUsd: formatUsd(p.value) };
      });
    print({ owner: owner.toBase58(), held: rows(positions.filter((p) => !p.isDebt)), owed: rows(positions.filter((p) => p.isDebt)), ...summary });
  },
};
