/**
 * Checks a network config before anything is sent: the two lines and the token limit within the program's bounds, every LP token's
 * settings, every token's weight next to a position's, the worst-case liquidation within the network's account limit, and every Pyth account the config reads live.
 */
import { TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import { ComputeBudgetProgram, Keypair, PublicKey } from "@solana/web3.js";
import { nftAccountOf, personalPositionPda } from "../devnet/positions";
import { chainTime, PUBLISH_TIME_OFFSET, pythFeedAccount } from "../lib/chain";
import { ata } from "../lib/cli";
import { AssetSpec, NetworkConfig, pythSpecOf, tokenProgramOf } from "../lib/config";
import { assetConfigPda, debtPositionPda, eventAuthorityPda, ORACLE, priceBookPda, PROGRAM_ID, protocolConfigPda, reservePda } from "../lib/pda";
import {
  Ctx,
  DEFAULT_BORROW_LINE_BPS,
  DEFAULT_MAX_LEVERAGE_BPS,
  MAX_ASSETS,
  MAX_POSITIONS,
  MAX_HEALTH_LINE_BPS,
  MAX_MAX_LEVERAGE_BPS,
  MAX_TOTAL_POSITIONS,
  MIN_HEALTH_LINE_BPS,
  POSITION_WEIGHT_BPS,
} from "./context";
import { lpTokens, oracleOf } from "./sources";

/**
 * Mirrors `ProtocolConfig::set_health_line` and `set_borrow_line`: each 10,500 to 20,000 bps, the liquidation line
 * under the borrow line. Both required: `initialize_protocol` takes them.
 */
export function lines(cfg: NetworkConfig): { line: number; borrowLine: number } {
  const check = (key: "healthLineBps" | "borrowLineBps") => {
    const bps = cfg.protocol[key];
    if (!Number.isInteger(bps) || bps < MIN_HEALTH_LINE_BPS || bps > MAX_HEALTH_LINE_BPS) {
      throw new Error(`protocol.${key} must be a whole number from ${MIN_HEALTH_LINE_BPS} to ${MAX_HEALTH_LINE_BPS}, got ${bps}`);
    }
    return bps;
  };
  const line = check("healthLineBps");
  const borrowLine = check("borrowLineBps");
  if (line >= borrowLine) throw new Error(`protocol.healthLineBps (${line}) must be under protocol.borrowLineBps (${borrowLine})`);
  return { line, borrowLine };
}

/** Mirrors `ProtocolConfig::borrow_line`: a config from before the borrow line reads 0 and gets the default. */
export function liveBorrowLineBps(config: any): number {
  return config.borrowLineBps === 0 ? Math.max(DEFAULT_BORROW_LINE_BPS, config.healthLineBps) : config.borrowLineBps;
}

/** Mirrors `ProtocolConfig::set_max_leverage`: above 1x, at most `MAX_MAX_LEVERAGE_BPS`. */
export function maxLeverageBps(cfg: NetworkConfig): number {
  const bps = cfg.protocol.maxLeverageBps;
  if (!Number.isInteger(bps) || bps <= 10_000 || bps > MAX_MAX_LEVERAGE_BPS) {
    throw new Error(`protocol.maxLeverageBps must be a whole number above 10000 and at most ${MAX_MAX_LEVERAGE_BPS} (30000 is 3x), got ${bps}`);
  }
  return bps;
}

/** Mirrors `ProtocolConfig::max_leverage`: a config from before the leverage limit reads 0 and gets the default. */
export function liveMaxLeverageBps(config: any): number {
  return config.maxLeverageBps === 0 ? DEFAULT_MAX_LEVERAGE_BPS : config.maxLeverageBps;
}

/** As `ProtocolConfig::set_token_limit`: 1 to `MAX_ASSETS`. The program refuses 0: the limit cannot be switched off. */
export function maxTokensPerMargin(cfg: NetworkConfig): number {
  const max = cfg.protocol.maxTokensPerMargin;
  if (!Number.isInteger(max) || max < 1 || max > MAX_ASSETS) {
    throw new Error(`protocol.maxTokensPerMargin must be a whole number from 1 to ${MAX_ASSETS} (5 on mainnet): it bounds what a liquidation close-out has to list, got ${max}`);
  }
  return max;
}

/** n choose k (a float; only compared with `EXACT_SEARCH_LIMIT`). */
function binomial(n: number, k: number): number {
  let r = 1;
  for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i;
  return r;
}

function* combinations<T>(items: T[], count: number, start = 0, picked: T[] = []): Generator<T[]> {
  if (picked.length === count) {
    yield picked;
    return;
  }
  for (let i = start; i <= items.length - (count - picked.length); i++) yield* combinations(items, count, i + 1, [...picked, items[i]]);
}

/** Past this many (held tokens, debts) choices the worst case is estimated greedily instead of searched. */
const EXACT_SEARCH_LIMIT = 2_000_000;

function pickWorst(keys: Set<string>, lists: string[][], count: number): void {
  const left = [...lists];
  for (let n = 0; n < count && left.length > 0; n++) {
    const fresh = (list: string[]) => new Set(list.filter((k) => !keys.has(k))).size;
    left.sort((a, b) => fresh(b) - fresh(a));
    left.shift()!.forEach((k) => keys.add(k));
  }
}

/**
 * The most distinct accounts `base` plus `held` of the token lists and `owed` of the debt lists can make: every choice
 * is tried while there are at most `EXACT_SEARCH_LIMIT`, otherwise the lists adding the most new accounts are taken one
 * at a time. Accounts two positions share (a token program, a price feed, a mint held and owed) count once,
 * as in the transaction.
 */
function worstUnion(base: string[], tokens: string[][], held: number, debts: string[][], owed: number): number {
  if (binomial(tokens.length, held) * binomial(debts.length, owed) > EXACT_SEARCH_LIMIT) {
    const keys = new Set(base);
    pickWorst(keys, tokens, held);
    pickWorst(keys, debts, owed);
    return keys.size;
  }
  const debtChoices = [...combinations(debts, owed)].map((choice) => [...new Set(choice.flat())]);
  let worst = 0;
  for (const choice of combinations(tokens, held)) {
    const keys = new Set([...base, ...choice.flat()]);
    for (const debt of debtChoices) worst = Math.max(worst, keys.size + debt.filter((k) => !keys.has(k)).length);
  }
  return worst;
}

/**
 * The most accounts one close-out transaction can lock (`public_liquidate`, as `devnet liquidate` sends it), to hold
 * against the network's account limit. The liquidator's token accounts are opened before it, so the transaction is a
 * compute budget, then the close-out: the liquidator, protocol config, margin, event authority and the program; per held
 * token its asset config and the margin's vault, and to receive it its mint, token program and the liquidator's account;
 * per debt its asset config, reserve and debt position, and to repay it its mint, token program, the liquidator's account
 * and the reserve's vault; and the oracle program, its price book and every account each position's price reads (a
 * CoinGecko feed, a Pyth feed, a Kamino reserve with its token's price, or an LP token's pool with its vaults and its
 * two tokens' prices). A liquidity position takes one of the held tokens' places: the margin's and the liquidator's accounts
 * for its NFT, the NFT's mint and token program, the position, the pool and its two tokens' prices.
 */
export function worstLiquidationAccounts(cfg: NetworkConfig): number {
  const margin = Keypair.generate().publicKey;
  const liquidator = Keypair.generate().publicKey;
  const keys = (list: PublicKey[]) => list.map((k) => k.toBase58());
  const base = keys([
    liquidator,
    margin,
    ComputeBudgetProgram.programId,
    PROGRAM_ID,
    protocolConfigPda()[0],
    eventAuthorityPda(),
    ORACLE,
    priceBookPda(),
  ]);
  // What lists and prices a position, held or owed, and what the liquidator receives or repays it with.
  const listed = (spec: AssetSpec) => {
    const mint = new PublicKey(spec.mint);
    return [assetConfigPda(mint)[0], mint, tokenProgramOf(spec), ata(liquidator, mint, tokenProgramOf(spec)), ...oracleOf(cfg, spec).accounts];
  };
  const tokens = Object.values(cfg.assets)
    .filter((spec) => spec.collateral)
    .map((spec) => keys([...listed(spec), ata(margin, new PublicKey(spec.mint), tokenProgramOf(spec))]));
  // Only an asset with a pool can be borrowed.
  const debts = Object.entries(cfg.assets)
    .filter(([symbol]) => cfg.pools[symbol])
    .map(([, spec]) => {
      const mint = new PublicKey(spec.mint);
      const [reserve] = reservePda(mint);
      return keys([...listed(spec), reserve, debtPositionPda(margin, reserve)[0], ata(reserve, mint, tokenProgramOf(spec))]);
    });
  // A margin lists only the tokens it holds, at most `maxTokensPerMargin`: the worst of them. A debt may be in a token
  // the margin no longer holds.
  const worstWith = (positions: string[][]) => {
    const held = Math.min(maxTokensPerMargin(cfg) - positions.length, tokens.length);
    return worstUnion([...base, ...positions.flat()], tokens, held, debts, Math.min(cfg.protocol.maxDebtsPerMargin, debts.length));
  };
  const positions = Object.values(cfg.clmmPools).map(({ pool: address, tokens: pair }) => {
    const [pool, nftMint] = [new PublicKey(address), Keypair.generate().publicKey];
    const own = [nftMint, personalPositionPda(nftMint), nftAccountOf(margin, nftMint), nftAccountOf(liquidator, nftMint), TOKEN_2022_PROGRAM_ID];
    return keys([...own, pool, ...pair.flatMap((name) => oracleOf(cfg, cfg.assets[name]).accounts)]);
  });
  const most = Math.min(MAX_POSITIONS, maxTokensPerMargin(cfg), positions.length);
  return Math.max(...Array.from({ length: most + 1 }, (_, count) => [...combinations(positions, count)].map(worstWith)).flat());
}

/** Every LP token: its pool's program is one margins may call, and it weighs no more than either of its two tokens. */
export function checkLpTokens(cfg: NetworkConfig): void {
  for (const [symbol, { weightBps = 10_000, deposit, oracle }] of Object.entries(cfg.assets)) {
    if (!oracle.lp) continue;
    if (!cfg.integrations.includes(oracle.lp.program)) throw new Error(`${symbol}: its pool's program ${oracle.lp.program} is not an integration of this network, so no margin could take the liquidity out`);
    const most = Math.min(...lpTokens(cfg, oracle.lp).map((token) => token.weightBps ?? 10_000));
    if (weightBps > most) throw new Error(`${symbol}: weightBps ${weightBps} is above ${most}, the lowest of its two tokens`);
    if (deposit !== false) throw new Error(`${symbol}: an LP token only arrives through margin_execute, so it needs "deposit": false`);
  }
}

/**
 * Concentrated liquidity: Raydium's CLMM program is one margins may call, the config's pools are of collateral tokens, and no
 * token weighs less than a position. A position in any pool of two collateral tokens counts at the program's one weight, so a
 * lighter token would count for more inside a position than on its own.
 */
export function checkClmmPools(cfg: NetworkConfig): void {
  if (Object.keys(cfg.clmmPools).length > 0 && !cfg.integrations.includes("raydium-clmm")) throw new Error("clmmPools: raydium-clmm is not an integration of this network, so no margin could hold a position");
  for (const [name, { tokens }] of Object.entries(cfg.clmmPools)) {
    if (!tokens.every((token) => cfg.assets[token]?.collateral)) throw new Error(`${name}: ${tokens.join(" and ")} must both be collateral in this config`);
  }
  if (!cfg.integrations.includes("raydium-clmm")) return;
  for (const [symbol, { collateral, weightBps = 10_000 }] of Object.entries(cfg.assets)) {
    if (collateral && weightBps < POSITION_WEIGHT_BPS) throw new Error(`${symbol}: weightBps ${weightBps} is under ${POSITION_WEIGHT_BPS}, what the program counts a liquidity position at`);
  }
}

/** Refuses a config the program or the network cannot run (`--force` accepts a liquidation over the account limit). */
export function checkLimits(cfg: NetworkConfig, force: boolean): void {
  const p = cfg.protocol;
  lines(cfg);
  maxLeverageBps(cfg);
  checkLpTokens(cfg);
  checkClmmPools(cfg);
  const tokens = Object.values(cfg.assets).filter((a) => a.collateral).length;
  const worst = worstLiquidationAccounts(cfg);
  console.log(`collateral tokens ${tokens} (${p.maxTokensPerMargin} held at once), debts ${p.maxDebtsPerMargin}: worst-case liquidation ≈ ${worst} accounts of ${cfg.accountLimit}`);
  if (tokens + p.maxDebtsPerMargin > p.maxAssetsPerMargin) {
    throw new Error(`${tokens} tokens + ${p.maxDebtsPerMargin} debts exceed maxAssetsPerMargin ${p.maxAssetsPerMargin}`);
  }
  if (worst > cfg.accountLimit && !force) {
    throw new Error(`a liquidation could need ${worst} accounts, above this network's ${cfg.accountLimit}; remove collateral or pass --force`);
  }
  if (p.maxAssetsPerMargin > MAX_TOTAL_POSITIONS) {
    throw new Error(`maxAssetsPerMargin ${p.maxAssetsPerMargin} is above ${MAX_TOTAL_POSITIONS}, the most one oracle answer holds (R2-17)`);
  }
}

/**
 * Every Pyth account the config's prices read, checked before anything is sent. Registering an asset, setting its
 * price source or opening its price feed reads its Pyth accounts, so a missing one fails that step. On a fork `apply` writes them first; a stale one
 * registers, but the asset counts nothing until its price is refreshed.
 */
export async function checkPrices(ctx: Ctx, sending: boolean, force: boolean): Promise<void> {
  const feeds: { symbol: string; feed: string; maxAge: number }[] = [];
  for (const [symbol, spec] of Object.entries(ctx.cfg.assets)) {
    const { pyth: feed, maxAgeSecs: maxAge = 0 } = pythSpecOf(ctx.cfg, spec.oracle);
    if (feed) feeds.push({ symbol, feed, maxAge });
  }
  const accounts = await ctx.conn.getMultipleAccountsInfo(feeds.map(({ feed }) => pythFeedAccount(feed)));
  const now = await chainTime(ctx.conn);
  const missing: string[] = [];
  feeds.forEach(({ symbol, feed, maxAge }, n) => {
    const label = `${symbol} (Pyth ${feed.slice(0, 8)}…, ${pythFeedAccount(feed).toBase58()})`;
    const account = accounts[n];
    if (!account) return missing.push(label);
    const age = now - Number(account.data.readBigInt64LE(PUBLISH_TIME_OFFSET));
    if (maxAge > 0 && age > maxAge) console.warn(`stale price: ${label}: ${age}s old, max ${maxAge}s`);
  });
  for (const line of missing) console.warn(`MISSING price account: ${line}`);
  if (missing.length > 0 && sending && !force) {
    throw new Error(`${missing.length} Pyth price accounts do not exist on this network yet; create them first (or pass --force)`);
  }
}
