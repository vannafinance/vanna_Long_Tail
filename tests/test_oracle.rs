mod common;

use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::AccountMeta;
use common::kamino::set_token_balance;
use common::oracles::*;
use common::*;
use litesvm::types::TransactionResult;
use litesvm::LiteSVM;
use pyth_solana_receiver_sdk::price_update::PriceUpdateV2;
use solana_keypair::Keypair;
use solana_signer::Signer as SvmSigner;
use vanna_credit_layer::errors::VannaError;
use vanna_credit_layer::events::{Borrowed, Liquidated};
use vanna_credit_layer::valuation::{calculate_health, require_checks, CollateralValuation, DebtValuation};
use vanna_credit_layer::interface::PriceChecks;
use vanna_oracle::{OracleError, OraclePrice, Price};
use vanna_oracle::PriceSourceSet;

const USDC: u64 = 1_000_000;
const XSTOCK: u64 = 100_000_000;
const LST: u64 = 1_000_000_000;
const USD: u128 = 1_000_000_000;

const START: i64 = 1_800_000_000;
const XSTOCK_FEED: [u8; 32] = [4u8; 32];
/// $200 at Pyth's eight decimals.
const XSTOCK_PRICE: i64 = 20_000_000_000;

struct Env {
    svm: LiteSVM,
    admin: Keypair,
    usdc: Pubkey,
    usdc_price: Pubkey,
    sol_price: Pubkey,
    xstock_price: Pubkey,
}

fn usdc_value(amount: u64, round_up: bool) -> u128 {
    Price { value: USDC_PRICE as u64, exponent: -8 }.value_of(amount as u128, 6, round_up).unwrap()
}

fn assert_pricing_error(res: TransactionResult, error: OracleError) {
    assert_custom_error(res, error.into());
}

fn price_source(svm: &LiteSVM, mint: &Pubkey) -> OracleConfig {
    let book = svm.get_account(&price_book()).unwrap();
    let book: &vanna_oracle::PriceBook = bytemuck::from_bytes(&book.data[8..]);
    book.find(mint).expect("priced").config
}

fn borrow_weight() -> u64 {
    u64::from(HEALTH_WEIGHT_BPS)
}

/// The borrow health factor: each collateral at its full value (`HEALTH_WEIGHT_BPS`).
fn borrow_health(collateral: &[u128], debt: &[u128]) -> u128 {
    let weight = u128::from(borrow_weight());
    let c: Vec<_> = collateral.iter().map(|v| CollateralValuation { collateral_value: v * weight / 10_000, weight_bps: 10_000 }).collect();
    let d: Vec<_> = debt.iter().map(|v| DebtValuation { debt_value: *v }).collect();
    calculate_health(&c, &d).unwrap().health_factor_wad
}

/// The most USDC `collateral` (in USDC units) borrows when the borrowed USDC stays in the margin: collateral + debt
/// must be at least the borrow line (1.25) x debt.
fn borrow_line(collateral: u64) -> u64 {
    collateral * borrow_weight() / (u64::from(BORROW_LINE_BPS) - borrow_weight())
}

fn setup() -> Env {
    let mut svm = setup_svm();
    let mut clock = svm.get_sysvar::<Clock>();
    clock.unix_timestamp = START;
    svm.set_sysvar(&clock);
    let usdc_price = set_pyth(&mut svm, USDC_FEED, USDC_PRICE, -8, START);
    let sol_price = set_pyth(&mut svm, WSOL_FEED, WSOL_PRICE, -8, START);
    let xstock_price = set_pyth(&mut svm, XSTOCK_FEED, XSTOCK_PRICE, -8, START);

    let admin = funded_keypair(&mut svm);
    let a = admin.pubkey();
    set_upgrade_authority(&mut svm, &a);
    send(&mut svm, &admin, &[ix_initialize_protocol(&a, &Pubkey::new_unique(), &a, 8)], &[]).unwrap();
    let usdc = create_mint(&mut svm, &admin, &a, USDC_DECIMALS);
    send(&mut svm, &admin, &ix_admin_register_asset(&a, &a, &usdc, USDC_FEED, UNCAPPED, 1_000, 3_600, true), &[]).unwrap();
    send(&mut svm, &admin, &[ix_admin_initialize_reserve(&a, &a, &usdc, DEFAULT_RATE_CURVE, 1_000, UNCAPPED, UNCAPPED, 0)], &[]).unwrap();
    let lender = funded_keypair(&mut svm);
    mint_to_wallet(&mut svm, &admin, &usdc, &admin, &lender.pubkey(), 100_000 * USDC);
    send(&mut svm, &lender, &[ix_lender_supply(&lender.pubkey(), &usdc, 100_000 * USDC, 1)], &[]).unwrap();

    Env { svm, admin, usdc, usdc_price, sol_price, xstock_price }
}

