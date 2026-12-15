//! The one way a margin reaches an outside program: a swap, a farm deposit and a pool's liquidity are all one
//! `margin_execute`. The program must be a registered integration, its validator says which of the margin's vaults the call
//! may pay into and spend from, and the margin's health is checked after it. Adding liquidity is then two tokens out and the pool's LP token in; taking it out is the reverse.
//!
//! In a concentrated-liquidity pool the position is an NFT instead. The owner opens it empty, with the NFT going to the
//! margin, and the margin puts liquidity in here. The permit names the NFT's account, and the margin lists the position
//! until it is closed.
use crate::constants::*;
use crate::errors::VannaError;
use crate::events::*;
use crate::interface::{review, AgentAccounts, CallContext, CallPermit, PriceChecks};
use crate::positions::{
    collect_holdings, counted_amount, read_token_account, refresh_token_amounts, split_positions, token_amount, PositionList,
    Tokens, COLLATERAL_GROUP_LEN,
};
use crate::state::integration::Integration;
use crate::state::margin_account::MarginAccount;
use crate::state::protocol_config::{assert_protocol_action_allowed, ProtocolAction, ProtocolConfig};
use crate::token::verify_associated_token_account;
use crate::valuation::{agents_of, value_holdings, HealthSnapshot, Holding};
use anchor_lang::prelude::*;
use anchor_lang::solana_program::{
    instruction::{AccountMeta, Instruction},
    program::invoke_signed,
};
use anchor_spl::token_interface::TokenAccount;

#[event_cpi]
#[derive(Accounts)]
pub struct MarginExecute<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(seeds = [PROTOCOL_SEED], bump = protocol_config.bump)]
    pub protocol_config: Box<Account<'info, ProtocolConfig>>,
    #[account(
        mut,
        seeds = [MARGIN_SEED, authority.key().as_ref()],
        bump = margin_account.bump,
        has_one = authority @ VannaError::Unauthorized
    )]
    pub margin_account: Box<Account<'info, MarginAccount>>,
    #[account(
        seeds = [INTEGRATION_SEED, target_program.key().as_ref()],
        bump = integration.bump,
        has_one = validator @ VannaError::InvalidAgentAccounts
    )]
    pub integration: Box<Account<'info, Integration>>,
    /// CHECK: bound to the registered integration by the seeds above.
    #[account(executable)]
    pub target_program: UncheckedAccount<'info>,
    /// CHECK: the integration's validator.
    #[account(executable)]
    pub validator: UncheckedAccount<'info>,
}

struct TokenUse<'info> {
    vault: &'info AccountInfo<'info>,
    mint: Pubkey,
    asset_index: u16,
    before: u64,
}

