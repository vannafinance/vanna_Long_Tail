//! A margin's concentrated liquidity, through the real Raydium CLMM program on a mainnet pool: the owner opens an empty
//! position whose NFT the margin holds, and the margin puts liquidity in, collects fees, takes it out and closes it by
//! `margin_execute`. The margin lists a position from its first use until it is closed, and every health check needs it.
mod common;

use anchor_lang::prelude::*;
use common::clmm::*;
use common::feeds::*;
use common::longtail::*;
use common::*;
use solana_keypair::Keypair;
use solana_signer::Signer;
use vanna_credit_layer::errors::VannaError;
use vanna_credit_layer::events::MarginExecuted;
use vanna_validator::raydium::CLMM as RAYDIUM_CLMM;
use vanna_validator::ValidatorError;

const WAD: u128 = 1_000_000_000_000_000_000;

/// A margin with `usd` dollars of each token in a position 10% either way of the price, and the same again in its vaults.
fn provider(env: &mut LongTail, usd: u64) -> (Keypair, Pubkey, Range) {
    let (user, margin) = env.clmm_holder(2 * usd);
    let range = env.open_position(&user, &margin, -1_000, 1_000);
    let max = env.clmm_vaults(&margin).map(|amount| amount / 2);
    env.add_to_position(&user, &range, max).unwrap();
    (user, margin, range)
}

fn in_usd(env: &LongTail, amounts: [u64; 2]) -> u128 {
    let mints = env.pool().mints;
    (0..2).map(|i| clmm_usd(&mints[i], amounts[i])).sum()
}

fn listed(env: &LongTail, user: &Keypair) -> Vec<Pubkey> {
    fetch_margin(&env.svm, &user.pubkey()).positions().collect()
}

#[test]
fn liquidity_goes_into_a_position_and_comes_out_again() {
    let mut env = clmm_protocol();
    let (user, margin) = env.clmm_holder(200);
    let start = env.clmm_vaults(&margin);
    let range = env.open_position(&user, &margin, -1_000, 1_000);
    assert_eq!(env.clmm_vaults(&margin), start, "it opens empty");
    assert_eq!(token_balance(&env.svm, &nft_account(&margin, &range.nft_mint)), 1, "the margin holds the NFT");
    assert!(listed(&env, &user).is_empty(), "and lists it once it is used");

    let meta = env.add_to_position(&user, &range, start.map(|amount| amount / 2)).unwrap();
    let added: MarginExecuted = cpi_event(&meta);
    let after = env.clmm_vaults(&margin);
    assert_eq!((added.program_id, added.received.len(), added.spent.len()), (RAYDIUM_CLMM, 0, 2));
    assert_eq!([added.spent[0].amount, added.spent[1].amount], [start[0] - after[0], start[1] - after[1]]);
    assert_eq!(listed(&env, &user), [range.nft_mint]);
    let liquidity = liquidity_of(&env.svm, &range.nft_mint).unwrap();

    // More into the same position, then half of it all out, then the rest.
    env.add_to_position(&user, &range, after.map(|amount| amount / 2)).unwrap();
    let full = liquidity_of(&env.svm, &range.nft_mint).unwrap();
    assert!(full > liquidity);
    let meta = env.take_out(&user, &range, 5_000).unwrap();
    let removed: MarginExecuted = cpi_event(&meta);
    assert_eq!((removed.received.len(), removed.spent.len()), (2, 0));
    assert_eq!((liquidity_of(&env.svm, &range.nft_mint), listed(&env, &user)), (Some(full - full / 2), vec![range.nft_mint]));
    env.take_out(&user, &range, 10_000).unwrap();
    assert_eq!((liquidity_of(&env.svm, &range.nft_mint), listed(&env, &user)), (Some(0), vec![range.nft_mint]));
    let end = env.clmm_vaults(&margin);
    assert!((0..2).all(|i| end[i] <= start[i] && start[i] - end[i] <= 4), "only rounding is lost: {start:?} became {end:?}");

    // Its rent goes to the margin account, which returns it with its own when the owner closes it.
    let before = env.svm.get_account(&margin).unwrap().lamports;
    env.close_position(&user, &range).unwrap();
    assert_eq!((liquidity_of(&env.svm, &range.nft_mint), listed(&env, &user)), (None, vec![]));
    assert!(env.svm.get_account(&margin).unwrap().lamports > before);
    let wallet = env.svm.get_account(&user.pubkey()).unwrap().lamports;
    env.send(&user, &[ix_user_close_margin(&user.pubkey(), &margin)]).unwrap();
    assert!(env.svm.get_account(&user.pubkey()).unwrap().lamports > wallet);
}

