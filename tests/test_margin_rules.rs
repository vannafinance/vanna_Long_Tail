//! The margin rules, one action at a time: what a margin may do at each health factor and leverage, and while a price
//! it depends on is paused or stale.
//!
//! | action      | allowed when, after it                                  |
//! |-------------|---------------------------------------------------------|
//! | borrow      | leverage at most 3x and health at least 1.45            |
//! | withdraw    | health at least 1.45, or no debt                        |
//! | swap        | health at least 1.45 (`test_swap.rs`)                   |
//! | deposit     | always                                                  |
//! | repay       | always                                                  |
//! | liquidation | health at or under 1.1                                  |
mod common;

use anchor_lang::prelude::*;
use common::feeds::*;
use common::longtail::*;
use common::*;
use solana_keypair::Keypair;
use solana_signer::Signer;
use vanna_credit_layer::errors::VannaError;
use vanna_credit_layer::events::Borrowed;
use vanna_credit_layer::state::protocol_config::ConfigUpdate;

const USDC: u64 = 1_000_000;
const WAD: u128 = 1_000_000_000_000_000_000;

fn setup() -> LongTail {
    LongTail::new(|_| {})
}

#[test]
fn the_deployed_limits_are_stored() {
    let env = setup();
    let config = fetch_protocol_config(&env.svm);
    assert_eq!((config.health_line_bps, config.borrow_line_bps, config.max_leverage_bps), LIMITS);
    for mint in COLLATERAL {
        assert_eq!(fetch_asset_config(&env.svm, &mint).weight_bps, 10_000);
    }
}

// Borrow

#[test]
fn a_borrow_to_exactly_three_times_passes_and_one_unit_more_is_refused() {
    let mut env = setup();
    let (user, _) = env.user();
    env.deposit(&user, &USDC_MINT, 100 * USDC).unwrap();
    let over = env.borrow(&user, &USDC_MINT, 210 * USDC);
    assert_vanna_error(over, VannaError::LeverageTooHigh); // 310 / 100 = 3.1x, at 1.476

    let meta = env.borrow(&user, &USDC_MINT, 200 * USDC).expect("300 held for 200 owed: 3x");
    assert_eq!(event::<Borrowed>(&meta.logs).borrow_health_factor_wad, 3 * WAD / 2);
    assert_vanna_error(env.borrow(&user, &USDC_MINT, 10_000), VannaError::LeverageTooHigh);
}

#[test]
fn every_collateral_token_backs_a_borrow_of_every_pool() {
    for collateral in COLLATERAL {
        for debt in BORROWABLE {
            let mut env = setup();
            let (user, _) = env.user();
            env.deposit(&user, &collateral, worth(&collateral, 100)).unwrap();
            env.borrow(&user, &debt, worth(&debt, 200)).unwrap_or_else(|f| panic!("{collateral} for {debt}: {f:?}"));
            assert_vanna_error(env.borrow(&user, &debt, worth(&debt, 1)), VannaError::LeverageTooHigh);
        }
    }
}

#[test]
fn a_tightened_weight_makes_the_health_floor_refuse_before_leverage_does() {
    let mut env = setup();
    let (user, _) = env.user();
    env.deposit(&user, &WIF_MINT, units(&WIF_MINT, 50)).unwrap(); // $100
    env.update_asset(ConfigUpdate::AssetWeight { bps: 8_000 }, &WIF_MINT);
    // $80 of weighted WIF and the borrowed USDC: (80 + D) / D = 1.45 at D = 177.8, which is 2.78x.
    assert_vanna_error(env.borrow(&user, &USDC_MINT, 178 * USDC), VannaError::HealthTooLow);
    env.borrow(&user, &USDC_MINT, 177 * USDC).expect("257 / 177 = 1.452");
}

#[test]
fn a_token_with_no_pool_cannot_be_borrowed() {
    let mut env = setup();
    let (user, _) = env.user();
    env.deposit(&user, &USDC_MINT, 100 * USDC).unwrap();
    for mint in [BOME_MINT, WIF_MINT, JUP_MINT, POPCAT_MINT, RAY_MINT] {
        assert_vanna_error(env.borrow(&user, &mint, 1_000), VannaError::AssetNotBorrowable);
    }
}

