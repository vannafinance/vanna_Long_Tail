//! The CoinGecko price feeds: what the keeper may post, what pauses a feed, and the pool math, against mainnet pools.
mod common;

use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::Instruction;
use common::feeds::*;
use common::*;
use litesvm::LiteSVM;
use solana_keypair::Keypair;
use solana_signer::Signer;
use vanna_oracle::{FeedConfig, OracleError, PauseReason, PoolKind};

const SOL_FEED: [u8; 32] = [7; 32];

struct Env {
    svm: LiteSVM,
    admin: Keypair,
    keeper: Keypair,
}

/// A mainnet pool in the fixtures: the token it prices, and the pool with its vaults.
struct Pool {
    mint: Pubkey,
    quote: Pubkey,
    kind: PoolKind,
    accounts: Vec<Pubkey>,
}

fn pool(mint: Pubkey, quote: Pubkey, kind: PoolKind, accounts: &[&str]) -> Pool {
    Pool { mint, quote, kind, accounts: accounts.iter().map(|key| key.parse().unwrap()).collect() }
}

fn bome_amm_v4(env: &Env) -> Pool {
    with_vaults(env, pool(BOME_MINT, SOL_MINT, PoolKind::RaydiumAmmV4, &["DSUvc5qf5LJHHV5e2tD184ixotSnCnwj7i4jJa4Xsrmt"]), [336, 368])
}

/// Quoted in USDC, unlike the other long-tail tokens' pools.
fn ray_amm_v4(env: &Env) -> Pool {
    with_vaults(env, pool(RAY_MINT, USDC_MINT, PoolKind::RaydiumAmmV4, &["6UmmUiYoBjSrhakAobJw8BvkmJtDVxaeBtbt7rxWo1mg"]), [336, 368])
}

fn sol_cpmm(env: &Env) -> Pool {
    with_vaults(env, pool(SOL_MINT, USDC_MINT, PoolKind::RaydiumCpmm, &["47hq28mcL7q5GhBg7epyGF2dnuJd4MKFt8QhT7CzYUp4"]), [72, 104])
}

fn with_vaults(env: &Env, mut pool: Pool, offsets: [usize; 2]) -> Pool {
    let data = env.svm.get_account(&pool.accounts[0]).unwrap().data;
    pool.accounts.extend(offsets.map(|at| Pubkey::new_from_array(data[at..at + 32].try_into().unwrap())));
    pool
}

fn jup_clmm() -> Pool {
    pool(JUP_MINT, SOL_MINT, PoolKind::RaydiumClmm, &["EZVkeboWeXygtq8LMyENHyXdF5wpYrtExRNH9UwB1qYw"])
}

fn setup() -> Env {
    let mut svm = setup_svm();
    load_pool_fixtures(&mut svm);
    let admin = funded_keypair(&mut svm);
    let keeper = funded_keypair(&mut svm);
    let a = admin.pubkey();
    set_upgrade_authority(&mut svm, &a);
    send(&mut svm, &admin, &[ix_initialize_protocol(&a, &a, &a, 8)], &[]).expect("initialize");
    Env { svm, admin, keeper }
}

impl Env {
    fn now(&self) -> i64 {
        self.svm.get_sysvar::<Clock>().unix_timestamp
    }

    fn config(&self) -> FeedConfig {
        feed_config(&self.keeper.pubkey())
    }

    fn admin_send(&mut self, ix: Instruction) -> litesvm::types::TransactionResult {
        let admin = self.admin.insecure_clone();
        send(&mut self.svm, &admin, &[ix], &[])
    }

    fn open(&mut self, mint: &Pubkey, config: FeedConfig) {
        let ix = ix_open_price_feed(&self.admin.pubkey(), mint, config);
        self.admin_send(ix).expect("open the feed");
    }

    /// A post read now, one second after the last one.
    fn post(&mut self, mint: &Pubkey, price: u64, checks: &[Pubkey]) -> litesvm::types::TransactionResult {
        advance_time(&mut self.svm, 1);
        let now = self.now();
        self.post_at(mint, price, now, checks)
    }

    fn post_at(&mut self, mint: &Pubkey, price: u64, source_ts: i64, checks: &[Pubkey]) -> litesvm::types::TransactionResult {
        let keeper = self.keeper.insecure_clone();
        send(&mut self.svm, &keeper, &[ix_update_price(&keeper.pubkey(), mint, price, source_ts, checks)], &[])
    }