#[test]
fn the_fees_a_position_earns_are_collected_into_the_margin() {
    let mut env = clmm_protocol();
    let (user, margin, range) = provider(&mut env, 5_000);
    for sell in [0, 1, 0, 1] {
        env.push_clmm(sell, 5_000);
    }
    let (before, liquidity) = (env.clmm_vaults(&margin), liquidity_of(&env.svm, &range.nft_mint));
    env.take_out(&user, &range, 0).unwrap();
    let after = env.clmm_vaults(&margin);
    assert!(after[0] > before[0] && after[1] > before[1], "{before:?} became {after:?}");
    assert_eq!((liquidity_of(&env.svm, &range.nft_mint), listed(&env, &user)), (liquidity, vec![range.nft_mint]));
}

#[test]
fn raydium_holds_every_call_to_its_limits() {
    let mut env = clmm_protocol();
    let (user, margin, range) = provider(&mut env, 100);
    let (pool, before) = (env.pool(), env.clmm_vaults(&margin));
    let half = before.map(|amount| amount / 2);
    let liquidity = pool.liquidity_for([range.lower, range.upper], half);
    for max in [[half[0] * 9 / 10, before[1]], [before[0], half[1] * 9 / 10]] {
        let call = pool.increase(&env.svm, &margin, &range, liquidity, max);
        assert!(env.execute_clmm(&user, call).is_err(), "more than {max:?}");
    }
    let all = liquidity_of(&env.svm, &range.nft_mint).unwrap();
    for min in [[u64::MAX, 0], [0, u64::MAX]] {
        let call = pool.decrease(&env.svm, &margin, &range, all, min);
        assert!(env.execute_clmm(&user, call).is_err(), "less than {min:?}");
    }
    assert!(env.close_position(&user, &range).is_err(), "it still holds liquidity");
    assert_eq!(env.clmm_vaults(&margin), before);
}

#[test]
fn a_position_backs_a_loan_at_its_weight() {
    let mut env = clmm_protocol();
    let (user, margin, range) = provider(&mut env, 100);
    let value = env.position_value(&range.nft_mint).borrow_value;
    let vaults = env.clmm_vaults(&margin);
    let mints = env.pool().mints;
    let weighted: u128 = (0..2).map(|i| clmm_usd(&mints[i], vaults[i]) * if mints[i] == GLDX_MINT { 8_500 } else { 10_000 } / 10_000).sum::<u128>()
        + value * 8_500 / 10_000;
    // (weighted + D) / D = 1.45.
    let most = (weighted * 100 / 45 * 10u128.pow(6) / u128::from(price_of_mint(&USDT_MINT))) as u64;
    assert_vanna_error(env.borrow(&user, &USDT_MINT, most * 101 / 100), VannaError::HealthTooLow);
    env.borrow(&user, &USDT_MINT, most * 99 / 100).unwrap();

    // Under the borrow line, liquidity still comes out, and it repays.
    env.set_price(&GLDX_MINT, clmm_price_e9(&GLDX_MINT) * 9 / 10);
    env.take_out(&user, &range, 2_000).unwrap();
    assert_vanna_error(env.withdraw(&user, &GLDX_MINT, 1_000), VannaError::HealthTooLow);
    env.repay(&user, &USDT_MINT, most / 2).unwrap();
}