#[test]
fn a_token_that_is_not_collateral_cannot_be_deposited() {
    let mut env = setup();
    let (user, _) = env.user();
    env.update_asset(ConfigUpdate::AssetLimits { max_collateral_per_margin: UNCAPPED, collateral_enabled: false }, &BOME_MINT);
    assert_vanna_error(env.deposit(&user, &BOME_MINT, 1_000), VannaError::AssetNotCollateral);
}

// Withdraw

#[test]
fn a_withdrawal_may_leave_one_point_four_five_but_not_one_point_four_four() {
    let mut env = setup();
    let (user, margin) = env.borrower(100, 100); // 200 held for 100 owed
    assert_vanna_error(env.withdraw(&user, &USDC_MINT, 56 * USDC), VannaError::HealthTooLow);
    assert_eq!(env.balance(&margin, &USDC_MINT), 200 * USDC);
    env.withdraw(&user, &USDC_MINT, 54 * USDC).expect("146 / 100");
    assert_vanna_error(env.withdraw(&user, &USDC_MINT, 2 * USDC), VannaError::HealthTooLow);
}

#[test]
fn a_margin_with_no_debt_withdraws_everything_whatever_its_prices_do() {
    let mut env = setup();
    let (user, margin) = env.user();
    env.deposit(&user, &WIF_MINT, units(&WIF_MINT, 5)).unwrap();
    env.pause(&WIF_MINT, true);
    env.let_go_stale(&WIF_MINT);
    env.withdraw(&user, &WIF_MINT, units(&WIF_MINT, 5)).expect("nothing is owed");
    assert_eq!(env.balance(&margin, &WIF_MINT), 0);
}

// Repay and deposit

/// 300 USDC of POPCAT held for 200 USDC owed, with POPCAT's price moved to put health at `health_bps`.
fn long_popcat(env: &mut LongTail, health_bps: u64) -> Keypair {
    let (user, _) = env.borrower(100, 200);
    env.convert(&user, &USDC_MINT, &POPCAT_MINT, units(&POPCAT_MINT, 300));
    env.set_price(&POPCAT_MINT, USD_E9 * health_bps / 15_000);
    user
}

#[test]
fn repay_and_deposit_work_at_every_health_factor() {
    for health_bps in [14_400, 12_000, 11_000, 10_000, 5_000] {
        let mut env = setup();
        let user = long_popcat(&mut env, health_bps);
        env.deposit(&user, &POPCAT_MINT, 1_000).unwrap_or_else(|f| panic!("top up at {health_bps}: {f:?}"));
        env.deposit(&user, &USDC_MINT, 10 * USDC).unwrap_or_else(|f| panic!("deposit the owed token at {health_bps}: {f:?}"));
        let owed = fetch_reserve(&env.svm, &USDC_MINT).total_borrow_assets;
        env.repay(&user, &USDC_MINT, 10 * USDC).unwrap_or_else(|f| panic!("repay at {health_bps}: {f:?}"));
        assert!(fetch_reserve(&env.svm, &USDC_MINT).total_borrow_assets < owed);
    }
}

#[test]
fn under_the_floor_borrowing_and_withdrawing_stop_until_the_debt_comes_down() {
    let mut env = setup();
    let user = long_popcat(&mut env, 12_000);
    assert_vanna_error(env.borrow(&user, &USDC_MINT, USDC), VannaError::LeverageTooHigh);
    assert_vanna_error(env.withdraw(&user, &POPCAT_MINT, units(&POPCAT_MINT, 1)), VannaError::HealthTooLow);
    assert_vanna_error(env.liquidate(&user), VannaError::PositionHealthy);
    // $240 of POPCAT: paying 100 of the 200 owed leaves 240 / 100.
    env.deposit(&user, &USDC_MINT, 100 * USDC).unwrap();
    env.repay(&user, &USDC_MINT, 100 * USDC).unwrap();
    env.withdraw(&user, &POPCAT_MINT, units(&POPCAT_MINT, 1)).expect("back above the floor");
}

// Liquidation