    fn read(&mut self, mint: &Pubkey) -> std::result::Result<u64, String> {
        let keeper = self.keeper.insecure_clone();
        match send(&mut self.svm, &keeper, &[ix_read_price(mint)], &[]) {
            Ok(meta) => Ok(u64::from_le_bytes(meta.return_data.data[..8].try_into().unwrap())),
            Err(failure) => Err(format!("{:?}", failure.err)),
        }
    }

    fn assert_read_fails(&mut self, mint: &Pubkey, error: OracleError) {
        let failure = self.read(mint).expect_err("read_price should fail");
        assert!(failure.contains(&format!("Custom({})", u32::from(error))), "{failure}");
    }

    fn state(&self, mint: &Pubkey) -> (bool, PauseReason) {
        let feed = fetch_price_feed(&self.svm, mint);
        (feed.paused, feed.pause_reason)
    }

    /// SOL and USDC, whose feeds the pools are quoted in, at CoinGecko's prices.
    fn open_quotes(&mut self) {
        for mint in [SOL_MINT, USDC_MINT] {
            let config = self.config();
            self.open(&mint, config);
            self.post(&mint, coingecko_price(&mint), &[]).expect("post a quote token");
        }
    }

    /// The pool's token on a feed checked against that pool; what each post must pass.
    fn open_on(&mut self, pool: &Pool) -> Vec<Pubkey> {
        let config = FeedConfig { pool_kind: pool.kind, pool: pool.accounts[0], ..self.config() };
        self.open(&pool.mint, config);
        let mut checks = pool.accounts.clone();
        checks.push(price_feed_pda(&pool.quote));
        checks
    }

    fn patch(&mut self, key: &Pubkey, change: impl Fn(&mut Vec<u8>)) {
        let mut account = self.svm.get_account(key).unwrap();
        change(&mut account.data);
        self.svm.set_account(*key, account).unwrap();
    }
}

const LIVE: (bool, PauseReason) = (false, PauseReason::None);

#[test]
fn a_fresh_post_is_read_back_and_goes_stale_after_two_minutes() {
    let mut env = setup();
    let config = env.config();
    env.open(&SOL_MINT, config);
    env.assert_read_fails(&SOL_MINT, OracleError::PriceStale);
    env.post(&SOL_MINT, 60_037_917_733, &[]).unwrap();
    assert_eq!(env.read(&SOL_MINT).unwrap(), 60_037_917_733);
    advance_time(&mut env.svm, 120);
    assert_eq!(env.read(&SOL_MINT).unwrap(), 60_037_917_733, "still within max_staleness_s");
    advance_time(&mut env.svm, 1);
    env.assert_read_fails(&SOL_MINT, OracleError::PriceStale);
    env.post(&SOL_MINT, 61_000_000_000, &[]).unwrap();
    assert_eq!(env.read(&SOL_MINT).unwrap(), 61_000_000_000);
}

#[test]
fn only_the_keeper_posts_and_only_newer_prices() {
    let mut env = setup();
    let config = env.config();
    env.open(&SOL_MINT, config);
    let now = env.now();
    let admin = env.admin.insecure_clone();
    let stranger = send(&mut env.svm, &admin, &[ix_update_price(&admin.pubkey(), &SOL_MINT, 60_000_000_000, now, &[])], &[]);
    assert_custom_error(stranger, OracleError::UnauthorizedKeeper.into());

    assert_custom_error(env.post(&SOL_MINT, 0, &[]), OracleError::InvalidPrice.into());
    assert_custom_error(env.post(&SOL_MINT, u64::MAX, &[]), OracleError::InvalidPrice.into());
    let now = env.now();
    assert_custom_error(env.post_at(&SOL_MINT, 60_000_000_000, now - 121, &[]), OracleError::OutdatedPrice.into());
    assert_custom_error(env.post_at(&SOL_MINT, 60_000_000_000, now + 121, &[]), OracleError::OutdatedPrice.into());

    env.post_at(&SOL_MINT, 60_000_000_000, now - 10, &[]).expect("read ten seconds ago");
    assert_custom_error(env.post_at(&SOL_MINT, 1_000_000_000, now - 10, &[]), OracleError::OutdatedPrice.into());
    assert_custom_error(env.post_at(&SOL_MINT, 1_000_000_000, now - 11, &[]), OracleError::OutdatedPrice.into());
    assert_eq!(fetch_price_feed(&env.svm, &SOL_MINT).price_usd_e9, 60_000_000_000, "nothing refused was stored");
}