/// Makes one call to a registered program as the margin. Remaining accounts, in order: the `call_account_count`
/// accounts of the call, the margin's positions (`tokens` token groups, then every debt, then the NFT account of every
/// liquidity position), and the oracle with the accounts it reads. `data` is the program's own instruction, and any least
/// amount out is the one it carries.
#[access_control(assert_protocol_action_allowed(&ctx.accounts.protocol_config, ProtocolAction::ExternalCall))]
pub fn margin_execute<'info>(
    ctx: Context<'info, MarginExecute<'info>>,
    data: Vec<u8>,
    call_account_count: u16,
    tokens: u8,
) -> Result<()> {
    let accounts = &ctx.accounts;
    let margin = &accounts.margin_account;
    let protocol = &accounts.protocol_config;
    let limit = protocol.token_limit();
    let mut held = margin.held_tokens();
    let margin_key = margin.key();
    let authority_key = accounts.authority.key();

    let (call, rest) = split_at(ctx.remaining_accounts, call_account_count.into(), VannaError::InvalidCallAccounts)?;
    // What the call is allowed to do.
    let context = CallContext {
        target_program: accounts.target_program.key(),
        data,
        accounts: call.iter().map(|account| account.key()).collect(),
        margin: margin_key,
        authority: authority_key,
    };
    let permit = review(&accounts.validator, &context)?;
    let position = named_position(&permit, call, &margin_key)?;

    // What the margin holds and owes before it.
    let list = PositionList::all(Tokens::of(tokens));
    let (groups, agent_accounts) = split_positions(rest, margin, protocol, list)?;
    let clock = Clock::get()?;
    let mut holdings = collect_holdings(margin, protocol, groups, ctx.program_id, &clock, list)?;
    let agents = AgentAccounts::parse(agent_accounts, &agents_of(&holdings))?;

    // A disabled integration refuses every call that may spend from the margin (a swap, a deposit, a withdrawal
    // that hands back a receipt); only calls that spend nothing still go through.
    let enabled = accounts.integration.enabled;
    require!(enabled || permit.tokens_out.is_empty(), VannaError::IntegrationDisabled);
    check_bindings(&permit, call, &margin_key)?;
    let token_groups = &groups[..holdings.iter().filter(|h| h.is_token()).count() * COLLATERAL_GROUP_LEN];
    let tokens_in = resolve_tokens(&permit.tokens_in, call, token_groups, &holdings, &margin_key)?;
    let tokens_out = resolve_tokens(&permit.tokens_out, call, token_groups, &holdings, &margin_key)?;
    check_spend_limits(&permit, &tokens_in, &tokens_out)?;
    let mut named: Vec<Pubkey> = tokens_in.iter().chain(&tokens_out).map(|token| token.vault.key()).collect();
    named.extend(position.map(|(_, nft_account)| nft_account.key()));
    guard_accounts(call, &margin_key, &authority_key, &named)?;

    let margin_seeds = margin.seeds();
    invoke_as(&accounts.target_program, call, context.data, &margin_key, &[&margin_seeds[..]])?;

    // What it did.
    let (received, spent) = check_vaults(&tokens_in, &tokens_out, &permit.max_spent, &margin_key)?;
    // Every token the call moves in or out of the margin is held from now on, so the health below counts it, and the
    // commit at the end checks the per-margin limit.
    let added: Vec<u16> = tokens_in.iter().chain(&tokens_out).map(|token| token.asset_index).collect();
    for index in added.iter().copied().filter(|index| limit.is_allowed(*index)) {
        held.hold(index)?;
    }
    let held_before: Vec<u64> = holdings.iter().take_while(|h| h.is_token()).map(Holding::held).collect();
    let observed = refresh_token_amounts(&mut holdings, groups, &held)?;
    // The position it used is held from now on too, until a call closes it.
    let position = match position {
        Some((nft_mint, nft_account)) => Some((nft_mint, counted_amount(nft_account)?)),
        None => None,
    };
    if let Some((nft_mint, amount)) = position {
        match holdings.iter_mut().find(|holding| holding.is_position && holding.query.asset == nft_mint) {
            Some(listed) => listed.set_amount(amount),
            None => holdings.push(Holding::position(nft_mint, amount)),
        }
    }
    let health = check_health(&mut holdings, held_before, &agents, protocol)?;
    if let Some((nft_mint, amount)) = position {
        ctx.accounts.margin_account.track_position(nft_mint, amount > 0, &limit)?;
    }
    ctx.accounts.margin_account.commit_held_tokens(held, &limit, &added, &observed)?;

    let event_sequence = ctx.accounts.margin_account.next_event_sequence()?;
    emit_cpi!(MarginExecuted {
        margin_account: margin_key,
        program_id: ctx.accounts.integration.program_id,
        validator: ctx.accounts.validator.key(),
        spent,
        received,
        borrow_health_factor_wad: health.health_factor_wad,
        event_sequence,
        timestamp: clock.unix_timestamp,
    });
    Ok(())
}

