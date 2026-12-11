//! Liquidity a margin adds to Raydium pools and takes out again, through the real AMM v4 and CPMM programs on mainnet
//! pools. Both are plain `margin_execute` calls: an add spends two tokens and receives the pool's LP token, a removal is
//! the reverse, and the LP token is one more token in the margin's vaults, priced by the oracle and counted by the
//! health check like any other.
mod common;

use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::AccountMeta;
use common::feeds::*;
use common::kamino::set_token_balance;
use common::longtail::*;
use common::lp::*;
use common::*;
use litesvm::types::TransactionResult;
use solana_keypair::Keypair;
use solana_signer::Signer;
use vanna_credit_layer::errors::VannaError;
use vanna_credit_layer::events::MarginExecuted;
use vanna_credit_layer::state::protocol_config::{ConfigUpdate, OperatingMode};
use vanna_validator::{raydium, ValidatorError};

const WAD: u128 = 1_000_000_000_000_000_000;

/// One pool of each program, for rules that do not depend on the pool.
const EACH_PROGRAM: [Pubkey; 2] = [WIF_SOL, CPMM_SOL_USDC];

/// The CPMM pool holds about a hundred dollars, so what goes into it is small.
fn dollars(pool: &Pubkey, usd: u64) -> u64 {
    if *pool == CPMM_SOL_USDC { usd / 10 } else { usd }
}

/// `usd` dollars of each of a pool's two tokens.
fn sides(env: &LongTail, pool: &Pubkey, usd: u64) -> [u64; 2] {
    Pool::read(&env.svm, pool).mints.map(|mint| for_usd(&mint, usd))
}

fn add_dollars(env: &mut LongTail, user: &Keypair, pool: &Pubkey, usd: u64) -> TransactionResult {
    let amounts = sides(env, pool, usd);
    env.lp_add(user, pool, amounts)
}

/// A debt-free margin with `usd` dollars of each of the pool's tokens.
fn holder(env: &mut LongTail, pool: &Pubkey, usd: u64) -> (Keypair, Pubkey) {
    let (user, margin) = env.user();
    let amounts = sides(env, pool, usd);
    env.stock(&user, pool, amounts);
    (user, margin)
}

/// `equity` dollars and `debt` USDT of debt, all of it now in the pool's two tokens, half each.
fn leveraged(env: &mut LongTail, pool: &Pubkey, equity: u64, debt: u64) -> (Keypair, Pubkey) {
    let (user, margin) = env.user();
    env.deposit(&user, &USDT_MINT, units(&USDT_MINT, equity)).unwrap();
    env.borrow(&user, &USDT_MINT, units(&USDT_MINT, debt)).unwrap();
    let half = sides(env, pool, (equity + debt) / 2);
    env.stock(&user, pool, half);
    for (mint, amount) in Pool::read(&env.svm, pool).mints.into_iter().zip(half).chain([(USDT_MINT, 0)]) {
        set_token_balance(&mut env.svm, &margin, &mint, amount);
    }
    (user, margin)
}

fn vaults(env: &LongTail, margin: &Pubkey, pool: &Pubkey) -> [u64; 2] {
    Pool::read(&env.svm, pool).mints.map(|mint| env.balance(margin, &mint))
}

fn empty_vaults(env: &mut LongTail, margin: &Pubkey, pool: &Pubkey) {
    for mint in Pool::read(&env.svm, pool).mints {
        set_token_balance(&mut env.svm, margin, &mint, 0);
    }
}

fn in_usd(env: &LongTail, pool: &Pubkey, amounts: [u64; 2]) -> u128 {
    let [a, b] = Pool::read(&env.svm, pool).mints;
    usd(&a, amounts[0]) + usd(&b, amounts[1])
}

/// Moves both prices by the same share, which leaves the pool at the fed price.
fn scale_prices(env: &mut LongTail, pool: &Pubkey, bps: u64) {
    for mint in Pool::read(&env.svm, pool).mints {
        env.set_price(&mint, (u128::from(lp_price_e9(&mint)) * u128::from(bps) / 10_000) as u64);
    }
}

fn health_of(meta: &litesvm::types::TransactionMetadata) -> u128 {
    cpi_event::<MarginExecuted>(meta).borrow_health_factor_wad
}

// What the two calls do