impl Env {
    fn now(&self) -> i64 {
        self.svm.get_sysvar::<Clock>().unix_timestamp
    }

    /// The xStock's price now, with its moving average still at $200.
    fn set_xstock(&mut self, price: i64) {
        let (now, key) = (self.now(), self.xstock_price);
        set_price_with_ema(&mut self.svm, &key, XSTOCK_FEED, price, XSTOCK_PRICE, 0, -8, now);
    }

    fn set_pyth(&mut self, feed: [u8; 32], price: i64, conf: u64) {
        let now = self.now();
        set_price(&mut self.svm, &pyth_account(&feed), feed, price, conf, -8, now);
    }

    fn oracles(&self) -> Vec<Pubkey> {
        vec![self.usdc_price, self.sol_price, self.xstock_price]
    }

    fn register(&mut self, mint: &Pubkey, token_program: &Pubkey, oracle: OracleConfig) -> TransactionResult {
        let ixs = ix_admin_register_collateral(&self.admin.pubkey(), mint, token_program, oracle, &[]);
        send(&mut self.svm, &self.admin, &ixs, &[])
    }

    fn xstock(&mut self) -> (Pubkey, Keypair) {
        let authority = funded_keypair(&mut self.svm);
        let mint = create_scaled_ui_mint(&mut self.svm, &self.admin, &authority, 8, 1.0017, None);
        let oracle = OracleConfig { max_twap_divergence_bps: 500, ..pyth_oracle(&XSTOCK_FEED, 300, 200) };
        self.register(&mint, &TOKEN_2022, oracle).expect("register xStock");
        (mint, authority)
    }

    fn collateral(&mut self, oracle: OracleConfig) -> Pubkey {
        let a = self.admin.pubkey();
        let mint = create_mint(&mut self.svm, &self.admin, &a, 9);
        self.register(&mint, &anchor_spl::token::ID, oracle).expect("register collateral");
        mint
    }

    fn user_with(&mut self, mint: &Pubkey, token_program: &Pubkey, authority: &Keypair, amount: u64) -> (Keypair, Pubkey) {
        let user = funded_keypair(&mut self.svm);
        let (margin, _) = margin_pda(&user.pubkey());
        mint_to_wallet_with(&mut self.svm, &self.admin, mint, token_program, authority, &user.pubkey(), amount);
        let u = user.pubkey();
        let ixs = [
            ix_user_create_margin(&u, &u),
            ix_user_deposit_collateral_with(&u, &margin, mint, token_program, amount),
        ];
        send(&mut self.svm, &user, &ixs, &[]).expect("deposit collateral");
        (user, margin)
    }

    fn classic_user(&mut self, mint: &Pubkey, amount: u64) -> (Keypair, Pubkey) {
        let admin = self.admin.insecure_clone();
        self.user_with(mint, &anchor_spl::token::ID, &admin, amount)
    }

    fn borrow(&mut self, user: &Keypair, amount: u64, groups: Vec<AccountMeta>, oracles: &[Pubkey]) -> TransactionResult {
        let margin = margin_pda(&user.pubkey()).0;
        let ix = ix_user_borrow(&user.pubkey(), &margin, &self.usdc, amount, u128::MAX, &with_oracles(groups, oracles));
        send(&mut self.svm, user, &[ix], &[])
    }

