/**
 * Liquidity in Raydium's AMM v4 and CPMM pools, whose shares are an LP token: a quote for an amount, then the one
 * instruction that puts it in or takes it out, which `vanna_validator` lets a margin make. The owner may be a wallet or a
 * margin account. A pair is always in the pool's own order. Pool state is read from the RPC for every quote.
 *
 * Raydium's CLMM pools have no LP token: a share of one is a position with an NFT (`clmm.ts`).
 */
import { BN } from "@coral-xyz/anchor";
import { getLiquidityAssociatedAuthority, makeDepositCpmmInInstruction, makeWithdrawCpmmInInstruction, Raydium } from "@raydium-io/raydium-sdk-v2";
import { createAssociatedTokenAccountIdempotentInstruction, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { Connection, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { tokenProgramOfMint } from "../config/solana";
import { ata } from "../lib/cli";
import { readPool } from "../lib/pools";

export type Pair<T> = [T, T];

export interface AddRequest {
  pool: PublicKey;
  /** The most that may go in of each token. One may be missing: it is then whatever the pool asks for next to the other. */
  amountA?: BN;
  amountB?: BN;
  /** How far the pool may move before the deposit fails. */
  slippageBps: number;
}

export interface AddQuote {
  pool: PublicKey;
  mints: Pair<PublicKey>;
  lpMint: PublicKey;
  /** What goes in at the pool's price now. */
  amounts: Pair<BN>;
  /** The most the pool may take: never over the request's own amounts. */
  maxAmounts: Pair<BN>;
  /** The LP tokens it buys, and the fewest it may. */
  liquidity: BN;
  minLiquidity: BN;
  /** AMM v4 only: the token whose amount is exact (0 for A). The pool's ratio sets the other's. */
  base?: 0 | 1;
  raw: LpTokenPool;
}

export interface RemoveRequest {
  pool: PublicKey;
  /** Whose LP tokens. */
  owner: PublicKey;
  /** How many of them to turn back into the pool's tokens: 10,000 is all. */
  bps: number;
  slippageBps: number;
}

export interface RemoveQuote {
  pool: PublicKey;
  mints: Pair<PublicKey>;
  lpMint: PublicKey;
  liquidity: BN;
  /** What comes out at the pool's price now, and the least that may. */
  amounts: Pair<BN>;
  minAmounts: Pair<BN>;
  raw: LpTokenPool;
}

/** A pool's instruction, and what opens the token accounts it needs. */
export interface LiquidityIxs {
  setup: TransactionInstruction[];
  call: TransactionInstruction;
}

type Limits = [BN | undefined, BN | undefined];
type Added = Pick<AddQuote, "amounts" | "maxAmounts" | "liquidity" | "minLiquidity" | "base">;

const BPS = 10_000;
const TOKEN_ACCOUNT_AMOUNT = 64;

export class RaydiumLp {
  private loading?: Promise<Raydium>;

  constructor(private readonly conn: Connection) {}

  async quoteAdd({ pool, amountA, amountB, slippageBps }: AddRequest): Promise<AddQuote> {
    checkBps(slippageBps);
    if (!amountA && !amountB) throw new Error("a deposit needs an amount of at least one token");
    const raw = await this.read(pool);
    const answer = raw.quoteAdd([amountA, amountB], slippageBps);
    if (!answer.liquidity.gtn(0)) throw new Error(`${[amountA, amountB].map((limit) => limit?.toString() ?? "any").join(" and ")} is too little to add to pool ${pool.toBase58()}`);
    return { pool, mints: raw.mints, lpMint: raw.lpMint, ...answer, raw };
  }

  buildAdd(quote: AddQuote, owner: PublicKey, payer = owner): LiquidityIxs {
    return { setup: tokenAccounts(payer, owner, [...quote.mints, quote.lpMint]), call: quote.raw.add(quote, owner) };
  }

  async quoteRemove({ pool, owner, bps, slippageBps }: RemoveRequest): Promise<RemoveQuote> {
    checkBps(slippageBps);
    if (!Number.isInteger(bps) || bps < 1 || bps > BPS) throw new Error(`${bps} bps of the LP tokens: it must be from 1 to ${BPS}`);
    const raw = await this.read(pool);
    const account = await this.conn.getAccountInfo(ata(owner, raw.lpMint));
    const liquidity = new BN(account ? account.data.readBigUInt64LE(TOKEN_ACCOUNT_AMOUNT).toString() : 0).muln(bps).divn(BPS);
    if (!liquidity.gtn(0)) throw new Error(`${owner.toBase58()} holds no LP tokens of pool ${pool.toBase58()}`);
    const amounts = raw.reserves.map((reserve) => mulDiv(liquidity, reserve, raw.supply)) as Pair<BN>;
    return { pool, mints: raw.mints, lpMint: raw.lpMint, liquidity, amounts, minAmounts: amounts.map((amount) => downTo(amount, slippageBps)) as Pair<BN>, raw };
  }

  buildRemove(quote: RemoveQuote, owner: PublicKey, payer = owner): LiquidityIxs {
    return { setup: tokenAccounts(payer, owner, quote.mints), call: quote.raw.remove(quote, owner) };
  }

  /** The pool as it is now. Which kind it is, the owner of its account says. */
  private async read(pool: PublicKey): Promise<LpTokenPool> {
    const found = readPool(await this.conn.getAccountInfo(pool));
    const raydium = await (this.loading ??= Raydium.load({ connection: this.conn, disableLoadToken: true, disableFeatureCheck: true }));
    switch (found?.dex.poolType) {
      case "amm_v4":
        return new AmmV4Pool(pool, await raydium.liquidity.getRpcPoolInfo(pool.toBase58()));
      case "cpmm":
        return new CpmmPool(pool, await raydium.cpmm.getPoolInfoFromRpc(pool.toBase58()));
      default:
        throw new Error(`${pool.toBase58()} is not a Raydium AMM v4 or CPMM pool, the kinds with an LP token`);
    }
  }
}

/** A pool as it is on chain now: its own math and its instructions, whichever of the two programs it is. */
interface LpTokenPool {
  readonly mints: Pair<PublicKey>;
  readonly lpMint: PublicKey;
  /** What the pool itself counts: its reserves without the fees it owes, and its LP supply. */
  readonly reserves: Pair<BN>;
  readonly supply: BN;
  quoteAdd(max: Limits, slippageBps: number): Added;
  add(quote: AddQuote, owner: PublicKey): TransactionInstruction;
  remove(quote: RemoveQuote, owner: PublicKey): TransactionInstruction;
}

type AmmV4State = Awaited<ReturnType<Raydium["liquidity"]["getRpcPoolInfo"]>>;

/** Raydium AMM v4. Not an Anchor program: an instruction is one byte and its arguments, without the order book's accounts. */
class AmmV4Pool implements LpTokenPool {
  readonly mints: Pair<PublicKey>;
  readonly lpMint: PublicKey;
  readonly reserves: Pair<BN>;
  readonly supply: BN;

  constructor(
    private readonly pool: PublicKey,
    private readonly state: AmmV4State,
  ) {
    this.mints = [state.baseMint, state.quoteMint];
    this.lpMint = state.lpMint;
    this.reserves = [state.baseReserve, state.quoteReserve];
    this.supply = state.lpReserve;
  }

  /** The program takes all of one side, the base, and as much of the other as the pool's ratio asks for. */
  quoteAdd(max: Limits, slippageBps: number): Added {
    const follow = (base: 0 | 1): Added => {
      const other = base === 0 ? 1 : 0;
      const limits = [max[base], max[other] && mulDiv(within(max[other], slippageBps), this.reserves[base], this.reserves[other])];
      const amount = minOf(limits.filter((limit): limit is BN => !!limit));
      const next = mulDiv(amount, this.reserves[other], this.reserves[base], true);
      const pair = <T>(own: T, its: T): Pair<T> => (base === 0 ? [own, its] : [its, own]);
      const liquidity = mulDiv(amount, this.supply, this.reserves[base]);
      return { base, amounts: pair(amount, next), maxAmounts: pair(amount, upTo(next, slippageBps)), liquidity, minLiquidity: downTo(liquidity, slippageBps) };
    };
    if (!max[0]) return follow(1);
    if (!max[1]) return follow(0);
    const [byA, byB] = [follow(0), follow(1)];
    return byA.liquidity.gte(byB.liquidity) ? byA : byB;
  }

  add({ amounts, maxAmounts, minLiquidity, liquidity, base = 0 }: AddQuote, owner: PublicKey): TransactionInstruction {
    const other = base === 0 ? 1 : 0;
    // The least of the other side: the pool may not have moved further than the quote's slippage that way either.
    const otherMin = mulDiv(amounts[other], minLiquidity, liquidity);
    return this.instruction(3, [maxAmounts[0], maxAmounts[1], new BN(base), otherMin], [...this.mints, this.lpMint], owner);
  }

  remove({ liquidity, minAmounts }: RemoveQuote, owner: PublicKey): TransactionInstruction {
    return this.instruction(4, [liquidity, ...minAmounts], [this.lpMint, ...this.mints], owner);
  }

  private instruction(tag: number, args: BN[], ownerMints: PublicKey[], owner: PublicKey): TransactionInstruction {
    const { programId, targetOrders, lpMint, baseVault, quoteVault } = this.state;
    const writable = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true });
    const readonly = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false });
    return new TransactionInstruction({
      programId,
      keys: [
        readonly(TOKEN_PROGRAM_ID),
        writable(this.pool),
        readonly(getLiquidityAssociatedAuthority({ programId }).publicKey),
        ...[targetOrders, lpMint, baseVault, quoteVault, ...ownerMints.map((mint) => ata(owner, mint))].map(writable),
        { pubkey: owner, isSigner: true, isWritable: false },
      ],
      data: Buffer.concat([Buffer.from([tag]), ...args.map((arg) => arg.toArrayLike(Buffer, "le", 8))]),
    });
  }
}

