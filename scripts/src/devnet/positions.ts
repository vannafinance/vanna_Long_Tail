import * as anchor from "@coral-xyz/anchor";
import { getPdaPersonalPositionAddress, PersonalPositionLayout } from "@raydium-io/raydium-sdk-v2";
import { createAssociatedTokenAccountIdempotentInstruction, TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import { AccountInfo, AccountMeta, Connection, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { CLMM } from "../config/solana";
import { loadIdl } from "../lib/chain";
import { ata } from "../lib/cli";
import { loadConfig, lpAssetsOf } from "../lib/config";
import { oracleSegment } from "../lib/oracle";
import { assetConfigPda, debtPositionPda, priceBookPda, priceFeedPda, protocolConfigPda, reservePda } from "../lib/pda";
import { readPool } from "../lib/pools";
import { fetchEvery } from "../lib/registry";
import { AssetKey, ASSET_MINTS } from "../lib/tokens";
import { KAMINO_RECEIPTS, ReceiptKey } from "../protocols/kamino";

export const EMPTY_ASSET_INDEX = 65535;

/** A token the fork tools know by name: those of `lib/tokens.ts`, Kamino's receipts and the config's LP tokens. */
export type PositionKey = AssetKey | ReceiptKey;

function namedAssets(): { key: string; mint: PublicKey }[] {
  return [
    ...Object.entries(ASSET_MINTS).map(([key, mint]) => ({ key, mint })),
    ...Object.entries(KAMINO_RECEIPTS).map(([key, { collateralMint }]) => ({ key, mint: collateralMint })),
    ...lpAssetsOf(loadConfig("fork")).map(({ name, mint }) => ({ key: name, mint })),
  ];
}

/** The named assets that are registered on chain. */
export async function registeredAssets(program: anchor.Program): Promise<{ key: string; mint: PublicKey; index: number }[]> {
  const assets = namedAssets();
  const accounts: ({ assetIndex: number } | null)[] = await (program.account as any).assetConfig.fetchMultiple(assets.map(({ mint }) => assetConfigPda(mint)[0]));
  return assets.flatMap((asset, i) => (accounts[i] ? [{ ...asset, index: accounts[i].assetIndex }] : []));
}

interface MarginAccountData {
  authority: PublicKey;
  debtAssetIndexes: number[];
  eventSequence: anchor.BN;
  heldTokenBits: anchor.BN[];
  /** The NFT mints of its liquidity positions, the default key in unused slots. */
  positionMints: PublicKey[];
}

interface ProtocolConfigData {
  treasury: PublicKey;
  allowedTokens: number[];
  maxTokensPerMargin: number;
}

export async function fetchMargin(program: anchor.Program, margin: PublicKey): Promise<MarginAccountData> {
  return (program.account as Record<string, { fetch(a: PublicKey): Promise<MarginAccountData> }>).marginAccount.fetch(margin);
}

async function fetchProtocolConfig(program: anchor.Program): Promise<ProtocolConfigData> {
  return (program.account as Record<string, { fetch(a: PublicKey): Promise<ProtocolConfigData> }>).protocolConfig.fetch(protocolConfigPda()[0]);
}

/** Whether a token's balance counts for this margin, as `MarginAccount::held_tokens` decides: one bit per asset index. */
function heldTokens(account: MarginAccountData): (index: number) => boolean {
  const bits = account.heldTokenBits.map((word) => BigInt(new anchor.BN(word).toString()));
  return (index) => index < 256 && (((bits[index >> 6] ?? 0n) >> BigInt(index & 63)) & 1n) === 1n;
}

/** A registered asset as its `AssetConfig` records it. */
export interface ChainAsset {
  index: number;
  assetConfig: PublicKey;
  mint: PublicKey;
  tokenProgram: PublicKey;
  decimals: number;
}

/** The price book's byte for `SourceKind::CoinGecko`: the price is in the mint's own feed. */
const COINGECKO_KIND = 3;
/** `SourceKind::Lp`: priced from its pool, the pool's vaults and its two tokens' prices. */
const LP_KIND = 4;
/** Where a Kamino reserve keeps its liquidity mint (`vanna_oracle::kamino::LIQUIDITY_MINT`). */
const KAMINO_RESERVE_LIQUIDITY_MINT = 128;

export interface Book {
  asset(index: number): ChainAsset;
  byMint(mint: PublicKey): ChainAsset;
  priceAccounts(mint: PublicKey): PublicKey[] | undefined;
}

/**
 * Every registered asset, by index, and the accounts the oracle reads to price each mint (its price book entry: a
 * CoinGecko feed, a Pyth feed, a receipt's reserve, or a DEX pool). Read from the chain, as the
 * Rust tests' `registered_assets` does, so any asset the deploy registered works here, not only the ones this CLI's
 * tables name.
 */
async function readBook(program: anchor.Program): Promise<Book> {
  const oracle = new anchor.Program(loadIdl("vanna_oracle"), program.provider);
  const [configs, book] = await Promise.all([
    fetchEvery(program, "assetConfig"),
    (oracle.account as Record<string, { fetchNullable(a: PublicKey): Promise<any> }>).priceBook.fetchNullable(priceBookPda()),
  ]);
  const assets = new Map<number, ChainAsset>();
  for (const { publicKey, account } of configs) {
    assets.set(account.assetIndex, { index: account.assetIndex, assetConfig: publicKey, mint: account.mint, tokenProgram: account.tokenProgram, decimals: account.decimals });
  }
  const prices = new Map<string, PublicKey[]>();
  const sources = book ? book.sources.slice(0, book.count) : [];
  for (const source of sources) {
    const c = source.config;
    if (source.kind === COINGECKO_KIND) {
      prices.set(source.mint.toBase58(), [priceFeedPda(source.mint)]);
      continue;
    }
    const keys: PublicKey[] = [c.pythPrice, c.receiptAccount];
    prices.set(source.mint.toBase58(), keys.filter((key) => !key.equals(PublicKey.default)));
  }
  // A Kamino receipt (kind 2) is priced through its reserve's liquidity token, so it also needs that token's accounts.
  const receipts = sources.filter((source: any) => source.kind === 2);
  const reserves = await program.provider.connection.getMultipleAccountsInfo(receipts.map((source: any) => source.config.receiptAccount));
  receipts.forEach((source: any, n: number) => {
    const reserve = reserves[n];
    if (!reserve) return;
    const liquidityMint = new PublicKey(reserve.data.subarray(KAMINO_RESERVE_LIQUIDITY_MINT, KAMINO_RESERVE_LIQUIDITY_MINT + 32));
    const own = prices.get(source.mint.toBase58()) ?? [];
    prices.set(source.mint.toBase58(), [...own, ...(prices.get(liquidityMint.toBase58()) ?? [])]);
  });
  const lpSources = sources.filter((source: any) => source.kind === LP_KIND);
  const pools = await program.provider.connection.getMultipleAccountsInfo(lpSources.map((source: any) => source.config.receiptAccount));
  lpSources.forEach((source: any, n: number) => {
    const pool = readPool(pools[n]);
    if (pool) prices.set(source.mint.toBase58(), [source.config.receiptAccount, ...pool.vaults, ...pool.mints.flatMap((mint) => prices.get(mint.toBase58()) ?? [])]);
  });
  return {
    asset(index) {
      const found = assets.get(index);
      if (!found) throw new Error(`asset index ${index} has no AssetConfig on chain`);
      return found;
    },
    byMint(mint) {
      const found = [...assets.values()].find((asset) => asset.mint.equals(mint));
      if (!found) throw new Error(`${mint.toBase58()} has no AssetConfig on chain`);
      return found;
    },
    priceAccounts: (mint) => prices.get(mint.toBase58()),
  };
}

/** A position in a Raydium CLMM pool, by its NFT. */
export interface LiquidityPosition {
  nftMint: PublicKey;
  pool: PublicKey;
  /** The pool's two tokens, in its own order. */
  mints: [PublicKey, PublicKey];
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
}

/** A position by its NFT, with the pool it is in and that pool's two tokens. */
export type PositionRef = Pick<LiquidityPosition, "nftMint" | "pool" | "mints">;

/** Where Raydium keeps the position an NFT stands for. */
export const personalPositionPda = (nftMint: PublicKey) => getPdaPersonalPositionAddress(CLMM, nftMint).publicKey;
export const nftAccountOf = (owner: PublicKey, nftMint: PublicKey) => ata(owner, nftMint, TOKEN_2022_PROGRAM_ID);

/** The liquidity positions a margin holds, as the program lists them. */
export const positionMintsOf = ({ positionMints }: Pick<MarginAccountData, "positionMints">) => positionMints.filter((mint) => !mint.equals(PublicKey.default));

/** Positions by their NFTs, as Raydium has them now. */
export async function fetchLiquidity(conn: Connection, nftMints: PublicKey[]): Promise<LiquidityPosition[]> {
  if (nftMints.length === 0) return [];
  const accounts = await conn.getMultipleAccountsInfo(nftMints.map(personalPositionPda));
  const positions = accounts.map((account, i) => {
    if (!account?.owner.equals(CLMM)) throw new Error(`${nftMints[i].toBase58()} is not the NFT of an open position`);
    return PersonalPositionLayout.decode(account.data);
  });
  const mints = await poolMints(conn, positions.map(({ poolId }) => poolId));
  return positions.map(({ nftMint, poolId, tickLower, tickUpper, liquidity }, i) => ({ nftMint, pool: poolId, mints: mints[i], tickLower, tickUpper, liquidity: BigInt(liquidity.toString()) }));
}

async function poolMints(conn: Connection, pools: PublicKey[]): Promise<[PublicKey, PublicKey][]> {
  return (await conn.getMultipleAccountsInfo(pools)).map((account, i) => {
    const pool = readPool(account);
    if (pool?.dex.poolType !== "clmm") throw new Error(`${pools[i].toBase58()} is not a Raydium CLMM pool`);
    return pool.mints;
  });
}

/** What the oracle reads to price a position: the position, its pool, and what prices the pool's two tokens. */
function liquidityPrices(book: Book, { nftMint, pool, mints }: PositionRef): PublicKey[] {
  return [personalPositionPda(nftMint), pool, ...mints.flatMap((mint) => priced(book, book.byMint(mint)))];
}

function priced(book: Book, asset: ChainAsset): PublicKey[] {
  const accounts = book.priceAccounts(asset.mint);
  if (!accounts) throw new Error(`${asset.mint.toBase58()} (asset index ${asset.index}) has no price source in the oracle's price book`);
  return accounts;
}

/** The debts in the program's order, with those of `added` it does not have yet where `add_active_debt` would put them. */
function activeDebts(account: MarginAccountData, added: number[] = []): number[] {
  const slots = [...account.debtAssetIndexes];
  for (const index of added) if (!slots.includes(index)) slots[slots.indexOf(EMPTY_ASSET_INDEX)] = index;
  return slots.filter((index) => index !== EMPTY_ASSET_INDEX);
}

function amountOf(info: AccountInfo<Buffer> | null): bigint {
  return info && info.data.length >= 72 ? info.data.readBigUInt64LE(64) : 0n;
}

/** A token by its name in the CLI's tables, or by its mint. */
type TokenRef = PositionKey | PublicKey;

export interface RemainingOptions {
  excludeToken?: TokenRef;
  excludeDebt?: TokenRef;
  /** Tokens to list and price even when the margin holds none yet: what the instruction moves. */
  priced?: TokenRef[];
  /** Tokens the margin will owe by then, borrowed earlier in the same transaction. */
  owed?: PublicKey[];
  /** Tokens an earlier instruction of the same transaction takes all of out of the margin. */
  emptied?: PublicKey[];
  /** The liquidity position the instruction changes: it is priced even when the margin does not list it yet. */
  position?: PositionRef;
}

function mintOf(key: TokenRef): PublicKey {
  if (key instanceof PublicKey) return key;
  const found = namedAssets().find((asset) => asset.key === key);
  if (!found) throw new Error(`unknown position "${key}"`);
  return found.mint;
}

const readonly = (pubkey: PublicKey): AccountMeta => ({ pubkey, isWritable: false, isSigner: false });
const writable = (pubkey: PublicKey): AccountMeta => ({ pubkey, isWritable: true, isSigner: false });

/**
 * An owner instruction's positions (`Tokens::Listed`): the allowed tokens whose vaults hold a balance, and those it
 * prices, then the debts, then the NFT accounts of the liquidity positions, then the oracle segment. `tokens` is how many tokens it lists.
 */
export async function ownerAccounts(program: anchor.Program, margin: PublicKey, opts: RemainingOptions = {}): Promise<{ metas: AccountMeta[]; tokens: number }> {
  const conn = program.provider.connection;
  const [marginAccount, config, book] = await Promise.all([fetchMargin(program, margin), fetchProtocolConfig(program), readBook(program)]);
  const allowed = config.allowedTokens.filter((index) => index !== EMPTY_ASSET_INDEX).map((index) => book.asset(index));
  const debts = activeDebts(marginAccount, (opts.owed ?? []).map((mint) => book.byMint(mint).index)).map((index) => book.asset(index));
  const moved = (opts.priced ?? []).map(mintOf);
  const excludedToken = opts.excludeToken ? mintOf(opts.excludeToken) : null;
  const excludedDebt = opts.excludeDebt ? mintOf(opts.excludeDebt) : null;
  const vaults = await conn.getMultipleAccountsInfo(allowed.map((asset) => ata(margin, asset.mint, asset.tokenProgram)));
  const isEmptied = (asset: ChainAsset) => opts.emptied?.some((mint) => mint.equals(asset.mint));
  const listed = allowed.filter((asset, k) => (amountOf(vaults[k]) > 0n && !isEmptied(asset)) || moved.some((mint) => mint.equals(asset.mint)));

  const metas: AccountMeta[] = [];
  // A token the margin does not hold yet (a swap's output, a borrow's token) still needs its price.
  const oracles: PublicKey[] = moved.flatMap((mint) => book.priceAccounts(mint) ?? []);
  let tokens = 0;
  for (const asset of listed) {
    oracles.push(...priced(book, asset));
    if (excludedToken?.equals(asset.mint)) continue;
    metas.push(readonly(asset.assetConfig), readonly(ata(margin, asset.mint, asset.tokenProgram)));
    tokens += 1;
  }
  for (const asset of debts) {
    oracles.push(...priced(book, asset));
    if (excludedDebt?.equals(asset.mint)) continue;
    const [reserve] = reservePda(asset.mint);
    metas.push(readonly(asset.assetConfig), readonly(reserve), readonly(debtPositionPda(margin, reserve)[0]));
  }
  const positions = await fetchLiquidity(conn, positionMintsOf(marginAccount));
  metas.push(...positions.map(({ nftMint }) => readonly(nftAccountOf(margin, nftMint))));
  oracles.push(...[...positions, ...(opts.position ? [opts.position] : [])].flatMap((position) => liquidityPrices(book, position)));
  return { metas: [...metas, ...oracleSegment(unique(oracles))], tokens };
}

function unique(keys: PublicKey[]): PublicKey[] {
  return keys.filter((key, i) => keys.findIndex((other) => other.equals(key)) === i);
}

/**
 * The positions a liquidation passes (`Tokens::Held`), in the program's order: the tokens the margin holds
 * (allow-list order), then the active debts, whose reserves and positions are writable, then the liquidity positions.
 */
export async function heldPositions(program: anchor.Program, margin: PublicKey) {
  const [marginAccount, config, book] = await Promise.all([fetchMargin(program, margin), fetchProtocolConfig(program), readBook(program)]);
  const counts = heldTokens(marginAccount);
  const tokens = config.allowedTokens.filter((index) => index !== EMPTY_ASSET_INDEX && counts(index)).map((index) => book.asset(index));
  const debts = activeDebts(marginAccount).map((index) => book.asset(index));
  const vaults = tokens.map((asset) => ata(margin, asset.mint, asset.tokenProgram));
  const debtGroups = debts.flatMap((asset) => {
    const [reserve] = reservePda(asset.mint);
    return [readonly(asset.assetConfig), writable(reserve), writable(debtPositionPda(margin, reserve)[0])];
  });
  const liquidity = await fetchLiquidity(program.provider.connection, positionMintsOf(marginAccount));
  const nftAccounts = liquidity.map(({ nftMint }) => nftAccountOf(margin, nftMint));
  const oracles = unique([...[...tokens, ...debts].flatMap((asset) => priced(book, asset)), ...liquidity.flatMap((position) => liquidityPrices(book, position))]);
  return { book, tokens, debts, liquidity, vaults, debtGroups, nftAccounts, oracles };
}

/**
 * What `user_deposit_collateral` reads when a token joins a margin that owes something: the held positions, as a
 * close-out lists them, then the oracle segment with the joining token's prices. None when the margin owes nothing or
 * already holds the token: no check runs then.
 */
export async function depositAccounts(program: anchor.Program, margin: PublicKey, mint: PublicKey): Promise<AccountMeta[]> {
  const { book, tokens, debts, vaults, nftAccounts, oracles } = await heldPositions(program, margin);
  if (debts.length === 0 || tokens.some((asset) => asset.mint.equals(mint))) return [];
  const groups = tokens.flatMap((asset, k) => [readonly(asset.assetConfig), readonly(vaults[k])]);
  const debtGroups = debts.flatMap((asset) => {
    const [reserve] = reservePda(asset.mint);
    return [readonly(asset.assetConfig), readonly(reserve), readonly(debtPositionPda(margin, reserve)[0])];
  });
  const prices = unique([...oracles, ...(book.priceAccounts(mint) ?? [])]);
  return [...groups, ...debtGroups, ...nftAccounts.map(readonly), ...oracleSegment(prices)];
}

export interface CloseOutAccounts {
  /** The margin's positions, each token vault, reserve, debt position and NFT account writable. */
  groups: AccountMeta[];
  /** What the close-out looks up by address; its length is `settlement_len`. */
  settlement: AccountMeta[];
  /** The oracle program, the price book, then every price account the positions need. */
  oracles: AccountMeta[];
  /** Opens the liquidator's token accounts it does not have yet, of the tokens it receives or repays. */
  createAccounts: TransactionInstruction[];
  seized: ChainAsset[];
  debts: ChainAsset[];
  /** The liquidity positions the liquidator takes over, each by its NFT. */
  liquidity: LiquidityPosition[];
}

/**
 * Everything `public_liquidate` (the close-out) needs, as the Rust tests' `close_out_groups` / `close_out_accounts` /
 * `close_out_ixs` build it: the held positions; then, each once, every seized token's and position NFT's mint, token program
 * and the liquidator's account for it, every debt's mint, token program, the liquidator's account and the reserve's
 * liquidity vault, and the treasury's account for the first debt's mint (passed even when it does not exist: the
 * fee is then skipped); then the oracle segment.
 */
export async function buildCloseOutAccounts(program: anchor.Program, margin: PublicKey, liquidator: PublicKey): Promise<CloseOutAccounts> {
  const conn = program.provider.connection;
  const { tokens, debts, liquidity, vaults, debtGroups, nftAccounts, oracles } = await heldPositions(program, margin);
  if (debts.length === 0) throw new Error("the margin has no debt to liquidate");
  const [vaultInfos, reserves] = await Promise.all([
    conn.getMultipleAccountsInfo(vaults),
    Promise.all(debts.map((asset) => (program.account as any).reserve.fetch(reservePda(asset.mint)[0]))),
  ]);

  const groups = [...tokens.flatMap((asset, k) => [readonly(asset.assetConfig), writable(vaults[k])]), ...debtGroups, ...nftAccounts.map(writable)];
  const settlement: AccountMeta[] = [];
  const add = (meta: AccountMeta) => {
    if (!settlement.some((m) => m.pubkey.equals(meta.pubkey))) settlement.push(meta);
  };
  const liquidatorAccount = (asset: Pick<ChainAsset, "mint" | "tokenProgram">) => ata(liquidator, asset.mint, asset.tokenProgram);
  const seized = tokens.filter((_, k) => amountOf(vaultInfos[k]) > 0n);
  const nfts = liquidity.map(({ nftMint }) => ({ mint: nftMint, tokenProgram: TOKEN_2022_PROGRAM_ID }));
  for (const asset of [...seized, ...nfts]) {
    add(readonly(asset.mint));
    add(readonly(asset.tokenProgram));
    add(writable(liquidatorAccount(asset)));
  }
  debts.forEach((asset, k) => {
    add(readonly(asset.mint));
    add(readonly(asset.tokenProgram));
    add(writable(liquidatorAccount(asset)));
    add(writable(reserves[k].liquidityVault));
  });

  const receivers = [...seized, ...nfts, ...debts].filter((asset, i, all) => all.findIndex((other) => other.mint.equals(asset.mint)) === i);
  const existing = await conn.getMultipleAccountsInfo(receivers.map(liquidatorAccount));
  const createAccounts = receivers
    .filter((_, k) => existing[k] === null)
    .map((asset) => createAssociatedTokenAccountIdempotentInstruction(liquidator, liquidatorAccount(asset), liquidator, asset.mint, asset.tokenProgram));
  return { groups, settlement, oracles: oracleSegment(oracles), createAccounts, seized, debts, liquidity };
}