/// A call must leave the margin at the borrow line. One that cannot may still go through when it costs the margin
/// nothing, so that an owner whose health slipped under the line can take liquidity out of a pool and repay: the tokens the
/// margin held before the call (`tokens_before`), at the same prices, must not have been worth more, and the margin must be
/// over the liquidation line, where no liquidator is waiting on the tokens it holds. A liquidity position is counted as the
/// call left it both times: a call that takes liquidity out pays the margin at least what the position counted for.
fn check_health(
    holdings: &mut [Holding],
    tokens_before: Vec<u64>,
    agents: &AgentAccounts,
    protocol: &ProtocolConfig,
) -> Result<HealthSnapshot> {
    let valuation = value_holdings(holdings, agents)?;
    let health = valuation.exec_health()?;
    if health.is_at_least(protocol.borrow_line_wad()) {
        return Ok(health);
    }
    if health.is_above(protocol.health_line_wad()) {
        for (holding, amount) in holdings.iter_mut().zip(tokens_before) {
            holding.set_amount(amount);
        }
        let before = value_holdings(holdings, agents)?.exec_health()?;
        if health.weighted_value + ROUNDING_DUST_VALUE >= before.weighted_value {
            return Ok(health);
        }
    }
    Err(valuation.refusal(PriceChecks::ALL, VannaError::HealthTooLow))
}

/// The first `len` of `accounts` and the rest; `missing` when there are fewer.
pub(crate) fn split_at<'a, 'info>(
    accounts: &'a [AccountInfo<'info>],
    len: usize,
    missing: VannaError,
) -> Result<(&'a [AccountInfo<'info>], &'a [AccountInfo<'info>])> {
    accounts.split_at_checked(len).ok_or_else(|| missing.into())
}

fn check_spend_limits<'info>(
    permit: &CallPermit,
    tokens_in: &[TokenUse<'info>],
    tokens_out: &[TokenUse<'info>],
) -> Result<()> {
    require!(permit.max_spent.len() == tokens_out.len(), VannaError::InvalidAgentAnswer);
    require!(
        tokens_in.iter().all(|received| tokens_out.iter().all(|spent| spent.vault.key != received.vault.key)),
        VannaError::InvalidAgentAnswer
    );
    Ok(())
}

/// Reads each vault the call used once: every one is still the margin's, with no delegate and no close authority; a
/// receiving vault holds no less than before; a paying vault paid at most its cap. Returns what each received and
/// what each paid.
fn check_vaults<'info>(
    tokens_in: &[TokenUse<'info>],
    tokens_out: &[TokenUse<'info>],
    max_spent: &[u64],
    margin_key: &Pubkey,
) -> Result<(Vec<TokenAmount>, Vec<TokenAmount>)> {
    let mut after = Vec::with_capacity(tokens_in.len() + tokens_out.len());
    for token in tokens_in.iter().chain(tokens_out) {
        let vault = TokenAccount::try_deserialize(&mut &token.vault.try_borrow_data()?[..])?;
        require!(
            vault.owner == *margin_key && vault.delegate.is_none() && vault.close_authority.is_none(),
            VannaError::InvalidCallResult
        );
        after.push(vault.amount);
    }
    let (after_in, after_out) = after.split_at(tokens_in.len());
    let mut received = Vec::with_capacity(tokens_in.len());
    for (token, amount) in tokens_in.iter().zip(after_in) {
        require!(*amount >= token.before, VannaError::InvalidCallResult);
        received.push(TokenAmount { mint: token.mint, amount: amount - token.before });
    }
    let mut spent = Vec::with_capacity(tokens_out.len());
    for ((token, amount), cap) in tokens_out.iter().zip(after_out).zip(max_spent) {
        let paid = token.before.saturating_sub(*amount);
        require!(paid <= *cap, VannaError::SpendLimitExceeded);
        spent.push(TokenAmount { mint: token.mint, amount: paid });
    }
    Ok((received, spent))
}

/// The liquidity position a permit names: its NFT's mint, and the margin's token account for it, checked before the call. It
/// holds exactly one, so a vault of some other token cannot pass for it and escape its spend limit.
fn named_position<'info>(
    permit: &CallPermit,
    call: &'info [AccountInfo<'info>],
    margin: &Pubkey,
) -> Result<Option<(Pubkey, &'info AccountInfo<'info>)>> {
    let Some(index) = permit.position_nft else {
        return Ok(None);
    };
    let account = call.get(usize::from(index)).ok_or(VannaError::InvalidCallAccounts)?;
    let nft = read_token_account(account)?.ok_or(VannaError::InvalidCallAccounts)?;
    require!(nft.amount == 1, VannaError::InvalidCallAccounts);
    verify_associated_token_account(account.key, margin, &nft.mint, &anchor_spl::token_2022::ID)?;
    Ok(Some((nft.mint, account)))
}