    fn borrow_groups(&self, user: &Keypair, mints: &[Pubkey]) -> Vec<AccountMeta> {
        health_groups(&self.svm, &user.pubkey(), mints, Some(&self.usdc), Some(&self.usdc))
    }

    fn borrow_out(&mut self, user: &Keypair, amount: u64, group: Vec<AccountMeta>) {
        let (margin, oracles) = (margin_pda(&user.pubkey()).0, self.oracles());
        self.borrow(user, amount, group.clone(), &oracles).expect("borrow");
        let mut others = group;
        others.extend(debt_group_metas(&self.usdc, &margin));
        let (admin, usdc) = (self.admin.insecure_clone(), self.usdc);
        mint_to_wallet(&mut self.svm, &admin, &usdc, &admin, &user.pubkey(), 0);
        let ix = ix_user_withdraw_collateral(&user.pubkey(), &margin, &usdc, amount, 0, &with_oracles(others, &oracles));
        send(&mut self.svm, user, &[ix], &[]).expect("take the borrowed USDC out");
    }
}

#[test]
fn xstock_is_priced_per_raw_token() {
    let mut env = setup();
    let (nvdax, authority) = env.xstock();
    let (user, margin) = env.user_with(&nvdax, &TOKEN_2022, &authority, 10 * XSTOCK);
    let oracles = env.oracles();
    let meta = env.borrow(&user, 100 * USDC, collateral_group_with(&nvdax, &TOKEN_2022, &margin), &oracles).expect("borrow");

    let nvdax_value = Price { value: 200_000_000, exponent: -6 }.value_of(10 * XSTOCK as u128, 8, false).unwrap();
    assert_eq!(nvdax_value, 2_000 * USD);
    let borrowed: Borrowed = event(&meta.logs);
    let expected = borrow_health(&[nvdax_value, usdc_value(100 * USDC, false)], &[usdc_value(100 * USDC, true)]);
    assert_eq!(borrowed.borrow_health_factor_wad, expected);

    let line = borrow_line(2_000 * USDC);
    assert_eq!(line, 8_000 * USDC, "10 NVDAx x $200 = $2,000, over 0.25");
    let groups = env.borrow_groups(&user, &[env.usdc, nvdax]);
    assert_vanna_error(env.borrow(&user, line - 100 * USDC + 1, groups.clone(), &oracles), VannaError::HealthTooLow);
    env.borrow(&user, line - 100 * USDC, groups, &oracles).expect("(2,000 + 8,000) / 8,000 = 1.25");
}

#[test]
fn a_future_dated_price_is_stale() {
    let mut env = setup();
    let psol = env.collateral(pyth_oracle(&WSOL_FEED, 300, 100));
    let (user, margin) = env.classic_user(&psol, 10 * LST);
    let (group, oracles, key) = (collateral_group_metas(&psol, &margin), env.oracles(), env.sol_price);
    let later = env.now() + 301;
    set_price(&mut env.svm, &key, WSOL_FEED, WSOL_PRICE, 0, -8, later);
    assert_vanna_error(env.borrow(&user, 100 * USDC, group.clone(), &oracles), VannaError::PriceStale);
    set_price(&mut env.svm, &key, WSOL_FEED, WSOL_PRICE, 0, -8, later - 1);
    env.borrow(&user, 100 * USDC, group, &oracles).expect("within the age the setting allows");
}

#[test]
fn a_zero_price_is_unusable() {
    let mut env = setup();
    let (nvdax, authority) = env.xstock();
    let (user, _) = env.user_with(&nvdax, &TOKEN_2022, &authority, 10 * XSTOCK);
    env.set_xstock(0);
    let (oracles, groups) = (env.oracles(), env.borrow_groups(&user, &[env.usdc, nvdax]));
    assert_vanna_error(env.borrow(&user, 100 * USDC, groups.clone(), &oracles), VannaError::PriceStale);
    env.set_xstock(XSTOCK_PRICE);
    env.borrow(&user, 100 * USDC, groups, &oracles).expect("priced again");
}

