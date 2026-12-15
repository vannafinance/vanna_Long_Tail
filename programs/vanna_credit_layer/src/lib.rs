//! Vanna's core: lending pools, and margin accounts that borrow from them.
//!
//! A margin is a PDA that owns its token vaults and its debts, and signs the calls it makes to outside programs. Every
//! such call (a swap, a farm, a pool's liquidity) goes through `margin_execute`, and whatever it brings back is a token
//! in a vault: a pool's LP token counts in the health factor like any other, at its oracle price. A position in a
//! concentrated-liquidity pool is an NFT, a token too, and counts the same way. Two other programs
//! answer for what the core does not know: an oracle prices what a margin holds and owes (`vanna_oracle`), and a
//! validator says which outside calls it may make (`vanna_validator`). `interface` is what they agree on.
//!
//! | module         | what it holds                                                     |
//! |----------------|-------------------------------------------------------------------|
//! | `instructions` | `admin`, `lending_pool` (lenders) and `margin` (borrowers)        |
//! | `state`        | the accounts                                                      |
//! | `positions`    | reading a margin's positions from an instruction's accounts       |
//! | `valuation`    | pricing them, and the health factor                               |
//! | `interface`    | the calls to the oracle and the validator                         |
pub mod constants;
pub mod errors;
pub mod events;
mod heap;
pub mod instructions;
pub mod interface;
pub mod math;
pub mod positions;
pub mod state;
pub mod token;
pub mod valuation;

use anchor_lang::prelude::*;
use instructions::*;
use state::reserve::RateCurve;

declare_id!("2vApxAFwQD3qJURRFMK9HAvgTeUm5EZQizRCmqybdoJs");

#[program]
pub mod vanna_credit_layer {
    use super::*;

    /// Creates the protocol's one config.
    #[allow(clippy::too_many_arguments)]
    pub fn initialize_protocol(
        ctx: Context<InitializeProtocol>,
        treasury: Pubkey,
        max_assets_per_margin: u8,
        max_debts_per_margin: u8,
        max_tokens_per_margin: u8,
        health_line_bps: u16,
        borrow_line_bps: u16,
        max_leverage_bps: u32,
    ) -> Result<()> {
        instructions::admin::initialize_protocol(
            ctx,
            treasury,
            max_assets_per_margin,
            max_debts_per_margin,
            max_tokens_per_margin,
            health_line_bps,
            borrow_line_bps,
            max_leverage_bps,
        )
    }

    /// Changes one setting of the protocol, an asset, a reserve or an integration.
    pub fn admin_update_config(
        ctx: Context<AdminUpdateConfig>,
        update: state::protocol_config::ConfigUpdate,
    ) -> Result<()> {
        instructions::admin::admin_update_config(ctx, update)
    }

    /// The proposed admin takes over.
    pub fn authority_accept_admin(ctx: Context<AuthorityAcceptAdmin>) -> Result<()> {
        instructions::admin::authority_accept_admin(ctx)
    }