#[test]
fn borrowed_money_goes_into_a_position_up_to_the_leverage_the_weight_allows() {
    let mut env = clmm_protocol();
    let (user, margin) = env.user();
    env.deposit(&user, &USDC_MINT, units(&USDC_MINT, 100)).unwrap();
    env.borrow(&user, &USDC_MINT, units(&USDC_MINT, 200)).unwrap();
    let range = env.open_position(&user, &margin, -1_000, 1_000);
    let convert = |env: &mut LongTail, usd: u64| {
        // As a swap of half into gold would leave the vaults.
        kamino::set_token_balance(&mut env.svm, &margin, &USDC_MINT, units(&USDC_MINT, 300) - clmm_for_usd(&USDC_MINT, usd));
        env.deposit(&user, &GLDX_MINT, clmm_for_usd(&GLDX_MINT, usd)).unwrap();
    };
    convert(&mut env, 150);
    // At 3x everything would count at 85%: 255 / 200 is under the line.
    let all = env.clmm_vaults(&margin);
    assert_vanna_error(env.add_to_position(&user, &range, all), VannaError::HealthTooLow);
    env.repay(&user, &USDC_MINT, units(&USDC_MINT, 75)).unwrap();
    // What is left is $100 of its own and $125 of debt, or 2.25x.
    let left = env.clmm_vaults(&margin).map(|amount| amount * 19 / 20);
    env.add_to_position(&user, &range, left).unwrap();
    assert_eq!(listed(&env, &user), [range.nft_mint]);
}

#[test]
fn no_call_can_leave_a_position_out() {
    let mut env = clmm_protocol();
    let (user, margin, range) = provider(&mut env, 100);
    env.borrow(&user, &USDT_MINT, units(&USDT_MINT, 20)).unwrap();
    let u = user.pubkey();
    let nft = nft_account(&margin, &range.nft_mint);
    let without = |groups: Vec<AccountMeta>| groups[..groups.len() - 1].to_vec();
    let oracles = env.oracles();
    let borrow = ix_user_borrow(&u, &margin, &USDT_MINT, 1, u128::MAX, &with_oracles(without(env.health(&u, Some(&USDT_MINT), Some(&USDT_MINT))), &oracles));
    let program = token_program_of(&env.svm, &GLDX_MINT);
    let withdraw = ix_user_withdraw_collateral_with(&u, &margin, &GLDX_MINT, &program, 1, 0, &with_oracles(without(env.health(&u, Some(&GLDX_MINT), None)), &oracles));
    for (what, ix) in [("borrow", borrow), ("withdraw", withdraw)] {
        assert!(env.send(&user, &[compute_budget(), ix]).is_err(), "{what} without the position");
    }
    // Another account in its place.
    let mut groups = env.health(&u, Some(&USDT_MINT), Some(&USDT_MINT));
    let last = groups.last_mut().unwrap();
    assert_eq!(last.pubkey, nft);
    last.pubkey = GLDX_USDC;
    let ix = ix_user_borrow(&u, &margin, &USDT_MINT, 1, u128::MAX, &with_oracles(groups, &oracles));
    assert_vanna_error(env.send(&user, &[compute_budget(), ix]), VannaError::InvalidVault);
    env.borrow(&user, &USDT_MINT, units(&USDT_MINT, 1)).unwrap();
}

#[test]
fn a_margin_changes_only_positions_it_holds() {
    let mut env = clmm_protocol();
    let (user, margin, _) = provider(&mut env, 100);
    // A stranger's position, whose NFT the stranger's wallet holds.
    let stranger = funded_keypair(&mut env.svm);
    let foreign = env.open_position(&stranger, &stranger.pubkey(), -500, 500);
    let max = env.clmm_vaults(&margin).map(|amount| amount / 4);
    assert!(env.add_to_position(&user, &foreign, max).is_err(), "the margin has no account for its NFT");
    let pool = env.pool();
    let liquidity = pool.liquidity_for([foreign.lower, foreign.upper], max);
    let mut call = pool.increase(&env.svm, &margin, &foreign, liquidity, max);
    call.accounts[1].pubkey = nft_account(&stranger.pubkey(), &foreign.nft_mint);
    assert_vanna_error(env.execute_clmm(&user, call), VannaError::InvalidVault);
}

