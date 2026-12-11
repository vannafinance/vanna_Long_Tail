//! Swaps a margin makes with `margin_execute`, through the real Jupiter, Titan and Raydium programs on mainnet snapshots:
//! what they move, the least amount out the venue holds itself to, the health they must leave, and what is refused.
mod common;

use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::AccountMeta;
use common::feeds::*;
use common::jupiter::{self, JUPITER};
use common::kamino::set_token_balance;
use common::longtail::*;
use common::lp::{self, lp_protocol, Pool};
use common::mainnet::load_mainnet;
use common::titan::{self, TITAN};
use common::*;
use litesvm::types::TransactionResult;
use solana_keypair::Keypair;
use solana_signer::Signer;
use vanna_credit_layer::errors::VannaError;
use vanna_credit_layer::events::MarginExecuted;
use vanna_credit_layer::state::protocol_config::ConfigUpdate;

const SOL: u64 = 1_000_000_000;
const USDC: u64 = 1_000_000;

/// The snapshot's pool pays about $123.49 a SOL.
const POOL_SOL_PRICE: u64 = 123_500_000_000;

#[derive(Clone, Copy, Debug)]
enum Venue {
    Jupiter,
    Titan,
}
use Venue::*;

impl Venue {
    fn program(self) -> Pubkey {
        match self {
            Jupiter => JUPITER,
            Titan => TITAN,
        }
    }

    /// Its own instruction that sells `amount` SOL for at least `min_out` USDC.
    fn sell_sol(self, amount: u64, min_out: u64, authority: &Pubkey, from: &Pubkey, to: &Pubkey) -> (Vec<u8>, Vec<AccountMeta>) {
        match self {
            Jupiter => {
                let args = jupiter::RouteArgs { quoted_out_amount: min_out, ..jupiter::RouteArgs::exact_in(amount) };
                (jupiter::route_data(args), jupiter::route_accounts(authority, from, to))
            }
            Titan => {
                let args = titan::RouteArgs { expected_amount_out: min_out, ..titan::RouteArgs::exact_in(amount) };
                (titan::route_data(args), titan::route_accounts(authority, from, to, true))
            }
        }
    }
}

fn setup() -> LongTail {
    let mut env = LongTail::new(load_mainnet);
    let a = env.admin.pubkey();
    for program in [JUPITER, TITAN] {
        env.admin_send(&[ix_admin_register_integration(&a, &a, &program, VALIDATOR)]).unwrap();
    }
    env.set_price(&SOL_MINT, POOL_SOL_PRICE);
    env
}

fn sol_holder(env: &mut LongTail, sol: u64) -> (Keypair, Pubkey) {
    let (user, margin) = env.user();
    env.deposit(&user, &SOL_MINT, sol).unwrap();
    (user, margin)
}

fn send_swap(env: &mut LongTail, user: &Keypair, via: Venue, amount: u64, min_out: u64) -> TransactionResult {
    let u = user.pubkey();
    let margin = margin_pda(&u).0;
    let (source, destination) = (margin_vault_ata(&margin, &SOL_MINT), margin_vault_ata(&margin, &USDC_MINT));
    let (data, accounts) = via.sell_sol(amount, min_out, &margin, &source, &destination);
    let (groups, tokens) = listed_groups(&env.svm, &u, &COLLATERAL, None, None, &[SOL_MINT, USDC_MINT]);
    let rest = with_oracles(groups, &env.feeds());
    let ix = ix_margin_execute_listed(&u, &via.program(), data, &accounts, &rest, tokens);
    let vault = ix_create_vault(&u, &margin, &USDC_MINT, &anchor_spl::token::ID);
    send(&mut env.svm, user, &[compute_budget(), vault, ix], &[])
}

fn swap(env: &mut LongTail, user: &Keypair, via: Venue, amount: u64) -> TransactionResult {
    send_swap(env, user, via, amount, 1)
}

/// What the same swap pays a plain wallet.
fn direct_output(via: Venue, amount: u64) -> u64 {
    let mut svm = setup_svm();
    load_mainnet(&mut svm);
    let wallet = funded_keypair(&mut svm);
    let w = wallet.pubkey();
    let source = set_token_balance(&mut svm, &w, &SOL_MINT, amount);
    let destination = set_token_balance(&mut svm, &w, &USDC_MINT, 0);
    let (data, accounts) = via.sell_sol(amount, 1, &w, &source, &destination);
    let ix = match via {
        Jupiter => jupiter::jupiter_direct_ix(data, accounts, &w),
        Titan => titan::titan_direct_ix(data, accounts, &w),
    };
    send(&mut svm, &wallet, &[ix], &[]).expect("a direct swap");
    token_balance(&svm, &destination)
}