type CpmmState = Awaited<ReturnType<Raydium["cpmm"]["getPoolInfoFromRpc"]>>;

/** Raydium CPMM: a deposit and a withdrawal both name the LP tokens, and the program works out the amounts. */
class CpmmPool implements LpTokenPool {
  readonly mints: Pair<PublicKey>;
  readonly lpMint: PublicKey;
  readonly reserves: Pair<BN>;
  readonly supply: BN;

  constructor(
    private readonly pool: PublicKey,
    private readonly state: CpmmState,
  ) {
    const { mintA, mintB, mintLp, baseReserve, quoteReserve, lpAmount } = state.rpcData;
    this.mints = [mintA, mintB];
    this.lpMint = mintLp;
    this.reserves = [baseReserve, quoteReserve];
    this.supply = lpAmount;
  }

  quoteAdd(max: Limits, slippageBps: number): Added {
    const liquidity = minOf(max.flatMap((limit, i) => (limit ? [mulDiv(within(limit, slippageBps), this.supply, this.reserves[i])] : [])));
    const amounts = this.reserves.map((reserve) => mulDiv(liquidity, reserve, this.supply, true)) as Pair<BN>;
    const maxAmounts = amounts.map((amount, i) => minOf([upTo(amount, slippageBps), ...(max[i] ? [max[i]] : [])])) as Pair<BN>;
    return { amounts, maxAmounts, liquidity, minLiquidity: liquidity };
  }

