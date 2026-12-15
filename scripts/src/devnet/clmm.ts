/**
 * A margin's positions in the config's concentrated-liquidity pools. `--pool` is one's name in `config/fork.json`
 * (`spyx-usdc`) or its address, and `--nft` is the mint of a position's NFT, as `list-positions` prints it.
 */
import { PublicKey } from "@solana/web3.js";
import { tokenByMint } from "../config/solana";
import { syncPoolsOnFork } from "../fork/pools";
import { log } from "../lib/chain";
import { optionalArg, requireArg, toBaseUnits } from "../lib/cli";
import { loadConfig } from "../lib/config";
import { formatTokenAmount } from "../lib/math";
import { marginPda } from "../lib/pda";
import { Pair } from "../lp/raydium";
import { ClmmClient, PositionView } from "../margin/clmm";
import { Command, Ctx, refreshOracles } from "./context";
import { printSent, slippageArg } from "./lp";
import { fetchLiquidity } from "./positions";

function poolArg(args: Record<string, string>): PublicKey {
  const value = requireArg(args, "pool");
  const known = loadConfig("fork").clmmPools;
  const found = Object.entries(known).find(([name, { pool }]) => pool === value || name === value.toLowerCase());
  if (!found) throw new Error(`unknown pool "${value}" — expected ${Object.keys(known).join("|")}`);
  return new PublicKey(found[1].pool);
}

/** A client for the wallet's own margin, with the fork's pools and prices fresh. */
async function open(ctx: Ctx) {
  if (!ctx.args["no-refresh"]) await syncPoolsOnFork(ctx.conn);
  await refreshOracles(ctx);
  const [marginAccount] = marginPda(ctx.wallet.publicKey);
  return { client: new ClmmClient(ctx), marginAccount };
}

const nftArg = (args: Record<string, string>) => new PublicKey(requireArg(args, "nft"));

/** `--amount-a` and `--amount-b`: whole tokens, in the pool's own order. One may be left out. */
function amountsArg(args: Record<string, string>, mints: Pair<PublicKey>) {
  const amount = (flag: string, mint: PublicKey) => (args[flag] === undefined ? undefined : toBaseUnits(args[flag], tokenByMint(mint).decimals));
  return { amountA: amount("amount-a", mints[0]), amountB: amount("amount-b", mints[1]) };
}

function view({ nftMint, pool, mints, price, priceLower, priceUpper, inRange, amounts, fees }: PositionView) {
  const [a, b] = mints.map(tokenByMint);
  const both = (pair: PositionView["amounts"]) => [a, b].map((token, i) => `${formatTokenAmount(BigInt(pair[i].toString()), token.decimals)} ${token.symbol}`).join(" + ");
  const digits = (value: number) => value.toPrecision(6);
  return {
    nft: nftMint.toBase58(),
    pool: pool.toBase58(),
    range: `${digits(priceLower)} to ${digits(priceUpper)} ${b.symbol} per ${a.symbol}, now ${digits(price)}${inRange ? "" : " (out of range: earns no fees)"}`,
    holds: both(amounts),
    feesToCollect: both(fees),
  };
}

export const CLMM: Record<string, Command> = {
  /** `--range-pct`: how far the range reaches from the pool's price each way, 10 when left out. */
  "open-position": async (ctx) => {
    const { client, marginAccount } = await open(ctx);
    const pool = poolArg(ctx.args);
    const { mints } = await client.pool(pool);
    const opened = await client.open({ marginAccount, pool, range: { aroundPct: Number(optionalArg(ctx.args, "range-pct", "10")) }, ...amountsArg(ctx.args, mints), ...slippageArg(ctx.args) });
    printSent("open position", opened);
    log("position", `nft=${opened.nftMint.toBase58()}`);
  },

  "add-to-position": async (ctx) => {
    const { client, marginAccount } = await open(ctx);
    const nftMint = nftArg(ctx.args);
    const [{ mints }] = await fetchLiquidity(ctx.conn, [nftMint]);
    printSent("add to position", await client.add({ marginAccount, nftMint, ...amountsArg(ctx.args, mints), ...slippageArg(ctx.args) }));
  },

  /** `--bps`: how much of the liquidity to take out, 10000 for all, which also closes the position. */
  "remove-position": async (ctx) => {
    const { client, marginAccount } = await open(ctx);
    printSent("remove position", await client.remove({ marginAccount, nftMint: nftArg(ctx.args), bps: Number(requireArg(ctx.args, "bps")), ...slippageArg(ctx.args) }));
  },

  "collect-fees": async (ctx) => {
    const { client, marginAccount } = await open(ctx);
    printSent("collect fees", await client.collect({ marginAccount, nftMint: nftArg(ctx.args) }));
  },

  "list-positions": async (ctx) => {
    const owner = new PublicKey(optionalArg(ctx.args, "owner", ctx.wallet.publicKey.toBase58()));
    console.log(JSON.stringify((await new ClmmClient(ctx).positions(marginPda(owner)[0])).map(view), null, 2));
  },
};
