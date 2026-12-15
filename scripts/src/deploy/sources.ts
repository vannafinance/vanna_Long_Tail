/** The oracle's setting for a token (`set_price_source`): which source prices it, and the accounts it reads. */
import { PublicKey } from "@solana/web3.js";
import { pythFeedAccount } from "../lib/chain";
import { AssetSpec, LpSpec, NetworkConfig, PythSpec, resolveOracle } from "../lib/config";
import { priceFeedPda } from "../lib/pda";
import { protocolProgram } from "../protocols";

/** Which source prices a token (`SourceKind`), and the byte the price book stores for it. */
const SOURCE_KIND_BYTE = { pyth: 1, kamino: 2, coinGecko: 3, lp: 4 } as const;
export type SourceKind = { [K in keyof typeof SOURCE_KIND_BYTE]?: Record<string, never> };

export function kindByte(kind: SourceKind): number {
  return SOURCE_KIND_BYTE[Object.keys(kind)[0] as keyof typeof SOURCE_KIND_BYTE];
}

/** A receipt is a Kamino reserve; an xStock is priced by its own token feed, not its mint. */
export function receiptProgram(name: string): PublicKey {
  if (name === "token-2022") throw new Error(`a token-2022 mint is no receipt: price the token by its own feed`);
  return name.length >= 32 ? new PublicKey(name) : protocolProgram(name);
}

/** An `OracleConfig` with nothing set; each source fills in only its own fields. */
export function emptyOracleConfig() {
  return {
    pythPrice: PublicKey.default,
    receiptAccount: PublicKey.default,
    receiptProgram: PublicKey.default,
    maxAgeSecs: 0,
    maxTwapDivergenceBps: 0,
    maxConfidenceBps: 0,
  };
}

/** A Pyth feed's price: a token's own, or what its CoinGecko posts are checked against. */
export function pythSource({ pyth, maxAgeSecs = 0, maxTwapDivergenceBps = 0, maxConfidenceBps = 0 }: PythSpec): Source {
  if (!pyth) throw new Error(`a price source in the network config names no "pyth" feed`);
  const pythPrice = pythFeedAccount(pyth);
  const config = { ...emptyOracleConfig(), pythPrice, maxAgeSecs, maxTwapDivergenceBps, maxConfidenceBps };
  return { kind: { pyth: {} }, config, accounts: [pythPrice] };
}

/**
 * A Kamino receipt: the setting names only the reserve; the oracle prices it through its liquidity token's source.
 * `same` names that token, whose accounts every call pricing the receipt must also pass.
 */
function kaminoSource(cfg: NetworkConfig, { oracle: raw }: AssetSpec) {
  const receipt = raw.receipt!;
  if (!raw.same) throw new Error(`a Kamino receipt (${receipt.account}) names its liquidity token with "same"`);
  const underlying = cfg.assets[raw.same];
  if (!underlying) throw new Error(`price "same": "${raw.same}" is not an asset in the network config`);
  if (underlying.oracle.receipt) throw new Error(`"${raw.same}" is a receipt itself: a receipt is priced through its own token's price`);
  const reserve = new PublicKey(receipt.account);
  const config = { ...emptyOracleConfig(), receiptAccount: reserve, receiptProgram: receiptProgram(receipt.program) };
  return { kind: { kamino: {} }, config, accounts: [reserve, ...oracleOf(cfg, underlying).accounts] };
}

/** A CoinGecko price: the setting is in the mint's price feed (`feeds.ts`), so the price book only names the kind. */
function coinGeckoSource(spec: AssetSpec) {
  return { kind: { coinGecko: {} }, config: emptyOracleConfig(), accounts: [priceFeedPda(new PublicKey(spec.mint))] };
}

/** A token's price source, and every account the oracle reads to price it. */
export interface Source {
  kind: SourceKind;
  config: ReturnType<typeof emptyOracleConfig>;
  accounts: PublicKey[];
}

/**
 * A pool's LP token: the setting names the pool and its program, and the oracle prices the token from the pool's vaults and its two tokens' own sources.
 */
function lpSource(cfg: NetworkConfig, lp: LpSpec): Source {
  const pool = new PublicKey(lp.pool);
  const config = { ...emptyOracleConfig(), receiptAccount: pool, receiptProgram: protocolProgram(lp.program) };
  return { kind: { lp: {} }, config, accounts: [pool, ...lp.vaults.map((vault) => new PublicKey(vault)), ...lpTokens(cfg, lp).flatMap((token) => oracleOf(cfg, token).accounts)] };
}

/** The two assets of the config that an LP token is a share of. */
export function lpTokens(cfg: Pick<NetworkConfig, "assets">, { pool, tokens }: LpSpec): AssetSpec[] {
  return tokens.map((name) => {
    const token = cfg.assets[name];
    if (!token) throw new Error(`pool ${pool} holds "${name}", which is not an asset in the network config`);
    if (token.oracle.lp) throw new Error(`pool ${pool} holds "${name}", an LP token itself: the oracle prices none by another`);
    return token;
  });
}

/** The oracle, setting and accounts the config gives a token. */
export function oracleOf(cfg: NetworkConfig, spec: AssetSpec): Source {
  if (spec.oracle.receipt) return kaminoSource(cfg, spec);
  if (spec.oracle.lp) return lpSource(cfg, spec.oracle.lp);
  const oracle = resolveOracle(cfg, spec.oracle);
  if (oracle.coingecko && !oracle.coingecko.quoteOnly) return coinGeckoSource(spec);
  return pythSource(oracle.coingecko?.reference ?? oracle);
}
