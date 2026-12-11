//! Titan: a margin may swap an exact input through `swap_route_v3`, with no provider fee.
use crate::{permit, u64_at, ValidatorError};
use anchor_lang::prelude::*;
use vanna_credit_layer::interface::CallPermit;

pub const TITAN: Pubkey = pubkey!("T1TANpTeScyeqVzzgNViGDNrkQ6qHz9KrSBS4aNXvGT");

pub const SWAP_ROUTE_V3: u8 = 42;
/// `KEEP_OUTPUT_WSOL | KEEP_INPUT_ACCOUNT`: neither of the margin's vaults may be closed.
pub const KEEP_ACCOUNTS: u8 = 3;

const AMOUNT: usize = 2;
const PROVIDER_FEE: usize = 21;
const FIXED_LEN: usize = 24;
const FIXED_ACCOUNTS: usize = 12;

/// Tag, config, amount (u64), expected output (u64), slippage bps (u16), mint count, provider fee (u16), then the route.
/// At least 12 accounts: the margin as payer (0) and user (1), Titan's atlas, the margin's input vault (3, pays), its
/// output vault (4, receives), four programs, then the fee account, the ledger and the slippage receiver (9 to 11:
/// unset, passed as Titan's own id), then the route's.
pub fn permit_for(data: &[u8], accounts: &[Pubkey]) -> Result<CallPermit> {
    require!(
        data.len() >= FIXED_LEN
            && data[0] == SWAP_ROUTE_V3
            && data[1] == KEEP_ACCOUNTS
            && data[PROVIDER_FEE..PROVIDER_FEE + 2] == [0, 0],
        ValidatorError::CallNotAllowed
    );
    require!(accounts.len() >= FIXED_ACCOUNTS, ValidatorError::WrongAccountCount);
    require!(accounts[9..12].iter().all(|key| *key == TITAN), ValidatorError::InvalidCallAccounts);
    Ok(CallPermit { margin_indexes: vec![0, 1], ..permit(0, &[(3, u64_at(data, AMOUNT))], &[4])? })
}