#[test]
fn a_margin_is_liquidated_at_the_line_and_not_above_it() {
    let mut env = setup();
    let user = long_popcat(&mut env, 11_010);
    assert_vanna_error(env.liquidate(&user), VannaError::PositionHealthy);
    env.set_price(&POPCAT_MINT, USD_E9 * 10_990 / 15_000);
    env.liquidate(&user).expect("1.099 is under 1.1");
    assert_eq!(fetch_margin(&env.svm, &user.pubkey()).debt_count, 0);
}

// Paused and stale prices

#[test]
fn a_paused_price_stops_new_risk_but_not_repay_deposit_or_liquidation() {
    let mut env = setup();
    let user = long_popcat(&mut env, 15_000);
    env.deposit(&user, &USDC_MINT, 100 * USDC).unwrap();
    env.pause(&POPCAT_MINT, true);
    assert_vanna_error(env.borrow(&user, &USDC_MINT, USDC), VannaError::PricePaused);
    assert_vanna_error(env.withdraw(&user, &USDC_MINT, USDC), VannaError::PricePaused);
    env.deposit(&user, &USDC_MINT, USDC).expect("a deposit reads no price");
    env.repay(&user, &USDC_MINT, 50 * USDC).expect("nor does a repayment");

    env.set_price(&POPCAT_MINT, USD_E9 / 10);
    env.liquidate(&user).expect("a pause never protects a margin from liquidation");
}

/// A keeper that posts a wrong price, by mistake or with a stolen key, cannot have anyone liquidated by it, nor can
/// a wrong second source.
#[test]
fn one_wrong_price_of_a_holding_cannot_liquidate_a_margin() {
    let mut env = setup();
    let user = long_popcat(&mut env, 15_000);
    env.check_against_pyth(&POPCAT_MINT);
    for (posted, pyth) in [(USD_E9 / 10, USD_E9), (1, USD_E9), (USD_E9, USD_E9 / 10)] {
        env.post_against(&POPCAT_MINT, posted, pyth);
        assert!(fetch_price_feed(&env.svm, &POPCAT_MINT).paused);
        assert_vanna_error(env.liquidate(&user), VannaError::PositionHealthy);
        assert_vanna_error(env.borrow(&user, &USDC_MINT, USDC), VannaError::PricePaused);
    }
    env.post_against(&POPCAT_MINT, USD_E9 / 10, USD_E9 / 10);
    env.liquidate(&user).expect("both say it fell");
}

#[test]
fn one_wrong_price_of_a_debt_cannot_liquidate_a_margin() {
    let mut env = setup();
    let (user, _) = env.user();
    env.deposit(&user, &WIF_MINT, units(&WIF_MINT, 100)).unwrap();
    env.borrow(&user, &SOL_MINT, units(&SOL_MINT, 1) / 2).unwrap();
    env.check_against_pyth(&SOL_MINT);
    let sol = price_of_mint(&SOL_MINT);
    for (posted, pyth) in [(20 * sol, sol), (sol, 20 * sol)] {
        env.post_against(&SOL_MINT, posted, pyth);
        assert_vanna_error(env.liquidate(&user), VannaError::PositionHealthy);
    }
    env.post_against(&SOL_MINT, 20 * sol, 20 * sol);
    env.liquidate(&user).expect("both say it rose");
}

/// Prices come apart in a crash. The feed pauses, and a margin that is under the line by both is still liquidated.
#[test]
fn a_crash_the_two_prices_disagree_on_still_liquidates() {
    let mut env = setup();
    let user = long_popcat(&mut env, 15_000);
    env.check_against_pyth(&POPCAT_MINT);
    let at = |health_bps: u64| USD_E9 * health_bps / 15_000;
    env.post_against(&POPCAT_MINT, at(10_000), at(11_100));
    assert_vanna_error(env.liquidate(&user), VannaError::PositionHealthy);
    env.post_against(&POPCAT_MINT, at(10_000), at(10_900));
    assert!(fetch_price_feed(&env.svm, &POPCAT_MINT).paused);
    env.liquidate(&user).expect("1.0 by one and 1.09 by the other");
}