/// An NFT anyone sends to a margin counts for nothing and takes none of its slots.
#[test]
fn a_position_someone_sends_counts_for_nothing() {
    let mut env = clmm_protocol();
    let (user, margin) = env.user();
    env.deposit(&user, &USDC_MINT, units(&USDC_MINT, 10)).unwrap();
    let (_, givers_margin, gift) = provider(&mut env, 100);
    // As a transfer would leave the two accounts.
    let [from, to] = [givers_margin, margin].map(|owner| nft_account(&owner, &gift.nft_mint));
    let mut account = env.svm.get_account(&from).unwrap();
    account.data[32..64].copy_from_slice(margin.as_ref());
    env.svm.set_account(to, account).unwrap();
    assert!(listed(&env, &user).is_empty());
    // $10 at 1.45 borrows $22, with or without it.
    assert!(env.borrow(&user, &USDT_MINT, units(&USDT_MINT, 30)).is_err());
    // Once its owner uses it, the position counts.
    let (u, pool) = (user.pubkey(), env.pool());
    let vaults = pool.mints.map(|mint| ix_create_vault(&u, &margin, &mint, &token_program_of(&env.svm, &mint)));
    env.send(&user, &vaults).unwrap();
    env.take_out(&user, &gift, 1_000).unwrap();
    assert_eq!(listed(&env, &user), [gift.nft_mint]);
    env.borrow(&user, &USDT_MINT, units(&USDT_MINT, 30)).unwrap();
}

#[test]
fn a_margin_holds_three_positions_within_its_token_limit() {
    let mut env = clmm_protocol();
    let (user, margin) = env.clmm_holder(200);
    let part = env.clmm_vaults(&margin).map(|amount| amount / 10);
    let ranges: Vec<Range> = (1..=4).map(|i| env.open_position(&user, &margin, -500 * i, 500 * i)).collect();
    env.admin_send(&[ix_admin_set_token_limit(&env.admin.pubkey(), 4)]).unwrap();
    for range in &ranges[..2] {
        env.add_to_position(&user, range, part).unwrap();
    }
    assert_vanna_error(env.add_to_position(&user, &ranges[2], part), VannaError::TooManyTokensHeld);
    assert_vanna_error(env.deposit(&user, &JUP_MINT, 1), VannaError::TooManyTokensHeld);
    env.admin_send(&[ix_admin_set_token_limit(&env.admin.pubkey(), 8)]).unwrap();
    env.add_to_position(&user, &ranges[2], part).unwrap();
    assert_vanna_error(env.add_to_position(&user, &ranges[3], part), VannaError::TooManyPositions);
    // One that is closed makes room for another.
    env.take_out(&user, &ranges[0], 10_000).unwrap();
    assert_vanna_error(env.add_to_position(&user, &ranges[3], part), VannaError::TooManyPositions);
    env.close_position(&user, &ranges[0]).unwrap();
    env.add_to_position(&user, &ranges[3], part).unwrap();
    assert_eq!(listed(&env, &user), [ranges[3].nft_mint, ranges[1].nft_mint, ranges[2].nft_mint]);
}

#[test]
fn raydium_switched_off_takes_no_more_liquidity_and_still_gives_it_back() {
    let mut env = clmm_protocol();
    let (user, margin, range) = provider(&mut env, 100);
    let a = env.admin.pubkey();
    env.admin_send(&[ix_admin_set_integration_enabled(&a, &RAYDIUM_CLMM, false)]).unwrap();
    let max = env.clmm_vaults(&margin).map(|amount| amount / 4);
    assert_vanna_error(env.add_to_position(&user, &range, max), VannaError::IntegrationDisabled);
    env.take_out(&user, &range, 10_000).unwrap();
    env.close_position(&user, &range).unwrap();
}

/// Both of a pool's tokens must be on the allow-list: a margin cannot put anything into a pool of some other token, or
/// take such a token out of one.
#[test]
fn a_position_takes_and_gives_only_allowed_tokens() {
    let mut env = clmm_protocol();
    let (user, margin, range) = provider(&mut env, 100);
    let max = env.clmm_vaults(&margin).map(|amount| amount / 4);
    env.admin_send(&[ix_admin_set_token_allowed(&env.admin.pubkey(), &GLDX_MINT, false)]).unwrap();
    env.mints.retain(|mint| *mint != GLDX_MINT);
    assert_vanna_error(env.add_to_position(&user, &range, max), VannaError::AssetNotCollateral);
    assert_vanna_error(env.take_out(&user, &range, 5_000), VannaError::AssetNotCollateral);
    env.mints.push(GLDX_MINT);
    env.admin_send(&[ix_admin_set_token_allowed(&env.admin.pubkey(), &GLDX_MINT, true)]).unwrap();
    env.add_to_position(&user, &range, max).unwrap();
}

