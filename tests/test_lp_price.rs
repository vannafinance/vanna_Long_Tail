//! What the oracle says an LP token is worth, against the real Raydium programs on mainnet pools: what it pays out, what a
//! large swap does to it, burned LP, and prices that are stale or paused.
mod common;

use anchor_lang::prelude::*;
use common::feeds::*;
use common::longtail::*;
use common::lp::*;
use common::*;
use solana_keypair::Keypair;
use solana_signer::Signer;
use vanna_credit_layer::interface::{PriceChecks, PriceQuery};
use vanna_oracle::OracleError;

/// `a` is within `bps` of `b`.
fn assert_close(a: u128, b: u128, bps: u128, what: &str) {
    assert!(a.abs_diff(b) * 10_000 <= b * bps, "{what}: {a} and {b} differ by more than {bps} bps");
}

/// A wallet that put about `usd` dollars into the pool, and the LP tokens it got.
fn provider(env: &mut LongTail, pool: &Pool, usd: u64) -> (Keypair, u64) {
    let amounts = pool.mints.map(|mint| for_usd(&mint, usd / 2));
    let wallet = env.wallet_with(pool, amounts);
    let w = wallet.pubkey();
    let ix = pool.add(&env.svm, &w, amounts).signed_by(&pool.program, &w);
    send(&mut env.svm, &wallet, &[compute_budget(), ix], &[]).unwrap_or_else(|failure| panic!("deposit: {failure:?}"));
    let lp = token_balance(&env.svm, &ata_for(&w, &pool.lp_mint, &anchor_spl::token::ID));
    assert!(lp > 0);
    (wallet, lp)
}

/// What the wallet gets for all its LP tokens.
fn withdraw_all(env: &mut LongTail, pool: &Pool, wallet: &Keypair, lp: u64) -> [u64; 2] {
    let w = wallet.pubkey();
    let vaults = pool.mints.map(|mint| ata_for(&w, &mint, &anchor_spl::token::ID));
    let before = vaults.map(|vault| token_balance(&env.svm, &vault));
    let ix = pool.remove(&w, lp, [1, 1]).signed_by(&pool.program, &w);
    send(&mut env.svm, wallet, &[compute_budget(), ix], &[]).unwrap_or_else(|failure| panic!("withdraw: {failure:?}"));
    let after = vaults.map(|vault| token_balance(&env.svm, &vault));
    [after[0] - before[0], after[1] - before[1]]
}

fn worth_of(pool: &Pool, amounts: [u64; 2]) -> u128 {
    usd(&pool.mints[0], amounts[0]) + usd(&pool.mints[1], amounts[1])
}

/// What the LP would be worth at the fed prices if the reserves were simply multiplied out.
fn by_raw_reserves(env: &LongTail, pool: &Pool, lp: u64) -> u128 {
    worth_of(pool, pool.reserves(&env.svm)) * u128::from(lp) / u128::from(pool.lp_supply(&env.svm))
}

#[test]
fn an_lp_token_is_worth_what_the_pool_pays_out_for_it() {
    for key in LP_POOLS {
        let mut env = lp_protocol(&[key]);
        let pool = Pool::read(&env.svm, &key);
        let (wallet, lp) = provider(&mut env, &pool, 2_000);
        let value = env.lp_value(&key, lp);
        assert_eq!(value.checks, PriceChecks::ALL.0);
        assert_eq!(value.value, value.borrow_value, "LP counts at the feeds' price, not at their EMA");
        let paid = worth_of(&pool, withdraw_all(&mut env, &pool, &wallet, lp));
        assert_close(value.value, paid, 50, &key.to_string());
        // The formula is the least the pool can be worth at these prices, so it is never above what comes out.
        assert!(value.value <= paid + 10, "{key}: {} over {paid}", value.value);
    }
}

#[test]
fn a_large_swap_hardly_moves_the_lp_price_while_the_raw_reserves_jump() {
    for key in LP_POOLS {
        for sell in [0, 1] {
            let mut env = lp_protocol(&[key]);
            let pool = Pool::read(&env.svm, &key);
            let (wallet, lp) = provider(&mut env, &pool, 2_000);
            let (fair, raw) = (env.lp_value(&key, lp).value, by_raw_reserves(&env, &pool, lp));

            // As much as half of one side of the pool again.
            let side = (usd(&pool.mints[sell], pool.reserves(&env.svm)[sell]) / u128::from(USD_E9)) as u64;
            env.push_pool(&key, sell, side / 2).unwrap_or_else(|failure| panic!("swap {key}: {failure:?}"));

            let (fair_after, raw_after) = (env.lp_value(&key, lp).value, by_raw_reserves(&env, &pool, lp));
            assert_close(fair_after, fair, 50, &format!("{key}, selling token {sell}"));
            assert!(fair_after >= fair, "a swap only adds its fee");
            assert!(raw_after > raw + raw * 5 / 100, "{key}: the raw value went from {raw} to {raw_after}");
            // Whatever the pool was pushed to, taking the liquidity out pays at least the fair value.
            assert!(worth_of(&pool, withdraw_all(&mut env, &pool, &wallet, lp)) + 10 >= fair_after);
        }
    }
}