#[test]
fn oracle_accounts_cannot_be_substituted() {
    let mut env = setup();
    let (nvdax, authority) = env.xstock();
    let (user, margin) = env.user_with(&nvdax, &TOKEN_2022, &authority, 10 * XSTOCK);
    let fake = Pubkey::new_unique();
    let now = env.now();
    set_price(&mut env.svm, &fake, XSTOCK_FEED, 50 * XSTOCK_PRICE, 0, -8, now);
    let group = collateral_group_with(&nvdax, &TOKEN_2022, &margin);

    assert_pricing_error(env.borrow(&user, 25_000 * USDC, group.clone(), &[env.usdc_price, fake]), OracleError::InvalidPriceSource);
    let both = [env.usdc_price, fake, env.xstock_price];
    assert_vanna_error(env.borrow(&user, 25_000 * USDC, group, &both), VannaError::HealthTooLow);
}

#[test]
fn stale_prices_block_everything_but_debt_free_withdrawals() {
    let mut env = setup();
    let (nvdax, authority) = env.xstock();
    let (user, margin) = env.user_with(&nvdax, &TOKEN_2022, &authority, 10 * XSTOCK);
    let group = collateral_group_with(&nvdax, &TOKEN_2022, &margin);
    env.borrow_out(&user, 1_000 * USDC, group.clone());
    let (saver, saver_margin) = env.user_with(&nvdax, &TOKEN_2022, &authority, 10 * XSTOCK);

    advance_time(&mut env.svm, 301);
    env.set_pyth(USDC_FEED, USDC_PRICE, 0);
    let oracles = env.oracles();
    assert_vanna_error(env.borrow(&user, USDC, group, &oracles), VannaError::PriceStale);
    let health = health_groups(&env.svm, &user.pubkey(), &[env.usdc, nvdax], Some(&nvdax), None);
    let ix = ix_user_withdraw_collateral_with(&user.pubkey(), &margin, &nvdax, &TOKEN_2022, XSTOCK, 0, &with_oracles(health, &oracles));
    assert_vanna_error(send(&mut env.svm, &user, &[ix], &[]), VannaError::PriceStale);
    let liquidator = funded_keypair(&mut env.svm);
    let ixs = close_out_ixs(&env.svm, &liquidator.pubkey(), &user.pubkey(), &[env.usdc, nvdax], &oracles);
    assert_vanna_error(send(&mut env.svm, &liquidator, &ixs, &[]), VannaError::PriceStale);
    let old = env.now() - 301;
    set_price(&mut env.svm, &env.xstock_price.clone(), XSTOCK_FEED, XSTOCK_PRICE / 2, 0, -8, old);
    assert_vanna_error(send(&mut env.svm, &liquidator, &ixs, &[]), VannaError::PriceStale);
    let _ = margin;

    let ix = ix_user_withdraw_collateral_with(&saver.pubkey(), &saver_margin, &nvdax, &TOKEN_2022, 10 * XSTOCK, 0, &[]);
    send(&mut env.svm, &saver, &[ix], &[]).expect("a debt-free withdrawal needs no price");
}