/// A position that could not go to a liquidator counts for nothing.
#[test]
fn a_frozen_position_backs_no_loan() {
    let mut env = clmm_protocol();
    let (user, margin, range) = provider(&mut env, 100);
    for mint in env.pool().mints {
        kamino::set_token_balance(&mut env.svm, &margin, &mint, 0);
    }
    let (key, state) = (nft_account(&margin, &range.nft_mint), 108);
    let mut account = env.svm.get_account(&key).unwrap();
    account.data[state] = 2;
    env.svm.set_account(key, account.clone()).unwrap();
    assert!(env.borrow(&user, &USDT_MINT, units(&USDT_MINT, 10)).is_err());
    account.data[state] = 1;
    env.svm.set_account(key, account).unwrap();
    env.borrow(&user, &USDT_MINT, units(&USDT_MINT, 10)).unwrap();
}

#[test]
fn a_margin_with_a_position_stays_open() {
    let mut env = clmm_protocol();
    let (user, margin, range) = provider(&mut env, 100);
    let close = ix_user_close_margin(&user.pubkey(), &margin);
    assert_vanna_error(env.send(&user, &[close.clone()]), VannaError::PositionsOpen);
    env.take_out(&user, &range, 10_000).unwrap();
    env.close_position(&user, &range).unwrap();
    env.send(&user, &[close]).unwrap();
}

#[test]
fn a_stale_or_paused_price_stops_a_position_that_backs_a_debt() {
    let mut env = clmm_protocol();
    let (user, margin, range) = provider(&mut env, 100);
    env.borrow(&user, &USDT_MINT, units(&USDT_MINT, 20)).unwrap();
    let max = env.clmm_vaults(&margin).map(|amount| amount / 4);
    env.pause(&GLDX_MINT, true);
    assert_vanna_error(env.add_to_position(&user, &range, max), VannaError::PricePaused);
    env.pause(&GLDX_MINT, false);
    env.let_go_stale(&GLDX_MINT);
    assert_vanna_error(env.add_to_position(&user, &range, max), VannaError::PriceStale);
    env.repay(&user, &USDT_MINT, units(&USDT_MINT, 5)).unwrap();
    env.set_price(&GLDX_MINT, clmm_price_e9(&GLDX_MINT));
    env.add_to_position(&user, &range, max).unwrap();
}

#[test]
fn a_margin_never_opens_a_position_itself() {
    let mut env = clmm_protocol();
    let (user, margin, _) = provider(&mut env, 100);
    let pool = env.pool();
    let range = Range { nft_mint: Pubkey::new_unique(), lower: -1_000, upper: 1_000 };
    let open = pool.ix_open(&env.svm, &margin, &margin, &range);
    let accounts = open.accounts.into_iter().map(|meta| AccountMeta { is_signer: false, ..meta }).collect();
    let ix = env.ix_execute_clmm(&user.pubkey(), common::lp::Call { data: open.data, accounts });
    assert_custom_error(env.send(&user, &[compute_budget(), ix]), ValidatorError::CallNotAllowed.into());
}

#[test]
fn a_swap_through_the_pool_works_next_to_a_position() {
    let mut env = clmm_protocol();
    let (user, margin, range) = provider(&mut env, 100);
    env.borrow(&user, &USDT_MINT, units(&USDT_MINT, 20)).unwrap();
    let (pool, before) = (env.pool(), env.clmm_vaults(&margin));
    let call = pool.swap(&env.svm, &margin, 0, before[0] / 10, 1);
    let ix = env.ix_execute_clmm(&user.pubkey(), call);
    let meta = env.send(&user, &[compute_budget(), ix]).unwrap();
    let after = env.clmm_vaults(&margin);
    assert!(after[0] < before[0] && after[1] > before[1]);
    assert!(cpi_event::<MarginExecuted>(&meta).borrow_health_factor_wad > WAD);
    assert!(in_usd(&env, after) > 0);
    assert_eq!(listed(&env, &user), [range.nft_mint]);
}
