/**
 * Read-only check of a network config against the chain it targets, before `deploy apply`:
 *
 *   npm run check-config -- --network fork
 *
 * For every asset: the mint exists under the configured token program with the configured decimals, and its issuer
 * controls (a freeze authority, or a Token-2022 extension with an authority) are accepted in the config, as
 * `admin_register_asset` requires. For every price source: the Pyth push account exists and is fresher than the
 * asset's `maxAgeSecs` (on a fork `deploy apply` refreshes it), and every receipt
 * account belongs to the program the config names. A CoinGecko price checked against a pool has one in `pools.json`
 * that the oracle can read, owned by a supported program. Each asset's `deposit` setting is reported: a farm receipt is
 * registered with direct deposits off (it only arrives through `margin_execute`). Each LP token is the one its pool mints,
 * and that pool is owned by the program the config names and has the vaults and the two tokens it names. Each CLMM pool
 * is Raydium's, holds the two tokens the config names and pays no rewards. Then pools name
 * borrowable assets and integrations are live.
 * Exits 1 when anything would make a deploy step fail.
 */
import { Connection, PublicKey } from "@solana/web3.js";
import { loadPools } from "../config/pools";
import { PUBLISH_TIME_OFFSET, pythFeedAccount } from "../lib/chain";
import { parseArgs } from "../lib/cli";
import { lpTokens } from "../deploy/sources";
import { AssetSpec, configFile, loadConfig, LpSpec, NetworkConfig, ClmmPoolSpec, pythSpecOf, resolveOracle } from "../lib/config";
import { deepestPool, poolCheckAccounts } from "../lib/feeds";
import { readPool } from "../lib/pools";
import { readClmmPool } from "../lp/clmm";
import { protocolProgram } from "../protocols";

const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

/** Mirrors `token.rs`: the Token-2022 extensions that carry an issuer control, and its authority field. */
const CONTROLLED: Record<string, string> = {
  transferFeeConfig: "transferFeeConfigAuthority",
  interestBearingConfig: "rateAuthority",
  scaledUiAmountConfig: "authority",
  mintCloseAuthority: "closeAuthority",
  permanentDelegate: "delegate",
  pausableConfig: "authority",
  transferHook: "authority",
};
const HARMLESS = new Set([
  "metadataPointer",
  "tokenMetadata",
  "groupPointer",
  "tokenGroup",
  "groupMemberPointer",
  "tokenGroupMember",
  "confidentialTransferMint",
  "confidentialTransferFeeConfig",
  "confidentialMintBurn",
  "defaultAccountState",
]);

type Level = "ok" | "stale" | "warn" | "error";
const findings: { level: Level; what: string }[] = [];
const note = (level: Level, what: string): void => {
  findings.push({ level, what });
};

async function checkMint(conn: Connection, symbol: string, spec: AssetSpec): Promise<void> {
  const info = await conn.getParsedAccountInfo(new PublicKey(spec.mint));
  const account = info.value;
  if (!account) return note("error", `${symbol}: mint ${spec.mint} does not exist`);
  const program = spec.tokenProgram === "token-2022" ? TOKEN_2022 : TOKEN;
  if (account.owner.toBase58() !== program) {
    return note("error", `${symbol}: mint is owned by ${account.owner.toBase58()}, the config says ${spec.tokenProgram ?? "token"}`);
  }
  const parsed = (account.data as { parsed?: { info?: Record<string, unknown> } }).parsed?.info ?? {};
  if (parsed.decimals !== spec.decimals) note("error", `${symbol}: ${parsed.decimals} decimals on chain, ${spec.decimals} in the config`);
  const controls: string[] = parsed.freezeAuthority ? ["freeze authority"] : [];
  for (const ext of (parsed.extensions as { extension: string; state?: Record<string, unknown> }[] | undefined) ?? []) {
    if (ext.extension === "transferHook" && ext.state?.programId) {
      note("error", `${symbol}: a transfer hook program is set; the core refuses the mint (UnsupportedTokenExtension)`);
    } else if (ext.extension === "defaultAccountState" && ext.state?.accountState === "frozen") {
      note("error", `${symbol}: new accounts start frozen; the core refuses the mint`);
    } else if (ext.extension in CONTROLLED) {
      if (ext.state?.[CONTROLLED[ext.extension]]) controls.push(ext.extension);
      if (ext.extension === "scaledUiAmountConfig") checkMultiplier(symbol, ext.state ?? {});
    } else if (!HARMLESS.has(ext.extension)) {
      note("error", `${symbol}: extension ${ext.extension} is not supported by the core`);
    }
  }
  if (controls.length && !spec.acceptIssuerControls) {
    note("error", `${symbol}: issuer controls (${controls.join(", ")}) need "acceptIssuerControls": true, or registration fails`);
  } else {
    note("ok", `${symbol}: mint, ${spec.decimals} decimals${controls.length ? `, issuer controls accepted (${controls.join(", ")})` : ""}`);
  }
}

