//! A margin with liquidity in Raydium pools is liquidated like any other: `public_liquidate` repays its debts and hands
//! its tokens over, the LP token as it is, in one transaction. The liquidator then takes it to Raydium, or sells it.
mod common;

use anchor_lang::prelude::*;
use common::feeds::*;
use common::kamino::set_token_balance;
use common::longtail::*;
use common::lp::*;
use common::*;
use solana_keypair::Keypair;
use solana_signer::Signer;
use vanna_credit_layer::errors::VannaError;

/// The pools of the deploy config, which a 3x margin fits in.
const POOLS: [Pubkey; 5] = [BOME_SOL, RAY_USDC, WIF_SOL, POPCAT_SOL, SOL_USDC];

struct Lp {
    env: LongTail,
    user: Keypair,
    margin: Pubkey,
    pool: Pool,
    /// The share of the starting prices that leaves the margin at a health of 1.
    even_bps: u64,
}

/// A margin at 3x, 100 dollars of its own and 200 USDT borrowed, nearly all of it in the pool.
fn at_three_times(key: Pubkey) -> Lp {
    let mut env = lp_protocol(&[key]);
    let (user, margin) = env.user();
    env.deposit(&user, &USDT_MINT, units(&USDT_MINT, 100)).unwrap();
    env.borrow(&user, &USDT_MINT, units(&USDT_MINT, 200)).unwrap();
    let pool = Pool::read(&env.svm, &key);
    let half = pool.mints.map(|mint| for_usd(&mint, 150));
    env.stock(&user, &key, half);
    for (mint, amount) in pool.mints.into_iter().zip(half).chain([(USDT_MINT, 0)]) {
        set_token_balance(&mut env.svm, &margin, &mint, amount);
    }
    env.lp_add(&user, &key, half).unwrap_or_else(|failure| panic!("{key}: {failure:?}"));
    Lp { env, user, margin, pool, even_bps: 10_000 * 2 / 3 }
}

impl Lp {
    /// Moves both of the pool's prices so that the margin's health is about `bps`.
    fn set_health(&mut self, bps: u64) {
        for mint in self.pool.mints {
            let price = u128::from(lp_price_e9(&mint)) * u128::from(self.even_bps) * u128::from(bps) / 100_000_000;
            self.env.set_price(&mint, price as u64);
        }
    }
}

#[test]
fn a_liquidator_takes_the_lp_token_as_it_is_and_redeems_it() {
    for key in POOLS {
        let mut lp = at_three_times(key);
        lp.set_health(10_800);
        let mints = [lp.pool.mints[0], lp.pool.mints[1], lp.pool.lp_mint];
        let held = mints.map(|mint| lp.env.balance(&lp.margin, &mint));
        assert!(held[2] > 0);
        let liquidator = lp.env.liquidator();
        let l = liquidator.pubkey();
        let of = |env: &LongTail, mint: &Pubkey| {
            let account = ata_for(&l, mint, &anchor_spl::token::ID);
            env.svm.get_account(&account).map_or(0, |_| token_balance(&env.svm, &account))
        };
        let (before, usdt) = (mints.map(|mint| of(&lp.env, &mint)), of(&lp.env, &USDT_MINT));

        let ixs = close_out_ixs(&lp.env.svm, &l, &lp.user.pubkey(), &lp.env.mints, &lp.env.oracles());
        lp.env.send(&liquidator, &ixs).unwrap_or_else(|failure| panic!("{key}: {failure:?}"));
        for i in 0..3 {
            assert_eq!(of(&lp.env, &mints[i]), before[i] + held[i], "{key}: all of it");
            assert_eq!(lp.env.balance(&lp.margin, &mints[i]), 0);
        }
        assert_eq!(fetch_margin(&lp.env.svm, &lp.user.pubkey()).debt_count, 0);
        let repaid = usdt - of(&lp.env, &USDT_MINT);
        assert!(repaid >= units(&USDT_MINT, 200) && repaid < units(&USDT_MINT, 201), "{key}: {repaid}");

        let mut ixs = vec![compute_budget()];
        ixs.extend(lp.pool.mints.map(|mint| ix_create_vault(&l, &l, &mint, &anchor_spl::token::ID)));
        ixs.push(lp.pool.remove(&l, held[2], [1, 1]).signed_by(&lp.pool.program, &l));
        lp.env.send(&liquidator, &ixs).unwrap_or_else(|failure| panic!("{key}: {failure:?}"));
        assert_eq!(of(&lp.env, &lp.pool.lp_mint), 0);
        assert!((0..2).all(|i| of(&lp.env, &mints[i]) > before[i] + held[i]), "{key}: and gets the pool's two");
    }
}

#[test]
fn a_margin_over_the_line_is_left_alone() {
    for key in POOLS {
        let mut lp = at_three_times(key);
        let user = lp.user.insecure_clone();
        for health_bps in [15_000, 12_000, 11_200] {
            lp.set_health(health_bps);
            assert_vanna_error(lp.env.liquidate(&user), VannaError::PositionHealthy);
        }
        lp.set_health(10_900);
        lp.env.liquidate(&user).unwrap_or_else(|failure| panic!("{key}: {failure:?}"));
    }
}

#[test]
fn a_swap_in_the_pool_cannot_push_a_margin_into_a_liquidation() {
    for sell in [0, 1] {
        let mut lp = at_three_times(WIF_SOL);
        lp.set_health(11_200);
        let user = lp.user.insecure_clone();
        let side = usd(&lp.pool.mints[sell], lp.pool.reserves(&lp.env.svm)[sell]) / u128::from(USD_E9);
        lp.env.push_pool(&WIF_SOL, sell, side as u64 / 2).unwrap();
        assert_vanna_error(lp.env.liquidate(&user), VannaError::PositionHealthy);
    }
}