#[test]
fn burned_lp_does_not_raise_the_price_of_the_lp_left() {
    // 99.7% of WIF/SOL's LP tokens are burned: the mint's supply says each one left owns far more than it does.
    let mut env = lp_protocol(&[WIF_SOL, SOL_USDC]);
    let pool = Pool::read(&env.svm, &WIF_SOL);
    let minted = |env: &LongTail, mint: &Pubkey| {
        let data = env.svm.get_account(mint).unwrap().data;
        u64::from_le_bytes(data[36..44].try_into().unwrap())
    };
    assert!(pool.lp_supply(&env.svm) / minted(&env, &pool.lp_mint) > 100);
    let (wallet, lp) = provider(&mut env, &pool, 2_000);
    let value = env.lp_value(&WIF_SOL, lp).value;
    assert_close(value, 2_000 * u128::from(USD_E9), 200, "what was put in");
    assert_close(value, worth_of(&pool, withdraw_all(&mut env, &pool, &wallet, lp)), 50, "what comes out");

    // Burning most of another pool's LP changes nothing either.
    let pool = Pool::read(&env.svm, &SOL_USDC);
    let before = env.lp_value(&SOL_USDC, 1_000_000_000).value;
    let mut mint = env.svm.get_account(&pool.lp_mint).unwrap();
    let left = minted(&env, &pool.lp_mint) / 1_000;
    mint.data[36..44].copy_from_slice(&left.to_le_bytes());
    env.svm.set_account(pool.lp_mint, mint).unwrap();
    assert_eq!(env.lp_value(&SOL_USDC, 1_000_000_000).value, before);
}

#[test]
fn tokens_sent_to_a_pools_vault_count_only_as_the_pool_counts_them() {
    // A gift raises what every LP token redeems for, and the price with it, by the square root only.
    let mut env = lp_protocol(&[SOL_USDC]);
    let pool = Pool::read(&env.svm, &SOL_USDC);
    let (wallet, lp) = provider(&mut env, &pool, 2_000);
    let before = env.lp_value(&SOL_USDC, lp).value;
    let [vault, _] = pool.vaults;
    let mut account = env.svm.get_account(&vault).unwrap();
    let doubled = token_balance(&env.svm, &vault) * 2;
    account.data[64..72].copy_from_slice(&doubled.to_le_bytes());
    account.lamports *= 2;
    env.svm.set_account(vault, account).unwrap();
    let after = env.lp_value(&SOL_USDC, lp).value;
    assert_close(after, before * 14_142 / 10_000, 10, "doubling one side");
    assert!(worth_of(&pool, withdraw_all(&mut env, &pool, &wallet, lp)) > after, "and it pays out more than that");
}

#[test]
fn an_lp_token_is_as_fresh_and_as_live_as_the_worse_of_its_two_prices() {
    for stale in [SOL_MINT, WIF_MINT] {
        let mut env = lp_protocol(&[WIF_SOL]);
        env.let_go_stale(&stale);
        let checks = PriceChecks(env.lp_value(&WIF_SOL, 1_000_000).checks);
        assert_eq!(checks.missing(PriceChecks::ALL), PriceChecks::FRESH, "{stale} is stale");
    }
    for paused in [SOL_MINT, WIF_MINT] {
        let mut env = lp_protocol(&[WIF_SOL]);
        env.pause(&paused, true);
        let checks = PriceChecks(env.lp_value(&WIF_SOL, 1_000_000).checks);
        assert_eq!(checks.missing(PriceChecks::ALL), PriceChecks::LIVE, "{paused} is paused");
        env.pause(&paused, false);
        assert_eq!(env.lp_value(&WIF_SOL, 1_000_000).checks, PriceChecks::ALL.0);
    }
    let mut env = lp_protocol(&[WIF_SOL]);
    env.let_go_stale(&BOME_MINT);
    assert_eq!(env.lp_value(&WIF_SOL, 1_000_000).checks, PriceChecks::ALL.0, "another token's feed does not matter");
}

