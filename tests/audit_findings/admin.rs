use crate::common::*;
use crate::env::*;
use anchor_lang::prelude::*;
use anchor_spl::token_2022::spl_token_2022;
use serde_json::Value;
use solana_keypair::Keypair;
use solana_signer::Signer as SvmSigner;
use solana_system_interface::instruction::create_account;
use spl_token_2022::extension::ExtensionType;

const DEPLOY_CONFIG: &str = include_str!("../../scripts/config/fork.json");

fn names(value: &Value, keep: impl Fn(&Value) -> bool) -> Vec<String> {
    let mut names: Vec<String> = value.as_object().unwrap().iter().filter(|(_, v)| keep(v)).map(|(k, _)| k.clone()).collect();
    names.sort();
    names
}

#[test]
fn a01_the_deploy_config_accepts_the_issuer_controls_its_mints_really_have() {
    let config: Value = serde_json::from_str(DEPLOY_CONFIG).unwrap();
    // These live mints carry a freeze authority; the deploy is refused with IssuerControlsNotAccepted unless the config
    // accepts it. check-config reads the live mints.
    for name in ["usdc", "usdt"] {
        assert_eq!(config["assets"][name]["acceptIssuerControls"].as_bool(), Some(true), "A-01: {name} has issuer controls");
    }
}