#[test]
fn twap_divergence_blocks_borrowing_but_not_liquidation() {
    let mut env = setup();
    let (nvdax, authority) = env.xstock();
    let (user, margin) = env.user_with(&nvdax, &TOKEN_2022, &authority, 10 * XSTOCK);
    let group = collateral_group_with(&nvdax, &TOKEN_2022, &margin);
    // 1,500 USDC out against $2,000 of NVDAx: at $170 the margin is 1.133 (above the 1.1 line), at $160 1.067.
    env.borrow_out(&user, 1_500 * USDC, group.clone());

    let (admin, usdc) = (env.admin.insecure_clone(), env.usdc);
    let liquidator = funded_keypair(&mut env.svm);
    let usdc_account = mint_to_wallet(&mut env.svm, &admin, &usdc, &admin, &liquidator.pubkey(), 2_000 * USDC);
    let nvdax_account = mint_to_wallet_with(&mut env.svm, &admin, &nvdax, &TOKEN_2022, &authority, &liquidator.pubkey(), 0);
    let oracles = env.oracles();
    let liquidate = close_out_ixs(&env.svm, &liquidator.pubkey(), &user.pubkey(), &[usdc, nvdax], &oracles);

    env.set_xstock(17_000_000_000);
    assert_vanna_error(env.borrow(&user, USDC, group, &oracles), VannaError::PriceTooDivergentFromTwap);
    assert_vanna_error(send(&mut env.svm, &liquidator, &liquidate, &[]), VannaError::PositionHealthy);

    env.set_xstock(16_000_000_000);
    let meta = send(&mut env.svm, &liquidator, &liquidate, &[]).expect("a close-out needs only a fresh price");
    let liquidated: Liquidated = cpi_event(&meta);
    assert_eq!(liquidated.collateral_value, 1_600 * USD);
    assert!(liquidated.collateral_value >= liquidated.debt_value, "solvent");
    let repaid: vanna_credit_layer::events::DebtRepaid = cpi_event(&meta);
    assert_eq!(token_balance(&env.svm, &nvdax_account), 10 * XSTOCK, "every NVDAx");
    assert_eq!(token_balance(&env.svm, &usdc_account), 2_000 * USDC - repaid.assets, "the liquidator paid the debt and nothing else");
    assert_eq!(token_balance(&env.svm, &margin_vault_ata_with(&margin, &nvdax, &TOKEN_2022)), 0);
}

#[test]
fn wide_pyth_confidence_blocks_borrowing_and_seizing_that_token() {
    let mut env = setup();
    let psol = env.collateral(pyth_oracle(&WSOL_FEED, 300, 100));
    let (user, margin) = env.classic_user(&psol, 10 * LST);
    let group = collateral_group_metas(&psol, &margin);
    env.borrow_out(&user, 1_500 * USDC, group.clone());

    env.set_pyth(WSOL_FEED, 16_000_000_000, 800_000_000);
    let oracles = env.oracles();
    assert_vanna_error(env.borrow(&user, USDC, group, &oracles), VannaError::ConfidenceTooWide);

    let (admin, usdc) = (env.admin.insecure_clone(), env.usdc);
    let liquidator = funded_keypair(&mut env.svm);
    mint_to_wallet(&mut env.svm, &admin, &usdc, &admin, &liquidator.pubkey(), 2_000 * USDC);
    let psol_account = mint_to_wallet(&mut env.svm, &admin, &psol, &admin, &liquidator.pubkey(), 0);
    let ixs = close_out_ixs(&env.svm, &liquidator.pubkey(), &user.pubkey(), &[usdc, psol], &oracles);
    assert_vanna_error(send(&mut env.svm, &liquidator, &ixs, &[]), VannaError::ConfidenceTooWide);
    env.set_pyth(WSOL_FEED, 16_000_000_000, 0);
    send(&mut env.svm, &liquidator, &ixs, &[]).expect("a tight price lets the close-out through");
    assert_eq!(token_balance(&env.svm, &psol_account), 10 * LST);
    let _ = margin;
}