#[test]
fn the_ema_takes_a_fifth_of_each_post() {
    let mut env = setup();
    let config = env.config();
    env.open(&SOL_MINT, config);
    env.post(&SOL_MINT, 100_000_000_000, &[]).unwrap();
    assert_eq!(fetch_price_feed(&env.svm, &SOL_MINT).ema_usd_e9, 100_000_000_000, "the first post starts it");
    env.post(&SOL_MINT, 110_000_000_000, &[]).unwrap();
    env.post(&SOL_MINT, 110_000_000_000, &[]).unwrap();
    let feed = fetch_price_feed(&env.svm, &SOL_MINT);
    assert_eq!((feed.price_usd_e9, feed.ema_usd_e9), (110_000_000_000, 103_600_000_000), "100, then 102, then 103.6");
}

#[test]
fn coingecko_agrees_with_every_kind_of_mainnet_pool() {
    let env = setup();
    let amm_v4 = |mint, quote, key| with_vaults(&env, pool(mint, quote, PoolKind::RaydiumAmmV4, &[key]), [336, 368]);
    let pools = [
        bome_amm_v4(&env),
        ray_amm_v4(&env),
        amm_v4(SOL_MINT, USDC_MINT, "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2"),
        amm_v4(WIF_MINT, SOL_MINT, "EP2ib6dYdEeqD8MfE2ezHCxX3kP3K2eLKkirfPm5eyMx"),
        amm_v4(POPCAT_MINT, SOL_MINT, "FRhB8L7Y9Qq41qZXYLtC2nw8An1RJfLLxRF2x9RwLLMo"),
        sol_cpmm(&env),
        jup_clmm(),
    ];
    for pool in pools {
        let mut env = setup();
        let config = env.config();
        env.open(&pool.quote, config);
        env.post(&pool.quote, coingecko_price(&pool.quote), &[]).unwrap();
        let checks = env.open_on(&pool);
        let price = coingecko_price(&pool.mint);
        env.post(&pool.mint, price, &checks).unwrap();
        assert_eq!(env.state(&pool.mint), LIVE, "{:?} {}", pool.kind, pool.accounts[0]);
        // Ten percent off in either direction is refused, so the check reads the price and not just the account.
        for wrong in [price * 110 / 100, price * 90 / 100] {
            env.post(&pool.mint, wrong, &checks).unwrap();
            assert_eq!(env.state(&pool.mint), (true, PauseReason::PoolDeviation), "{:?} at {wrong}", pool.kind);
            let feed = fetch_price_feed(&env.svm, &pool.mint);
            assert_eq!(feed.price_usd_e9, wrong);
            assert!(feed.disputed_usd_e9.abs_diff(price) <= price * 3 / 100, "the pool's own price is kept too");
        }
        env.post(&pool.mint, price, &checks).unwrap();
        assert_eq!(fetch_price_feed(&env.svm, &pool.mint).disputed_usd_e9, 0, "nothing is disputed any more");
    }
}

/// Two mainnet pools nobody trades in any more, whose price stayed where the last swap left it.
#[test]
fn an_abandoned_pool_pauses_the_feed() {
    let abandoned = [
        (WIF_MINT, SOL_MINT, "BuavWdfsNTfmEQbnPt2PLc51B7pifRNhqNiDUtGLeNNn"),
        (JUP_MINT, USDC_MINT, "5Z2YAbbCeagp8kMTAD61fvbT5bcw45Qjubz8t8YobtZR"),
    ];
    for (mint, quote, key) in abandoned {
        let mut env = setup();
        let config = env.config();
        env.open(&quote, config);
        env.post(&quote, coingecko_price(&quote), &[]).unwrap();
        let checks = env.open_on(&pool(mint, quote, PoolKind::RaydiumClmm, &[key]));
        env.post(&mint, coingecko_price(&mint), &checks).unwrap();
        assert_eq!(env.state(&mint), (true, PauseReason::PoolDeviation), "{key}");
    }
}

