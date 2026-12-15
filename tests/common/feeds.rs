//! The oracle's CoinGecko price feeds: their instructions, and mainnet pools to check posts against.
use super::*;
use solana_account::Account as SvmAccount;
use vanna_oracle::{FeedConfig, PoolKind, PriceFeed, PRICE_FEED_SEED};

include!("../fixtures/pools/snapshot.rs");

pub const USDC_MINT: Pubkey = pubkey!("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
pub const USDT_MINT: Pubkey = pubkey!("Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB");
pub const SOL_MINT: Pubkey = pubkey!("So11111111111111111111111111111111111111112");
pub const BOME_MINT: Pubkey = pubkey!("ukHH6c7mMyiWCf1b9pnWe25TSpkDDt3H5pQZgZ74J82");
pub const WIF_MINT: Pubkey = pubkey!("EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm");
pub const JUP_MINT: Pubkey = pubkey!("JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN");
pub const RAY_MINT: Pubkey = pubkey!("4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R");
/// Tokenized gold, a Token-2022 mint with every control its issuer keeps.
pub const GLDX_MINT: Pubkey = pubkey!("Xsv9hRk1z5ystj9MhnA7Lq4vjSsLwzL2nxrwmwtD3re");
pub const POPCAT_MINT: Pubkey = pubkey!("7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr");

/// The stablecoin band, $0.98 to $1.02.
pub const PEG_BAND: (u64, u64) = (980_000_000, 1_020_000_000);

pub fn price_feed_pda(mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[PRICE_FEED_SEED, mint.as_ref()], &ORACLE).0
}

/// The deploy config's settings, with no band, pool or reference.
pub fn feed_config(keeper: &Pubkey) -> FeedConfig {
    FeedConfig {
        authority: *keeper,
        max_staleness_s: 120,
        max_dev_bps: 300,
        ema_alpha_bps: 2_000,
        min_price_usd_e9: 0,
        max_price_usd_e9: 0,
        pool_kind: PoolKind::None,
        pool: Pubkey::default(),
        reference: OracleConfig::default(),
    }
}

fn oracle_ix(accounts: Vec<AccountMeta>, extra: &[Pubkey], data: Vec<u8>) -> Instruction {
    let accounts = accounts.into_iter().chain(oracle_metas(extra)).collect();
    Instruction { program_id: ORACLE, accounts, data }
}

pub fn ix_open_price_feed(admin: &Pubkey, mint: &Pubkey, config: FeedConfig) -> Instruction {
    let accounts = vanna_oracle::accounts::OpenPriceFeed {
        admin: *admin,
        payer: *admin,
        protocol_config: protocol_config_pda().0,
        mint: *mint,
        price_feed: price_feed_pda(mint),
        system_program: anchor_lang::system_program::ID,
    };
    let reference: Vec<Pubkey> = config.reference.accounts().collect();
    oracle_ix(accounts.to_account_metas(None), &reference, vanna_oracle::instruction::OpenPriceFeed { config }.data())
}

fn set_feed_accounts(admin: &Pubkey, mint: &Pubkey) -> Vec<AccountMeta> {
    vanna_oracle::accounts::SetPriceFeed { admin: *admin, protocol_config: protocol_config_pda().0, price_feed: price_feed_pda(mint) }
        .to_account_metas(None)
}

pub fn ix_set_price_feed(admin: &Pubkey, mint: &Pubkey, config: FeedConfig) -> Instruction {
    let reference: Vec<Pubkey> = config.reference.accounts().collect();
    oracle_ix(set_feed_accounts(admin, mint), &reference, vanna_oracle::instruction::SetPriceFeed { config }.data())
}

pub fn ix_pause_price_feed(admin: &Pubkey, mint: &Pubkey, paused: bool) -> Instruction {
    oracle_ix(set_feed_accounts(admin, mint), &[], vanna_oracle::instruction::PausePriceFeed { paused }.data())
}

/// `checks`: the accounts the feed's checks read.
pub fn ix_update_price(keeper: &Pubkey, mint: &Pubkey, price_usd_e9: u64, source_ts: i64, checks: &[Pubkey]) -> Instruction {
    let accounts = vanna_oracle::accounts::UpdatePrice { authority: *keeper, price_feed: price_feed_pda(mint) };
    let data = vanna_oracle::instruction::UpdatePrice { mint: *mint, price_usd_e9, source_ts }.data();
    oracle_ix(accounts.to_account_metas(None), checks, data)
}

pub fn ix_read_price(mint: &Pubkey) -> Instruction {
    let accounts = vanna_oracle::accounts::ReadPrice { price_feed: price_feed_pda(mint) };
    oracle_ix(accounts.to_account_metas(None), &[], vanna_oracle::instruction::ReadPrice { _mint: *mint }.data())
}

pub fn fetch_price_feed(svm: &LiteSVM, mint: &Pubkey) -> PriceFeed {
    let data = svm.get_account(&price_feed_pda(mint)).expect("price feed").data;
    PriceFeed::try_deserialize(&mut data.as_slice()).unwrap()
}

/// CoinGecko's price of a token when the pools were read.
pub fn coingecko_price(mint: &Pubkey) -> u64 {
    COINGECKO_PRICES_E9.iter().find(|(key, _)| *key == mint.to_string()).expect("a sampled token").1
}

/// Every account in `fixtures/pools`, at the moment they were read. Each file is an owner, lamports, the executable
/// flag, then the data.
pub fn load_pool_fixtures(svm: &mut LiteSVM) {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/pools");
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().is_some_and(|extension| extension == "acct") {
            let key: Pubkey = path.file_stem().unwrap().to_str().unwrap().parse().unwrap();
            let blob = std::fs::read(&path).unwrap();
            let account = SvmAccount {
                owner: Pubkey::new_from_array(blob[..32].try_into().unwrap()),
                lamports: u64::from_le_bytes(blob[32..40].try_into().unwrap()),
                executable: blob[40] == 1,
                data: blob[41..].to_vec(),
                rent_epoch: 0,
            };
            svm.set_account(key, account).unwrap();
        }
    }
    let mut clock = svm.get_sysvar::<Clock>();
    clock.unix_timestamp = POOL_SNAPSHOT_UNIX_TIMESTAMP;
    svm.set_sysvar(&clock);
}