async function checkPyth(conn: Connection, symbol: string, feed: string, maxAge: number, now: number): Promise<void> {
  const address = pythFeedAccount(feed);
  const account = await conn.getAccountInfo(address);
  if (!account) return note("stale", `${symbol}: Pyth feed ${feed.slice(0, 8)}… has no push account (${address.toBase58()}); on a fork \`deploy apply\` writes it`);
  const age = now - Number(account.data.readBigInt64LE(PUBLISH_TIME_OFFSET));
  if (age > maxAge) return note("stale", `${symbol}: Pyth feed ${feed.slice(0, 8)}… is ${age}s old (max ${maxAge}s); on a fork \`deploy apply\` refreshes it`);
  note("ok", `${symbol}: Pyth feed ${feed.slice(0, 8)}… ${age}s old`);
}

/**
 * The oracle values a token's raw amount at its feed's price and never reads the mint's multiplier. That is exact while
 * the multiplier is 1; any other value, or a scheduled change (a split), needs a look at what the feed quotes.
 */
function checkMultiplier(symbol: string, state: Record<string, unknown>): void {
  const now = Math.floor(Date.now() / 1000);
  const multiplier = Number(state.multiplier);
  const next = Number(state.newMultiplier);
  const at = Number(state.newMultiplierEffectiveTimestamp ?? 0);
  if (next !== multiplier && at > now) {
    return note("warn", `${symbol}: multiplier ${multiplier} becomes ${next} at ${new Date(at * 1000).toISOString()}; the oracle does not apply it`);
  }
  const live = at <= now ? next : multiplier;
  if (live !== 1) return note("warn", `${symbol}: scaled UI multiplier is ${live}; the oracle prices raw amounts at the feed's price, unscaled`);
  note("ok", `${symbol}: scaled UI multiplier 1`);
}

async function checkReceipt(conn: Connection, symbol: string, receipt: { account: string; program: string }): Promise<void> {
  const account = await conn.getAccountInfo(new PublicKey(receipt.account));
  if (!account) return note("error", `${symbol}: receipt account ${receipt.account} does not exist`);
  if (receipt.program === "token-2022") {
    return note("error", `${symbol}: a token-2022 mint is no receipt (the oracle reads only Kamino reserves); price the token by its own feed`);
  }
  const program = receipt.program.length >= 32 ? new PublicKey(receipt.program) : protocolProgram(receipt.program);
  if (!account.owner.equals(program)) return note("error", `${symbol}: receipt account is owned by ${account.owner.toBase58()}, not ${receipt.program}`);
  note("ok", `${symbol}: ${receipt.program} receipt account`);
}

/** Under this on its thin side, a pool is moved by little money, so it would pause a good price. */
const THIN_POOL_USD = 100_000;

async function checkPool(conn: Connection, symbol: string, spec: AssetSpec): Promise<void> {
  const mint = new PublicKey(spec.mint);
  const pool = deepestPool(loadPools(), mint);
  if (!pool) return note("error", `${symbol}: pools.json has no pool the oracle can check its price against`);
  const label = `${symbol}: checked against raydium ${pool.poolType} ${pool.pool}`;
  const failure = await poolCheckAccounts(conn, new PublicKey(pool.pool), mint).then(() => null, (error: Error) => error.message);
  if (failure) return note("error", `${label}: ${failure}`);
  const depth = `$${pool.thinSideUsd.toLocaleString("en-US")} on its thin side`;
  note(pool.thinSideUsd < THIN_POOL_USD ? "warn" : "ok", `${label}, ${depth}`);
}

