//! What a concentrated-liquidity position is worth: the tick math against Raydium's own numbers, the value against the
//! position's two token amounts, and a pool whose price someone else pushes.
mod common;

use common::clmm::*;
use common::feeds::*;
use common::*;
use solana_signer::Signer;
use vanna_oracle::price::Price;
use vanna_oracle::raydium::{sqrt_price_at, unit_value, MAX_TICK};

/// Raydium's `MIN_SQRT_PRICE_X64` and `MAX_SQRT_PRICE_X64`.
const SQRT_PRICE_ENDS: [u128; 2] = [4_295_048_016, 79_226_673_521_066_979_257_578_248_091];

#[test]
fn a_tick_has_the_square_root_price_raydium_gives_it() {
    assert_eq!([-MAX_TICK, MAX_TICK].map(|tick| sqrt_price_at(tick).unwrap()), SQRT_PRICE_ENDS);
    assert_eq!(sqrt_price_at(0).unwrap(), 1 << 64);
    for tick in (-443_636..=443_636).step_by(977) {
        let (ours, exact) = (sqrt_price_at(tick).unwrap() as f64 / 2f64.powi(64), 1.0001f64.powf(f64::from(tick) / 2.0));
        assert!((ours / exact - 1.0).abs() < 1e-8, "tick {tick}: {ours}, not {exact}");
    }
    for tick in [MAX_TICK + 1, -MAX_TICK - 1, i32::MAX, i32::MIN] {
        assert!(sqrt_price_at(tick).is_err(), "tick {tick}");
    }
    // The pool's price lies between its current tick and the next.
    let pool = clmm_protocol().pool();
    assert!(sqrt_price_at(pool.tick).unwrap() <= pool.sqrt_price_x64 && pool.sqrt_price_x64 < sqrt_price_at(pool.tick + 1).unwrap());
}

/// The value of one unit of liquidity, worked out in floating point from the two token amounts.
fn expected([lower, upper]: [i32; 2], [p0, p1]: [f64; 2], decimals: [u8; 2]) -> f64 {
    let sqrt = |tick: i32| 1.0001f64.powf(f64::from(tick) / 2.0);
    let raw = [p0 / 10f64.powi(decimals[0].into()), p1 / 10f64.powi(decimals[1].into())];
    let (low, high) = (sqrt(lower), sqrt(upper));
    let now = (raw[0] / raw[1]).sqrt().clamp(low, high);
    (1.0 / now - 1.0 / high) * raw[0] + (now - low) * raw[1]
}

#[test]
fn a_unit_of_liquidity_is_worth_its_two_tokens_at_the_prices_given() {
    let price = |e9: u64| Price::new(u128::from(e9), -9).unwrap();
    let tokens: [([u64; 2], [u8; 2]); 5] = [
        // Gold and dollars, a stock and SOL, two dollars, a memecoin and SOL, and a pair the other way round.
        ([340_367_760_006, 999_643_367], [8, 6]),
        ([42_630_000_000, 55_667_395_108], [8, 9]),
        ([1_000_000_000, 998_000_000], [6, 6]),
        ([412_345, 200_000_000_000], [6, 9]),
        ([999_643_367, 340_367_760_006], [6, 8]),
    ];
    for (prices, decimals) in tokens {
        let floats = prices.map(|e9| e9 as f64 / 1e9);
        let rate = floats[0] / 10f64.powi(decimals[0].into()) / (floats[1] / 10f64.powi(decimals[1].into()));
        let now = (rate.ln() / 1.0001f64.ln()) as i32;
        // Narrow, wide, one-sided above and below the price, and the whole range.
        for [below, above] in [[-10, 10], [-1_000, 1_000], [-50_000, 3_000], [500, 2_000], [-2_000, -500]] {
            let range = [now + below, now + above];
            let sqrt = range.map(|tick| sqrt_price_at(tick).unwrap());
            let value = unit_value(sqrt, prices.map(price), decimals).unwrap();
            let (ours, exact) = (value.value as f64 * 10f64.powi(value.exponent), expected(range, floats, decimals));
            assert!((ours / exact - 1.0).abs() < 1e-6, "{prices:?} over {range:?}: {ours}, not {exact}");
        }
        let full = [-MAX_TICK, MAX_TICK];
        let value = unit_value(full.map(|tick| sqrt_price_at(tick).unwrap()), prices.map(price), decimals).unwrap();
        assert!((value.value as f64 * 10f64.powi(value.exponent) / expected(full, floats, decimals) - 1.0).abs() < 1e-6);
    }
    let range = [sqrt_price_at(10).unwrap(), sqrt_price_at(20).unwrap()];
    for backwards in [[range[1], range[0]], [range[0], range[0]]] {
        assert!(unit_value(backwards, [price(1), price(1)], [6, 6]).is_err());
    }
}

