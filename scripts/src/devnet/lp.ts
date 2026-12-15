/**
 * A margin's liquidity in the pools of the config's LP tokens, and the two leveraged flows. `--pool` is an LP token's name
 * in `config/fork.json` (`sol-usdc-lp`) or the pool's address.
 */
import { PublicKey } from "@solana/web3.js";
import { tokenByMint } from "../config/solana";
import { syncPoolsOnFork } from "../fork/pools";
import { forkClientOptions } from "../fork/swaps";
import { log } from "../lib/chain";
import { optionalArg, requireArg, toBaseUnits } from "../lib/cli";
import { loadConfig, lpAssetsOf } from "../lib/config";
import { marginPda } from "../lib/pda";
import { readPool } from "../lib/pools";
import { ASSET_DECIMALS, ASSET_MINTS, assetKeyFromString } from "../lib/tokens";
import { Health } from "../margin/health";
import { LpClient, OpenLeveragedParams } from "../margin/lp";
import { LeveragedLpPreview } from "../margin/preview";
import { Sent } from "../margin/steps";
import { Command, Ctx, refreshOracles } from "./context";

function poolArg(args: Record<string, string>): PublicKey {
  const value = requireArg(args, "pool");
  const known = lpAssetsOf(loadConfig("fork"));
  const found = known.find(({ name, lp }) => lp.pool === value || name === value.toLowerCase());
  if (!found) throw new Error(`unknown pool "${value}" — expected ${known.map(({ name }) => name).join("|")}`);
  return new PublicKey(found.lp.pool);
}

export const slippageArg = (args: Record<string, string>) => (args["slippage-bps"] ? { slippageBps: Number(args["slippage-bps"]) } : {});

/** A client for the wallet's own margin, with the fork's pools and prices fresh. */
async function open(ctx: Ctx) {
  if (!ctx.args["no-refresh"]) await syncPoolsOnFork(ctx.conn);
  await refreshOracles(ctx);
  const [marginAccount] = marginPda(ctx.wallet.publicKey);
  return { client: new LpClient(forkClientOptions(ctx.conn, ctx.wallet, ctx.program)), marginAccount, pool: poolArg(ctx.args), ...slippageArg(ctx.args) };
}

export function printSent(command: string, { transactions }: Sent): void {
  for (const { steps, signature } of transactions) log(command, `${steps.join(", ")} tx=${signature}`);
}

const printHealth = ({ hf, leverage, collateralUsd, debtUsd }: Health) =>
  log("health factor", `${hf.toFixed(4)}, ${leverage.toFixed(2)}x: $${collateralUsd.toFixed(2)} held, $${debtUsd.toFixed(2)} owed`);

function printPreview(preview: LeveragedLpPreview): void {
  const usd = (value: number) => `$${value.toLocaleString("en-US", { maximumSignificantDigits: 6 })}`;
  const { liquidation } = preview;
  log("equity", usd(preview.equityUsd));
  log("borrowed", usd(preview.borrowedUsd));
  log("liquidity", `${usd(preview.lpUsd)} expected, with ${usd(preview.idleUsd)} left in the margin as tokens`);
  log("after it", `health factor ${preview.healthFactor.toFixed(4)}, ${preview.leverage.toFixed(2)}x`);
  log("liquidated at", liquidation ? `${usd(liquidation.priceUsd)} for ${tokenByMint(liquidation.mint).symbol} (${liquidation.changePct > 0 ? "+" : ""}${liquidation.changePct.toFixed(1)}%)` : "no price of that token alone");
  log("note", preview.impermanentLoss.note);
}

/** `--equity` in whole tokens of `--borrow` (usdc by default), and `--leverage` (2.95 by default). */
function leveragedArgs(args: Record<string, string>): Pick<OpenLeveragedParams, "debtMint" | "equity" | "leverage"> {
  const borrow = assetKeyFromString(optionalArg(args, "borrow", "usdc"));
  return { debtMint: ASSET_MINTS[borrow], equity: toBaseUnits(requireArg(args, "equity"), ASSET_DECIMALS[borrow]), leverage: Number(optionalArg(args, "leverage", "2.95")) };
}

export const LP: Record<string, Command> = {
  /** `--amount-a` and `--amount-b`: whole tokens, in the pool's own order. One may be left out. */
  "add-lp": async (ctx) => {
    const { client, ...target } = await open(ctx);
    const { mints } = readPool(await ctx.conn.getAccountInfo(target.pool))!;
    const amount = (flag: string, mint: PublicKey) => (ctx.args[flag] === undefined ? undefined : toBaseUnits(ctx.args[flag], tokenByMint(mint).decimals));
    printSent("add liquidity", await client.add({ ...target, amountA: amount("amount-a", mints[0]), amountB: amount("amount-b", mints[1]) }));
  },

  /** `--bps`: how much of the LP tokens to turn back, 10000 for all. */
  "remove-lp": async (ctx) => {
    const bps = Number(requireArg(ctx.args, "bps"));
    const { client, ...target } = await open(ctx);
    printSent("take liquidity out", await client.remove({ ...target, bps }));
  },

  "preview-leveraged-lp": async (ctx) => {
    const { client, ...target } = await open(ctx);
    printPreview(await client.previewLeveraged({ ...target, ...leveragedArgs(ctx.args) }));
  },

  "open-leveraged-lp": async (ctx) => {
    const { client, ...target } = await open(ctx);
    const { preview, health, ...sent } = await client.openLeveraged({ ...target, ...leveragedArgs(ctx.args) });
    printPreview(preview);
    printSent("open", sent);
    printHealth(health);
  },

  "close-leveraged-lp": async (ctx) => {
    const { client, ...target } = await open(ctx);
    const debtMint = ASSET_MINTS[assetKeyFromString(optionalArg(ctx.args, "borrow", "usdc"))];
    const { health, debtLeft, ...sent } = await client.closeLeveraged({ ...target, debtMint });
    printSent("close", sent);
    if (debtLeft > 0n) log("still owed", `${debtLeft} base units of ${tokenByMint(debtMint).symbol}`);
    printHealth(health);
  },
};