#[test]
fn oracle_admin_rules() {
    let mut env = setup();
    let a = env.admin.pubkey();
    let mint = create_mint(&mut env.svm, &env.admin, &a, 9);
    let register = |env: &mut Env, oracle: OracleConfig| env.register(&mint, &anchor_spl::token::ID, oracle);

    assert_pricing_error(register(&mut env, OracleConfig::default()), OracleError::InvalidOracleConfig);
    assert_pricing_error(register(&mut env, pyth_oracle(&WSOL_FEED, 0, 1_000)), OracleError::InvalidOracleConfig);
    // No confidence bound: no live Pyth print (its interval is never zero) would ever price or check the token.
    assert_pricing_error(register(&mut env, pyth_oracle(&WSOL_FEED, 300, 0)), OracleError::InvalidOracleConfig);
    let twap_bound = OracleConfig { max_twap_divergence_bps: 10_001, ..pyth_oracle(&WSOL_FEED, 300, 1_000) };
    assert_pricing_error(register(&mut env, twap_bound), OracleError::InvalidOracleConfig);
    let receipt_only = OracleConfig { receipt_program: Pubkey::new_unique(), ..pyth_oracle(&WSOL_FEED, 300, 1_000) };
    assert_pricing_error(register(&mut env, receipt_only), OracleError::InvalidOracleConfig);
    let copy = Pubkey::new_unique();
    let now = env.now();
    set_price(&mut env.svm, &copy, WSOL_FEED, WSOL_PRICE, 0, -8, now);
    let copied = OracleConfig { pyth_price: copy, ..pyth_oracle(&WSOL_FEED, 300, 1_000) };
    assert_pricing_error(register(&mut env, copied), OracleError::InvalidPriceFeed);
    let impostor = Pubkey::new_unique();
    let mut account = env.svm.get_account(&env.sol_price).unwrap();
    account.owner = anchor_lang::system_program::ID;
    env.svm.set_account(impostor, account).unwrap();
    let owned_by_another = OracleConfig { pyth_price: impostor, ..pyth_oracle(&WSOL_FEED, 300, 1_000) };
    assert_pricing_error(register(&mut env, owned_by_another), OracleError::InvalidOracleOwner);
    env.set_pyth(WSOL_FEED, 0, 0);
    assert_pricing_error(register(&mut env, pyth_oracle(&WSOL_FEED, 300, 1_000)), OracleError::InvalidPrice);
    env.set_pyth(WSOL_FEED, WSOL_PRICE, 0);

    let config = OracleConfig { max_twap_divergence_bps: 1_000, ..pyth_oracle(&WSOL_FEED, 120, 1_000) };
    let meta = register(&mut env, config).expect("valid oracle");
    assert_eq!(price_source(&env.svm, &mint), config);
    assert_eq!(event::<PriceSourceSet>(&meta.logs).config, config);
    assert_eq!(fetch_asset_config(&env.svm, &mint).oracle, ORACLE);

    let rotated = pyth_oracle(&WSOL_FEED, 60, 200);
    let outsider = funded_keypair(&mut env.svm);
    let ix = ix_admin_set_asset_oracle(&outsider.pubkey(), &mint, rotated, &[]);
    assert!(send(&mut env.svm, &outsider, &[ix], &[]).is_err());
    let ix = ix_admin_set_asset_oracle(&a, &mint, rotated, &[]);
    send(&mut env.svm, &env.admin, &[ix], &[]).expect("rotate");
    assert_eq!(price_source(&env.svm, &mint), rotated);
}

fn fixture_accounts() -> Vec<(Pubkey, solana_account::Account)> {
    ORACLE_ACCOUNTS.iter().map(|(k, _)| (key(k), fixture_account(k))).collect()
}

fn as_f64(price: Price) -> f64 {
    price.value as f64 * 10f64.powi(price.exponent)
}

#[test]
fn mainnet_every_asset_prices_from_real_pyth() {
    let accounts = fixture_accounts();
    let mut prices = std::collections::HashMap::new();
    for asset in mainnet_assets() {
        let config = asset_config_for(&asset);
        let price = price_offchain(&config, &accounts, ORACLE_SNAPSHOT_UNIX_TIMESTAMP).unwrap();
        assert!(price.checks.contains(PriceChecks::ALL), "{} passes every check", asset.name);

        let feed = fixture_account(&asset.oracle.pyth_price.to_string());
        let update = PriceUpdateV2::try_deserialize(&mut &feed.data[..]).unwrap().price_message;
        assert_eq!(price.timestamp, update.publish_time);
        let (got, raw) = (as_f64(price.price), update.price as f64 * 10f64.powi(update.exponent));
        assert!((got - raw).abs() / raw < 1e-12, "{}: the oracle's {got} vs Pyth's {raw}", asset.name);
        println!("{:8} ${got:.6}  ({}s old)", asset.name, ORACLE_SNAPSHOT_UNIX_TIMESTAMP - price.timestamp);
        prices.insert(asset.name, got);

        let late = price.timestamp + i64::from(asset.oracle.max_age_secs) + 1;
        let price = price_offchain(&config, &accounts, late).unwrap();
        assert!(!price.checks.contains(PriceChecks::FRESH));
        assert!(require_checks(price.checks, PriceChecks::LIQUIDATION).is_err(), "even liquidation needs it fresh");
    }
    for stable in ["USDC", "USDT", "JupUSD"] {
        assert!((0.97..=1.001).contains(&prices[stable]), "{stable} at {}", prices[stable]);
    }
    assert!(prices["JitoSOL"] > prices["SOL"], "an LST above SOL");
}