#[test]
fn liquidity_goes_into_every_pool_and_comes_out_again() {
    for key in LP_POOLS {
        let mut env = lp_protocol(&[key]);
        let usd = dollars(&key, 100);
        let (user, margin) = holder(&mut env, &key, usd);
        let pool = Pool::read(&env.svm, &key);
        let start = vaults(&env, &margin, &key);

        let meta = add_dollars(&mut env, &user, &key, usd).unwrap_or_else(|failure| panic!("{key}: {failure:?}"));
        let added: MarginExecuted = cpi_event(&meta);
        let (after, lp) = (vaults(&env, &margin, &key), env.lp(&margin, &key));
        assert_eq!((added.margin_account, added.program_id), (margin, pool.program));
        for i in 0..2 {
            assert_eq!((added.spent[i].mint, added.spent[i].amount), (pool.mints[i], start[i] - after[i]), "{key}");
        }
        assert!(lp > 0);
        assert_eq!((added.received.len(), added.received[0].mint, added.received[0].amount), (1, pool.lp_mint, lp));
        assert_eq!(added.borrow_health_factor_wad, u128::MAX, "nothing is owed");
        let (put_in, worth) = (in_usd(&env, &key, [start[0] - after[0], start[1] - after[1]]), env.lp_value(&key, lp).value);
        assert!(worth <= put_in && put_in - worth < put_in / 50, "{key}: {worth} for {put_in}");

        let meta = env.lp_remove(&user, &key, 5_000).unwrap_or_else(|failure| panic!("{key}: {failure:?}"));
        let half: MarginExecuted = cpi_event(&meta);
        let out = vaults(&env, &margin, &key);
        assert_eq!((half.spent.len(), half.spent[0].mint, half.spent[0].amount), (1, pool.lp_mint, lp / 2));
        for i in 0..2 {
            assert_eq!((half.received[i].mint, half.received[i].amount), (pool.mints[i], out[i] - after[i]), "{key}");
        }
        env.lp_remove(&user, &key, 10_000).unwrap_or_else(|failure| panic!("{key}: {failure:?}"));
        assert_eq!(env.lp(&margin, &key), 0);
        let (began, end) = (in_usd(&env, &key, start), in_usd(&env, &key, vaults(&env, &margin, &key)));
        assert!(end <= began && began - end < 1_000_000, "{key}: {began} became {end}");
    }
}

#[test]
fn the_lp_token_is_one_more_token_the_margin_holds_and_backs_a_loan() {
    for key in LP_POOLS {
        let mut env = lp_protocol(&[key]);
        let usd = dollars(&key, 100);
        let (user, margin) = holder(&mut env, &key, usd);
        add_dollars(&mut env, &user, &key, usd).unwrap();
        let index = fetch_asset_config(&env.svm, &Pool::read(&env.svm, &key).lp_mint).asset_index;
        assert!(fetch_margin(&env.svm, &user.pubkey()).held_tokens().holds(index), "{key}");
        // With only the LP token left as collateral: 2x is inside the limits, 4x is not.
        empty_vaults(&mut env, &margin, &key);
        let lp = env.lp(&margin, &key);
        let worth = (env.lp_value(&key, lp).value / u128::from(USD_E9)) as u64;
        assert_vanna_error(env.borrow(&user, &USDT_MINT, units(&USDT_MINT, worth * 3)), VannaError::LeverageTooHigh);
        env.borrow(&user, &USDT_MINT, units(&USDT_MINT, worth)).unwrap_or_else(|failure| panic!("{key}: {failure:?}"));
    }
}

#[test]
fn three_times_leverage_goes_into_a_pool_and_stays_near_its_health() {
    for key in [WIF_SOL, BOME_SOL, RAY_USDC, SOL_USDC, POPCAT_SOL] {
        let mut env = lp_protocol(&[key]);
        let (user, margin) = leveraged(&mut env, &key, 100, 200);
        // $300 of the pool's tokens for 200 USDT, whatever that is worth in the snapshot.
        let before = WAD * 300 * u128::from(USD_E9) / usd(&USDT_MINT, units(&USDT_MINT, 200));
        let meta = add_dollars(&mut env, &user, &key, 150).unwrap_or_else(|failure| panic!("{key}: {failure:?}"));
        let health = health_of(&meta);
        assert!(health > before * 99 / 100 && health <= before, "{key}: {before} became {health}");
        assert!(in_usd(&env, &key, vaults(&env, &margin, &key)) < 20 * u128::from(USD_E9), "{key}: almost all of it is in");
    }
}

