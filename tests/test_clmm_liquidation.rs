//! A margin with a concentrated-liquidity position is closed out like any other: its debts are repaid, its tokens handed
//! over, and the position goes whole, by its NFT. The liquidator then takes the liquidity out at Raydium.
mod common;

use anchor_lang::prelude::*;
use common::clmm::*;
use common::feeds::*;
use common::longtail::*;
use common::*;
use solana_keypair::Keypair;
use solana_signer::Signer;
use vanna_credit_layer::errors::VannaError;
use vanna_credit_layer::events::CollateralSeized;
use vanna_validator::raydium::CLMM as RAYDIUM_CLMM;

/// $100 of its own and 125 USDT borrowed, nearly all of it in a position 10% either way of the price.
fn leveraged(env: &mut LongTail) -> (Keypair, Pubkey, Range) {
    let (user, margin) = env.user();
    env.deposit(&user, &USDC_MINT, units(&USDC_MINT, 100)).unwrap();
    env.borrow(&user, &USDT_MINT, units(&USDT_MINT, 125)).unwrap();
    for mint in env.pool().mints {
        env.deposit(&user, &mint, 1).unwrap();
        kamino::set_token_balance(&mut env.svm, &margin, &mint, clmm_for_usd(&mint, 113));
    }
    kamino::set_token_balance(&mut env.svm, &margin, &USDT_MINT, 0);
    let range = env.open_position(&user, &margin, -1_000, 1_000);
    let max = env.clmm_vaults(&margin).map(|amount| amount * 99 / 100);
    env.add_to_position(&user, &range, max).unwrap();
    (user, margin, range)
}

/// Both prices at `bps` of the snapshot's, which leaves the pool at the fed rate.
fn scale(env: &mut LongTail, bps: u64) {
    for mint in env.pool().mints {
        env.set_price(&mint, clmm_price_e9(&mint) * bps / 10_000);
    }
}

#[test]
fn a_liquidator_takes_the_position_and_takes_its_liquidity_out() {
    let mut env = clmm_protocol();
    let (user, margin, range) = leveraged(&mut env);
    let u = user.pubkey();
    for bps in [10_000, 8_000, 7_400] {
        scale(&mut env, bps);
        assert_vanna_error(env.liquidate(&user), VannaError::PositionHealthy);
    }
    scale(&mut env, 7_000);
    let liquidator = env.liquidator();
    let l = liquidator.pubkey();
    let ixs = close_out_ixs(&env.svm, &l, &u, &env.mints, &env.oracles());
    let meta = env.send(&liquidator, &ixs).unwrap();
    let seized: Vec<CollateralSeized> = cpi_events(&meta);
    let nft = seized.iter().find(|event| event.mint == range.nft_mint).expect("the NFT is seized");
    assert_eq!((nft.amount, nft.destination), (1, nft_account(&l, &range.nft_mint)));
    assert_eq!(token_balance(&env.svm, &nft_account(&margin, &range.nft_mint)), 0);
    assert_eq!(token_balance(&env.svm, &nft_account(&l, &range.nft_mint)), 1);
    let after = fetch_margin(&env.svm, &u);
    assert_eq!((after.debt_count, after.positions().count()), (0, 0));

    // The NFT's new holder owns the position.
    let (pool, liquidity) = (env.pool(), liquidity_of(&env.svm, &range.nft_mint).unwrap());
    let before = pool.owners_accounts(&env.svm, &l).map(|account| token_balance(&env.svm, &account));
    let out = pool.decrease(&env.svm, &l, &range, liquidity, [1, 1]).signed_by(&RAYDIUM_CLMM, &l);
    let close = pool.close(&l, &range).signed_by(&RAYDIUM_CLMM, &l);
    env.send(&liquidator, &[compute_budget(), out, close]).unwrap();
    let gained: u128 = (0..2).map(|i| clmm_usd(&pool.mints[i], token_balance(&env.svm, &pool.owners_accounts(&env.svm, &l)[i]) - before[i])).sum();
    assert!(gained > 220 * u128::from(USD_E9), "{gained}");
}