#[test]
fn mainnet_assets_register_and_back_a_borrow() {
    let mut svm = setup_svm();
    load_oracle_fixtures(&mut svm);
    let admin = funded_keypair(&mut svm);
    let a = admin.pubkey();
    set_upgrade_authority(&mut svm, &a);
    send(&mut svm, &admin, &[ix_initialize_protocol(&a, &Pubkey::new_unique(), &a, 16)], &[]).unwrap();
    let mut assets = mainnet_assets();
    assets.extend(load_xstock_feeds(&mut svm));
    let mut accepted = Vec::new();
    for asset in &assets {
        let oracle_accounts: Vec<Pubkey> = asset.oracle.accounts().collect();
        let register = |accept: bool| {
            vec![
                ix_set_price_source(&a, &asset.mint, asset.oracle, &[]),
                ix_register_token_with(&a, &a, &asset.mint, &asset.token_program, &oracle_accounts, UNCAPPED, true, accept),
            ]
        };
        if let Err(refused) = send(&mut svm, &admin, &register(false), &[]) {
            assert_vanna_error(Err(refused), VannaError::IssuerControlsNotAccepted);
            send(&mut svm, &admin, &register(true), &[]).unwrap_or_else(|e| panic!("register {} with its issuer controls accepted: {e:?}", asset.name));
            accepted.push(asset.name);
        }
    }
    assert_eq!(accepted, ["USDC", "USDT", "JupUSD", "NVDAx", "TSLAx", "GOOGLx", "AAPLx"], "the mints whose issuer can freeze, seize, pause, close or reprice them");
    let usdc = key(known_mints::USDC);
    let jitosol = key(known_mints::JITOSOL);
    send(&mut svm, &admin, &[ix_admin_initialize_reserve(&a, &a, &usdc, DEFAULT_RATE_CURVE, 1_000, UNCAPPED, UNCAPPED, 0)], &[]).unwrap();
    let lender = funded_keypair(&mut svm);
    set_token_balance(&mut svm, &lender.pubkey(), &usdc, 10_000 * USDC);
    send(&mut svm, &lender, &[ix_lender_supply(&lender.pubkey(), &usdc, 10_000 * USDC, 1)], &[]).unwrap();

    let user = funded_keypair(&mut svm);
    let (margin, _) = margin_pda(&user.pubkey());
    let u = user.pubkey();
    set_token_balance(&mut svm, &u, &jitosol, 10 * LST);
    let setup = [ix_user_create_margin(&u, &u), ix_user_deposit_collateral(&u, &margin, &jitosol, 10 * LST)];
    send(&mut svm, &user, &setup, &[]).unwrap();
    let oracles = [key(PYTH_JITOSOL), key(PYTH_USDC)];
    let mints: Vec<Pubkey> = assets.iter().map(|asset| asset.mint).collect();
    let groups = health_groups(&svm, &u, &mints, Some(&usdc), Some(&usdc));
    let ix = ix_user_borrow(&u, &margin, &usdc, 1_000 * USDC, u128::MAX, &with_oracles(groups, &oracles));
    let meta = send(&mut svm, &user, &[ix], &[]).expect("borrow against JitoSOL at real prices");

    let accounts = fixture_accounts();
    let price = |name: &str| {
        let asset = assets.iter().find(|a| a.name == name).unwrap();
        price_offchain(&asset_config_for(asset), &accounts, ORACLE_SNAPSHOT_UNIX_TIMESTAMP).unwrap()
    };
    let (jito, usdc_price) = (price("JitoSOL"), price("USDC"));
    let values = |p: &OraclePrice, amount: u64, decimals: u8, owed: bool| -> Vec<u128> {
        let prices = [Some(p.price), p.disputed, p.twap].into_iter().flatten();
        prices.map(|price| price.value_of(amount.into(), decimals, owed).unwrap()).collect()
    };
    let lent = |p: &OraclePrice, amount, decimals| values(p, amount, decimals, false).into_iter().min().unwrap();
    let owed = |p: &OraclePrice, amount, decimals| values(p, amount, decimals, true).into_iter().max().unwrap();
    let expected = borrow_health(&[lent(&jito, 10 * LST, 9), lent(&usdc_price, 1_000 * USDC, 6)], &[owed(&usdc_price, 1_000 * USDC, 6)]);
    let borrowed: Borrowed = event(&meta.logs);
    assert_eq!(borrowed.borrow_health_factor_wad, expected);
    println!("10 JitoSOL = ${:.2}; HF after borrowing 1,000 USDC = {:.4}", jito.price.value_of(10 * u128::from(LST), 9, false).unwrap() as f64 / 1e9, expected as f64 / 1e18);
}