#[test]
fn a_manipulated_pool_pauses_the_feed_until_it_recovers() {
    // What someone moving each pool's price changes: a vault's balance, or the square-root price.
    type Push = (fn(&Env) -> Pool, usize, fn(&mut Vec<u8>));
    let drain_vault: fn(&mut Vec<u8>) = |data| {
        let balance = u64::from_le_bytes(data[64..72].try_into().unwrap());
        data[64..72].copy_from_slice(&(balance / 2).to_le_bytes());
    };
    let move_sqrt_price: fn(&mut Vec<u8>) = |data| {
        let sqrt = u128::from_le_bytes(data[253..269].try_into().unwrap());
        data[253..269].copy_from_slice(&(sqrt / 100 * 103).to_le_bytes());
    };
    let pushes: [Push; 4] =
        [(bome_amm_v4, 1, drain_vault), (ray_amm_v4, 2, drain_vault), (sol_cpmm, 2, drain_vault), (|_| jup_clmm(), 0, move_sqrt_price)];
    for (pool_of, at, push) in pushes {
        let mut env = setup();
        let pool = pool_of(&env);
        let config = env.config();
        env.open(&pool.quote, config);
        env.post(&pool.quote, coingecko_price(&pool.quote), &[]).unwrap();
        let checks = env.open_on(&pool);
        let price = coingecko_price(&pool.mint);
        env.post(&pool.mint, price, &checks).unwrap();
        assert_eq!(env.read(&pool.mint).unwrap(), price);

        let honest = env.svm.get_account(&pool.accounts[at]).unwrap();
        env.patch(&pool.accounts[at], push);
        env.post(&pool.mint, price, &checks).unwrap();
        assert_eq!(env.state(&pool.mint), (true, PauseReason::PoolDeviation), "{:?}", pool.kind);
        env.assert_read_fails(&pool.mint, OracleError::PricePaused);

        env.svm.set_account(pool.accounts[at], honest).unwrap();
        env.assert_read_fails(&pool.mint, OracleError::PricePaused);
        env.post(&pool.mint, price, &checks).unwrap();
        assert_eq!(env.read(&pool.mint).unwrap(), price, "the next post that agrees lifts the pause");
    }
}

#[test]
fn a_post_must_pass_the_accounts_its_checks_read() {
    let mut env = setup();
    env.open_quotes();
    let pool = bome_amm_v4(&env);
    let checks = env.open_on(&pool);
    let price = coingecko_price(&BOME_MINT);
    for missing in 0..checks.len() {
        let mut some = checks.clone();
        some.remove(missing);
        assert_custom_error(env.post(&BOME_MINT, price, &some), OracleError::InvalidPriceSource.into());
    }
    assert_eq!(fetch_price_feed(&env.svm, &BOME_MINT).updated_at, 0);
    env.post(&BOME_MINT, price, &checks).unwrap();
    assert_eq!(env.state(&BOME_MINT), LIVE);
}

#[test]
fn a_check_that_cannot_be_made_pauses_the_feed() {
    let mut env = setup();
    env.open_quotes();
    let pool = bome_amm_v4(&env);
    let checks = env.open_on(&pool);
    let price = coingecko_price(&BOME_MINT);
    env.post(&BOME_MINT, price, &checks).unwrap();
    assert_eq!(env.state(&BOME_MINT), LIVE);
    // An account of the same size that another program owns is no pool.
    let key = pool.accounts[0];
    let mut fake = env.svm.get_account(&key).unwrap();
    fake.owner = Pubkey::new_unique();
    env.svm.set_account(key, fake).unwrap();
    env.post(&BOME_MINT, price, &checks).unwrap();
    assert_eq!(env.state(&BOME_MINT), (true, PauseReason::Unchecked));
}

/// SOL, which the pool is quoted in, has gone stale: a keeper cannot leave it out to post BOME unchecked.
#[test]
fn a_post_waits_for_the_price_of_the_pools_other_token() {
    let mut env = setup();
    env.open_quotes();
    let pool = bome_amm_v4(&env);
    let checks = env.open_on(&pool);
    let price = coingecko_price(&BOME_MINT);
    env.post(&BOME_MINT, price, &checks).unwrap();
    advance_time(&mut env.svm, 121);
    assert_custom_error(env.post(&BOME_MINT, 1, &checks), OracleError::OutdatedPrice.into());
    assert_eq!(fetch_price_feed(&env.svm, &BOME_MINT).price_usd_e9, price, "the refused price is not stored");
    env.post(&SOL_MINT, coingecko_price(&SOL_MINT), &[]).unwrap();
    env.post(&BOME_MINT, price, &checks).unwrap();
    assert_eq!(env.state(&BOME_MINT), LIVE);
}

