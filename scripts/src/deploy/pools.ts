/**
 * Phase 4, the Earn pools: `admin_initialize_reserve` for a new pool, with the admin's first supply in the same
 * transaction when the config sets `seedSupply`, and one settings update when the config differs.
 */
import * as anchor from "@coral-xyz/anchor";
import {
  AccountLayout,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createSyncNativeInstruction,
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { ata, toBaseUnits } from "../lib/cli";
import { capUnits, tokenProgramOf } from "../lib/config";
import { assetConfigPda, protocolConfigPda, reservePda, shareMintPda } from "../lib/pda";
import { configIx, Ctx, fetchCore, MIN_INITIAL_SHARES, same, STATUS, Step } from "./context";

export async function poolSteps(ctx: Ctx, symbols: string[]): Promise<Step[]> {
  const { cfg, core, admin } = ctx;
  const steps: Step[] = [];
  for (const symbol of symbols) {
    const spec = cfg.pools[symbol];
    const asset = cfg.assets[symbol];
    if (!spec || !asset) throw new Error(`pool "${symbol}" needs both a pool and an asset entry`);
    const mint = new PublicKey(asset.mint);
    const tokenProgram = tokenProgramOf(asset);
    const [reserve] = reservePda(mint);
    const rateCurve = {
      linearCoeffWad: toBaseUnits(spec.rateCurve.linear, 18),
      jumpCoeffWad: toBaseUnits(spec.rateCurve.jump, 18),
      rateMultiplierWad: toBaseUnits(spec.rateCurve.multiplier, 18),
    };
    const supplyCap = capUnits(spec.supplyCap, asset.decimals);
    const borrowCap = capUnits(spec.borrowCap, asset.decimals);
    const status = STATUS[spec.status ?? "active"];
    const current = await fetchCore(ctx, "reserve", reserve);
    if (!current) {
      const ix = await core.methods
        .adminInitializeReserve(rateCurve, spec.reserveFactorBps, supplyCap, borrowCap, status)
        .accounts({
          admin,
          payer: admin,
          protocolConfig: protocolConfigPda()[0],
          assetConfig: assetConfigPda(mint)[0],
          underlyingMint: mint,
          reserve,
          liquidityVault: ata(reserve, mint, tokenProgram),
          shareMint: shareMintPda(mint)[0],
          tokenProgram,
          shareTokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        } as any)
        .instruction();
      if (!spec.seedSupply) {
        steps.push({ what: `open the ${symbol} lending pool`, ixs: [ix] });
        continue;
      }
      if (status !== STATUS.active && status !== STATUS["supply-only"]) {
        throw new Error(`the ${symbol} pool opens ${spec.status}, which refuses the supply its seedSupply makes`);
      }
      const seed = await seedIxs(ctx, symbol, mint, tokenProgram, toBaseUnits(spec.seedSupply, asset.decimals));
      steps.push({ what: `open the ${symbol} lending pool, the admin supplying ${spec.seedSupply} as its first lender`, ixs: [ix, ...seed] });
      continue;
    }
    const wanted = [rateCurve, spec.reserveFactorBps, supplyCap, borrowCap, status];
    if (!same(wanted, [current.rateCurve, current.reserveFactorBps, current.supplyCap, current.borrowCap, current.status])) {
      const ix = await configIx(ctx, { reserve: { rateCurve, reserveFactorBps: spec.reserveFactorBps, supplyCap, borrowCap, status } }, { reserve });
      steps.push({ what: `update the ${symbol} pool settings`, ixs: [ix] });
    }
  }
  return steps;
}

/**
 * The admin's first supply of `amount` into the pool it is opening: `lender_supply`, after wrapping SOL for the SOL
 * pool. The pool is empty, so the admin gets `amount` minus the `MIN_INITIAL_SHARES` the first supply locks.
 */
async function seedIxs(ctx: Ctx, symbol: string, mint: PublicKey, tokenProgram: PublicKey, amount: anchor.BN): Promise<TransactionInstruction[]> {
  const { core, admin } = ctx;
  const locked = new anchor.BN(MIN_INITIAL_SHARES.toString());
  if (amount.lte(locked)) throw new Error(`the ${symbol} pool's seedSupply must be above the ${locked} base units the first supply locks`);
  const source = ata(admin, mint, tokenProgram);
  const native = mint.equals(NATIVE_MINT);
  if (!native) {
    const account = await ctx.conn.getAccountInfo(source);
    const held = account ? AccountLayout.decode(account.data).amount : 0n;
    if (held < BigInt(amount.toString())) {
      throw new Error(`seeding the ${symbol} pool needs ${amount} base units in the admin's ${source.toBase58()}; it holds ${held}`);
    }
  }
  const [reserve] = reservePda(mint);
  const [shareMint] = shareMintPda(mint);
  const supply = await core.methods
    .lenderSupply(amount, amount.sub(locked))
    .accounts({
      lender: admin,
      protocolConfig: protocolConfigPda()[0],
      reserve,
      underlyingMint: mint,
      lenderTokenAccount: source,
      liquidityVault: ata(reserve, mint, tokenProgram),
      shareMint,
      lenderShareAccount: ata(admin, shareMint),
      tokenProgram,
      shareTokenProgram: TOKEN_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    } as any)
    .instruction();
  if (!native) return [supply];
  return [
    createAssociatedTokenAccountIdempotentInstruction(admin, source, admin, mint, tokenProgram, ASSOCIATED_TOKEN_PROGRAM_ID),
    SystemProgram.transfer({ fromPubkey: admin, toPubkey: source, lamports: BigInt(amount.toString()) }),
    createSyncNativeInstruction(source, tokenProgram),
    supply,
  ];
}
