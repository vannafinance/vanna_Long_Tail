/**
 * The tokens the fork tools (`npm run devnet`, `npm run integrations-fork`) know by name: mint, decimals and token
 * program. The deploy reads `config/<network>.json` instead, which also says how each is priced.
 */
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import { CRCLX, GLDX, JUP, QQQX, SPYX } from "../config/solana";

export type AssetKey = "usdc" | "usdt" | "wsol" | "gldx" | "spyx" | "qqqx" | "crclx" | "jup" | "jitosol" | "jupsol" | "jupusd" | "nvdax" | "tslax" | "googlx" | "aaplx" | "skr";

export const ASSET_MINTS: Record<AssetKey, PublicKey> = {
  usdc: new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"),
  usdt: new PublicKey("Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"),
  wsol: new PublicKey("So11111111111111111111111111111111111111112"),
  gldx: GLDX.mint,
  spyx: SPYX.mint,
  qqqx: QQQX.mint,
  crclx: CRCLX.mint,
  jup: JUP.mint,
  jitosol: new PublicKey("J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn"),
  jupsol: new PublicKey("jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v"),
  jupusd: new PublicKey("JuprjznTrTSp2UFa3ZBUFgwdAmtZCq4MQCwysN55USD"),
  nvdax: new PublicKey("Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh"),
  tslax: new PublicKey("XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB"),
  googlx: new PublicKey("XsCPL9dNWBMvFtTmwcCA5v3xWPSMEBCszbQdiLLq6aN"),
  aaplx: new PublicKey("XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp"),
  // Seeker (Solana Mobile). Registered for the mobile app only; the website does not list it.
  skr: new PublicKey("SKRbvo6Gf7GondiT3BbTfuRDPqLWei4j2Qy2NPGZhW3"),
};
export const USDC_MINT = ASSET_MINTS.usdc;

export const ASSET_DECIMALS: Record<AssetKey, number> = {
  usdc: 6,
  usdt: 6,
  wsol: 9,
  gldx: GLDX.decimals,
  spyx: SPYX.decimals,
  qqqx: QQQX.decimals,
  crclx: CRCLX.decimals,
  jup: JUP.decimals,
  jitosol: 9,
  jupsol: 9,
  jupusd: 6,
  nvdax: 8,
  tslax: 8,
  googlx: 8,
  aaplx: 8,
  skr: 6,
};

const TOKEN_2022_ASSETS: readonly AssetKey[] = ["gldx", "spyx", "qqqx", "crclx", "nvdax", "tslax", "googlx", "aaplx"];

export function tokenProgramFor(asset: AssetKey): PublicKey {
  return TOKEN_2022_ASSETS.includes(asset) ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
}

const ASSET_ALIASES: Record<string, AssetKey> = { sol: "wsol" };

export function assetKeyFromString(value: string): AssetKey {
  const v = value.toLowerCase();
  const key = (ASSET_ALIASES[v] ?? v) as AssetKey;
  if (key in ASSET_MINTS) return key;
  throw new Error(`unknown asset "${value}" — expected ${Object.keys(ASSET_MINTS).join("|")}`);
}