#[test]
fn raydium_holds_each_call_to_the_bounds_in_its_data() {
    for key in EACH_PROGRAM {
        let mut env = lp_protocol(&[key]);
        let usd = dollars(&key, 100);
        let (user, margin) = holder(&mut env, &key, usd);
        let pool = Pool::read(&env.svm, &key);
        let before = vaults(&env, &margin, &key);
        // More LP than the two amounts pay for.
        let mut add = pool.add(&env.svm, &margin, sides(&env, &key, usd / 2));
        match pool.is_amm_v4() {
            true => add.data[25..33].copy_from_slice(&u64::MAX.to_le_bytes()),
            false => add.data[8..16].copy_from_slice(&(env.lp(&margin, &key) + pool.lp_supply(&env.svm) / 2).to_le_bytes()),
        }
        assert!(env.execute(&user, &key, add).is_err(), "{key}");
        assert_eq!(vaults(&env, &margin, &key), before);

        add_dollars(&mut env, &user, &key, usd / 2).unwrap();
        let (held, lp) = (vaults(&env, &margin, &key), env.lp(&margin, &key));
        for min in [[before[0], 0], [0, before[1]]] {
            assert!(env.execute(&user, &key, pool.remove(&margin, lp, min)).is_err(), "{key}: under the owner's least");
        }
        assert_eq!((vaults(&env, &margin, &key), env.lp(&margin, &key)), (held, lp));
        env.execute(&user, &key, pool.remove(&margin, lp, [1, 1])).unwrap();
    }
}

#[test]
fn taking_liquidity_out_never_lowers_what_the_margin_is_worth() {
    // At any pool price: pushed both ways, far from the fed one.
    for key in EACH_PROGRAM {
        for sell in [0, 1] {
            let mut env = lp_protocol(&[key]);
            let usd = dollars(&key, 500);
            let (user, margin) = holder(&mut env, &key, usd);
            add_dollars(&mut env, &user, &key, usd).unwrap();
            let push = if key == CPMM_SOL_USDC { 100 } else { 60_000 };
            env.push_pool(&key, sell, push).unwrap_or_else(|failure| panic!("swap {key}: {failure:?}"));
            for bps in [3_000, 5_000, 10_000] {
                let (held, lp) = (vaults(&env, &margin, &key), env.lp(&margin, &key));
                let before = in_usd(&env, &key, held) + env.lp_value(&key, lp).value;
                env.lp_remove(&user, &key, bps).unwrap();
                let (held, lp) = (vaults(&env, &margin, &key), env.lp(&margin, &key));
                let after = in_usd(&env, &key, held) + env.lp_value(&key, lp).value;
                // A unit of each token may be rounded away.
                assert!(after + 1_000 >= before, "{key} {sell}: {before} became {after}");
            }
        }
    }
}

// The health check after a call

#[test]
fn an_owner_under_the_borrow_line_can_take_liquidity_out_and_repay() {
    for key in [WIF_SOL, SOL_USDC] {
        let mut env = lp_protocol(&[key]);
        let (user, margin) = leveraged(&mut env, &key, 100, 200);
        add_dollars(&mut env, &user, &key, 150).unwrap();
        // 300 held for 200 owed is 1.5.
        for health_bps in [14_000u64, 12_000, 11_150] {
            scale_prices(&mut env, &key, health_bps * 10_000 / 15_000);
            let meta = env.lp_remove(&user, &key, 2_000).unwrap_or_else(|failure| panic!("{key} at {health_bps}: {failure:?}"));
            assert!(health_of(&meta) < WAD * 145 / 100);
            let debt = fetch_debt_position(&env.svm, &margin, &USDT_MINT);
            set_token_balance(&mut env.svm, &margin, &USDT_MINT, units(&USDT_MINT, 1));
            env.repay(&user, &USDT_MINT, units(&USDT_MINT, 1)).unwrap();
            assert!(fetch_debt_position(&env.svm, &margin, &USDT_MINT).borrow_shares < debt.borrow_shares);
        }
    }
}

