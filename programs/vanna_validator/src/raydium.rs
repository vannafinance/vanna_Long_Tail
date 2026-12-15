//! Raydium: a margin may swap an exact input through one AMM v4, CPMM or CLMM pool, and add liquidity to a pool or take it
//! out. An AMM v4 or CPMM pool gives and takes its LP token for it. A CLMM pool keeps it in a position the margin holds the
//! NFT of: the margin may put liquidity in, take it out with the fees it earned, and close an empty position. It may not
//! open one, since Raydium has the signer pay for the new accounts and a margin cannot: the owner opens it empty, with the
//! NFT going to the margin.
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
pub const INCREASE_LIQUIDITY_V2: [u8; 8] = [133, 29, 89, 223, 69, 238, 176, 10];
pub const DECREASE_LIQUIDITY_V2: [u8; 8] = [58, 127, 188, 62, 79, 82, 196, 96];
pub const CLOSE_POSITION: [u8; 8] = [123, 134, 81, 0, 49, 68, 98, 98];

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
    match (selector(data), data.len()) {
        // `swap_v2(amount, other_amount_threshold, sqrt_price_limit_x64, is_base_input)`, at least 13 accounts: the
        // margin (0), config, pool, the margin's input vault (3, pays), its output vault (4, receives), the pool's own,
        // then tick arrays. `is_base_input` must be true, or `amount` would be the output and the spend unbounded here.
        (Some(SWAP_V2), 41) if data[40] == 1 => {
            require!(accounts.len() >= 13, ValidatorError::WrongAccountCount);
            permit(0, &[(3, u64_at(data, 8))], &[4])
        }
        // `increase_liquidity_v2(liquidity: u128, amount_0_max, amount_1_max, base_flag: Option<bool>)`, at least 15
        // accounts: the margin (0), its NFT account (1), pool, protocol position, the position, two tick arrays, the
        // margin's token 0 (7) and token 1 (8) vaults (pay), then the pool's own.
        (Some(INCREASE_LIQUIDITY_V2), 41 | 42) => {
            require!(accounts.len() >= 15, ValidatorError::WrongAccountCount);
            let call = permit(0, &[(7, u64_at(data, 24)), (8, u64_at(data, 32))], &[])?;
            Ok(CallPermit { position_nft: Some(1), ..call })
        }
        // `decrease_liquidity_v2(liquidity: u128, amount_0_min, amount_1_min)`, at least 16 accounts: the margin (0), its
        // NFT account (1), the position, pool, protocol position, the pool's two vaults, two tick arrays, the
        // margin's token 0 (9) and token 1 (10) vaults (receive), then the pool's own. It also pays out the fees earned.
        (Some(DECREASE_LIQUIDITY_V2), 40) => {
            require!(accounts.len() >= 16, ValidatorError::WrongAccountCount);
            Ok(CallPermit { position_nft: Some(1), ..permit(0, &[], &[9, 10])? })
        }
        // `close_position()`, at least 6 accounts: the margin (0, gets the rent back), the NFT's mint, the margin's NFT
        // account (2), the position. Raydium refuses it while the position holds liquidity or uncollected fees.
        (Some(CLOSE_POSITION), 8) => {
            require!(accounts.len() >= 6, ValidatorError::WrongAccountCount);
            Ok(CallPermit { position_nft: Some(2), ..permit(0, &[], &[])? })
        }
        _ => err!(ValidatorError::CallNotAllowed),
    }
}