/// SPCXx and GLDx: Pyth's xStock feed (`Crypto.SPCXX/USD`) already prices the token itself, so the config names no
/// receipt. A token's own mint is no receipt the oracle reads (only Kamino reserves are).
#[test]
fn an_xstock_is_priced_by_its_pyth_token_feed_and_never_through_its_own_mint() {
    let mut env = setup();
    let authority = funded_keypair(&mut env.svm);
    let admin = env.admin.insecure_clone();
    let spcxx = create_scaled_ui_mint(&mut env.svm, &admin, &authority, 8, 1.0, None);
    const SPCXX_FEED: [u8; 32] = [11u8; 32];
    let now = env.now();
    set_pyth(&mut env.svm, SPCXX_FEED, 25_000_000_000, -8, now);
    let token_feed = OracleConfig { max_twap_divergence_bps: 500, ..pyth_oracle(&SPCXX_FEED, 300, 200) };
    let with_own_mint = OracleConfig { receipt_account: spcxx, receipt_program: TOKEN_2022, ..token_feed };
    // A receipt setting names nothing but its reserve, and a token's own mint is no Kamino reserve.
    assert_pricing_error(env.register(&spcxx, &TOKEN_2022, with_own_mint), OracleError::InvalidOracleConfig);
    let own_mint_as_reserve = OracleConfig { receipt_account: spcxx, receipt_program: TOKEN_2022, ..OracleConfig::default() };
    assert_pricing_error(env.register(&spcxx, &TOKEN_2022, own_mint_as_reserve), OracleError::InvalidKaminoAccounts);
    env.register(&spcxx, &TOKEN_2022, token_feed).expect("the Pyth token feed alone");
    assert_eq!(price_source(&env.svm, &spcxx), token_feed);
}

/// The oracle finds its price book by owner and discriminator, not by deriving the address: a zeroed account assigned
/// to the oracle, or a byte-for-byte copy of the book under another owner, is never taken for it.
#[test]
fn only_the_real_price_book_is_read() {
    let env = setup();
    let real = env.svm.get_account(&price_book()).unwrap();
    let (decoy, copy, book) = (Pubkey::new_unique(), Pubkey::new_unique(), price_book());
    let mut owned = vec![
        (decoy, 1u64, vec![0u8; real.data.len()], ORACLE),
        (copy, 1u64, real.data.clone(), Pubkey::new_unique()),
        (book, real.lamports, real.data.clone(), ORACLE),
    ];
    let infos: Vec<AccountInfo> =
        owned.iter_mut().map(|(key, lamports, data, owner)| AccountInfo::new(key, false, false, lamports, data, owner, false)).collect();
    assert_eq!(*vanna_oracle::find_price_book(&infos).unwrap().key, book);
    let error = vanna_oracle::find_price_book(&infos[..2]).unwrap_err();
    assert_eq!(error, OracleError::InvalidPriceSource.into());
}