/** An LP token: the pool it is priced from mints it, belongs to the program named, and has the vaults and tokens named. */
async function checkLp(conn: Connection, cfg: NetworkConfig, symbol: string, spec: AssetSpec, lp: LpSpec): Promise<void> {
  const label = `${symbol}: liquidity in ${lp.tokens.join("/")} ${lp.program} ${lp.pool}`;
  const pool = readPool(await conn.getAccountInfo(new PublicKey(lp.pool)));
  if (!pool?.dex.program.equals(protocolProgram(lp.program))) return note("error", `${label}: the pool is not owned by ${lp.program}`);
  const onChain = { "LP mint": [pool.lpMint], vaults: pool.vaults, tokens: pool.mints };
  const named = { "LP mint": [spec.mint], vaults: lp.vaults, tokens: lpTokens(cfg, lp).map(({ mint }) => mint) };
  for (const [what, keys] of Object.entries(named)) {
    const live = onChain[what as keyof typeof onChain].map(String);
    if (live.join() !== keys.join()) return note("error", `${label}: its ${what} on chain: ${live.join(", ")}; in the config: ${keys.join(", ")}`);
  }
  note("ok", `${label}: LP mint, vaults and tokens as on chain`);
}

/** A pool for positions: Raydium's CLMM program owns it, it holds the two tokens named, and it pays no rewards. */
async function checkClmmPool(conn: Connection, cfg: NetworkConfig, name: string, { pool, tokens }: ClmmPoolSpec): Promise<void> {
  const label = `positions in ${name} ${pool}`;
  try {
    const live = (await readClmmPool(conn, new PublicKey(pool))).mints.map(String);
    const named = tokens.map((token) => cfg.assets[token].mint);
    if (live.join() !== named.join()) return note("error", `${label}: its tokens on chain: ${live.join(", ")}; in the config: ${named.join(", ")}`);
    note("ok", `${label}: tokens as on chain, no rewards`);
  } catch (error) {
    note("error", `${label}: ${(error as Error).message}`);
  }
}

/** Direct deposits: on unless `"deposit": false`. A collateral asset with deposits off only arrives through a farm or a pool. */
function checkDeposit(symbol: string, spec: AssetSpec, borrowable: boolean): void {
  const deposits = spec.deposit ?? true;
  if (!deposits && !spec.collateral) return note("warn", `${symbol}: deposits off and not collateral: nothing can bring it into a margin`);
  if (!deposits && borrowable) return note("warn", `${symbol}: deposits off but borrowable: owners cannot deposit it to repay from the margin`);
  if (deposits && spec.oracle.receipt && spec.oracle.receipt.program !== "token-2022") {
    return note("warn", `${symbol}: a ${spec.oracle.receipt.program} receipt with direct deposits on; farm receipts are usually "deposit": false`);
  }
  if (deposits && spec.oracle.lp) return note("error", `${symbol}: an LP token only arrives through margin_execute, so it needs "deposit": false`);
  note("ok", `${symbol}: direct deposits ${deposits ? "on" : "off (arrives through margin_execute only)"}`);
}

async function main(): Promise<void> {
  const args = parseArgs();
  const network = args.network ?? "fork";
  const file = configFile(network, args.config);
  const cfg: NetworkConfig = loadConfig(network, args.config);
  const conn = new Connection(process.env.RPC_URL ?? cfg.rpc, "confirmed");
  const now = Math.floor(Date.now() / 1000);

  for (const [symbol, spec] of Object.entries(cfg.assets)) {
    await checkMint(conn, symbol, spec);
    const { pyth, maxAgeSecs = 60 } = pythSpecOf(cfg, spec.oracle);
    if (pyth) await checkPyth(conn, symbol, pyth, maxAgeSecs, now);
    if (spec.oracle.receipt) await checkReceipt(conn, symbol, spec.oracle.receipt);
    else if (spec.oracle.lp) await checkLp(conn, cfg, symbol, spec, spec.oracle.lp);
    else if (resolveOracle(cfg, spec.oracle).coingecko?.pool) await checkPool(conn, symbol, spec);
    checkDeposit(symbol, spec, symbol in cfg.pools);
  }
  for (const pool of Object.keys(cfg.pools)) {
    if (!cfg.assets[pool]) note("error", `pool ${pool}: not an asset in the config`);
  }
  for (const [name, spec] of Object.entries(cfg.clmmPools)) await checkClmmPool(conn, cfg, name, spec);
  for (const name of cfg.integrations) {
    const program = protocolProgram(name);
    const account = await conn.getAccountInfo(program);
    note(account?.executable ? "ok" : "error", `integration ${name}: ${program.toBase58()} ${account?.executable ? "is live" : "is not a program on this cluster"}`);
  }

  const mark: Record<Level, string> = { ok: "  ok  ", stale: "STALE ", warn: " WARN ", error: "ERROR " };
  for (const { level, what } of findings) console.log(`${mark[level]} ${what}`);
  const count = (level: Level) => findings.filter((f) => f.level === level).length;
  console.log(`\n${count("error")} errors, ${count("stale")} feeds to refresh, ${count("warn")} warnings (${file})`);
  if (count("error")) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
