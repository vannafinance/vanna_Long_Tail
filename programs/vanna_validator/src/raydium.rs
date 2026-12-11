//! Raydium: a margin may swap an exact input through one AMM v4, CPMM or CLMM pool, and add liquidity to an AMM v4 or
//! CPMM pool or take it out, which gives and takes the pool's LP token. A CLMM position is an NFT instead of a token, so a
//! margin may only swap there.
//!
//! Every check rests on positions and bytes Raydium reads the same way. The pool is not checked here: the LP token has to
//! be one of the margin's own allowed tokens, Raydium itself holds the call to the least amounts in its data, and the
//! core checks the margin's health after it.
use crate::{permit, selector, u64_at, ValidatorError};
use anchor_lang::prelude::*;
use vanna_credit_layer::interface::CallPermit;

pub const AMM_V4: Pubkey = pubkey!("675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8");
pub const CPMM: Pubkey = pubkey!("CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C");
pub const CLMM: Pubkey = pubkey!("CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK");

/// AMM v4 is not an Anchor program: its instructions start with a one-byte tag.
pub const SWAP_BASE_IN_V2: u8 = 16;
pub const AMM_V4_DEPOSIT: u8 = 3;
pub const AMM_V4_WITHDRAW: u8 = 4;
pub const SWAP_BASE_INPUT: [u8; 8] = [143, 190, 90, 218, 196, 30, 51, 222];
pub const CPMM_DEPOSIT: [u8; 8] = [242, 35, 198, 137, 82, 225, 242, 182];
pub const CPMM_WITHDRAW: [u8; 8] = [183, 18, 70, 156, 148, 109, 161, 34];
pub const SWAP_V2: [u8; 8] = [43, 4, 237, 11, 26, 201, 30, 98];

pub fn amm_v4_permit(data: &[u8], accounts: &[Pubkey]) -> Result<CallPermit> {
    match (data.first(), data.len()) {
        // `SwapBaseInV2 { amount_in, minimum_amount_out }`, 8 accounts: token program, pool, authority, the pool's two
        // vaults, the margin's input vault (5, pays), its output vault (6, receives), the margin (7).
        (Some(&SWAP_BASE_IN_V2), 17) => {
            require!(accounts.len() == 8, ValidatorError::WrongAccountCount);
            permit(7, &[(5, u64_at(data, 1))], &[6])
        }
        // `Deposit { max_coin_amount, max_pc_amount, base_side, other_amount_min }`, 11 accounts: token program, pool,
        // authority, target orders, LP mint, the pool's two vaults, the margin's coin (7) and pc (8) vaults (pay), its LP
        // vault (9, receives), the margin (10).
        (Some(&AMM_V4_DEPOSIT), 33) => {
            require!(accounts.len() == 11, ValidatorError::WrongAccountCount);
            permit(10, &[(7, u64_at(data, 1)), (8, u64_at(data, 9))], &[9])
        }
        // `Withdraw { amount, min_coin_amount, min_pc_amount }`, 11 accounts: the same first seven, then the margin's LP
        // vault (7, pays), its coin (8) and pc (9) vaults (receive), the margin (10).
        (Some(&AMM_V4_WITHDRAW), 25) => {
            require!(accounts.len() == 11, ValidatorError::WrongAccountCount);
            permit(10, &[(7, u64_at(data, 1))], &[8, 9])
        }
        _ => err!(ValidatorError::CallNotAllowed),
    }
}

pub fn cpmm_permit(data: &[u8], accounts: &[Pubkey]) -> Result<CallPermit> {
    match (selector(data), data.len()) {
        // `swap_base_input(amount_in, minimum_amount_out)`, 13 accounts: the margin (0), authority, config, pool, the
        // margin's input vault (4, pays), its output vault (5, receives), then the pool's own.
        (Some(SWAP_BASE_INPUT), 24) => {
            require!(accounts.len() == 13, ValidatorError::WrongAccountCount);
            permit(0, &[(4, u64_at(data, 8))], &[5])
        }
        // `deposit(lp_token_amount, maximum_token_0_amount, maximum_token_1_amount)`, 13 accounts: the margin (0),
        // authority, pool, the margin's LP vault (3, receives), its token 0 (4) and token 1 (5) vaults (pay), then the
        // pool's own.
        (Some(CPMM_DEPOSIT), 32) => {
            require!(accounts.len() == 13, ValidatorError::WrongAccountCount);
            permit(0, &[(4, u64_at(data, 16)), (5, u64_at(data, 24))], &[3])
        }
        // `withdraw(lp_token_amount, minimum_token_0_amount, minimum_token_1_amount)`, 14 accounts: as `deposit`, with
        // the LP vault paying and the other two receiving, then the memo program.
        (Some(CPMM_WITHDRAW), 32) => {
            require!(accounts.len() == 14, ValidatorError::WrongAccountCount);
            permit(0, &[(3, u64_at(data, 8))], &[4, 5])
        }
        _ => err!(ValidatorError::CallNotAllowed),
    }
}

pub fn clmm_permit(data: &[u8], accounts: &[Pubkey]) -> Result<CallPermit> {
    // `swap_v2(amount, other_amount_threshold, sqrt_price_limit_x64, is_base_input)`, at least 13 accounts: the margin
    // (0), config, pool, the margin's input vault (3, pays), its output vault (4, receives), the pool's own, then tick
    // arrays. `is_base_input` must be true, or `amount` would be the output and the spend unbounded here.
    require!(selector(data) == Some(SWAP_V2) && data.len() == 41 && data[40] == 1, ValidatorError::CallNotAllowed);
    require!(accounts.len() >= 13, ValidatorError::WrongAccountCount);
    permit(0, &[(3, u64_at(data, 8))], &[4])
}