/// While the two sources of a token's price disagree, its LP token backs a loan at the lower and is liquidated at the
/// higher, like the token itself.
#[test]
fn a_disputed_price_gives_an_lp_token_two_values() {
    let mut env = lp_protocol(&[WIF_SOL]);
    env.check_against_pyth(&WIF_MINT);
    let wif = lp_price_e9(&WIF_MINT);
    env.post_against(&WIF_MINT, wif, wif);
    let agreed = env.lp_value(&WIF_SOL, 1_000_000_000);
    assert_eq!((agreed.value, agreed.checks), (agreed.borrow_value, PriceChecks::ALL.0));
    for (posted, pyth) in [(wif / 4, wif), (wif, wif / 4)] {
        env.post_against(&WIF_MINT, posted, pyth);
        let disputed = env.lp_value(&WIF_SOL, 1_000_000_000);
        assert_eq!(disputed.value, agreed.value, "a liquidation goes by the higher price");
        assert_close(disputed.borrow_value, agreed.value / 2, 1, "and a loan by the lower");
        assert_eq!(PriceChecks(disputed.checks).missing(PriceChecks::ALL), PriceChecks::LIVE);
    }
}

#[test]
fn the_lp_price_follows_the_square_root_of_each_tokens_price() {
    let mut env = lp_protocol(&[WIF_SOL]);
    let before = env.lp_value(&WIF_SOL, 1_000_000_000).value;
    env.set_price(&WIF_MINT, lp_price_e9(&WIF_MINT) / 4);
    assert_close(env.lp_value(&WIF_SOL, 1_000_000_000).value, before / 2, 1, "WIF at a quarter");
    env.set_price(&SOL_MINT, lp_price_e9(&SOL_MINT) * 4);
    assert_close(env.lp_value(&WIF_SOL, 1_000_000_000).value, before, 1, "and SOL at four times");
}

#[test]
fn an_lp_source_takes_only_the_pool_of_its_own_token() {
    let mut env = lp_protocol(&[SOL_USDC]);
    let a = env.admin.pubkey();
    let (wif, bome) = (Pool::read(&env.svm, &WIF_SOL), Pool::read(&env.svm, &BOME_SOL));
    let config = |pool: &Pool| OracleConfig { receipt_account: pool.key, receipt_program: pool.program, ..OracleConfig::default() };
    let accounts = |env: &LongTail, pool: &Pool| [env.feeds(), pool.vaults.to_vec(), vec![pool.key]].concat();
    let mut set = |mint: &Pubkey, config: OracleConfig, accounts: &[Pubkey]| {
        let ix = ix_set_price_source_as(&a, mint, SourceKind::Lp, config, accounts);
        env.admin_send(&[ix])
    };
    let all = |pool: &Pool| accounts(&lp_protocol(&[]), pool);
    let invalid_pool = u32::from(OracleError::InvalidPool);
    assert_custom_error(set(&wif.lp_mint, config(&bome), &all(&bome)), invalid_pool);
    assert_custom_error(set(&WIF_MINT, config(&wif), &all(&wif)), invalid_pool);
    let other_program = OracleConfig { receipt_program: vanna_validator::raydium::CPMM, ..config(&wif) };
    assert_custom_error(set(&wif.lp_mint, other_program, &all(&wif)), invalid_pool);
    let with_more = OracleConfig { max_age_secs: 60, ..config(&wif) };
    assert_custom_error(set(&wif.lp_mint, with_more, &all(&wif)), u32::from(OracleError::InvalidOracleConfig));
    let missing = [all(&wif), vec![]].concat().into_iter().filter(|key| *key != wif.vaults[1]).collect::<Vec<_>>();
    assert_custom_error(set(&wif.lp_mint, config(&wif), &missing), u32::from(OracleError::InvalidPriceSource));
    set(&wif.lp_mint, config(&wif), &all(&wif)).expect("its own pool, with everything it reads");
}

#[test]
fn an_lp_token_is_never_priced_as_a_debt() {
    let mut env = lp_protocol(&[SOL_USDC]);
    let mint = Pool::read(&env.svm, &SOL_USDC).lp_mint;
    let payer = funded_keypair(&mut env.svm);
    let data = anchor_lang::InstructionData::data(&vanna_oracle::instruction::GetPrice {
        queries: vec![PriceQuery::token(mint, 1_000, true)],
    });
    let mut accounts = oracle_metas(&[price_book()]);
    accounts.extend(oracle_metas(&env.oracles()));
    let ix = anchor_lang::solana_program::instruction::Instruction { program_id: ORACLE, accounts, data };
    let refused = send(&mut env.svm, &payer, &[ix], &[]);
    assert_custom_error(refused, u32::from(OracleError::UnsupportedPriceSource));
}