#[test]
fn a_stablecoin_off_its_peg_is_paused_and_keeps_its_real_price() {
    let mut env = setup();
    for mint in [USDC_MINT, USDT_MINT] {
        let config = FeedConfig { min_price_usd_e9: PEG_BAND.0, max_price_usd_e9: PEG_BAND.1, ..env.config() };
        env.open(&mint, config);
        env.post(&mint, coingecko_price(&mint), &[]).unwrap();
        assert_eq!(env.read(&mint).unwrap(), coingecko_price(&mint));
        for posted in [850_000_000, PEG_BAND.0 - 1, PEG_BAND.1 + 1, 1_050_000_000] {
            env.post(&mint, posted, &[]).unwrap();
            assert_eq!(fetch_price_feed(&env.svm, &mint).price_usd_e9, posted, "stored as posted");
            assert_eq!(env.state(&mint), (true, PauseReason::OutsideBand));
            env.assert_read_fails(&mint, OracleError::PricePaused);
        }
        env.post(&mint, PEG_BAND.0, &[]).unwrap();
        assert_eq!(env.read(&mint).unwrap(), PEG_BAND.0, "back on the band's edge");
    }
}

/// BOME's pool is quoted in SOL, so a keeper that posts both wrong by as much would make them agree. The check takes
/// SOL's price from Pyth when the two disagree, and passes nothing while Pyth cannot be read.
#[test]
fn a_wrong_price_of_the_pools_other_token_does_not_vouch_for_a_wrong_post() {
    let mut env = setup();
    let pool = bome_amm_v4(&env);
    let (sol, bome) = (coingecko_price(&SOL_MINT), coingecko_price(&BOME_MINT));
    let now = env.now();
    set_pyth(&mut env.svm, SOL_FEED, sol as i64, -9, now);
    let config = FeedConfig { reference: pyth_oracle(&SOL_FEED, 120, 200), ..env.config() };
    env.open(&SOL_MINT, config);
    let checks = env.open_on(&pool);
    for (times, over) in [(2, 1), (1, 2)] {
        let now = env.now();
        let pyth = set_pyth(&mut env.svm, SOL_FEED, sol as i64, -9, now);
        env.post(&SOL_MINT, sol * times / over, &[pyth]).unwrap();
        assert_eq!(env.state(&SOL_MINT), (true, PauseReason::ReferenceDeviation));
        env.post(&BOME_MINT, bome * times / over, &checks).unwrap();
        assert_eq!(env.state(&BOME_MINT), (true, PauseReason::PoolDeviation), "both at {times}/{over}");
        let disputed = fetch_price_feed(&env.svm, &BOME_MINT).disputed_usd_e9;
        assert!(disputed.abs_diff(bome) <= bome * 3 / 100, "the pool's price, at Pyth's price of SOL");
        env.post(&BOME_MINT, bome, &checks).unwrap();
        assert_eq!(env.state(&BOME_MINT), LIVE, "a right post still passes");
    }
    advance_time(&mut env.svm, 121);
    let pyth = pyth_account(&SOL_FEED);
    env.post(&SOL_MINT, sol * 2, &[pyth]).unwrap();
    assert_eq!(env.state(&SOL_MINT), (true, PauseReason::Unchecked));
    env.post(&BOME_MINT, bome * 2, &checks).unwrap();
    assert_eq!(env.state(&BOME_MINT), (true, PauseReason::Unchecked), "nothing vouches for SOL's price either");
}

