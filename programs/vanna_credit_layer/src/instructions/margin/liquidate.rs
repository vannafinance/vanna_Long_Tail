//! Liquidation is a full close-out: once a margin's health is at or under the liquidation line, anyone may repay every
//! debt in full and take every token it holds. Everything goes to the liquidator, profit or loss: no protocol fee and no
//! write-off, so lenders never take a loss from a liquidation.
//! Farm receipts such as kUSDC and a pool's LP tokens are tokens like any other, so no farm and no pool is called. A
//! concentrated-liquidity position goes over whole, by its NFT.
use crate::constants::*;
use crate::errors::VannaError;
use crate::events::*;
use crate::instructions::margin::exec::split_at;
use crate::interface::{find_account, AgentAccounts, PriceChecks};
use crate::positions::{
    collect_holdings, counted_amount, split_positions, token_amount, vault_amounts, PositionList, Tokens,
    COLLATERAL_GROUP_LEN, DEBT_GROUP_LEN,
};
use crate::state::asset_config::AssetConfig;
use crate::state::debt_position::DebtPosition;
use crate::state::margin_account::MarginAccount;
use crate::state::protocol_config::{assert_protocol_action_allowed, ProtocolAction, ProtocolConfig};
use crate::state::reserve::Reserve;
use crate::token::{gross_up_for_transfer_fee, transfer_accounts, TransferToken};
use crate::valuation::{agents_of, value_holdings, Holding, Valuation};
use anchor_lang::prelude::*;
use anchor_spl::associated_token::get_associated_token_address_with_program_id;

#[event_cpi]
#[derive(Accounts)]
pub struct PublicLiquidate<'info> {
    #[account(mut)]
    pub liquidator: Signer<'info>,
    #[account(seeds = [PROTOCOL_SEED], bump = protocol_config.bump)]
    pub protocol_config: Box<Account<'info, ProtocolConfig>>,
    #[account(
        mut,
        seeds = [MARGIN_SEED, margin_account.authority.as_ref()],
        bump = margin_account.bump
    )]
    pub margin_account: Box<Account<'info, MarginAccount>>,
}

/// Liquidates a margin at or under the liquidation line. Remaining accounts, in order:
/// 1. the margin's positions (`Tokens::Held`): each held token's asset config and vault, then each debt's asset
///    config, reserve and debt position, then the NFT account of each liquidity position;
/// 2. `settlement_len` accounts looked up by address, in any order: for every seized token, position NFT and debt its
///    mint, token program and the liquidator's associated token account, and for every debt its reserve's liquidity vault;
/// 3. the oracle and the accounts it reads.
#[access_control(assert_protocol_action_allowed(&ctx.accounts.protocol_config, ProtocolAction::Liquidate))]
pub fn public_liquidate<'info>(ctx: Context<'info, PublicLiquidate<'info>>, settlement_len: u8) -> Result<()> {
    let protocol = &ctx.accounts.protocol_config;
    let margin = &ctx.accounts.margin_account;
    require!(margin.debt_count > 0, VannaError::PositionHealthy);
    let clock = Clock::get()?;

    // Value every held token and every debt, and check the margin is at or under the line.
    let list = PositionList::all(Tokens::Held);
    let (groups, rest) = split_positions(ctx.remaining_accounts, margin, protocol, list)?;
    let (settlement, agent_accounts) = split_at(rest, settlement_len.into(), VannaError::IncompletePositionAccounts)?;
    let holdings = collect_holdings(margin, protocol, groups, ctx.program_id, &clock, list)?;
    let valuation = value_holdings(&holdings, &AgentAccounts::parse(agent_accounts, &agents_of(&holdings))?)?;
    let health = valuation.liquidation_health()?;
    require!(health.is_liquidatable(protocol.health_line_wad()), VannaError::PositionHealthy);
    require_priced(&holdings, &valuation)?;

    let tokens = holdings.iter().filter(|holding| holding.is_token()).count();
    let (token_groups, rest) = groups.split_at(tokens * COLLATERAL_GROUP_LEN);
    let (debt_groups, nft_accounts) = rest.split_at(usize::from(margin.debt_count) * DEBT_GROUP_LEN);
    let liquidator_key = ctx.accounts.liquidator.key();
    let margin_info = ctx.accounts.margin_account.to_account_info();
    let seeds = margin.seeds();
    let margin_seeds: &[&[&[u8]]] = &[&seeds[..]];

    // Every held token goes to the liquidator first, so it can repay from what it receives. A frozen vault cannot move
    // and stays with the margin.
    let mut seized = Vec::with_capacity(tokens);
    for group in token_groups.as_chunks::<COLLATERAL_GROUP_LEN>().0 {
        let asset = Account::<AssetConfig>::try_from(&group[0])?;
        let amount = counted_amount(&group[1])?;
        if amount > 0 {
            let (mint, program, destination) =
                liquidator_accounts(settlement, &liquidator_key, &asset.mint, &asset.token_program)?;
            transfer_accounts(
                TransferToken { program, mint, decimals: asset.decimals },
                &group[1],
                destination,
                &margin_info,
                margin_seeds,
                amount,
            )?;
            seized.push((asset.mint, amount, destination.key()));
        }
    }
    let positions = holdings.iter().filter(|holding| holding.is_position);
    for (nft_account, holding) in nft_accounts.iter().zip(positions) {
        if holding.held() == 0 {
            continue;
        }
        let nft_mint = holding.query.asset;
        let (mint, program, destination) =
            liquidator_accounts(settlement, &liquidator_key, &nft_mint, &anchor_spl::token_2022::ID)?;
        let nft = TransferToken { program, mint, decimals: 0 };
        transfer_accounts(nft, nft_account, destination, &margin_info, margin_seeds, 1)?;
        seized.push((nft_mint, 1, destination.key()));
    }
    let observed = vault_amounts(&holdings, groups)?;

    // Every debt is repaid in full, from the liquidator's account for its token.
    let margin = &mut ctx.accounts.margin_account;
    let mut repaid = Vec::with_capacity(debt_groups.len() / DEBT_GROUP_LEN);
    for (group, holding) in debt_groups.as_chunks::<DEBT_GROUP_LEN>().0.iter().zip(holdings.iter().skip(tokens)) {
        repaid.push(repay_debt(group, settlement, &ctx.accounts.liquidator, clock.unix_timestamp)?);
        margin.remove_active_debt(holding.asset_index)?;
    }
    margin.release_empty_tokens(&observed);
    margin.clear_positions();

    let (margin_key, tokens_seized, debts_repaid) = (margin.key(), seized.len() as u8, repaid.len() as u8);
    for (mint, amount, destination) in seized {
        let event_sequence = ctx.accounts.margin_account.next_event_sequence()?;
        emit_cpi!(CollateralSeized {
            margin_account: margin_key,
            liquidator: liquidator_key,
            mint,
            amount,
            destination,
            event_sequence,
            timestamp: clock.unix_timestamp,
        });
    }
    for debt in repaid {
        let event_sequence = ctx.accounts.margin_account.next_event_sequence()?;
        emit_cpi!(DebtRepaid {
            margin_account: margin_key,
            reserve: debt.reserve,
            payer: liquidator_key,
            assets: debt.assets,
            debt_shares_burned: debt.shares_burned,
            remaining_debt_shares: debt.shares_after,
            event_sequence,
            timestamp: clock.unix_timestamp,
        });
    }
    let event_sequence = ctx.accounts.margin_account.next_event_sequence()?;
    emit_cpi!(Liquidated {
        margin_account: margin_key,
        liquidator: liquidator_key,
        collateral_value: health.collateral_value,
        debt_value: health.debt_value,
        health_factor_wad: health.health_factor_wad,
        tokens_seized,
        debts_repaid,
        event_sequence,
        timestamp: clock.unix_timestamp,
    });
    Ok(())
}