#[test]
fn the_lp_token_must_be_listed() {
    let mut lp = at_three_times(WIF_SOL);
    // At 1.5 the margin would look worthless without it.
    let liquidator = lp.env.liquidator();
    let (l, u) = (liquidator.pubkey(), lp.user.pubkey());
    let others: Vec<Pubkey> = COLLATERAL.to_vec();
    let groups = held_groups(&lp.env.svm, &u, &lp.env.mints);
    let lp_vault = margin_vault_ata(&lp.margin, &lp.pool.lp_mint);
    let at = groups.iter().position(|meta| meta.pubkey == lp_vault).unwrap();
    let without = [&groups[..at - 1], &groups[at + 1..]].concat();
    let settlement = close_out_accounts(&lp.env.svm, &l, &u, &[others, vec![lp.pool.lp_mint]].concat());
    let ix = ix_public_liquidate(&l, &lp.margin, &without, &settlement, &lp.env.oracles());
    assert_vanna_error(lp.env.send(&liquidator, &[compute_budget(), ix]), VannaError::IncompletePositionAccounts);
}

#[test]
fn a_paused_feed_or_a_switched_off_program_does_not_stop_it_and_a_stale_price_does() {
    let mut lp = at_three_times(WIF_SOL);
    lp.set_health(10_800);
    let user = lp.user.insecure_clone();
    lp.env.let_go_stale(&WIF_MINT);
    assert_vanna_error(lp.env.liquidate(&user), VannaError::PriceStale);
    lp.set_health(10_800);
    lp.env.pause(&WIF_MINT, true);
    let off = ix_admin_set_integration_enabled(&lp.env.admin.pubkey(), &lp.pool.program, false);
    lp.env.admin_send(&[off]).unwrap();
    lp.env.liquidate(&user).expect("nothing of the venue's is called");
}

/// The largest margin the deploy config allows: five tokens, each an LP token that takes three accounts to price besides
/// its two tokens' feeds, and two debts. With the liquidator's token accounts opened before, one transaction closes it.
#[test]
fn the_largest_margin_is_closed_out_in_one_transaction() {
    let mut env = lp_protocol(&POOLS);
    let a = env.admin.pubkey();
    env.admin_send(&[ix_admin_set_token_limit(&a, 20)]).unwrap();
    let (user, margin) = env.user();
    for key in POOLS {
        let pool = Pool::read(&env.svm, &key);
        let sides = pool.mints.map(|mint| for_usd(&mint, 50));
        env.stock(&user, &key, sides);
        env.lp_add(&user, &key, sides).unwrap_or_else(|failure| panic!("{key}: {failure:?}"));
        for mint in pool.mints {
            let left = env.balance(&margin, &mint);
            if left > 0 {
                env.withdraw(&user, &mint, left).unwrap_or_else(|failure| panic!("{mint}: {failure:?}"));
            }
        }
    }
    // Both borrowed and taken out, listing only what the margin holds: every allowed token would not fit.
    let u = user.pubkey();
    for debt in [USDT_MINT, SOL_MINT] {
        let amount = for_usd(&debt, 100);
        let (groups, tokens) = listed_groups(&env.svm, &u, &env.mints, Some(&debt), Some(&debt), &[]);
        let borrow = ix_user_borrow_listed(&u, &margin, &debt, amount, u128::MAX, &with_oracles(groups, &env.oracles()), tokens);
        env.send(&user, &[compute_budget(), borrow]).unwrap_or_else(|failure| panic!("borrow {debt}: {failure:?}"));
        set_token_balance(&mut env.svm, &u, &debt, 0);
        let (groups, tokens) = listed_groups(&env.svm, &u, &env.mints, Some(&debt), None, &[]);
        let take = ix_user_withdraw_collateral_listed(
            &u,
            &margin,
            &debt,
            &anchor_spl::token::ID,
            amount,
            0,
            &with_oracles(groups, &env.oracles()),
            tokens,
        );
        env.send(&user, &[compute_budget(), take]).unwrap_or_else(|failure| panic!("withdraw {debt}: {failure:?}"));
    }
    env.admin_send(&[ix_admin_set_token_limit(&a, 5)]).unwrap();
    let state = fetch_margin(&env.svm, &u);
    assert_eq!((env.held(&u).len(), state.debt_count), (2 * 5 + 3 * 2, 2), "a config and a vault per token");

    // $500 of liquidity for $200 owed, of which the SOL falls with the rest.
    for mint in [SOL_MINT, USDC_MINT, BOME_MINT, WIF_MINT, POPCAT_MINT, RAY_MINT] {
        env.set_price(&mint, lp_price_e9(&mint) * 27 / 100);
    }
    let liquidator = env.liquidator();
    let mut oracles = env.oracles();
    oracles.retain(|key| *key != price_feed_pda(&JUP_MINT)); // the one feed nothing here reads
    let mut ixs = close_out_ixs(&env.svm, &liquidator.pubkey(), &u, &env.mints, &oracles);
    let close_out = [compute_budget(), ixs.pop().unwrap()];
    env.send(&liquidator, &ixs).unwrap();
    let (out, locks) = send_v0(&mut env.svm, &liquidator, &close_out);
    let meta = out.unwrap_or_else(|failure| panic!("{failure:?}"));
    println!("five LP tokens and two debts: {locks} accounts, {} compute units", meta.compute_units_consumed);
    assert_eq!(locks, 63, "what the deploy counts before it accepts a config (`worstLiquidationAccounts`), under Solana's 64");
    assert_eq!(fetch_margin(&env.svm, &u).debt_count, 0);
    assert!(POOLS.iter().all(|key| env.lp(&margin, key) == 0));
}