#[test]
fn a_margin_swap_pays_what_a_wallet_would_get_and_reports_it() {
    for via in [Jupiter, Titan] {
        let expected = direct_output(via, SOL);
        assert!(expected > 100 * USDC && expected < 150 * USDC, "{via:?}: 1 SOL for {expected}");
        let mut env = setup();
        let (user, margin) = sol_holder(&mut env, 3 * SOL);
        let meta = swap(&mut env, &user, via, SOL).unwrap_or_else(|failure| panic!("{via:?}: {failure:?}"));
        assert_eq!((env.balance(&margin, &SOL_MINT), env.balance(&margin, &USDC_MINT)), (2 * SOL, expected));

        let event: MarginExecuted = cpi_event(&meta);
        assert_eq!((event.margin_account, event.program_id, event.validator), (margin, via.program(), VALIDATOR));
        assert_eq!((event.spent[0].mint, event.spent[0].amount, event.spent.len()), (SOL_MINT, SOL, 1));
        assert_eq!((event.received[0].mint, event.received[0].amount, event.received.len()), (USDC_MINT, expected, 1));
        assert_eq!(event.borrow_health_factor_wad, u128::MAX, "nothing is owed");
        let index = fetch_asset_config(&env.svm, &USDC_MINT).asset_index;
        assert!(fetch_margin(&env.svm, &user.pubkey()).held_tokens().holds(index), "the output is held from now on");
    }
}

#[test]
fn raydiums_own_pools_swap_both_ways() {
    for key in [lp::WIF_SOL, lp::SOL_USDC, lp::CPMM_SOL_USDC] {
        for sell in [0, 1] {
            let mut env = lp_protocol(&[key]);
            let pool = Pool::read(&env.svm, &key);
            let [paid, got] = [pool.mints[sell], pool.mints[1 - sell]];
            let (user, margin) = env.user();
            // $20, or $1 in the CPMM pool, which holds about a hundred.
            let part = if pool.is_amm_v4() { 1 } else { 20 };
            let amount = lp::for_usd(&paid, 20) / part;
            env.deposit(&user, &paid, amount).unwrap();
            // Nobody gets 5% more than the fed price; the pool refuses it itself.
            let too_much = pool.swap(&margin, sell, amount, lp::for_usd(&got, 21) / part);
            assert!(env.execute(&user, &key, too_much).is_err(), "{key}: the pool's own minimum");
            assert_eq!(env.balance(&margin, &paid), amount);

            let least = lp::for_usd(&got, 19) / part;
            let meta = env.execute(&user, &key, pool.swap(&margin, sell, amount, least)).unwrap_or_else(|f| panic!("{key}: {f:?}"));
            let event: MarginExecuted = cpi_event(&meta);
            let out = env.balance(&margin, &got);
            assert!(out >= least && env.balance(&margin, &paid) == 0, "{key}");
            assert_eq!((event.spent[0].mint, event.spent[0].amount), (paid, amount));
            assert_eq!((event.received[0].mint, event.received[0].amount), (got, out));
        }
    }
}

#[test]
fn the_venue_holds_a_swap_to_the_least_amount_in_its_data() {
    for via in [Jupiter, Titan] {
        let expected = direct_output(via, SOL);
        let mut env = setup();
        let (user, margin) = sol_holder(&mut env, 3 * SOL);
        assert!(send_swap(&mut env, &user, via, SOL, expected + 1).is_err(), "{via:?}: one unit more than the pool pays");
        assert_custom_error(send_swap(&mut env, &user, via, 0, 1), vanna_validator::ValidatorError::ZeroAmount.into());
        assert_eq!((env.balance(&margin, &SOL_MINT), env.balance(&margin, &USDC_MINT)), (3 * SOL, 0));
        send_swap(&mut env, &user, via, SOL, expected).unwrap_or_else(|failure| panic!("{via:?}: {failure:?}"));
    }
}

#[test]
fn a_swap_calls_only_a_registered_program_its_validator_knows() {
    let mut env = setup();
    let (user, margin) = sol_holder(&mut env, 3 * SOL);
    let (u, a) = (user.pubkey(), env.admin.pubkey());
    let call = |env: &LongTail, program: &Pubkey| {
        let (groups, tokens) = listed_groups(&env.svm, &u, &COLLATERAL, None, None, &[]);
        ix_margin_execute_listed(&u, program, vec![0; 32], &[], &with_oracles(groups, &env.feeds()), tokens)
    };
    let whirlpool = jupiter::WHIRLPOOL;
    let ix = call(&env, &whirlpool);
    assert!(env.send(&user, &[ix]).is_err(), "not registered");
    env.admin_send(&[ix_admin_register_integration(&a, &a, &whirlpool, VALIDATOR)]).unwrap();
    let ix = call(&env, &whirlpool);
    assert_custom_error(env.send(&user, &[ix]), vanna_validator::ValidatorError::UnknownProgram.into());
    let ix = call(&env, &JUPITER);
    assert_custom_error(env.send(&user, &[ix]), vanna_validator::ValidatorError::CallNotAllowed.into());

    env.admin_send(&[ix_admin_set_integration_enabled(&a, &JUPITER, false)]).unwrap();
    assert_vanna_error(swap(&mut env, &user, Jupiter, SOL), VannaError::IntegrationDisabled);
    assert_eq!(env.balance(&margin, &SOL_MINT), 3 * SOL);
    swap(&mut env, &user, Titan, SOL).expect("the other venue still works");
}