#[test]
fn sol_is_checked_against_pyth() {
    let mut env = setup();
    let now = env.now();
    let pyth = set_pyth(&mut env.svm, SOL_FEED, 6_000_000_000, -8, now);
    let config = FeedConfig { reference: pyth_oracle(&SOL_FEED, 120, 200), ..env.config() };
    env.open(&SOL_MINT, config);
    assert_custom_error(env.post(&SOL_MINT, 60_000_000_000, &[]), OracleError::InvalidPriceSource.into());
    env.post(&SOL_MINT, 61_800_000_000, &[pyth]).unwrap();
    assert_eq!(env.state(&SOL_MINT), LIVE, "3% of 61.8 is 1.854, and Pyth is 1.8 away");
    env.post(&SOL_MINT, 62_000_000_000, &[pyth]).unwrap();
    assert_eq!(env.state(&SOL_MINT), (true, PauseReason::ReferenceDeviation));
    assert_eq!(fetch_price_feed(&env.svm, &SOL_MINT).disputed_usd_e9, 60_000_000_000, "what Pyth said");
    env.post(&SOL_MINT, 60_000_000_000, &[pyth]).unwrap();
    assert_eq!(env.state(&SOL_MINT), LIVE);

    advance_time(&mut env.svm, 121);
    env.post(&SOL_MINT, 60_000_000_000, &[pyth]).unwrap();
    assert_eq!(env.state(&SOL_MINT), (true, PauseReason::Unchecked), "a stale reference checks nothing");
    assert_eq!(fetch_price_feed(&env.svm, &SOL_MINT).disputed_usd_e9, 0);
}

#[test]
fn only_the_admin_lifts_the_admins_pause() {
    let mut env = setup();
    let config = env.config();
    env.open(&SOL_MINT, config);
    env.post(&SOL_MINT, 60_000_000_000, &[]).unwrap();
    let (a, k) = (env.admin.pubkey(), env.keeper.pubkey());
    env.admin_send(ix_pause_price_feed(&a, &SOL_MINT, true)).unwrap();
    env.post(&SOL_MINT, 60_000_000_000, &[]).unwrap();
    assert_eq!(env.state(&SOL_MINT), (true, PauseReason::Admin), "a good post does not lift it");

    let keeper = env.keeper.insecure_clone();
    for ix in [ix_pause_price_feed(&k, &SOL_MINT, false), ix_set_price_feed(&k, &SOL_MINT, config), ix_open_price_feed(&k, &USDC_MINT, config)] {
        assert_custom_error(send(&mut env.svm, &keeper, &[ix], &[]), vanna_credit_layer::errors::VannaError::Unauthorized.into());
    }
    env.admin_send(ix_pause_price_feed(&a, &SOL_MINT, false)).unwrap();
    assert_eq!(env.read(&SOL_MINT).unwrap(), 60_000_000_000);
}

#[test]
fn the_admin_can_replace_the_keeper() {
    let mut env = setup();
    let config = env.config();
    env.open(&SOL_MINT, config);
    let next = funded_keypair(&mut env.svm);
    let a = env.admin.pubkey();
    env.admin_send(ix_set_price_feed(&a, &SOL_MINT, FeedConfig { authority: next.pubkey(), ..config })).unwrap();
    assert_custom_error(env.post(&SOL_MINT, 60_000_000_000, &[]), OracleError::UnauthorizedKeeper.into());
    env.keeper = next;
    env.post(&SOL_MINT, 60_000_000_000, &[]).expect("the new keeper posts");
}

#[test]
fn a_feed_refuses_settings_that_check_nothing() {
    let mut env = setup();
    let good = env.config();
    let pool = jup_clmm().accounts[0];
    let bad = [
        FeedConfig { authority: Pubkey::default(), ..good },
        FeedConfig { max_staleness_s: 0, ..good },
        FeedConfig { max_dev_bps: 0, ..good },
        FeedConfig { max_dev_bps: 10_001, ..good },
        FeedConfig { ema_alpha_bps: 0, ..good },
        FeedConfig { min_price_usd_e9: 2, max_price_usd_e9: 1, ..good },
        FeedConfig { pool_kind: PoolKind::RaydiumClmm, ..good },
        FeedConfig { pool, ..good },
        FeedConfig { pool_kind: PoolKind::RaydiumClmm, pool, reference: pyth_oracle(&SOL_FEED, 120, 200), ..good },
        FeedConfig { reference: pyth_oracle(&SOL_FEED, 0, 200), ..good },
        FeedConfig { reference: OracleConfig { max_age_secs: 120, ..OracleConfig::default() }, ..good },
    ];
    let a = env.admin.pubkey();
    for config in bad {
        let res = env.admin_send(ix_open_price_feed(&a, &SOL_MINT, config));
        assert_custom_error(res, OracleError::InvalidOracleConfig.into());
    }
}
