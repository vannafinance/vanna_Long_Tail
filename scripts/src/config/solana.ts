/**
 * The mainnet tokens and Raydium programs the swaps, the pool finder and the price keeper use, and the checks each of
 * them runs at startup. Tokens are identified by mint only: copycat tokens share the same symbols.
 */
import { AMM_V4, CLMM_PROGRAM_ID, CREATE_CPMM_POOL_PROGRAM } from "@raydium-io/raydium-sdk-v2";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, unpackMint } from "@solana/spl-token";
import { Connection, PublicKey } from "@solana/web3.js";

export interface Token {
  /** For display only. */
  symbol: string;
  mint: PublicKey;
  decimals: number;
  /** The program that owns the mint: its token accounts are derived from it. SPL Token when missing. */
  tokenProgram?: PublicKey;
}

const token = (symbol: string, mint: string, decimals: number, tokenProgram = TOKEN_PROGRAM_ID): Token => ({ symbol, mint: new PublicKey(mint), decimals, tokenProgram });
/** A tokenized stock or fund from Backed (https://xstocks.fi), each a Token-2022 mint. */
const xStock = (symbol: string, mint: string): Token => token(symbol, mint, 8, TOKEN_2022_PROGRAM_ID);

/** Gold. */
export const GLDX = xStock("GLDx", "Xsv9hRk1z5ystj9MhnA7Lq4vjSsLwzL2nxrwmwtD3re");
/** The S&P 500. */
export const SPYX = xStock("SPYx", "XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W");
/** The Nasdaq-100. */
export const QQQX = xStock("QQQx", "Xs8S1uUs1zvS2p7iwtsG3b6fkhpvmwz4GYU3gWAmWHZ");
/** Circle. */
export const CRCLX = xStock("CRCLx", "XsueG8BtpquVJX9LVLLEGuViXUungE6WmK5YZ3p3bd1");
export const JUP = token("JUP", "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", 6);
export const USDC = token("USDC", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", 6);
/** As published by Tether: https://tether.to/en/supported-protocols/ */
export const USDT = token("USDT", "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", 6);
export const WSOL = token("wSOL", "So11111111111111111111111111111111111111112", 9);

export const TOKENS: readonly Token[] = [GLDX, SPYX, QQQX, CRCLX, JUP, USDC, USDT, WSOL];
export const X_STOCKS: readonly Token[] = [GLDX, SPYX, QQQX, CRCLX];

export function tokenByMint(mint: PublicKey): Token {
  const found = TOKENS.find((t) => t.mint.equals(mint));
  if (!found) throw new Error(`mint ${mint.toBase58()} is not a configured token`);
  return found;
}

/** The token program of a mint: what its token accounts are derived from. SPL Token for a mint not listed above, as every LP token is. */
export function tokenProgramOfMint(mint: PublicKey): PublicKey {
  return TOKENS.find((t) => t.mint.equals(mint))?.tokenProgram ?? TOKEN_PROGRAM_ID;
}

export type PoolType = "amm_v4" | "cpmm" | "clmm";

export interface DexProgram {
  poolType: PoolType;
  program: PublicKey;
  /** The same address as Raydium's SDK exports it. */
  sdkProgram: PublicKey;
}

const dex = (poolType: PoolType, program: string, sdkProgram: PublicKey): DexProgram => ({ poolType, program: new PublicKey(program), sdkProgram });

export const DEX_PROGRAMS: readonly DexProgram[] = [
  dex("amm_v4", "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8", AMM_V4),
  dex("cpmm", "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C", CREATE_CPMM_POOL_PROGRAM),
  dex("clmm", "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK", CLMM_PROGRAM_ID),
];

/** Raydium's concentrated-liquidity program. */
export const CLMM = DEX_PROGRAMS.find(({ poolType }) => poolType === "clmm")!.program;

/** Throws when a program ID above differs from the one Raydium's SDK would call. */
export function checkProgramIds(programs: readonly DexProgram[] = DEX_PROGRAMS): void {
  for (const { poolType, program, sdkProgram } of programs) {
    if (!program.equals(sdkProgram)) {
      throw new Error(`raydium ${poolType}: the config has ${program.toBase58()}, its SDK has ${sdkProgram.toBase58()}`);
    }
  }
}

/** Throws when a mint is missing, is not a mint of its token program, or has other decimals on chain than in the config. */
export async function checkMints(conn: Pick<Connection, "getMultipleAccountsInfo">, tokens: readonly Token[] = TOKENS): Promise<void> {
  const accounts = await conn.getMultipleAccountsInfo(tokens.map((t) => t.mint));
  tokens.forEach(({ symbol, mint, decimals, tokenProgram }, i) => {
    const account = accounts[i];
    if (!account) throw new Error(`${symbol}: mint ${mint.toBase58()} does not exist on this cluster`);
    const onChain = unpackMint(mint, account, tokenProgram).decimals;
    if (onChain !== decimals) throw new Error(`${symbol}: ${onChain} decimals on chain, ${decimals} in the config`);
  });
}

/** Every service and adapter runs this once before it uses the addresses above. */
export async function runStartupChecks(conn: Connection): Promise<void> {
  checkProgramIds();
  await checkMints(conn);
}