#[test]
fn the_output_must_be_an_allowed_token_and_backs_nothing_unless_it_is_collateral() {
    let mut env = setup();
    let (free, _) = sol_holder(&mut env, 3 * SOL);
    let (borrower, margin) = sol_holder(&mut env, 10 * SOL);
    env.borrow(&borrower, &USDT_MINT, units(&USDT_MINT, 600)).unwrap();
    set_token_balance(&mut env.svm, &margin, &USDT_MINT, 0);
    env.update_asset(ConfigUpdate::AssetLimits { max_collateral_per_margin: UNCAPPED, collateral_enabled: false }, &USDC_MINT);
    let too_much = swap(&mut env, &borrower, Jupiter, 4 * SOL);
    assert_vanna_error(too_much, VannaError::HealthTooLow); // 741 / 600, and 494 of USDC that counts for nothing
    swap(&mut env, &borrower, Jupiter, SOL).expect("1,111 / 600 = 1.85");
    swap(&mut env, &free, Jupiter, SOL).expect("nothing is owed");

    let off = ix_admin_set_token_allowed(&env.admin.pubkey(), &USDC_MINT, false);
    env.admin_send(&[off]).unwrap();
    assert_vanna_error(swap(&mut env, &free, Jupiter, SOL), VannaError::AssetNotCollateral);
}

#[test]
fn a_swap_must_leave_the_health_floor() {
    let mut env = setup();
    // The feed values SOL at twice what the pool pays, so every SOL sold costs the margin half its value.
    env.set_price(&SOL_MINT, POOL_SOL_PRICE * 2);
    let (user, margin) = sol_holder(&mut env, 10 * SOL);
    env.borrow(&user, &USDC_MINT, 4_900 * USDC).expect("(2,470 + 4,900) / 4,900 = 1.504, 2.98x");

    let all = swap(&mut env, &user, Jupiter, 10 * SOL);
    assert_vanna_error(all, VannaError::HealthTooLow); // (1,235 + 4,900) / 4,900 = 1.252
    assert_eq!(env.balance(&margin, &SOL_MINT), 10 * SOL, "the refused swap rolled back");

    let meta = swap(&mut env, &user, Jupiter, SOL).expect("(2,223 + 123 + 4,900) / 4,900 = 1.479");
    let health = cpi_event::<MarginExecuted>(&meta).borrow_health_factor_wad;
    assert!(health > 1_478_000_000_000_000_000 && health < 1_480_000_000_000_000_000, "{health}");
    assert_vanna_error(swap(&mut env, &user, Titan, 2 * SOL), VannaError::HealthTooLow);
}

#[test]
fn under_the_borrow_line_a_swap_may_gain_and_never_lose() {
    for (fed_to_pool, allowed) in [(10_100, false), (9_900, true)] {
        let mut env = setup();
        let (user, _) = sol_holder(&mut env, 20 * SOL);
        env.borrow(&user, &USDC_MINT, 4_900 * USDC).expect("(2,470 + 4,900) / 4,900 = 1.504");
        // The margin's SOL is now worth 1,235 or so: (1,235 + 4,900) / 4,900 = 1.25, between the two lines.
        let vault = margin_vault_ata(&margin_pda(&user.pubkey()).0, &SOL_MINT);
        let mut account = env.svm.get_account(&vault).unwrap();
        account.data[64..72].copy_from_slice(&(10 * SOL).to_le_bytes());
        env.svm.set_account(vault, account).unwrap();
        // The pool pays a little less than the fed price for a SOL, or a little more.
        env.set_price(&SOL_MINT, POOL_SOL_PRICE * fed_to_pool / 10_000);
        match allowed {
            true => drop(swap(&mut env, &user, Jupiter, SOL).expect("worth more after it")),
            false => assert_vanna_error(swap(&mut env, &user, Jupiter, SOL), VannaError::HealthTooLow),
        }
    }
}

#[test]
fn a_paused_or_stale_price_blocks_a_swap_only_while_something_is_owed() {
    let mut env = setup();
    let (saver, _) = sol_holder(&mut env, 3 * SOL);
    let (borrower, _) = sol_holder(&mut env, 10 * SOL);
    env.borrow(&borrower, &USDC_MINT, 500 * USDC).unwrap();

    env.pause(&SOL_MINT, true);
    assert_vanna_error(swap(&mut env, &borrower, Jupiter, SOL), VannaError::PricePaused);
    swap(&mut env, &saver, Jupiter, SOL).expect("a margin with no debt depends on no price");
    env.pause(&SOL_MINT, false);
    env.let_go_stale(&USDC_MINT);
    assert_vanna_error(swap(&mut env, &borrower, Titan, SOL), VannaError::PriceStale);
    env.set_price(&USDC_MINT, USD_E9);
    swap(&mut env, &borrower, Titan, SOL).expect("fresh again");
}