#[test]
fn at_the_liquidation_line_no_call_changes_what_a_liquidator_would_take() {
    let mut env = lp_protocol(&[WIF_SOL]);
    let (user, margin) = leveraged(&mut env, &WIF_SOL, 100, 200);
    add_dollars(&mut env, &user, &WIF_SOL, 130).unwrap();
    for health_bps in [10_900u64, 9_000, 3_000] {
        scale_prices(&mut env, &WIF_SOL, health_bps * 10_000 / 15_000);
        let before = (vaults(&env, &margin, &WIF_SOL), env.lp(&margin, &WIF_SOL));
        assert_vanna_error(env.lp_remove(&user, &WIF_SOL, 2_000), VannaError::HealthTooLow);
        assert_vanna_error(add_dollars(&mut env, &user, &WIF_SOL, 10), VannaError::HealthTooLow);
        assert_eq!((vaults(&env, &margin, &WIF_SOL), env.lp(&margin, &WIF_SOL)), before);
    }
    env.liquidate(&user).expect("and the liquidator takes it");
}

#[test]
fn an_add_that_costs_the_margin_value_needs_the_borrow_line() {
    // Someone pushed the pool 20% or so off the fed price: what goes in is worth more than the LP token that comes out.
    let mut env = lp_protocol(&[WIF_SOL]);
    let (user, _) = leveraged(&mut env, &WIF_SOL, 100, 150);
    let pool = Pool::read(&env.svm, &WIF_SOL);
    let side = (usd(&pool.mints[0], pool.reserves(&env.svm)[0]) / u128::from(USD_E9)) as u64;
    env.push_pool(&WIF_SOL, 0, side / 8).unwrap();
    // 250 held for 150 owed is 1.67; every price 16% lower leaves 1.4.
    scale_prices(&mut env, &WIF_SOL, 8_400);
    assert_vanna_error(add_dollars(&mut env, &user, &WIF_SOL, 100), VannaError::HealthTooLow);
    scale_prices(&mut env, &WIF_SOL, 10_000);
    let meta = add_dollars(&mut env, &user, &WIF_SOL, 100).expect("at 1.66 the owner may take the loss");
    assert!(health_of(&meta) < WAD * 1_666 / 1_000 && health_of(&meta) > WAD * 145 / 100);
}

#[test]
fn a_stale_or_paused_price_stops_calls_only_while_something_is_owed() {
    for paused in [false, true] {
        let mut env = lp_protocol(&[WIF_SOL]);
        let (user, margin) = leveraged(&mut env, &WIF_SOL, 100, 100);
        let (free, _) = holder(&mut env, &WIF_SOL, 100);
        for owner in [&user, &free] {
            add_dollars(&mut env, owner, &WIF_SOL, 50).unwrap();
        }
        match paused {
            true => env.pause(&WIF_MINT, true),
            false => env.let_go_stale(&WIF_MINT),
        }
        let refusal = || if paused { VannaError::PricePaused } else { VannaError::PriceStale };
        assert_vanna_error(add_dollars(&mut env, &user, &WIF_SOL, 10), refusal());
        assert_vanna_error(env.lp_remove(&user, &WIF_SOL, 5_000), refusal());
        assert_vanna_error(env.borrow(&free, &USDT_MINT, units(&USDT_MINT, 1)), refusal());
        add_dollars(&mut env, &free, &WIF_SOL, 10).expect("no price matters to a margin that owes nothing");
        env.lp_remove(&free, &WIF_SOL, 10_000).expect("nor here");
        set_token_balance(&mut env.svm, &margin, &USDT_MINT, units(&USDT_MINT, 10));
        env.repay(&user, &USDT_MINT, units(&USDT_MINT, 10)).expect("a debt can always be repaid");
    }
}