#[test]
fn a_position_is_worth_what_went_into_it_and_follows_the_tokens_prices() {
    let mut env = clmm_protocol();
    let (user, margin) = env.clmm_holder(200);
    for [below, above] in [[-300, 300], [-3_000, 3_000], [400, 1_000], [-1_000, -400]] {
        let range = env.open_position(&user, &margin, below, above);
        let before = env.clmm_vaults(&margin);
        let max = before.map(|amount| amount / 4);
        env.add_to_position(&user, &range, max).unwrap_or_else(|failure| panic!("{below} to {above}: {failure:?}"));
        let after = env.clmm_vaults(&margin);
        let mints = env.pool().mints;
        let put_in: u128 = (0..2).map(|i| clmm_usd(&mints[i], before[i] - after[i])).sum();
        let worth = env.position_value(&range.nft_mint);
        // The pool and the feeds differ by a fraction of a percent, and the least the position can be worth is counted.
        assert!(worth.value <= put_in * 1_002 / 1_000 && worth.value > put_in * 98 / 100, "{below} to {above}: {} for {put_in}", worth.value);
        assert!(worth.borrow_value <= worth.value);

        // Gold down by a fifth: a position holds more of what fell, so it loses less than gold and more than nothing.
        env.set_price(&GLDX_MINT, clmm_price_e9(&GLDX_MINT) * 4 / 5);
        let fallen = env.position_value(&range.nft_mint).value;
        assert!(fallen >= worth.value * 79 / 100 && fallen <= worth.value, "{below} to {above}: {} became {fallen}", worth.value);
        env.set_price(&GLDX_MINT, clmm_price_e9(&GLDX_MINT));
        env.take_out(&user, &range, 10_000).unwrap();
        env.close_position(&user, &range).unwrap();
    }
}

#[test]
fn someone_elses_swap_changes_what_a_position_holds_and_not_what_it_counts_for() {
    for sell in [0, 1] {
        let mut env = clmm_protocol();
        let (user, margin) = env.clmm_holder(200);
        let range = env.open_position(&user, &margin, -2_000, 2_000);
        let max = env.clmm_vaults(&margin);
        env.add_to_position(&user, &range, max).unwrap();
        let (value, tick) = (env.position_value(&range.nft_mint).value, env.pool().tick);
        env.push_clmm(sell, 20_000);
        let moved = (env.pool().tick - tick).abs();
        assert!(moved > 10, "the pool moved by {moved} ticks");
        assert_eq!(env.position_value(&range.nft_mint).value, value);
    }
}

#[test]
fn a_position_is_priced_only_with_its_own_accounts() {
    let mut env = clmm_protocol();
    let (user, margin) = env.clmm_holder(100);
    let range = env.open_position(&user, &margin, -300, 300);
    let max = env.clmm_vaults(&margin);
    env.add_to_position(&user, &range, max).unwrap();
    let position = personal_position_pda(&range.nft_mint);
    for missing in [position, GLDX_USDC, price_feed_pda(&GLDX_MINT)] {
        let kept = env.extra_oracles.clone();
        env.extra_oracles.retain(|key| *key != missing);
        let pool = env.pool();
        let call = pool.decrease(&env.svm, &margin, &range, 1_000, [0, 0]);
        let ix = env.ix_execute_clmm(&user.pubkey(), call);
        assert!(env.send(&user, &[compute_budget(), ix]).is_err(), "without {missing}");
        env.extra_oracles = kept;
    }
    env.take_out(&user, &range, 5_000).unwrap();
}
