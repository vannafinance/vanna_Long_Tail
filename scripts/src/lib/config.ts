/**
 * The network config (`scripts/config/<network>.json`): every asset, its price source, every pool and the protocol's
 * settings. The one source the deploy, the config check and the fork tools read.
 */
import * as anchor from "@coral-xyz/anchor";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { SCRIPTS_DIR } from "./chain";
import { toBaseUnits, UNCAPPED } from "./cli";
import { assetConfigPda } from "./pda";
import { registryHooks } from "./registry";

/** A cap in whole tokens, or no cap. */
export type Cap = "uncapped" | string;

/** A Pyth feed, by its id, and the limits its price has to keep. */
export interface PythSpec {
  pyth?: string;
  maxAgeSecs?: number;
  maxTwapDivergenceBps?: number;
  maxConfidenceBps?: number;
}

/** A CoinGecko price the keeper posts, and the one source the oracle checks each post against (`FeedConfig`): `pool` or `reference`. */
export interface CoinGeckoSpec {
  /** Checks each post against the token's deepest pool in `pools.json` that the oracle can read. */
  pool?: boolean;
  /** Checks each post against this Pyth price. */
  reference?: PythSpec;
  /**
   * The token itself is priced by `reference`. Its posts only serve the pool checks of the tokens that trade against it:
   * the oracle values such a pool with the price feed of the pool's other token.
   */
  quoteOnly?: boolean;
  /** The lowest and highest dollar price a post may have; one outside pauses the feed. */
  band?: [string, string];
  /** Each overrides the same setting in `priceFeeds`. */
  maxStalenessSecs?: number;
  maxDevBps?: number;
  emaAlphaBps?: number;
}

/**
 * A DEX pool's LP token, priced from what the pool holds and its two tokens' own prices (the oracle's `raydium.rs`).
 * The oracle reads the pool itself and refuses one that is not this LP token's or not its program's.
 */
export interface LpSpec {
  /** The pool's program, as `config/protocols.json` names it. */
  program: string;
  pool: string;
  /** The pool's two token vaults, and the assets of this config they hold, in the pool's own order. */
  vaults: [string, string];
  tokens: [string, string];
}

export interface OracleSpec extends PythSpec {
  /** Another asset whose price source this one takes, overriding only what it sets itself. */
  same?: string;
  coingecko?: CoinGeckoSpec;
  /** The Kamino reserve the token is a receipt of. */
  receipt?: { account: string; program: string };
  /** The DEX pool the token is a share of. */
  lp?: LpSpec;
}

export interface AssetSpec {
  /** How much of the token one margin may count toward borrowing; a liquidation counts all of it. */
  maxCollateralPerMargin?: Cap;
  /** How much of the token's value counts in the health factor, in bps; 10,000 when absent. */
  weightBps?: number;
  mint: string;
  decimals: number;
  tokenProgram?: "token" | "token-2022";
  collateral: boolean;
  acceptIssuerControls?: boolean;
  /**
   * Whether owners may deposit the token directly (`deposits_enabled`); true when absent. A farm's receipt (kSOL,
   * kUSDC, ...) or a pool's LP token is collateral that only arrives through `margin_execute`: false.
   */
  deposit?: boolean;
  oracle: OracleSpec;
}

export interface PoolSpec {
  rateCurve: { linear: string; jump: string; multiplier: string };
  reserveFactorBps: number;
  supplyCap?: Cap;
  borrowCap?: Cap;
  status?: "active" | "supply-only" | "repay-only" | "frozen";
  /**
   * What the admin supplies, in whole tokens, in the transaction that opens the pool, so the team is its first lender
   * (Kamino has a pool's creator deposit when opening it). The first supply locks `MIN_INITIAL_SHARES` base units for
   * good; the admin keeps the rest as shares it can redeem. The admin must hold it; SOL is wrapped from its balance.
   */
  seedSupply?: string;
}

/**
 * A Raydium CLMM pool the CLI and an app offer for positions. The programs need no list: they count a position in any pool
 * of two allowed tokens, at those tokens' own prices.
 */
export interface ClmmPoolSpec {
  pool: string;
  /** The assets of this config the pool holds, in its own order. */
  tokens: [string, string];
}