#[test]
fn the_position_must_be_listed_and_its_nft_taken() {
    let mut env = clmm_protocol();
    let (user, margin, range) = leveraged(&mut env);
    let u = user.pubkey();
    let liquidator = env.liquidator();
    let l = liquidator.pubkey();
    let (mints, oracles) = (env.mints.clone(), env.oracles());
    let groups = close_out_groups(&env.svm, &u, &mints);
    let settlement = close_out_accounts(&env.svm, &l, &u, &mints);

    // Healthy with it. Without it the margin would look worthless.
    let without = ix_public_liquidate(&l, &margin, &groups[..groups.len() - 1], &settlement, &oracles);
    assert!(env.send(&liquidator, &[compute_budget(), without]).is_err());
    assert_vanna_error(env.liquidate(&user), VannaError::PositionHealthy);

    scale(&mut env, 7_000);
    let nft = nft_account(&l, &range.nft_mint);
    let missing: Vec<AccountMeta> = settlement.into_iter().filter(|meta| meta.pubkey != nft).collect();
    let mut ixs = close_out_ixs(&env.svm, &l, &u, &mints, &oracles);
    *ixs.last_mut().unwrap() = ix_public_liquidate(&l, &margin, &groups, &missing, &oracles);
    assert_vanna_error(env.send(&liquidator, &ixs), VannaError::MissingLiquidationAccount);
    env.liquidate(&user).unwrap();
}

#[test]
fn a_swap_in_the_pool_cannot_push_a_margin_into_a_liquidation() {
    for sell in [0, 1] {
        let mut env = clmm_protocol();
        let (user, _, _) = leveraged(&mut env);
        scale(&mut env, 7_400);
        env.push_clmm(sell, 20_000);
        assert_vanna_error(env.liquidate(&user), VannaError::PositionHealthy);
    }
}

/// The fullest margin the deploy config lets anyone build, three positions, two tokens and two debts, still closes out in
/// one transaction.
#[test]
fn the_fullest_margin_fits_one_close_out() {
    let mut env = clmm_protocol();
    let a = env.admin.pubkey();
    env.admin_send(&[ix_admin_set_token_limit(&a, 5)]).unwrap();
    let (user, margin) = env.clmm_holder(1_000);
    let part = env.clmm_vaults(&margin).map(|amount| amount * 32 / 100);
    for i in 1..=3 {
        let range = env.open_position(&user, &margin, -700 * i, 700 * i);
        env.add_to_position(&user, &range, part).unwrap_or_else(|failure| panic!("position {i}: {failure:?}"));
    }
    // The gold left over makes room for a second borrowed token.
    kamino::set_token_balance(&mut env.svm, &margin, &GLDX_MINT, 0);
    env.borrow(&user, &USDC_MINT, units(&USDC_MINT, 1_000)).unwrap();
    env.borrow(&user, &SOL_MINT, units(&SOL_MINT, 5)).unwrap();
    let full = fetch_margin(&env.svm, &user.pubkey());
    assert_eq!((full.positions().count(), full.held_tokens().count(), full.debt_count), (3, 2, 2));
    for mint in [USDC_MINT, SOL_MINT] {
        kamino::set_token_balance(&mut env.svm, &margin, &mint, 1);
    }
    env.set_price(&GLDX_MINT, clmm_price_e9(&GLDX_MINT) / 2);
    let liquidator = env.liquidator();
    let ixs = close_out_ixs(&env.svm, &liquidator.pubkey(), &user.pubkey(), &env.mints, &env.oracles());
    let last = ixs.last().unwrap().clone();
    env.send(&liquidator, &ixs[..ixs.len() - 1]).unwrap();
    let (result, locks) = send_v0(&mut env.svm, &liquidator, &[compute_budget(), last]);
    let meta = result.unwrap();
    assert!(locks <= 64, "{locks} accounts");
    assert!(meta.compute_units_consumed < 1_200_000, "{} units", meta.compute_units_consumed);
    assert_eq!(fetch_margin(&env.svm, &user.pubkey()).positions().count(), 0);
}
