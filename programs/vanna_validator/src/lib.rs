//! Vanna's validator: which calls a margin may make to an outside program. Each program a margin may call has its own
//! module that knows that program's instructions; any other program, or any other instruction, is refused. For an allowed call the module names the account the margin signs as,
//! the margin's vaults the call pays from (and at most how much of each) and the vaults it pays into. The core then holds
//! the call to exactly that, and checks health after it.
pub mod jupiter;
pub mod kamino;
pub mod raydium;
pub mod titan;

use anchor_lang::prelude::*;
use vanna_credit_layer::interface::{CallContext, CallPermit};

declare_id!("AYCQpHukxSvz4bsGWpyZwGB8fYx59g7ydQ7hjdvoLtFR");

#[program]
pub mod vanna_validator {
    use super::*;

    /// The permit for one call, from the module of the program it calls. The call's accounts come by key in
    /// `context`, which is all a module reads.
    pub fn review_call(_ctx: Context<ReviewCall>, context: CallContext) -> Result<CallPermit> {
        let (data, accounts) = (&context.data, &context.accounts);
        match context.target_program {
            jupiter::JUPITER => jupiter::permit_for(data, accounts),
            kamino::KLEND => kamino::permit_for(data, accounts),
            titan::TITAN => titan::permit_for(data, accounts),
            raydium::AMM_V4 => raydium::amm_v4_permit(data, accounts),
            raydium::CPMM => raydium::cpmm_permit(data, accounts),
            raydium::CLMM => raydium::clmm_permit(data, accounts),
            _ => err!(ValidatorError::UnknownProgram),
        }
    }
}

#[derive(Accounts)]
pub struct ReviewCall {}

/// A call the margin signs at `margin`. It pays from each `spent` vault at most the amount beside it, and into the
/// `received` ones.
pub(crate) fn permit(margin: u16, spent: &[(u16, u64)], received: &[u16]) -> Result<CallPermit> {
    require!(spent.iter().all(|(_, amount)| *amount > 0), ValidatorError::ZeroAmount);
    Ok(CallPermit {
        margin_indexes: vec![margin],
        tokens_in: received.to_vec(),
        tokens_out: spent.iter().map(|(vault, _)| *vault).collect(),
        max_spent: spent.iter().map(|(_, amount)| *amount).collect(),
        position_nft: None,
    })
}

/// The instruction's 8-byte selector, if it has one.
pub(crate) fn selector(data: &[u8]) -> Option<[u8; 8]> {
    data.get(..8)?.try_into().ok()
}

pub(crate) fn u64_at(data: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(data[at..at + 8].try_into().unwrap())
}

#[error_code]
pub enum ValidatorError {
    #[msg("This call is not allowed")]
    CallNotAllowed,
    #[msg("Call accounts do not match the allowed layout")]
    InvalidCallAccounts,
    #[msg("Call has the wrong number of accounts")]
    WrongAccountCount,
    #[msg("Amount must be greater than zero")]
    ZeroAmount,
    #[msg("A margin may not call this program")]
    UnknownProgram,
}