fn check_bindings(permit: &CallPermit, call: &[AccountInfo], margin: &Pubkey) -> Result<()> {
    for index in &permit.margin_indexes {
        let account = call.get(usize::from(*index)).ok_or(VannaError::InvalidCallAccounts)?;
        require_keys_eq!(account.key(), *margin, VannaError::InvalidCallAccounts);
    }
    Ok(())
}

/// The margin vaults a permit names, each one of the token groups `collect_holdings` checked. Token holdings come
/// first in `holdings`, in the order of the groups, so the group's position gives its asset.
fn resolve_tokens<'info>(
    indexes: &[u16],
    call: &'info [AccountInfo<'info>],
    token_groups: &'info [AccountInfo<'info>],
    holdings: &[Holding],
    margin_key: &Pubkey,
) -> Result<Vec<TokenUse<'info>>> {
    let mut tokens = Vec::with_capacity(indexes.len());
    for index in indexes {
        let vault = call.get(usize::from(*index)).ok_or(VannaError::InvalidCallAccounts)?;
        let k = token_groups
            .as_chunks::<COLLATERAL_GROUP_LEN>()
            .0
            .iter()
            .position(|group| group[1].key == vault.key)
            .ok_or_else(|| match is_token_account_of(vault, margin_key) {
            true => error!(VannaError::AssetNotCollateral),
            false => error!(VannaError::InvalidCallAccounts),
        })?;
        let asset = &holdings[k];
        tokens.push(TokenUse {
            vault,
            mint: asset.query.asset,
            asset_index: asset.asset_index,
            before: token_amount(vault)?,
        });
    }
    Ok(tokens)
}

/// No account of the call may be the owner, Vanna itself, or a token account of the margin's that the permit did not name.
fn guard_accounts(cpi: &[AccountInfo], margin: &Pubkey, authority: &Pubkey, named: &[Pubkey]) -> Result<()> {
    for account in cpi {
        let key = account.key();
        require!(key != crate::ID && key != *authority, VannaError::InvalidCallAccounts);
        if *account.owner == crate::ID {
            require_keys_eq!(key, *margin, VannaError::InvalidCallAccounts);
        }
        if !named.contains(&key) {
            require!(!is_token_account_of(account, margin), VannaError::InvalidCallAccounts);
        }
    }
    Ok(())
}

/// An SPL token account is 165 bytes with its owner at 32; a Token-2022 account with extensions is longer and marks
/// itself as an account (type 2) in the byte right after.
const TOKEN_ACCOUNT_LEN: usize = 165;
const TOKEN_ACCOUNT_OWNER: usize = 32;
const ACCOUNT_TYPE_ACCOUNT: u8 = 2;

fn is_token_account_of(account: &AccountInfo, owner: &Pubkey) -> bool {
    if *account.owner != anchor_spl::token::ID && *account.owner != anchor_spl::token_2022::ID {
        return false;
    }
    let Ok(data) = account.try_borrow_data() else {
        return false;
    };
    let is_token_account = data.len() == TOKEN_ACCOUNT_LEN
        || (data.len() > TOKEN_ACCOUNT_LEN && data[TOKEN_ACCOUNT_LEN] == ACCOUNT_TYPE_ACCOUNT);
    is_token_account && data[TOKEN_ACCOUNT_OWNER..TOKEN_ACCOUNT_OWNER + 32] == owner.to_bytes()
}

#[inline(never)]
fn invoke_as<'info>(
    program: &AccountInfo<'info>,
    cpi: &[AccountInfo<'info>],
    data: Vec<u8>,
    margin: &Pubkey,
    signer_seeds: &[&[&[u8]]],
) -> Result<()> {
    let metas = cpi
        .iter()
        .map(|a| AccountMeta { pubkey: a.key(), is_signer: a.key == margin, is_writable: a.is_writable })
        .collect();
    let ix = Instruction { program_id: program.key(), accounts: metas, data };
    let mut infos = cpi.to_vec();
    infos.push(program.clone());
    invoke_signed(&ix, &infos, signer_seeds)?;
    Ok(())
}
