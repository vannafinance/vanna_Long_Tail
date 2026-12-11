//! CoinGecko: the price of a token that has no oracle feed of its own. A program cannot call an API, so Vanna's keeper
//! reads the price there and posts it here about every 30 seconds, to one `PriceFeed` per mint.
//!
//! The keeper is one key, so it is not trusted alone. Every post is checked against a second source: the token's DEX pool
//! (long-tail tokens) or Pyth (SOL, USDC, USDT, JUP), and a stablecoin also against a band. A post that fails is stored,
//! but the feed pauses until a post passes:
//!
//! - no borrow, withdrawal or swap goes ahead at that price;
//! - a liquidation does, since prices come apart in the very crashes it is for, but at whichever of the two prices is
//!   better for the account: one wrong price cannot liquidate anyone. Only when the second source cannot be read at all
//!   does it go by the post alone.
use crate::facade::{find_account, is_error, is_missing_account, Oracle, PriceContext};
use crate::price::{within_age, OraclePrice, Price};
use crate::raydium::read_pool;
use crate::state::{FeedConfig, OracleConfig, PauseReason, PoolKind, PriceFeed, PriceSource};
use crate::{pyth, OracleError};
use anchor_lang::prelude::*;
use anchor_lang::Discriminator;
use vanna_credit_layer::interface::PriceChecks;

const PRICE_EXPONENT: i32 = -9;
const BASIS_POINTS: u128 = 10_000;

/// The price book only names the kind; the setting is in the feed.
pub struct CoinGeckoOracle;

impl Oracle for CoinGeckoOracle {
    fn validate(source: &PriceSource, prices: &PriceContext) -> Result<()> {
        require!(source.config == OracleConfig::default(), OracleError::InvalidOracleConfig);
        find_price_feed(prices.accounts, &source.mint).map(|_| ())
    }

    fn get_price(source: &PriceSource, prices: &PriceContext) -> Result<OraclePrice> {
        let feed = find_price_feed(prices.accounts, &source.mint)?;
        require!(feed.price_usd_e9 > 0, OracleError::PriceUnavailable);
        let checks = PriceChecks::NONE
            .with(PriceChecks::FRESH, feed.is_fresh(prices.now))
            .with(PriceChecks::LIVE, !feed.paused)
            .with(PriceChecks::TWAP_OK, true)
            .with(PriceChecks::CONFIDENCE_OK, true);
        let disputed = (feed.disputed_usd_e9 > 0).then(|| usd_e9(feed.disputed_usd_e9));
        Ok(OraclePrice { price: usd_e9(feed.price_usd_e9), disputed, twap: None, timestamp: feed.updated_at, checks })
    }
}

fn usd_e9(value: u64) -> Price {
    Price { value, exponent: PRICE_EXPONENT }
}

/// Found by owner, discriminator and mint: only `open_price_feed` writes one, at the mint's one PDA.
pub fn find_price_feed(accounts: &[AccountInfo], mint: &Pubkey) -> Result<PriceFeed> {
    for account in accounts.iter().filter(|account| *account.owner == crate::ID) {
        let data = account.try_borrow_data()?;
        if data.starts_with(PriceFeed::DISCRIMINATOR) && data.get(8..40) == Some(mint.as_ref()) {
            return PriceFeed::try_deserialize(&mut &data[..]);
        }
    }
    err!(OracleError::InvalidPriceSource)
}

impl FeedConfig {
    pub fn validate(&self, accounts: &[AccountInfo]) -> Result<()> {
        let is_bps = |bps: u16| bps > 0 && u128::from(bps) <= BASIS_POINTS;
        let (has_pool, has_reference) = (self.pool_kind != PoolKind::None, self.reference.uses_pyth());
        require!(
            self.authority != Pubkey::default()
                && self.max_staleness_s > 0
                && is_bps(self.max_dev_bps)
                && is_bps(self.ema_alpha_bps)
                && self.min_price_usd_e9 <= self.max_price_usd_e9
                && has_pool == (self.pool != Pubkey::default())
                && (has_reference || self.reference == OracleConfig::default())
                && !(has_pool && has_reference),
            OracleError::InvalidOracleConfig
        );
        match has_reference {
            true => pyth::validate(&self.reference, accounts),
            false => Ok(()),
        }
    }
}

impl PriceFeed {
    fn is_fresh(&self, now: i64) -> bool {
        within_age(now, self.updated_at, self.config.max_staleness_s)
    }

    /// The price, refused while the feed is paused or older than `max_staleness_s`.
    pub fn read_price(&self, now: i64) -> Result<u64> {
        require!(!self.paused, OracleError::PricePaused);
        require!(self.price_usd_e9 > 0 && self.is_fresh(now), OracleError::PriceStale);
        Ok(self.price_usd_e9)
    }