/// 250 USDT for 200 USDC owed is over the 1.1 line at $0.98, the band's edge, and under it at the real $0.85.
#[test]
fn a_stablecoin_that_lost_its_peg_is_liquidated_at_its_real_price() {
    let mut env = setup();
    env.check_against_pyth(&USDT_MINT);
    env.post_against(&USDT_MINT, USD_E9, USD_E9);
    let (user, _) = env.borrower(100, 200);
    env.convert(&user, &USDC_MINT, &USDT_MINT, units(&USDT_MINT, 250));

    for (posted, pyth) in [(850_000_000, USD_E9), (USD_E9, 850_000_000), (900_000_000, 900_000_000)] {
        env.post_against(&USDT_MINT, posted, pyth);
        assert!(fetch_price_feed(&env.svm, &USDT_MINT).paused);
        assert_vanna_error(env.liquidate(&user), VannaError::PositionHealthy);
    }
    env.post_against(&USDT_MINT, 850_000_000, 850_000_000);
    env.liquidate(&user).expect("both sources have the margin at 1.06");
}

#[test]
fn a_stale_price_stops_new_risk_and_comes_back_with_the_next_post() {
    let mut env = setup();
    let user = long_popcat(&mut env, 15_000);
    env.deposit(&user, &USDC_MINT, 100 * USDC).unwrap();
    env.let_go_stale(&POPCAT_MINT);
    assert_vanna_error(env.borrow(&user, &USDC_MINT, USDC), VannaError::PriceStale);
    assert_vanna_error(env.withdraw(&user, &USDC_MINT, USDC), VannaError::PriceStale);
    env.deposit(&user, &USDC_MINT, USDC).unwrap();
    env.repay(&user, &USDC_MINT, 50 * USDC).unwrap();
    env.set_price(&POPCAT_MINT, USD_E9);
    env.borrow(&user, &USDC_MINT, USDC).expect("fresh again");
}

#[test]
fn a_paused_price_of_the_debt_stops_new_risk_too() {
    let mut env = setup();
    let (user, _) = env.user();
    env.deposit(&user, &WIF_MINT, units(&WIF_MINT, 100)).unwrap();
    env.borrow(&user, &SOL_MINT, units(&SOL_MINT, 1) / 2).unwrap();
    env.pause(&SOL_MINT, true);
    assert_vanna_error(env.borrow(&user, &SOL_MINT, 1_000), VannaError::PricePaused);
    assert_vanna_error(env.withdraw(&user, &WIF_MINT, 1_000), VannaError::PricePaused);
}

#[test]
fn a_price_the_margin_does_not_depend_on_does_not_stop_it() {
    let mut env = setup();
    let (user, _) = env.borrower(100, 50);
    env.pause(&WIF_MINT, true);
    env.let_go_stale(&BOME_MINT);
    env.borrow(&user, &USDC_MINT, USDC).expect("it holds and owes only USDC");
}

// Settings

#[test]
fn the_admin_moves_the_leverage_cap_and_the_weights_within_their_bounds() {
    let mut env = setup();
    let a = env.admin.pubkey();
    for bps in [0, 10_000, 210_001] {
        let ix = ix_admin_update_config(&a, ConfigUpdate::MaxLeverage { bps }, None);
        assert_vanna_error(env.admin_send(&[ix]), VannaError::InvalidMaxLeverage);
    }
    let (user, _) = env.user();
    env.deposit(&user, &USDC_MINT, 100 * USDC).unwrap();
    env.admin_send(&[ix_admin_update_config(&a, ConfigUpdate::MaxLeverage { bps: 20_000 }, None)]).unwrap();
    assert_vanna_error(env.borrow(&user, &USDC_MINT, 101 * USDC), VannaError::LeverageTooHigh);
    env.borrow(&user, &USDC_MINT, 100 * USDC).expect("2x");

    let stranger = ix_admin_update_config(&user.pubkey(), ConfigUpdate::MaxLeverage { bps: 30_000 }, None);
    assert_vanna_error(send(&mut env.svm, &user, &[stranger], &[]), VannaError::Unauthorized);
    for bps in [0, 10_001] {
        let ix = ix_admin_update_config(&a, ConfigUpdate::AssetWeight { bps }, Some(&WIF_MINT));
        assert!(env.admin_send(&[ix]).is_err(), "a weight of {bps} bps");
    }
}
