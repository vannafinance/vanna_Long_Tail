//! The oracle facade, the one way to a price. The core program asks for a token's price and does not know where it comes
//! from; the facade looks the token up in the price book and asks that protocol's oracle. Each one has its own file, and
//! an oracle that needs another token's price asks the facade for it:
//!
//! | File        | Prices                                                                 |
//! |-------------|------------------------------------------------------------------------|
//! | `coingecko` | a token Vanna's keeper posts a CoinGecko price for                     |
//! | `pyth`      | a token with a Pyth feed                                               |
//! | `raydium`   | a pool's LP token or a CLMM position's NFT, from the pool's two tokens |
//! | `kamino`    | a Kamino receipt, from its liquidity token                             |
//!
//! A position's NFT is the one thing priced without an entry in the book: each position has its own, and its account says
//! all there is to know about it. Its pool's two tokens need theirs.
use crate::coingecko::CoinGeckoOracle;
use crate::kamino::KaminoOracle;
use crate::price::{OraclePrice, TokenPair};
use crate::pyth::PythOracle;
use crate::raydium::{find_position, position_price, RaydiumLpOracle};
use crate::state::{PriceBook, PriceSource, SourceKind};
use crate::OracleError;
use anchor_lang::prelude::*;
use anchor_lang::Discriminator;
use vanna_credit_layer::interface::{PriceChecks, PriceQuery, PriceResult};

/// What every token oracle answers.
pub trait Oracle {
    /// Refuses a setting this oracle cannot price with.
    fn validate(source: &PriceSource, prices: &PriceContext) -> Result<()>;
    /// The price of one whole token.
    fn get_price(source: &PriceSource, prices: &PriceContext) -> Result<OraclePrice>;
}

/// The price book, the accounts this call passed and the time.
pub struct PriceContext<'a, 'info> {
    pub book: &'a PriceBook,
    pub accounts: &'a [AccountInfo<'info>],
    pub now: i64,
}

impl PriceContext<'_, '_> {
    pub fn validate(&self, source: &PriceSource) -> Result<()> {
        match source.kind()? {
            SourceKind::Pyth => PythOracle::validate(source, self),
            SourceKind::Kamino => KaminoOracle::validate(source, self),
            SourceKind::CoinGecko => CoinGeckoOracle::validate(source, self),
            SourceKind::Lp => RaydiumLpOracle::validate(source, self),
        }
    }

    /// The source's price. Every account its setting names must be passed, so no caller can leave out a feed that would
    /// lower or check a price.
    pub fn price_of(&self, source: &PriceSource) -> Result<OraclePrice> {
        for key in source.config.accounts() {
            find_account(self.accounts, &key)?;
        }
        match source.kind()? {
            SourceKind::Pyth => PythOracle::get_price(source, self),
            SourceKind::Kamino => KaminoOracle::get_price(source, self),
            SourceKind::CoinGecko => CoinGeckoOracle::get_price(source, self),
            SourceKind::Lp => RaydiumLpOracle::get_price(source, self),
        }
    }

    /// The prices of a pool's two tokens.
    pub fn pair(&self, mints: &[Pubkey; 2]) -> Result<TokenPair> {
        let [a, b] = [self.book.base(&mints[0])?, self.book.base(&mints[1])?];
        Ok(TokenPair { prices: [self.price_of(a)?, self.price_of(b)?], decimals: [a.decimals, b.decimals] })
    }

    /// What a margin's holding or debt is worth. A holding that cannot be priced counts 0 and passes no check; a debt that
    /// cannot, a token with no source or an account left out fails the call.
    pub fn value_of(&self, query: &PriceQuery) -> Result<PriceResult> {
        // Liquidity is priced at the least its tokens can be worth: right for what is held, not for what is owed.
        let (price, decimals, is_liquidity) = match self.book.find(&query.asset) {
            Some(source) => (self.price_of(source), source.decimals, source.kind()? == SourceKind::Lp),
            None => {
                let position = find_position(self.accounts, &query.asset).ok_or(OracleError::UnknownAsset)?;
                if position.liquidity == 0 {
                    // Worth nothing at any price.
                    return Ok(PriceResult { checks: PriceChecks::ALL.0, ..PriceResult::default() });
                }
                (position_price(&position, self), 0, true)
            }
        };
        require!(!query.liability || !is_liquidity, OracleError::UnsupportedPriceSource);
        match price.and_then(|price| price.value_of(query.amount, decimals, query.liability)) {
            Err(error) if !query.liability && !is_missing_account(&error) => Ok(PriceResult::default()),
            value => value,
        }
    }
}

pub fn find_account<'a, 'info>(accounts: &'a [AccountInfo<'info>], key: &Pubkey) -> Result<&'a AccountInfo<'info>> {
    accounts.iter().find(|account| account.key == key).ok_or_else(|| OracleError::InvalidPriceSource.into())
}

/// Found by owner and discriminator: only `open_price_book` writes one, at the one PDA.
pub fn find_price_book<'a, 'info>(accounts: &'a [AccountInfo<'info>]) -> Result<&'a AccountInfo<'info>> {
    accounts
        .iter()
        .find(|account| {
            *account.owner == crate::ID
                && account.try_borrow_data().is_ok_and(|data| data.starts_with(PriceBook::DISCRIMINATOR))
        })
        .ok_or_else(|| OracleError::InvalidPriceSource.into())
}

pub fn is_error(error: &Error, kind: OracleError) -> bool {
    matches!(error, Error::AnchorError(error) if error.error_code_number == u32::from(kind))
}

pub fn is_missing_account(error: &Error) -> bool {
    is_error(error, OracleError::InvalidPriceSource)
}

pub fn pubkey_at(data: &[u8], at: usize) -> Pubkey {
    Pubkey::new_from_array(data[at..at + 32].try_into().unwrap())
}

pub fn i32_at(data: &[u8], at: usize) -> i32 {
    i32::from_le_bytes(data[at..at + 4].try_into().unwrap())
}

pub fn u64_at(data: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(data[at..at + 8].try_into().unwrap())
}

pub fn u128_at(data: &[u8], at: usize) -> u128 {
    u128::from_le_bytes(data[at..at + 16].try_into().unwrap())
}
