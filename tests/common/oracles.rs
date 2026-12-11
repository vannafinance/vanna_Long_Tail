use super::*;
use solana_account::Account as SvmAccount;
use vanna_oracle::{OraclePrice, PriceBook, PriceContext, PriceSource};

include!("../fixtures/oracles/snapshot.rs");

macro_rules! oracle_fixture {
    ($key:literal) => {
        ($key, include_bytes!(concat!("../fixtures/oracles/", $key, ".acct")).as_slice())
    };
}

pub const PYTH_USDC: &str = "Dpw1EAVrSB1ibxiDQyTAW6Zip3J4Btk2x4SgApQCeFbX";
pub const PYTH_USDT: &str = "HT2PLQBcG5EiCcNSaMHAjSgd9F98ecpATbk4Sk5oYuM";
pub const PYTH_SOL: &str = "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE";
pub const PYTH_JITOSOL: &str = "AxaxyeDT8JnWERSaTKvFXvPKkEdxnamKSqpWbsSjYg1g";
pub const PYTH_JUPUSD: &str = "AqSwMCZYnEdnGoFCSLtWVnWf4xyCJuePcztmYWq8SBwp";

pub(crate) const ORACLE_ACCOUNTS: [(&str, &[u8]); 14] = [
    oracle_fixture!("Dpw1EAVrSB1ibxiDQyTAW6Zip3J4Btk2x4SgApQCeFbX"),
    oracle_fixture!("HT2PLQBcG5EiCcNSaMHAjSgd9F98ecpATbk4Sk5oYuM"),
    oracle_fixture!("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE"),
    oracle_fixture!("AxaxyeDT8JnWERSaTKvFXvPKkEdxnamKSqpWbsSjYg1g"),
    oracle_fixture!("AqSwMCZYnEdnGoFCSLtWVnWf4xyCJuePcztmYWq8SBwp"),
    oracle_fixture!("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"),
    oracle_fixture!("Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"),
    oracle_fixture!("So11111111111111111111111111111111111111112"),
    oracle_fixture!("J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn"),
    oracle_fixture!("JuprjznTrTSp2UFa3ZBUFgwdAmtZCq4MQCwysN55USD"),
    oracle_fixture!("Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh"),
    oracle_fixture!("XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB"),
    oracle_fixture!("XsCPL9dNWBMvFtTmwcCA5v3xWPSMEBCszbQdiLLq6aN"),
    oracle_fixture!("XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp"),
];

pub fn key(s: &str) -> Pubkey {
    s.parse().unwrap()
}

pub fn fixture_account(key: &str) -> SvmAccount {
    let blob = ORACLE_ACCOUNTS.iter().find(|(k, _)| *k == key).expect("fixture").1;
    let owner = Pubkey::new_from_array(blob[..32].try_into().unwrap());
    let lamports = u64::from_le_bytes(blob[32..40].try_into().unwrap());
    SvmAccount { lamports, data: blob[41..].to_vec(), owner, executable: blob[40] == 1, rent_epoch: 0 }
}

pub fn load_oracle_fixtures(svm: &mut LiteSVM) {
    for (k, _) in ORACLE_ACCOUNTS {
        svm.set_account(key(k), fixture_account(k)).unwrap();
    }
    let mut clock = svm.get_sysvar::<Clock>();
    clock.unix_timestamp = ORACLE_SNAPSHOT_UNIX_TIMESTAMP;
    svm.set_sysvar(&clock);
}

pub struct MainnetAsset {
    pub name: &'static str,
    pub mint: Pubkey,
    pub token_program: Pubkey,
    pub decimals: u8,
    pub oracle: OracleConfig,
}

/// Mainnet tokens with a Pyth feed. The tokenized stocks have none in the snapshot: `load_xstock_feeds` writes one.
pub fn mainnet_assets() -> Vec<MainnetAsset> {
    let spl = anchor_spl::token::ID;
    let asset = |name, mint: &str, decimals, feed: &str, max_age_secs, twap_bps| MainnetAsset {
        name,
        mint: key(mint),
        token_program: spl,
        decimals,
        oracle: OracleConfig { pyth_price: key(feed), max_age_secs, max_twap_divergence_bps: twap_bps, max_confidence_bps: 200, ..OracleConfig::default() },
    };
    vec![
        asset("USDC", known_mints::USDC, 6, PYTH_USDC, 180, 300),
        asset("USDT", known_mints::USDT, 6, PYTH_USDT, 300, 300),
        asset("SOL", known_mints::WSOL, 9, PYTH_SOL, 120, 1_000),
        asset("JitoSOL", known_mints::JITOSOL, 9, PYTH_JITOSOL, 120, 1_000),
        asset("JupUSD", known_mints::JUPUSD, 6, PYTH_JUPUSD, 180, 300),
    ]
}

/// Mainnet's tokenized stocks, Token-2022 mints with issuer controls, each with a feed of its own at $200.
pub fn load_xstock_feeds(svm: &mut LiteSVM) -> Vec<MainnetAsset> {
    let now = svm.get_sysvar::<Clock>().unix_timestamp;
    let stocks = [("NVDAx", known_mints::NVDAX), ("TSLAx", known_mints::TSLAX), ("GOOGLx", known_mints::GOOGLX), ("AAPLx", known_mints::AAPLX)];
    (0x40u8..)
        .zip(stocks)
        .map(|(byte, (name, mint))| {
            set_pyth(svm, [byte; 32], 20_000_000_000, -8, now);
            MainnetAsset { name, mint: key(mint), token_program: TOKEN_2022, decimals: 8, oracle: pyth_oracle(&[byte; 32], 300, 200) }
        })
        .collect()
}

pub struct PricedAsset {
    pub mint: Pubkey,
    pub decimals: u8,
    pub oracle: OracleConfig,
}

pub fn asset_config_for(asset: &MainnetAsset) -> PricedAsset {
    PricedAsset { mint: asset.mint, decimals: asset.decimals, oracle: asset.oracle }
}

/// A price book holding `assets`, as the oracle's account would.
pub fn book_of(assets: &[&PricedAsset]) -> PriceBook {
    let mut book: PriceBook = bytemuck::Zeroable::zeroed();
    for asset in assets {
        book.upsert(PriceSource::new(asset.mint, asset.decimals, source_kind_of(&asset.oracle), asset.oracle)).unwrap();
    }
    book
}

/// `asset`'s price as the oracle would read it from `accounts` at `unix_timestamp`; `others` are the tokens it may be
/// priced through (a Kamino receipt's liquidity token).
pub fn price_offchain_among(asset: &PricedAsset, others: &[&PricedAsset], accounts: &[(Pubkey, SvmAccount)], unix_timestamp: i64) -> Result<OraclePrice> {
    let mut owned: Vec<(Pubkey, u64, Vec<u8>, Pubkey)> =
        accounts.iter().map(|(k, a)| (*k, a.lamports, a.data.clone(), a.owner)).collect();
    let infos: Vec<AccountInfo> = owned
        .iter_mut()
        .map(|(key, lamports, data, owner)| AccountInfo::new(key, false, false, lamports, data, owner, false))
        .collect();
    let book = book_of(&[others, &[asset]].concat());
    let prices = PriceContext { book: &book, accounts: &infos, now: unix_timestamp };
    prices.price_of(book.find(&asset.mint).unwrap())
}

pub fn price_offchain(asset: &PricedAsset, accounts: &[(Pubkey, SvmAccount)], unix_timestamp: i64) -> Result<OraclePrice> {
    price_offchain_among(asset, &[], accounts, unix_timestamp)
}
