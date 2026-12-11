//! What the oracle stores: the price book, with one entry per token, and the keeper's price feeds.
use crate::OracleError;
use anchor_lang::prelude::*;

pub const PRICE_BOOK_SEED: &[u8] = b"price_book";
pub const PRICE_FEED_SEED: &[u8] = b"price";
pub const MAX_SOURCES: usize = 32;

/// The oracle that prices a token.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum SourceKind {
    /// A Pyth feed of the token.
    Pyth,
    /// A Kamino receipt, from its liquidity token's price.
    Kamino,
    /// The keeper's `PriceFeed` for the mint.
    CoinGecko,
    /// A Raydium pool's LP token, from its two tokens' prices and what the pool holds.
    Lp,
}

impl SourceKind {
    /// Stored as 1, 2, 3, 4; 0 is an entry from before kinds existed and prices nothing.
    pub fn byte(self) -> u8 {
        self as u8 + 1
    }

    pub fn from_byte(byte: u8) -> Option<Self> {
        [SourceKind::Pyth, SourceKind::Kamino, SourceKind::CoinGecko, SourceKind::Lp]
            .get(usize::from(byte).checked_sub(1)?)
            .copied()
    }
}

/// A source's setting. Pyth reads `pyth_price` and the bounds; Kamino and Lp only `receipt_account` (the reserve, the
/// pool) and `receipt_program`; CoinGecko none. Every other field stays at its default.
#[repr(C)]
#[derive(
    Clone,
    Copy,
    bytemuck::Pod,
    bytemuck::Zeroable,
    AnchorSerialize,
    AnchorDeserialize,
    InitSpace,
    Debug,
    Default,
    PartialEq,
    Eq,
)]
pub struct OracleConfig {
    pub pyth_price: Pubkey,
    pub receipt_account: Pubkey,
    pub receipt_program: Pubkey,
    pub max_age_secs: u32,
    pub max_twap_divergence_bps: u16,
    pub max_confidence_bps: u16,
}

impl OracleConfig {
    pub fn uses_pyth(&self) -> bool {
        self.pyth_price != Pubkey::default()
    }

    pub fn uses_receipt(&self) -> bool {
        self.receipt_account != Pubkey::default()
    }

    /// Whether it names an account to price from, the program that owns it, and nothing else.
    pub fn is_receipt_only(&self) -> bool {
        let receipt =
            Self { receipt_account: self.receipt_account, receipt_program: self.receipt_program, ..Self::default() };
        self.uses_receipt() && self.receipt_program != Pubkey::default() && *self == receipt
    }

    pub fn twap_check_enabled(&self) -> bool {
        self.max_twap_divergence_bps > 0
    }

    pub fn accounts(&self) -> impl Iterator<Item = Pubkey> {
        [self.pyth_price, self.receipt_account].into_iter().filter(|key| *key != Pubkey::default())
    }
}

#[zero_copy]
#[derive(Debug, Default, PartialEq, Eq)]
pub struct PriceSource {
    pub mint: Pubkey,
    pub decimals: u8,
    pub kind: u8,
    pub padding: [u8; 2],
    pub config: OracleConfig,
}

impl PriceSource {
    pub fn new(mint: Pubkey, decimals: u8, kind: SourceKind, config: OracleConfig) -> Self {
        Self { mint, decimals, kind: kind.byte(), padding: [0; 2], config }
    }

    pub fn kind(&self) -> Result<SourceKind> {
        SourceKind::from_byte(self.kind).ok_or_else(|| OracleError::PriceUnavailable.into())
    }
}

/// Which source prices each token.
#[account(zero_copy)]
pub struct PriceBook {
    pub bump: u8,
    pub count: u8,
    pub padding: [u8; 2],
    pub sources: [PriceSource; MAX_SOURCES],
}

impl PriceBook {
    pub fn find(&self, mint: &Pubkey) -> Option<&PriceSource> {
        self.sources[..self.count as usize].iter().find(|source| source.mint == *mint)
    }

    /// The source of a token that a receipt or an LP token stands for: never another receipt or LP token.
    pub fn base(&self, mint: &Pubkey) -> Result<&PriceSource> {
        let source = self.find(mint).ok_or(OracleError::UnknownAsset)?;
        let derived = matches!(source.kind()?, SourceKind::Kamino | SourceKind::Lp);
        require!(!derived, OracleError::UnsupportedPriceSource);
        Ok(source)
    }

    pub fn upsert(&mut self, source: PriceSource) -> Result<()> {
        let count = self.count as usize;
        match self.sources[..count].iter_mut().find(|existing| existing.mint == source.mint) {
            Some(existing) => *existing = source,
            None => {
                require!(count < MAX_SOURCES, OracleError::PriceBookFull);
                self.sources[count] = source;
                self.count += 1;
            }
        }
        Ok(())
    }
}

/// One token's price, as the keeper last posted it.
#[account]
#[derive(InitSpace, Debug)]
pub struct PriceFeed {
    pub mint: Pubkey,
    pub decimals: u8,
    pub bump: u8,
    pub price_usd_e9: u64,
    /// What the second source said at the last post, when it disagreed; 0 when it did not. A liquidation counts the one
    /// of the two that is better for the account.
    pub disputed_usd_e9: u64,
    /// Kept for display and monitoring. Health uses `price_usd_e9`.
    pub ema_usd_e9: u64,
    /// When the keeper read the price, never later than the block that stored it.
    pub updated_at: i64,
    pub paused: bool,
    pub pause_reason: PauseReason,
    pub config: FeedConfig,
    pub reserved: [u8; 64],
}

#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum PauseReason {
    #[default]
    None,
    /// Set by the admin, and only the admin lifts it.
    Admin,
    /// The price is outside the band: a stablecoin lost its peg.
    OutsideBand,
    /// The price is further than `max_dev_bps` from the pool's.
    PoolDeviation,
    /// The price is further than `max_dev_bps` from Pyth's.
    ReferenceDeviation,
    /// The pool could not be read, or Pyth could not or is stale, or the pool's other token is itself unchecked.
    Unchecked,
}

/// What the admin sets for a feed.
#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, PartialEq, Eq)]
pub struct FeedConfig {
    /// The keeper: the only key that may post.
    pub authority: Pubkey,
    pub max_staleness_s: u32,
    pub max_dev_bps: u16,
    /// How much of each post enters the EMA.
    pub ema_alpha_bps: u16,
    /// Outside this band the feed pauses. The price is stored as posted, so a liquidation counts what a stablecoin is
    /// really worth. Both 0: no band.
    pub min_price_usd_e9: u64,
    pub max_price_usd_e9: u64,
    /// The token's deepest pool, checked on every post; its other token needs a feed too.
    pub pool_kind: PoolKind,
    pub pool: Pubkey,
    /// The Pyth feed every post is checked against, set as for `SourceKind::Pyth`; default: none. A feed has a pool or a
    /// reference, not both.
    pub reference: OracleConfig,
}

impl FeedConfig {
    pub fn has_band(&self) -> bool {
        self.max_price_usd_e9 > 0
    }
}

/// The DEX pools the oracle can read.
#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum PoolKind {
    #[default]
    None,
    RaydiumAmmV4,
    RaydiumCpmm,
    RaydiumClmm,
}