  add({ liquidity, maxAmounts }: AddQuote, owner: PublicKey): TransactionInstruction {
    return makeDepositCpmmInInstruction(...this.keys(owner), liquidity, ...maxAmounts);
  }

  remove({ liquidity, minAmounts }: RemoveQuote, owner: PublicKey): TransactionInstruction {
    return makeWithdrawCpmmInInstruction(...this.keys(owner), liquidity, ...minAmounts);
  }

  private keys(owner: PublicKey) {
    const { programId, vaultA, vaultB, mintA, mintB, mintLp } = this.state.rpcData;
    const [lp, a, b] = [mintLp, mintA, mintB].map((mint) => ata(owner, mint));
    return [programId, owner, new PublicKey(this.state.poolKeys.authority), this.pool, lp, a, b, vaultA, vaultB, mintA, mintB, mintLp] as const;
  }
}

export function checkBps(slippageBps: number): void {
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps >= BPS) throw new Error(`slippage of ${slippageBps} bps`);
}

export function tokenAccounts(payer: PublicKey, owner: PublicKey, mints: PublicKey[]): TransactionInstruction[] {
  return mints.map((mint) => {
    const program = tokenProgramOfMint(mint);
    return createAssociatedTokenAccountIdempotentInstruction(payer, ata(owner, mint, program), owner, mint, program);
  });
}

const minOf = (values: BN[]): BN => values.reduce((a, b) => BN.min(a, b));

/** The most `amount` may grow to within the slippage, rounded up. */
const upTo = (amount: BN, slippageBps: number): BN => amount.muln(BPS + slippageBps).addn(BPS - 1).divn(BPS);

/** The least `amount` may fall to within the slippage, rounded down. */
const downTo = (amount: BN, slippageBps: number): BN => amount.muln(BPS - slippageBps).divn(BPS);

/** What to plan for so that it still fits `limit` after the pool has moved by the slippage. */
const within = (limit: BN, slippageBps: number): BN => limit.muln(BPS).divn(BPS + slippageBps);

/** `amount × numerator / denominator`, rounded down or up. */
function mulDiv(amount: BN, numerator: BN, denominator: BN, up = false): BN {
  const product = amount.mul(numerator);
  return up ? product.add(denominator).subn(1).div(denominator) : product.div(denominator);
}