#[test]
fn the_deploy_config_lists_exactly_the_launch_markets() {
    let config: Value = serde_json::from_str(DEPLOY_CONFIG).unwrap();
    let assets = &config["assets"];
    let deposited = |a: &Value| a["collateral"].as_bool() == Some(true) && a["deposit"].as_bool() != Some(false);
    let stocks = [
        ("crclx", "XsueG8BtpquVJX9LVLLEGuViXUungE6WmK5YZ3p3bd1"),
        ("gldx", "Xsv9hRk1z5ystj9MhnA7Lq4vjSsLwzL2nxrwmwtD3re"),
        ("qqqx", "Xs8S1uUs1zvS2p7iwtsG3b6fkhpvmwz4GYU3gWAmWHZ"),
        ("spyx", "XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W"),
    ];
    assert_eq!(names(assets, deposited), ["crclx", "gldx", "jup", "qqqx", "spyx", "usdc", "usdt", "wsol"], "the collateral allow-list");
    // The LP token of one Raydium pool, which only enters a margin when it adds liquidity.
    let lp_pools = [("sol-usdc-lp", "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2")];
    assert_eq!(names(assets, |a| a["oracle"]["lp"].is_object()), lp_pools.map(|(name, _)| name), "the LP tokens");
    for (name, pool) in lp_pools {
        let (asset, lp) = (&assets[name], &assets[name]["oracle"]["lp"]);
        assert_eq!([&lp["pool"], &lp["program"]], [pool, "raydium-amm-v4"], "{name}");
        assert_eq!([&asset["collateral"], &asset["deposit"]], [true, false], "{name} is collateral and is never deposited");
    }
    assert_eq!(names(assets, |_| true).len(), 8 + lp_pools.len(), "nothing else is registered");
    // A symbol is only a label: the mint is what the deploy registers.
    let tokens = [("jup", feeds::JUP_MINT), ("usdc", feeds::USDC_MINT), ("usdt", feeds::USDT_MINT), ("wsol", feeds::SOL_MINT)];
    for (name, mint) in tokens.map(|(name, mint)| (name, mint.to_string())).iter().map(|(name, mint)| (*name, mint.as_str())).chain(stocks) {
        assert_eq!(assets[name]["mint"].as_str(), Some(mint), "{name}");
        let (oracle, by_pyth) = (&assets[name]["oracle"], ["usdc", "usdt", "wsol"].contains(&name));
        let quote_only = oracle["coingecko"]["quoteOnly"].as_bool() == Some(true);
        assert_eq!(oracle["coingecko"].is_object() && !quote_only, !by_pyth, "{name}: Pyth or CoinGecko prices it");
        let pyth = if quote_only { &oracle["coingecko"]["reference"] } else { oracle };
        assert_eq!(pyth["pyth"].is_string(), by_pyth, "{name}: a Pyth feed prices it");
    }
    // The stocks' pools trade against USDC, and their check values it by a feed the keeper posts.
    assert_eq!(names(assets, |a| a["oracle"]["coingecko"]["quoteOnly"].as_bool() == Some(true)), ["usdc"]);
    for (name, _) in stocks {
        assert_eq!(assets[name]["oracle"]["coingecko"]["pool"].as_bool(), Some(true), "{name}'s price is checked against its pool");
        assert_eq!(assets[name]["weightBps"].as_u64(), Some(8_500), "{name} counts at 85%: its market can be shut while it trades here");
    }
    // JUP's deepest pool on Raydium holds too little to check anything with, so Pyth does.
    let jup = &assets["jup"]["oracle"]["coingecko"];
    assert!(jup.get("pool").is_none() && jup["reference"]["pyth"].is_string(), "JUP's price is checked against Pyth");
    // An asset is borrowable exactly when it has a pool, whose status switches borrowing: there is no per-asset flag.
    assert_eq!(names(&config["pools"], |_| true), ["usdc", "usdt", "wsol"], "the Earn pools, the only borrowable assets");
    assert!(names(assets, |a| a.get("borrow").is_some()).is_empty(), "no asset carries a borrow flag");
    let mut integrations: Vec<&str> = config["integrations"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
    integrations.sort();
    let venues = ["jupiter", "raydium-amm-v4", "raydium-clmm", "raydium-cpmm", "titan"];
    assert_eq!(integrations, venues, "the programs `margin_execute` may call, and no other");
    assert!(config.get("venues").is_none(), "no perp or options venue");
    assert_eq!(config["protocol"]["maxTokensPerMargin"].as_u64(), Some(5), "the token limit stays on: it bounds a close-out");
    let lines = ["healthLineBps", "borrowLineBps", "maxLeverageBps"].map(|key| config["protocol"][key].as_u64().unwrap());
    assert_eq!(lines, [11_000, 14_500, 30_000], "liquidated at 1.10, no action below 1.45, borrows up to 3x");
}

#[test]
fn a01_a_mint_with_a_freeze_authority_really_is_refused_without_acceptance() {
    let mut env = setup();
    let admin = env.admin.insecure_clone();
    let a = admin.pubkey();
    let mint = Keypair::new();
    let rent = env.svm.minimum_balance_for_rent_exemption(82);
    let ixs = [
        create_account(&a, &mint.pubkey(), rent, 82, &spl_token_interface::ID),
        spl_token_interface::instruction::initialize_mint2(&spl_token_interface::ID, &mint.pubkey(), &a, Some(&a), 6).unwrap(),
    ];
    send(&mut env.svm, &admin, &ixs, &[&mint]).unwrap();
    let mint = mint.pubkey();
    let feed = env.usdc_price;
    let oracle = pyth_oracle(&USDC_FEED, 3_600, 1_000);
    let refused = [
        ix_set_price_source(&a, &mint, oracle, &[]),
        ix_register_token_with(&a, &a, &mint, &anchor_spl::token::ID, &[feed], UNCAPPED, true, false),
    ];
    assert_vanna_error(send(&mut env.svm, &admin, &refused, &[]), vanna_credit_layer::errors::VannaError::IssuerControlsNotAccepted);
}

#[test]
fn a02_a_token_2022_mint_cannot_be_registered_under_the_classic_program() {
    let mut env = setup();
    let admin = env.admin.insecure_clone();
    let a = admin.pubkey();
    let mint = Keypair::new();
    let len = ExtensionType::try_calculate_account_len::<spl_token_2022::state::Mint>(&[ExtensionType::NonTransferable]).unwrap();
    let rent = env.svm.minimum_balance_for_rent_exemption(len);
    let ixs = [
        create_account(&a, &mint.pubkey(), rent, len as u64, &TOKEN_2022),
        spl_token_2022::instruction::initialize_non_transferable_mint(&TOKEN_2022, &mint.pubkey()).unwrap(),
        spl_token_2022::instruction::initialize_mint2(&TOKEN_2022, &mint.pubkey(), &a, None, 6).unwrap(),
    ];
    send(&mut env.svm, &admin, &ixs, &[&mint]).unwrap();
    let mint = mint.pubkey();
    let feed = env.usdc_price;
    let oracle = pyth_oracle(&USDC_FEED, 3_600, 1_000);
    let register = [
        ix_set_price_source(&a, &mint, oracle, &[]),
        ix_register_token_with(&a, &a, &mint, &anchor_spl::token::ID, &[feed], UNCAPPED, true, false),
    ];
    let registered = send(&mut env.svm, &admin, &register, &[]);
    let delist = env.admin_send(&[ix_admin_set_token_allowed(&a, &mint, false)]);
    assert!(
        registered.is_err(),
        "A-02: a non-transferable Token-2022 mint passed screening because the admin named the classic program. It is now an unusable allowed token, and taking it off the list fails too: {}",
        delist.err().map_or("delist worked".to_string(), |f| format!("{:?}", f.err))
    );
}

#[test]
fn a03_an_immutable_program_cannot_be_initialized_by_a_stranger() {
    let mut svm = setup_svm();
    let stranger = funded_keypair(&mut svm);
    let key = program_data_address();
    let account = svm.get_account(&key).expect("program data");
    assert_eq!(account.data[12], 0, "this deployment has no upgrade authority");
    let s = stranger.pubkey();
    let res = send(&mut svm, &stranger, &[ix_initialize_protocol(&s, &s, &s, 8)], &[]);
    assert!(res.is_err(), "A-03: with no upgrade authority any wallet can initialize and become admin and treasury; safe only if initialization always happens before the program is made immutable");
}