#[test]
fn every_debt_must_be_listed_and_a_token_left_out_counts_for_nothing() {
    let mut env = lp_protocol(&[WIF_SOL]);
    let (user, margin) = leveraged(&mut env, &WIF_SOL, 100, 200);
    add_dollars(&mut env, &user, &WIF_SOL, 75).unwrap();
    env.deposit(&user, &USDC_MINT, units(&USDC_MINT, 150)).unwrap();
    // $150 of the pool's tokens and $150 of USDC for $200 owed.
    scale_prices(&mut env, &WIF_SOL, 5_000);
    let (u, pool) = (user.pubkey(), Pool::read(&env.svm, &WIF_SOL));
    let call = pool.remove(&margin, env.lp(&margin, &WIF_SOL) / 2, [0, 0]);
    let debt = debt_group_metas(&USDT_MINT, &margin);
    let mut with = |tokens: &[Pubkey], debts: &[AccountMeta]| {
        let groups = listed_groups(&env.svm, &u, &env.mints, None, Some(&USDT_MINT), tokens).0;
        let listed: Vec<Pubkey> = tokens.iter().map(|mint| margin_vault_ata(&margin, mint)).collect();
        let mut groups: Vec<AccountMeta> =
            groups.chunks(2).filter(|group| listed.contains(&group[1].pubkey)).flatten().cloned().collect();
        groups.extend_from_slice(debts);
        let rest = with_oracles(groups, &env.oracles());
        let ix = ix_margin_execute_listed(&u, &pool.program, call.data.clone(), &call.accounts, &rest, tokens.len() as u8);
        env.send(&user, &[compute_budget(), ix])
    };
    let [a, b] = pool.mints;
    assert_vanna_error(with(&[a, b, pool.lp_mint, USDC_MINT], &[]), VannaError::IncompletePositionAccounts);
    assert_vanna_error(with(&[a, b, USDC_MINT], &debt), VannaError::AssetNotCollateral);
    assert_vanna_error(with(&[a, b, pool.lp_mint], &debt), VannaError::HealthTooLow);
    with(&[a, b, pool.lp_mint, USDC_MINT], &debt).expect("300 for 200");
}

// What a call may touch

#[test]
fn the_lp_token_must_be_registered_and_allowed_and_backs_a_loan_while_it_is_collateral() {
    let mut env = lp_protocol(&[WIF_SOL]);
    let (user, margin) = holder(&mut env, &BOME_SOL, 100);
    assert_vanna_error(add_dollars(&mut env, &user, &BOME_SOL, 20), VannaError::AssetNotCollateral);
    let pool = Pool::read(&env.svm, &BOME_SOL);
    env.register_lp_token(&pool).expect("two instructions of the deploy script");
    add_dollars(&mut env, &user, &BOME_SOL, 20).expect("now it is an allowed token");

    let limits = |collateral_enabled| ConfigUpdate::AssetLimits { max_collateral_per_margin: UNCAPPED, collateral_enabled };
    env.update_asset(limits(false), &pool.lp_mint);
    add_dollars(&mut env, &user, &BOME_SOL, 20).expect("a margin that owes nothing may hold it");
    empty_vaults(&mut env, &margin, &BOME_SOL);
    let borrowed = env.borrow(&user, &USDT_MINT, units(&USDT_MINT, 10));
    assert_vanna_error(borrowed, VannaError::LeverageTooHigh); // it backs nothing
    env.update_asset(limits(true), &pool.lp_mint);
    let amounts = sides(&env, &BOME_SOL, 20);
    env.stock(&user, &BOME_SOL, amounts);

    // Off the allow-list it can neither come in nor be listed; it still leaves to the owner's wallet.
    let off = ix_admin_set_token_allowed(&env.admin.pubkey(), &pool.lp_mint, false);
    env.admin_send(&[off]).unwrap();
    env.mints.retain(|mint| *mint != pool.lp_mint);
    assert_vanna_error(add_dollars(&mut env, &user, &BOME_SOL, 20), VannaError::AssetNotCollateral);
    let lp = env.lp(&margin, &BOME_SOL);
    env.withdraw(&user, &pool.lp_mint, lp).expect("nothing is owed");
}

#[test]
fn lp_tokens_come_in_through_the_pool_and_leave_as_any_collateral() {
    for key in EACH_PROGRAM {
        let mut env = lp_protocol(&[key]);
        let usd = dollars(&key, 100);
        let (user, _) = holder(&mut env, &key, usd);
        let pool = Pool::read(&env.svm, &key);
        assert_vanna_error(env.deposit(&user, &pool.lp_mint, 1_000_000), VannaError::DepositsDisabled);

        add_dollars(&mut env, &user, &key, usd).unwrap();
        let lp = env.lp(&margin_pda(&user.pubkey()).0, &key);
        env.withdraw(&user, &pool.lp_mint, lp).expect("nothing is owed");
        // The owner's wallet can take it to Raydium itself.
        let u = user.pubkey();
        for mint in pool.mints {
            set_token_balance(&mut env.svm, &u, &mint, 0);
        }
        let redeem = pool.remove(&u, lp, [1, 1]).signed_by(&pool.program, &u);
        env.send(&user, &[compute_budget(), redeem]).unwrap_or_else(|failure| panic!("{key}: {failure:?}"));
    }
}

