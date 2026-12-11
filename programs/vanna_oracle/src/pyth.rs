//! Pyth: a token's market price from a feed that others keep. It can price a token by itself, and `coingecko` checks the
//! keeper's posts against it.
use crate::facade::{find_account, i32_at, u64_at, Oracle, PriceContext};
use crate::price::{within_age, OraclePrice, Price};
use crate::state::{OracleConfig, PriceSource};
use crate::OracleError;
use anchor_lang::prelude::*;
use vanna_credit_layer::interface::PriceChecks;

/// Owner of every pushed `PriceUpdateV2`.
pub const PYTH_RECEIVER: Pubkey = pubkey!("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");
/// Owner of the sponsored feeds' addresses.
pub const PYTH_PUSH_ORACLE: Pubkey = pubkey!("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");

// Where a `PriceUpdateV2` keeps each field: after the discriminator and `write_authority` comes the verification
// tag, one byte for `Full`, then the price message.
const UPDATE_DISCRIMINATOR: [u8; 8] = [34, 241, 35, 99, 157, 126, 244, 205];
/// `verification_level`: `Full` (1) means every guardian signature was checked.
const VERIFICATION: usize = 40;
const VERIFIED_FULL: u8 = 1;
/// `price_message.feed_id`, 32 bytes.
const FEED_ID: usize = 41;
/// `price_message.price`, i64.
const PRICE: usize = 73;
/// `price_message.conf`, u64.
const CONFIDENCE: usize = 81;
/// `price_message.exponent`, i32.
const EXPONENT: usize = 89;
/// `price_message.publish_time`, i64.
const PUBLISH_TIME: usize = 93;
/// `price_message.ema_price`, i64.
const EMA_PRICE: usize = 109;
/// Through `posted_slot`, the last field.
const UPDATE_MIN_LEN: usize = 133;

pub struct PythOracle;

impl Oracle for PythOracle {
    fn validate(source: &PriceSource, prices: &PriceContext) -> Result<()> {
        validate(&source.config, prices.accounts)
    }

    fn get_price(source: &PriceSource, prices: &PriceContext) -> Result<OraclePrice> {
        get_price(&source.config, prices.accounts, prices.now)
    }
}

/// The address of a sponsored feed.
pub fn feed_account(feed_id: &[u8; 32]) -> Pubkey {
    Pubkey::find_program_address(&[&0u16.to_le_bytes(), feed_id], &PYTH_PUSH_ORACLE).0
}

/// Refuses a setting that could never price, or an account that is not a sponsored feed at its own address.
pub fn validate(config: &OracleConfig, accounts: &[AccountInfo]) -> Result<()> {
    let is_valid = config.uses_pyth()
        && !config.uses_receipt()
        && config.receipt_program == Pubkey::default()
        && config.max_age_secs > 0
        && config.max_twap_divergence_bps <= 10_000
        // With no confidence bound no live print would ever pass.
        && (1..=10_000).contains(&config.max_confidence_bps);
    require!(is_valid, OracleError::InvalidOracleConfig);

    let account = find_account(accounts, &config.pyth_price)?;
    let data = account.try_borrow_data()?;
    check_update(account, &data)?;
    let feed_id: &[u8; 32] = data[FEED_ID..FEED_ID + 32].try_into().unwrap();
    require_keys_eq!(config.pyth_price, feed_account(feed_id), OracleError::InvalidPriceFeed);
    Ok(())
}

/// The feed's price, with its moving average as the TWAP.
pub fn get_price(config: &OracleConfig, accounts: &[AccountInfo], now: i64) -> Result<OraclePrice> {
    let account = find_account(accounts, &config.pyth_price)?;
    let data = account.try_borrow_data()?;
    check_update(account, &data)?;
    let (price, ema) = (u64_at(&data, PRICE) as i64, u64_at(&data, EMA_PRICE) as i64);
    require!(price > 0 && ema > 0, OracleError::InvalidPrice);
    let (raw, exponent, timestamp) = (price as u128, i32_at(&data, EXPONENT), u64_at(&data, PUBLISH_TIME) as i64);
    let confident = u128::from(u64_at(&data, CONFIDENCE)) * 10_000 <= raw * u128::from(config.max_confidence_bps);

    let price = Price::new(raw, exponent)?;
    let fresh = within_age(now, timestamp, config.max_age_secs);
    let twap = if fresh { Some(Price::new(ema as u128, exponent)?) } else { None };
    let twap_ok = !config.twap_check_enabled()
        || twap.is_some_and(|twap| !price.diverges_from(twap, config.max_twap_divergence_bps));
    let checks = PriceChecks::LIVE
        .with(PriceChecks::FRESH, fresh)
        .with(PriceChecks::TWAP_OK, twap_ok)
        .with(PriceChecks::CONFIDENCE_OK, confident)
        .with(PriceChecks::TWAP_FRESH, twap.is_some());
    Ok(OraclePrice { price, disputed: None, twap, timestamp, checks })
}

/// A fully verified `PriceUpdateV2` from the Pyth receiver.
fn check_update(account: &AccountInfo, data: &[u8]) -> Result<()> {
    require_keys_eq!(*account.owner, PYTH_RECEIVER, OracleError::InvalidOracleOwner);
    require!(
        data.len() >= UPDATE_MIN_LEN && data.starts_with(&UPDATE_DISCRIMINATOR) && data[VERIFICATION] == VERIFIED_FULL,
        OracleError::InvalidPriceFeed
    );
    Ok(())
}
