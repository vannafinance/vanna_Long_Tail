//! A Kamino receipt: the liquidity token's price from the price book times the reserve's exchange rate.
use crate::facade::{find_account, pubkey_at, u128_at, u64_at, Oracle, PriceContext};
use crate::price::{OraclePrice, Price};
use crate::state::PriceSource;
use crate::OracleError;
use anchor_lang::prelude::*;

pub struct KaminoOracle;

impl Oracle for KaminoOracle {
    fn validate(source: &PriceSource, prices: &PriceContext) -> Result<()> {
        require!(source.config.is_receipt_only(), OracleError::InvalidOracleConfig);
        let (rate, liquidity) = liquidity_of(source, prices)?;
        require!(liquidity.decimals == rate.liquidity_decimals, OracleError::InvalidKaminoAccounts);
        Ok(())
    }

    fn get_price(source: &PriceSource, prices: &PriceContext) -> Result<OraclePrice> {
        let (rate, liquidity) = liquidity_of(source, prices)?;
        prices.price_of(liquidity)?.map_prices(|price| rate.price_per_receipt(price, source.decimals))
    }
}

/// The reserve's rate and its liquidity token's own source (no receipt of a receipt).
fn liquidity_of<'a>(source: &PriceSource, prices: &PriceContext<'a, '_>) -> Result<(ReserveRate, &'a PriceSource)> {
    let reserve = find_account(prices.accounts, &source.config.receipt_account)?;
    let rate = reserve_rate(reserve, &source.config.receipt_program, &source.mint)?;
    Ok((rate, prices.book.base(&rate.liquidity_mint)?))
}

pub const RESERVE_DISCRIMINATOR: [u8; 8] = [43, 242, 204, 202, 26, 247, 59, 127];
pub const RESERVE_LEN: usize = 8_624;
pub const RESERVE_VERSION: u64 = 1;

// Where a version-1 Kamino `Reserve` keeps the fields its exchange rate needs.
/// `version`, u64.
const VERSION_AT: usize = 8;
/// `liquidity.mint_pubkey`.
const LIQUIDITY_MINT: usize = 128;
/// `liquidity.available_amount`, u64.
const LIQUIDITY_AVAILABLE: usize = 224;
/// `liquidity.borrowed_amount_sf`, u128 with 60 fraction bits.
const LIQUIDITY_BORROWED_SF: usize = 232;
/// `liquidity.mint_decimals`, u64.
const LIQUIDITY_DECIMALS: usize = 272;
/// `liquidity.accumulated_protocol_fees_sf`, u128 with 60 fraction bits.
const PROTOCOL_FEES_SF: usize = 344;
/// `liquidity.accumulated_referrer_fees_sf`, u128 with 60 fraction bits.
const REFERRER_FEES_SF: usize = 360;
/// `liquidity.pending_referrer_fees_sf`, u128 with 60 fraction bits.
const PENDING_REFERRER_FEES_SF: usize = 376;
/// `collateral.mint_pubkey`: the receipt's mint.
const COLLATERAL_MINT: usize = 2_560;
/// `collateral.mint_total_supply`, u64.
const COLLATERAL_SUPPLY: usize = 2_592;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ReserveRate {
    pub liquidity_mint: Pubkey,
    pub liquidity_decimals: u8,
    pub total_liquidity: u128,
    pub collateral_supply: u64,
}

impl ReserveRate {
    /// One whole receipt's price: `price × total_liquidity / collateral_supply`, in the receipt's decimals.
    pub fn price_per_receipt(&self, price: Price, receipt_decimals: u8) -> Result<Price> {
        require!(self.collateral_supply > 0, OracleError::InvalidKaminoAccounts);
        let shift = i32::from(receipt_decimals) - i32::from(self.liquidity_decimals);
        price.scaled(self.total_liquidity, u128::from(self.collateral_supply), shift)
    }
}

/// Kamino's `collateral_exchange_rate`: available + borrowed − fees, over the receipt supply.
pub fn reserve_rate(reserve: &AccountInfo, program: &Pubkey, receipt_mint: &Pubkey) -> Result<ReserveRate> {
    require_keys_eq!(*reserve.owner, *program, OracleError::InvalidKaminoAccounts);
    let data = reserve.try_borrow_data()?;
    require!(data.len() == RESERVE_LEN && data[..8] == RESERVE_DISCRIMINATOR, OracleError::InvalidKaminoAccounts);
    require!(pubkey_at(&data, COLLATERAL_MINT) == *receipt_mint, OracleError::InvalidKaminoAccounts);
    require!(u64_at(&data, VERSION_AT) == RESERVE_VERSION, OracleError::InvalidKaminoAccounts);
    let liquidity_decimals = u64_at(&data, LIQUIDITY_DECIMALS);
    require!(liquidity_decimals <= 18, OracleError::InvalidKaminoAccounts);

    let mut total_sf = (u128::from(u64_at(&data, LIQUIDITY_AVAILABLE)) << 60)
        .checked_add(u128_at(&data, LIQUIDITY_BORROWED_SF))
        .ok_or(OracleError::MathOverflow)?;
    for fees in [PROTOCOL_FEES_SF, REFERRER_FEES_SF, PENDING_REFERRER_FEES_SF] {
        total_sf = total_sf.checked_sub(u128_at(&data, fees)).ok_or(OracleError::MathUnderflow)?;
    }
    Ok(ReserveRate {
        liquidity_mint: pubkey_at(&data, LIQUIDITY_MINT),
        liquidity_decimals: liquidity_decimals as u8,
        total_liquidity: total_sf >> 60,
        collateral_supply: u64_at(&data, COLLATERAL_SUPPLY),
    })
}