    /// Registers a token with the oracle that prices it.
    pub fn admin_register_asset<'info>(
        ctx: Context<'info, AdminRegisterAsset<'info>>,
        max_collateral_per_margin: u64,
        collateral_enabled: bool,
        accept_issuer_controls: bool,
        deposits_enabled: bool,
    ) -> Result<()> {
        instructions::admin::admin_register_asset(
            ctx,
            max_collateral_per_margin,
            collateral_enabled,
            accept_issuer_controls,
            deposits_enabled,
        )
    }

    /// Opens a token's lending pool.
    pub fn admin_initialize_reserve(
        ctx: Context<AdminInitializeReserve>,
        rate_curve: RateCurve,
        reserve_factor_bps: u16,
        supply_cap: u64,
        borrow_cap: u64,
        status: u8,
    ) -> Result<()> {
        instructions::admin::admin_initialize_reserve(
            ctx,
            rate_curve,
            reserve_factor_bps,
            supply_cap,
            borrow_cap,
            status,
        )
    }

    /// Sends a pool's accrued fees to the treasury.
    pub fn admin_collect_protocol_fees(ctx: Context<AdminCollectProtocolFees>, amount: u64) -> Result<()> {
        instructions::admin::admin_collect_protocol_fees(ctx, amount)
    }

    /// Sends the treasury what a pool holds beyond its books.
    pub fn admin_skim_reserve(ctx: Context<AdminSkimReserve>) -> Result<()> {
        instructions::admin::admin_skim_reserve(ctx)
    }

    /// Registers an outside program with the validator that reviews calls to it.
    pub fn admin_register_integration(ctx: Context<AdminRegisterIntegration>) -> Result<()> {
        instructions::admin::admin_register_integration(ctx)
    }

    /// Lends tokens to a pool for its shares.
    pub fn lender_supply(ctx: Context<LenderSupply>, assets: u64, min_shares_out: u64) -> Result<()> {
        instructions::lending_pool::lender_supply(ctx, assets, min_shares_out)
    }

    /// Burns a pool's shares for the tokens they are worth.
    pub fn lender_redeem(ctx: Context<LenderRedeem>, shares: u64, min_assets_out: u64) -> Result<()> {
        instructions::lending_pool::lender_redeem(ctx, shares, min_assets_out)
    }

    /// Accrues a pool's interest to now.
    pub fn public_refresh_reserve(ctx: Context<PublicRefreshReserve>) -> Result<()> {
        instructions::lending_pool::public_refresh_reserve(ctx)
    }

    /// Opens the signer's margin.
    pub fn user_create_margin(ctx: Context<UserCreateMargin>) -> Result<()> {
        instructions::margin::user_create_margin(ctx)
    }

    /// Closes an empty margin.
    pub fn user_close_margin(ctx: Context<UserCloseMargin>) -> Result<()> {
        instructions::margin::user_close_margin(ctx)
    }

    /// Closes an empty token vault or a cleared debt position of the margin, for its rent.
    pub fn user_reclaim_rent(ctx: Context<UserReclaimRent>) -> Result<()> {
        instructions::margin::user_reclaim_rent(ctx)
    }

    /// Moves tokens from the owner's wallet into the margin.
    pub fn user_deposit_collateral<'info>(
        ctx: Context<'info, UserDepositCollateral<'info>>,
        amount: u64,
    ) -> Result<()> {
        instructions::margin::user_deposit_collateral(ctx, amount)
    }

    /// Moves tokens from the margin to the owner's wallet.
    pub fn user_withdraw_collateral<'info>(
        ctx: Context<'info, UserWithdrawCollateral<'info>>,
        amount: u64,
        min_health_factor_wad: u128,
        tokens: u8,
    ) -> Result<()> {
        instructions::margin::user_withdraw_collateral(ctx, amount, min_health_factor_wad, tokens)
    }

    /// Borrows from a pool into the margin.
    pub fn user_borrow<'info>(
        ctx: Context<'info, UserBorrow<'info>>,
        assets: u64,
        max_debt_shares: u128,
        tokens: u8,
    ) -> Result<()> {
        instructions::margin::user_borrow(ctx, assets, max_debt_shares, tokens)
    }

    /// Repays a debt from the margin's own tokens.
    pub fn user_repay_from_margin(ctx: Context<UserRepayFromMargin>, max_assets: u64, repay_all: bool) -> Result<()> {
        instructions::margin::user_repay_from_margin(ctx, max_assets, repay_all)
    }

    /// Makes one reviewed call to an outside program as the margin.
    pub fn margin_execute<'info>(
        ctx: Context<'info, MarginExecute<'info>>,
        data: Vec<u8>,
        call_account_count: u16,
        tokens: u8,
    ) -> Result<()> {
        instructions::margin::margin_execute(ctx, data, call_account_count, tokens)
    }

    /// Closes out a margin at or under the liquidation line: repays every debt and takes every token.
    pub fn public_liquidate<'info>(ctx: Context<'info, PublicLiquidate<'info>>, settlement_len: u8) -> Result<()> {
        instructions::margin::public_liquidate(ctx, settlement_len)
    }
}