#[test]
fn a_withdrawal_of_lp_tokens_is_health_checked() {
    let mut env = lp_protocol(&[WIF_SOL]);
    let (user, margin) = leveraged(&mut env, &WIF_SOL, 200, 200);
    add_dollars(&mut env, &user, &WIF_SOL, 200).unwrap();
    let mint = Pool::read(&env.svm, &WIF_SOL).lp_mint;
    let lp = env.lp(&margin, &WIF_SOL);
    assert_vanna_error(env.withdraw(&user, &mint, lp / 2), VannaError::HealthTooLow); // 200 / 200
    env.withdraw(&user, &mint, lp / 5).expect("320 / 200 = 1.6");
}

#[test]
fn a_call_touches_only_this_margins_vaults() {
    for key in EACH_PROGRAM {
        let mut env = lp_protocol(&[key]);
        let usd = dollars(&key, 100);
        let (user, margin) = holder(&mut env, &key, usd);
        let (other, other_margin) = holder(&mut env, &key, usd);
        for owner in [&user, &other] {
            add_dollars(&mut env, owner, &key, usd).unwrap();
        }
        let pool = Pool::read(&env.svm, &key);
        let lp = env.lp(&margin, &key);
        // Every account of the call that belongs to the margin, swapped for the other margin's or the owner's wallet's.
        let call = pool.remove(&margin, lp / 2, [0, 0]);
        for mint in [pool.mints[0], pool.mints[1], pool.lp_mint] {
            set_token_balance(&mut env.svm, &user.pubkey(), &mint, 1_000);
            for elsewhere in [margin_vault_ata(&other_margin, &mint), ata_for(&user.pubkey(), &mint, &anchor_spl::token::ID)] {
                let mut bent = call.clone();
                let at = bent.accounts.iter().position(|meta| meta.pubkey == margin_vault_ata(&margin, &mint)).unwrap();
                bent.accounts[at].pubkey = elsewhere;
                assert_vanna_error(env.execute(&user, &key, bent), VannaError::InvalidCallAccounts);
            }
        }
        let mut bent = call.clone();
        let at = bent.accounts.iter().position(|meta| meta.pubkey == margin).unwrap();
        bent.accounts[at].pubkey = other_margin;
        assert_vanna_error(env.execute(&user, &key, bent), VannaError::InvalidCallAccounts);
        env.execute(&user, &key, call).expect("its own");
    }
}

#[test]
fn only_the_margins_owner_moves_its_liquidity() {
    let mut env = lp_protocol(&[WIF_SOL]);
    let (user, margin) = holder(&mut env, &WIF_SOL, 100);
    add_dollars(&mut env, &user, &WIF_SOL, 50).unwrap();
    let thief = funded_keypair(&mut env.svm);
    let pool = Pool::read(&env.svm, &WIF_SOL);
    let mut ix = env.ix_execute(&user.pubkey(), &pool, pool.remove(&margin, 1_000, [0, 0]));
    ix.accounts[0] = AccountMeta::new(thief.pubkey(), true);
    assert!(env.send(&thief, &[compute_budget(), ix]).is_err());
}

/// What a margin would get from a concentrated pool is a position account, which no price source knows, so the validator
/// refuses it.
#[test]
fn liquidity_without_an_lp_token_is_refused() {
    let mut env = lp_protocol(&[]);
    let a = env.admin.pubkey();
    let (user, _) = env.borrower(100, 100);
    let u = user.pubkey();
    // Any program can stand in for the venue: the call never reaches it.
    env.svm.add_program(raydium::CLMM, program_bytes()).unwrap();
    env.admin_send(&[ix_admin_register_integration(&a, &a, &raydium::CLMM, VALIDATOR)]).unwrap();
    let opens = [
        ("open_position_v2", [77, 184, 74, 214, 112, 86, 241, 199]),
        ("open_position_with_token22_nft", [77, 255, 174, 82, 125, 29, 201, 46]),
    ];
    for (name, selector) in opens {
        let data = [selector.to_vec(), vec![1; 40]].concat();
        let ix = ix_margin_execute(&u, &raydium::CLMM, data, &[], &with_oracles(env.health(&u, None, None), &env.oracles()));
        let failure = env.send(&user, &[compute_budget(), ix]).expect_err(name);
        assert_custom_error(Err(failure), ValidatorError::CallNotAllowed.into());
    }
}