/// Everything a margin holds needs a price: one the oracle cannot answer counts $0 and would make the margin look poorer
/// than it is. (A stale price, or one too uncertain to trust, is tolerated while it is a small part of the margin:
/// `liquidation_health`.)
fn require_priced(holdings: &[Holding], valuation: &Valuation) -> Result<()> {
    let held = holdings.iter().zip(&valuation.prices).filter(|(holding, _)| !holding.is_debt && holding.held() > 0);
    for (_, price) in held {
        require!(price.value > 0 || price.checks != PriceChecks::NONE.0, VannaError::UnpricedCollateral);
    }
    Ok(())
}

/// What a liquidator repaid of one debt.
struct RepaidDebt {
    reserve: Pubkey,
    assets: u64,
    shares_burned: u128,
    shares_after: u128,
}

/// Repays all of the debt in `group` (its asset config, reserve and debt position) from the liquidator's associated token
/// account.
fn repay_debt<'info>(
    group: &'info [AccountInfo<'info>],
    settlement: &[AccountInfo<'info>],
    liquidator: &AccountInfo<'info>,
    now: i64,
) -> Result<RepaidDebt> {
    let asset = Account::<AssetConfig>::try_from(&group[0])?;
    let mut reserve = Account::<Reserve>::try_from(&group[1])?;
    let mut position = Account::<DebtPosition>::try_from(&group[2])?;
    reserve.accrue_interest(now)?;
    let owed = reserve.owed_by(&position)?;

    let (mint, program, source) =
        liquidator_accounts(settlement, liquidator.key, &asset.mint, &asset.token_program)?;
    let vault = find_account(settlement, &reserve.liquidity_vault).ok_or(VannaError::MissingLiquidationAccount)?;
    let before = token_amount(vault)?;
    let token = TransferToken { program, mint, decimals: asset.decimals };
    transfer_accounts(token, source, vault, liquidator, &[], gross_up_for_transfer_fee(mint, program.key, owed)?)?;
    let assets = token_amount(vault)?.checked_sub(before).ok_or(VannaError::MathUnderflow)?;
    require!(assets >= owed, VannaError::OutstandingDebt);

    let shares_burned = reserve.repay(&mut position, assets, owed)?;
    reserve.exit(&crate::ID)?;
    position.exit(&crate::ID)?;
    Ok(RepaidDebt { reserve: reserve.key(), assets, shares_burned, shares_after: position.borrow_shares })
}

/// The mint, its token program and the liquidator's associated token account for it, among the settlement accounts: where
/// a seized token or NFT goes, and where a debt is repaid from. Only the liquidator's own account is accepted.
fn liquidator_accounts<'a, 'info>(
    settlement: &'a [AccountInfo<'info>],
    liquidator: &Pubkey,
    mint: &Pubkey,
    token_program: &Pubkey,
) -> Result<(&'a AccountInfo<'info>, &'a AccountInfo<'info>, &'a AccountInfo<'info>)> {
    let need =
        |key: &Pubkey| find_account(settlement, key).ok_or_else(|| error!(VannaError::MissingLiquidationAccount));
    let own = get_associated_token_address_with_program_id(liquidator, mint, token_program);
    Ok((need(mint)?, need(token_program)?, need(&own)?))
}