    /// Stores a post and pauses or unpauses the feed by what its checks say. `accounts` must hold the pool with its
    /// vaults and the feed of the pool's other token, or the Pyth account: what the feed is checked against.
    pub fn post(&mut self, price_usd_e9: u64, source_ts: i64, now: i64, accounts: &[AccountInfo]) -> Result<()> {
        require!(price_usd_e9 > 0 && i64::try_from(price_usd_e9).is_ok(), OracleError::InvalidPrice);
        require!(
            source_ts > self.updated_at && within_age(now, source_ts, self.config.max_staleness_s),
            OracleError::OutdatedPrice
        );
        let (reason, disputed) = self.check(price_usd_e9, now, accounts)?;

        self.price_usd_e9 = price_usd_e9;
        self.disputed_usd_e9 = disputed;
        self.ema_usd_e9 = match self.ema_usd_e9 {
            0 => self.price_usd_e9,
            ema => {
                let alpha = u128::from(self.config.ema_alpha_bps);
                let sum = u128::from(self.price_usd_e9) * alpha + u128::from(ema) * (BASIS_POINTS - alpha);
                (sum / BASIS_POINTS) as u64
            }
        };
        self.updated_at = source_ts.min(now);
        if self.pause_reason != PauseReason::Admin {
            self.paused = reason != PauseReason::None;
            self.pause_reason = reason;
        }
        Ok(())
    }

    /// What is wrong with a post, and the second source's price if that one disagrees (0 if not).
    fn check(&self, posted_usd_e9: u64, now: i64, accounts: &[AccountInfo]) -> Result<(PauseReason, u64)> {
        let config = &self.config;
        let is_checked = config.pool_kind != PoolKind::None || config.reference.uses_pyth();
        let second = if is_checked { self.second_price(now, accounts)? } else { None };
        let disputed = second.filter(|second| usd_e9(posted_usd_e9).diverges_from(*second, config.max_dev_bps));

        let in_band =
            !config.has_band() || (config.min_price_usd_e9..=config.max_price_usd_e9).contains(&posted_usd_e9);
        let reason = match (in_band, second, disputed, config.pool_kind) {
            (_, None, ..) if is_checked => PauseReason::Unchecked,
            (false, ..) => PauseReason::OutsideBand,
            (_, _, Some(_), PoolKind::None) => PauseReason::ReferenceDeviation,
            (_, _, Some(_), _) => PauseReason::PoolDeviation,
            _ => PauseReason::None,
        };
        Ok((reason, disputed.map_or(0, Price::to_usd_e9)))
    }

    /// The price that does not rest on the keeper's word alone: the second source's when it disputes the post, and none
    /// when it could not be read, or may not have been while the admin's pause stands.
    fn verified_price(&self) -> Option<Price> {
        match self.pause_reason {
            PauseReason::Unchecked | PauseReason::Admin => None,
            _ if self.disputed_usd_e9 > 0 => Some(usd_e9(self.disputed_usd_e9)),
            _ => Some(usd_e9(self.price_usd_e9)),
        }
    }

    /// What the feed's second source says the token is worth; none when that one cannot be read or is stale. The keeper
    /// cannot avoid the check: a post that leaves an account out is refused, and so is one checked against a pool while
    /// the pool's other token has no fresh price.
    fn second_price(&self, now: i64, accounts: &[AccountInfo]) -> Result<Option<Price>> {
        let price = match self.config.pool_kind {
            PoolKind::None => pyth::get_price(&self.config.reference, accounts, now)
                .map(|pyth| pyth.checks.contains(PriceChecks::LIQUIDATION).then_some(pyth.price)),
            _ => self.pool_price(now, accounts).map(Some),
        };
        match price {
            Err(error) if is_missing_account(&error) || is_error(&error, OracleError::OutdatedPrice) => Err(error),
            price => Ok(price.unwrap_or(None)),
        }
    }

    /// What the feed's pool trades the token at, through the verified price of the pool's other token: the keeper posts
    /// both, and two wrong posts must not agree with each other. A swap moves it within one transaction, so it never
    /// prices the token: it can only pause the feed or hold back a liquidation.
    fn pool_price(&self, now: i64, accounts: &[AccountInfo]) -> Result<Price> {
        let pool = read_pool(find_account(accounts, &self.config.pool)?)?;
        require!(pool.kind == self.config.pool_kind, OracleError::InvalidPool);
        let quote = find_price_feed(accounts, pool.other(&self.mint)?)?;
        require!(quote.price_usd_e9 > 0 && quote.is_fresh(now), OracleError::OutdatedPrice);
        let quote_price = quote.verified_price().ok_or(OracleError::PriceUnavailable)?;
        let rate = pool.rate_of(&self.mint, accounts)?;
        quote_price.checked_mul(rate)?.scaled(1, 1, i32::from(self.decimals) - i32::from(quote.decimals))
    }
}
