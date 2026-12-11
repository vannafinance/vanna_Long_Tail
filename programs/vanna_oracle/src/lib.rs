//! Vanna's oracle: the dollar value of everything a margin holds or owes. `facade` is the one way to a price, and each
//! protocol has its own oracle: `coingecko`, `pyth`, `kamino` and `raydium`.
pub mod coingecko;
pub mod facade;
pub mod kamino;
pub mod price;
pub mod pyth;
pub mod raydium;
pub mod state;

pub use facade::{find_price_book, PriceContext};
pub use price::{OraclePrice, Price};
pub use state::*;

use anchor_lang::prelude::*;
use anchor_spl::token_interface::Mint;
use vanna_credit_layer::interface::{require_protocol_admin, PriceQuery, PriceResult};

declare_id!("DTejwb1dbspgxadC9AWbtydYEMYTpAQGPrFLxbwGW2Rb");

#[program]
pub mod vanna_oracle {
    use super::*;

    /// Values every query (a margin's positions) in one call.
    pub fn get_price<'info>(ctx: Context<'info, GetPrice>, queries: Vec<PriceQuery>) -> Result<Vec<PriceResult>> {
        let accounts = ctx.remaining_accounts;
        let loader = AccountLoader::<PriceBook>::try_from(find_price_book(accounts)?)?;
        let prices = PriceContext { book: &*loader.load()?, accounts, now: Clock::get()?.unix_timestamp };
        queries.iter().map(|query| prices.value_of(query)).collect()
    }

    pub fn open_price_book(ctx: Context<OpenPriceBook>) -> Result<()> {
        require_protocol_admin(&ctx.accounts.protocol_config, &ctx.accounts.admin)?;
        let mut book = ctx.accounts.price_book.load_init()?;
        book.bump = ctx.bumps.price_book;
        Ok(())
    }

    /// Sets which source prices a token and its setting; the source checks it and the token must price now.
    pub fn set_price_source<'info>(
        ctx: Context<'info, SetPriceSource<'info>>,
        kind: SourceKind,
        config: OracleConfig,
    ) -> Result<()> {
        require_protocol_admin(&ctx.accounts.protocol_config, &ctx.accounts.admin)?;
        let source = PriceSource::new(ctx.accounts.mint.key(), ctx.accounts.mint.decimals, kind, config);
        {
            let book = ctx.accounts.price_book.load()?;
            let prices =
                PriceContext { book: &book, accounts: ctx.remaining_accounts, now: Clock::get()?.unix_timestamp };
            prices.validate(&source)?;
            prices.price_of(&source)?;
        }
        ctx.accounts.price_book.load_mut()?.upsert(source)?;
        emit!(PriceSourceSet { mint: source.mint, kind, config });
        Ok(())
    }

    /// Opens a mint's price feed. It prices nothing until the keeper's first `update_price`.
    pub fn open_price_feed<'info>(ctx: Context<'info, OpenPriceFeed<'info>>, config: FeedConfig) -> Result<()> {
        require_protocol_admin(&ctx.accounts.protocol_config, &ctx.accounts.admin)?;
        config.validate(ctx.remaining_accounts)?;
        let feed = &mut ctx.accounts.price_feed;
        feed.mint = ctx.accounts.mint.key();
        feed.decimals = ctx.accounts.mint.decimals;
        feed.bump = ctx.bumps.price_feed;
        feed.config = config;
        emit!(PriceFeedSet { mint: feed.mint, config });
        Ok(())
    }

    /// Changes a feed's settings, the keeper key included. The next post is checked against them.
    pub fn set_price_feed<'info>(ctx: Context<'info, SetPriceFeed<'info>>, config: FeedConfig) -> Result<()> {
        require_protocol_admin(&ctx.accounts.protocol_config, &ctx.accounts.admin)?;
        config.validate(ctx.remaining_accounts)?;
        let feed = &mut ctx.accounts.price_feed;
        feed.config = config;
        emit!(PriceFeedSet { mint: feed.mint, config });
        Ok(())
    }

    /// The admin's own pause, which no post lifts, or the end of any pause until the next post's checks.
    pub fn pause_price_feed(ctx: Context<SetPriceFeed>, paused: bool) -> Result<()> {
        require_protocol_admin(&ctx.accounts.protocol_config, &ctx.accounts.admin)?;
        let feed = &mut ctx.accounts.price_feed;
        feed.paused = paused;
        feed.pause_reason = if paused { PauseReason::Admin } else { PauseReason::None };
        emit!(PriceFeedPaused { mint: feed.mint, paused });
        Ok(())
    }

    /// The keeper posts `mint`'s CoinGecko price, read at `source_ts`. Remaining accounts, in any order: the feed's
    /// pool with its vaults and the feed of the pool's other token, or its Pyth account.
    pub fn update_price<'info>(
        ctx: Context<'info, UpdatePrice<'info>>,
        mint: Pubkey,
        price_usd_e9: u64,
        source_ts: i64,
    ) -> Result<()> {
        let feed = &mut ctx.accounts.price_feed;
        feed.post(price_usd_e9, source_ts, Clock::get()?.unix_timestamp, ctx.remaining_accounts)?;
        emit!(PriceUpdated {
            mint,
            price_usd_e9,
            ema_usd_e9: feed.ema_usd_e9,
            updated_at: feed.updated_at,
            paused: feed.paused,
            pause_reason: feed.pause_reason,
        });
        Ok(())
    }

    /// A feed's price, refused while the feed is paused or stale. Health reads the same feed through `get_price`.
    pub fn read_price(ctx: Context<ReadPrice>, _mint: Pubkey) -> Result<u64> {
        ctx.accounts.price_feed.read_price(Clock::get()?.unix_timestamp)
    }
}

