/**
 * The tokens whose Raydium pools the Rust tests keep copies of. The protocol lists only some of them: BOME, WIF, POPCAT
 * and RAY are here because their pools are AMM v4 ones of every shape the programs have to read and price.
 */
import { PublicKey } from "@solana/web3.js";
import { JUP, Token, USDC, USDT, WSOL } from "../config/solana";

const token = (symbol: string, mint: string, decimals: number): Token => ({ symbol, mint: new PublicKey(mint), decimals });

export const BOME = token("BOME", "ukHH6c7mMyiWCf1b9pnWe25TSpkDDt3H5pQZgZ74J82", 6);
export const POPCAT = token("POPCAT", "7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr", 9);
export const RAY = token("RAY", "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R", 6);
export const WIF = token("WIF", "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm", 6);

export const FIXTURE_TOKENS: readonly Token[] = [BOME, WIF, JUP, POPCAT, RAY, USDC, USDT, WSOL];
