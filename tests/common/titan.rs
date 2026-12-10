use super::jupiter::{POOL, POOL_ORACLE, POOL_TICK_ARRAYS, POOL_VAULT_SOL, POOL_VAULT_USDC, WHIRLPOOL};
use super::kamino::{MAINNET_USDC, NATIVE_MINT};
use super::*;
use anchor_lang::solana_program::instruction::AccountMeta;

pub const TITAN: Pubkey = pubkey!("T1TANpTeScyeqVzzgNViGDNrkQ6qHz9KrSBS4aNXvGT");
pub const ATLAS: Pubkey = pubkey!("D5YqVMoSxnqeZAKAUUE1Dm3bmjtdxQ5DCF356ozqN9cM");
pub const ATLAS_WSOL: Pubkey = pubkey!("EW9diL91VgHY5i9qYScz53W3PihQPSnPoMtAKCo1Bs7J");
pub const ATLAS_USDC: Pubkey = pubkey!("3nnVbsCfN1mwUk2XSLCnjzY3bDDTdzpnKjvRmd8nESS2");
pub const MEMO: Pubkey = pubkey!("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

pub const SWAP_ROUTE_V3: u8 = 42;
pub const CONFIG: u8 = 3;
const WHIRLPOOLS: u8 = 2;
const WHIRLPOOL_HOP_ACCOUNTS: u8 = 16;

#[derive(Clone, Copy)]
pub struct RouteArgs {
    pub sell_sol: bool,
    pub config: u8,
    pub amount: u64,
    pub expected_amount_out: u64,
    pub slippage_threshold_bps: u16,
    pub fee_centi_bps: u16,
}

impl RouteArgs {
    pub fn exact_in(amount: u64) -> Self {
        Self { sell_sol: true, config: CONFIG, amount, expected_amount_out: 1, slippage_threshold_bps: 0, fee_centi_bps: 0 }
    }

    pub fn buy_sol(amount: u64) -> Self {
        Self { sell_sol: false, ..Self::exact_in(amount) }
    }
}

pub fn route_data(args: RouteArgs) -> Vec<u8> {
    let mut data = vec![SWAP_ROUTE_V3, args.config];
    data.extend_from_slice(&args.amount.to_le_bytes());
    data.extend_from_slice(&args.expected_amount_out.to_le_bytes());
    data.extend_from_slice(&args.slippage_threshold_bps.to_le_bytes());
    data.push(2);
    data.extend_from_slice(&args.fee_centi_bps.to_le_bytes());
    data.push(0);
    data.extend_from_slice(&1u32.to_le_bytes());
    data.extend_from_slice(&[WHIRLPOOLS, u8::from(args.sell_sol), 0, 1]);
    data.extend_from_slice(&1_000_000_000u32.to_le_bytes());
    data.push(WHIRLPOOL_HOP_ACCOUNTS);
    data
}

pub fn route_accounts(user: &Pubkey, source: &Pubkey, destination: &Pubkey, sell_sol: bool) -> Vec<AccountMeta> {
    let token = spl_token_interface::ID;
    let (atlas_in, atlas_out, mint_in, mint_out) = match sell_sol {
        true => (ATLAS_WSOL, ATLAS_USDC, NATIVE_MINT, MAINNET_USDC),
        false => (ATLAS_USDC, ATLAS_WSOL, MAINNET_USDC, NATIVE_MINT),
    };
    let mut metas = vec![
        AccountMeta::new(*user, false),
        AccountMeta::new(*user, false),
        AccountMeta::new_readonly(ATLAS, false),
        AccountMeta::new(*source, false),
        AccountMeta::new(*destination, false),
        AccountMeta::new_readonly(token, false),
        AccountMeta::new_readonly(anchor_spl::token_2022::ID, false),
        AccountMeta::new_readonly(anchor_lang::system_program::ID, false),
        AccountMeta::new_readonly(anchor_spl::associated_token::ID, false),
        AccountMeta::new_readonly(TITAN, false),
        AccountMeta::new_readonly(TITAN, false),
        AccountMeta::new_readonly(TITAN, false),
        AccountMeta::new(atlas_in, false),
        AccountMeta::new(atlas_out, false),
        AccountMeta::new_readonly(mint_in, false),
        AccountMeta::new_readonly(mint_out, false),
        AccountMeta::new_readonly(token, false),
        AccountMeta::new_readonly(token, false),
        AccountMeta::new_readonly(MEMO, false),
        AccountMeta::new_readonly(ATLAS, false),
        AccountMeta::new(POOL, false),
        AccountMeta::new_readonly(NATIVE_MINT, false),
        AccountMeta::new_readonly(MAINNET_USDC, false),
        AccountMeta::new(ATLAS_WSOL, false),
        AccountMeta::new(POOL_VAULT_SOL, false),
        AccountMeta::new(ATLAS_USDC, false),
        AccountMeta::new(POOL_VAULT_USDC, false),
    ];
    metas.extend(POOL_TICK_ARRAYS.iter().map(|t| AccountMeta::new(*t, false)));
    metas.push(AccountMeta::new(POOL_ORACLE, false));
    metas.push(AccountMeta::new_readonly(WHIRLPOOL, false));
    metas
}

pub fn titan_direct_ix(data: Vec<u8>, mut accounts: Vec<AccountMeta>, signer: &Pubkey) -> Instruction {
    for meta in accounts.iter_mut().filter(|m| m.pubkey == *signer) {
        meta.is_signer = true;
    }
    Instruction { program_id: TITAN, accounts, data }
}