// Limits and switches

#[test]
fn the_per_margin_cap_bounds_what_counts_for_borrowing() {
    let mut env = lp_protocol(&[WIF_SOL]);
    let (user, margin) = holder(&mut env, &WIF_SOL, 100);
    add_dollars(&mut env, &user, &WIF_SOL, 100).unwrap();
    empty_vaults(&mut env, &margin, &WIF_SOL);
    let lp = env.lp(&margin, &WIF_SOL);
    let mint = Pool::read(&env.svm, &WIF_SOL).lp_mint;
    env.update_asset(ConfigUpdate::AssetLimits { max_collateral_per_margin: lp / 10, collateral_enabled: true }, &mint);
    assert_vanna_error(env.borrow(&user, &USDC_MINT, units(&USDC_MINT, 60)), VannaError::LeverageTooHigh);
    env.borrow(&user, &USDC_MINT, units(&USDC_MINT, 20)).expect("a tenth of it counts");
}

#[test]
fn an_lp_token_takes_one_place_in_the_token_limit() {
    let mut env = lp_protocol(&[WIF_SOL]);
    let (user, margin) = holder(&mut env, &WIF_SOL, 100);
    env.deposit(&user, &USDC_MINT, units(&USDC_MINT, 10)).unwrap();
    let a = env.admin.pubkey();
    env.admin_send(&[ix_admin_set_token_limit(&a, 3)]).unwrap();
    assert_vanna_error(add_dollars(&mut env, &user, &WIF_SOL, 50), VannaError::TooManyTokensHeld);
    env.admin_send(&[ix_admin_set_token_limit(&a, 4)]).unwrap();
    add_dollars(&mut env, &user, &WIF_SOL, 50).expect("the fourth");
    let usdt = units(&USDT_MINT, 1);
    assert_vanna_error(env.deposit(&user, &USDT_MINT, usdt), VannaError::TooManyTokensHeld);
    env.lp_remove(&user, &WIF_SOL, 10_000).unwrap();
    assert_eq!(env.lp(&margin, &WIF_SOL), 0);
    env.deposit(&user, &USDT_MINT, usdt).expect("the LP token's place is free again");
}

#[test]
fn a_switched_off_program_takes_and_gives_nothing_and_the_lp_token_still_leaves() {
    for key in EACH_PROGRAM {
        let mut env = lp_protocol(&[key]);
        let usd = dollars(&key, 100);
        let (user, margin) = holder(&mut env, &key, usd);
        add_dollars(&mut env, &user, &key, usd / 2).unwrap();
        let pool = Pool::read(&env.svm, &key);
        let switch = |env: &mut LongTail, enabled| {
            let ix = ix_admin_set_integration_enabled(&env.admin.pubkey(), &pool.program, enabled);
            env.admin_send(&[ix]).unwrap();
        };
        switch(&mut env, false);
        assert_vanna_error(add_dollars(&mut env, &user, &key, usd / 5), VannaError::IntegrationDisabled);
        assert_vanna_error(env.lp_remove(&user, &key, 5_000), VannaError::IntegrationDisabled);
        let lp = env.lp(&margin, &key);
        env.withdraw(&user, &pool.lp_mint, lp / 2).expect("as any collateral");
        switch(&mut env, true);
        env.lp_remove(&user, &key, 10_000).unwrap();
    }
}

#[test]
fn liquidity_moves_while_only_borrowing_is_paused() {
    let mut env = lp_protocol(&[WIF_SOL]);
    let (user, _) = holder(&mut env, &WIF_SOL, 100);
    add_dollars(&mut env, &user, &WIF_SOL, 50).unwrap();
    let a = env.admin.pubkey();
    for mode in [OperatingMode::BorrowPaused, OperatingMode::WithdrawOnly, OperatingMode::Halted] {
        let open = matches!(mode, OperatingMode::BorrowPaused);
        env.admin_send(&[ix_admin_set_operating_mode(&a, mode as u8)]).unwrap();
        for moved in [add_dollars(&mut env, &user, &WIF_SOL, 10), env.lp_remove(&user, &WIF_SOL, 2_000)] {
            match open {
                true => drop(moved.unwrap()),
                false => assert_vanna_error(moved, VannaError::ProtocolActionPaused),
            }
        }
    }
}