#[derive(Accounts)]
pub struct GetPrice {}

#[derive(Accounts)]
pub struct OpenPriceBook<'info> {
    pub admin: Signer<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,
    /// CHECK: Vanna's `ProtocolConfig`, read for its admin.
    pub protocol_config: UncheckedAccount<'info>,
    #[account(init, payer = payer, space = 8 + std::mem::size_of::<PriceBook>(), seeds = [PRICE_BOOK_SEED], bump)]
    pub price_book: AccountLoader<'info, PriceBook>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SetPriceSource<'info> {
    pub admin: Signer<'info>,
    /// CHECK: Vanna's `ProtocolConfig`, read for its admin.
    pub protocol_config: UncheckedAccount<'info>,
    #[account(mut, seeds = [PRICE_BOOK_SEED], bump = price_book.load()?.bump)]
    pub price_book: AccountLoader<'info, PriceBook>,
    pub mint: Box<InterfaceAccount<'info, Mint>>,
}

#[derive(Accounts)]
pub struct OpenPriceFeed<'info> {
    pub admin: Signer<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,
    /// CHECK: Vanna's `ProtocolConfig`, read for its admin.
    pub protocol_config: UncheckedAccount<'info>,
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(
        init,
        payer = payer,
        space = 8 + PriceFeed::INIT_SPACE,
        seeds = [PRICE_FEED_SEED, mint.key().as_ref()],
        bump
    )]
    pub price_feed: Box<Account<'info, PriceFeed>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SetPriceFeed<'info> {
    pub admin: Signer<'info>,
    /// CHECK: Vanna's `ProtocolConfig`, read for its admin.
    pub protocol_config: UncheckedAccount<'info>,
    #[account(mut, seeds = [PRICE_FEED_SEED, price_feed.mint.as_ref()], bump = price_feed.bump)]
    pub price_feed: Box<Account<'info, PriceFeed>>,
}

#[derive(Accounts)]
#[instruction(mint: Pubkey)]
pub struct UpdatePrice<'info> {
    pub authority: Signer<'info>,
    #[account(
        mut,
        seeds = [PRICE_FEED_SEED, mint.as_ref()],
        bump = price_feed.bump,
        constraint = price_feed.config.authority == authority.key() @ OracleError::UnauthorizedKeeper
    )]
    pub price_feed: Box<Account<'info, PriceFeed>>,
}

#[derive(Accounts)]
#[instruction(mint: Pubkey)]
pub struct ReadPrice<'info> {
    #[account(seeds = [PRICE_FEED_SEED, mint.as_ref()], bump = price_feed.bump)]
    pub price_feed: Box<Account<'info, PriceFeed>>,
}

#[event]
pub struct PriceFeedSet {
    pub mint: Pubkey,
    pub config: FeedConfig,
}

#[event]
pub struct PriceFeedPaused {
    pub mint: Pubkey,
    pub paused: bool,
}

#[event]
pub struct PriceUpdated {
    pub mint: Pubkey,
    pub price_usd_e9: u64,
    pub ema_usd_e9: u64,
    pub updated_at: i64,
    pub paused: bool,
    pub pause_reason: PauseReason,
}

#[event]
pub struct PriceSourceSet {
    pub mint: Pubkey,
    pub kind: SourceKind,
    pub config: OracleConfig,
}

#[error_code]
pub enum OracleError {
    #[msg("Price must be positive")]
    InvalidPrice,
    #[msg("Math underflow")]
    MathUnderflow,
    #[msg("Division by zero")]
    DivisionByZero,
    #[msg("Oracle account is not owned by the expected program")]
    InvalidOracleOwner,
    #[msg("Oracle account is not a valid price feed")]
    InvalidPriceFeed,
    #[msg("No configured source returned a usable price")]
    PriceUnavailable,
    #[msg("Price source account is missing or does not match the configured one")]
    InvalidPriceSource,
    #[msg("Oracle configuration is invalid")]
    InvalidOracleConfig,
    #[msg("This price source is not supported for this asset")]
    UnsupportedPriceSource,
    #[msg("Kamino reserve account does not match the receipt or its layout")]
    InvalidKaminoAccounts,
    #[msg("The price book is full")]
    PriceBookFull,
    #[msg("Token has no price source in the book")]
    UnknownAsset,
    #[msg("Math overflow")]
    MathOverflow,
    #[msg("Price feed is older than its maximum staleness")]
    PriceStale,
    #[msg("Price feed is paused")]
    PricePaused,
    #[msg("Signer is not this feed's keeper")]
    UnauthorizedKeeper,
    #[msg("Posted price is not newer than the stored one, or it or its pool's other token is stale")]
    OutdatedPrice,
    #[msg("Pool account is not a supported pool of this token")]
    InvalidPool,
}