export interface NetworkConfig {
  rpc: string;
  fork: boolean;
  accountLimit: number;
  protocol: {
    treasury: string;
    maxAssetsPerMargin: number;
    maxDebtsPerMargin: number;
    /**
     * The most allowed tokens a margin may hold at once (`admin_set_token_limit`), 1 to 24; required. It bounds a
     * liquidation close-out, and once set it cannot be switched off.
     */
    maxTokensPerMargin: number;
    /**
     * The liquidation line in bps of debt (`ConfigUpdate::HealthLine`): a margin whose value / debt is at or under it
     * is liquidated. 10,500 to 20,000, under `borrowLineBps`. Mainnet: 11,000 (1.1).
     */
    healthLineBps: number;
    /**
     * The borrow line in bps of debt (`ConfigUpdate::BorrowLine`): the least health factor a borrow, a withdrawal or a
     * `margin_execute` that loses value may leave. 10,500 to 20,000, above `healthLineBps`. Mainnet: 14,500 (1.45).
     */
    borrowLineBps: number;
    /**
     * The most leverage a borrow may leave, in bps (`ConfigUpdate::MaxLeverage`): total assets over total assets less
     * debt. Mainnet: 30,000 (3x).
     */
    maxLeverageBps: number;
  };
  priceFeeds: {
    /** The only key that may post CoinGecko prices; "admin" names the admin. */
    keeper: string;
    /** A feed older than this is stale. */
    maxStalenessSecs: number;
    /** How far a post may be from its pool or reference price before the feed pauses. */
    maxDevBps: number;
    /** How much of each post enters the moving average. */
    emaAlphaBps: number;
  };
  assets: Record<string, AssetSpec>;
  pools: Record<string, PoolSpec>;
  clmmPools: Record<string, ClmmPoolSpec>;
  integrations: string[];
}

export const CONFIG_DIR = path.join(SCRIPTS_DIR, "config");

/** `--config file.json`, or `config/<network>.json`. */
export function configFile(network: string, file?: string): string {
  return file ?? path.join(CONFIG_DIR, `${network}.json`);
}

export function loadConfig(network: string, file?: string): NetworkConfig {
  const at = configFile(network, file);
  if (!fs.existsSync(at)) throw new Error(`no network config ${at}`);
  const cfg: NetworkConfig = JSON.parse(fs.readFileSync(at, "utf8"));
  // Every asset config this network can have, known without a scan of the program (see `registryHooks`).
  registryHooks.known.assetConfig ??= () => Object.values(cfg.assets).map(({ mint }) => assetConfigPda(new PublicKey(mint))[0]);
  return cfg;
}

/** A key the config sets, refusing a placeholder still left in it. */
export function configKey(value: string, what: string): PublicKey {
  if (value.startsWith("REPLACE")) throw new Error(`${what} is still "${value}" in the network config`);
  return new PublicKey(value);
}

export function tokenProgramOf(spec: { tokenProgram?: string }): PublicKey {
  return spec.tokenProgram === "token-2022" ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
}

/** A cap in base units: the program's `UNCAPPED` when absent or "uncapped". */
export function capUnits(cap: Cap | undefined, decimals: number): anchor.BN {
  return !cap || cap === "uncapped" ? UNCAPPED : toBaseUnits(cap, decimals);
}

/** An asset's price source with `same` followed: the named asset's source, overridden by what this one sets. */
export function resolveOracle(cfg: Pick<NetworkConfig, "assets">, spec: OracleSpec, seen: string[] = []): OracleSpec {
  if (!spec.same) return spec;
  if (seen.includes(spec.same)) throw new Error(`price "same" loop through ${[...seen, spec.same].join(" -> ")}`);
  const base = cfg.assets[spec.same];
  if (!base) throw new Error(`price "same": "${spec.same}" is not an asset in the network config`);
  const { receipt: _receipt, ...inherited } = resolveOracle(cfg, base.oracle, [...seen, spec.same]);
  return { ...inherited, ...spec, same: undefined };
}

/** The config's LP tokens by name, and the pool each is a share of. */
export function lpAssetsOf(cfg: Pick<NetworkConfig, "assets">): { name: string; mint: PublicKey; lp: LpSpec }[] {
  return Object.entries(cfg.assets).flatMap(([name, { mint, oracle }]) => (oracle.lp ? [{ name, mint: new PublicKey(mint), lp: oracle.lp }] : []));
}

/** The Pyth feed an asset reads: its own price, or what its CoinGecko posts are checked against. */
export function pythSpecOf(cfg: Pick<NetworkConfig, "assets">, spec: OracleSpec): PythSpec {
  const resolved = resolveOracle(cfg, spec);
  return resolved.coingecko ? (resolved.coingecko.reference ?? {}) : resolved;
}

/** The id of every Pyth feed the config reads. */
export function pythFeedsOf(cfg: Pick<NetworkConfig, "assets">): string[] {
  return [...new Set(Object.values(cfg.assets).flatMap(({ oracle }) => pythSpecOf(cfg, oracle).pyth ?? []))];
}
