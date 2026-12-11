use crate::common::*;
use crate::env::*;
use anchor_lang::prelude::*;
use litesvm::types::TransactionResult;
use solana_keypair::Keypair;
use solana_signer::Signer as SvmSigner;
use vanna_credit_layer::errors::VannaError;

const TOKEN_FEED: [u8; 32] = [9u8; 32];

struct Griefed {
    env: Env,
    feed: Pubkey,
    token: Pubkey,
    user: Keypair,
    margin: Pubkey,
    liquidator: Keypair,
}

fn griefed() -> Griefed {
    let mut env = setup();
    let now = env.now();
    let feed = set_pyth(&mut env.svm, TOKEN_FEED, 100_000_000, -8, now);
    let a = env.admin.pubkey();
    let admin = env.admin.insecure_clone();
    let token = create_mint(&mut env.svm, &admin, &a, 9);
    let oracle = pyth_oracle(&TOKEN_FEED, 300, 200);
    let ixs = ix_admin_register_asset_with(&a, &a, &token, &anchor_spl::token::ID, oracle, &[], UNCAPPED, true);
    send(&mut env.svm, &admin, &ixs, &[]).unwrap();
    // As on mainnet, the per-margin token limit is on before any margin opens: every margin tracks the tokens it
    // holds, so what a stranger sends it never counts.
    env.admin_send(&[ix_admin_set_token_limit(&a, 6)]).unwrap();

    let (user, margin) = env.user();
    let (sol, usdc) = (env.sol, env.usdc);
    env.deposit(&user, &sol, 10 * SOL).unwrap();
    // 10 SOL against 1,700 USDC taken out: opened with SOL at $220, since at $200 it is under the 1.25 borrow line.
    env.set_sol_price(22_000_000_000);
    let u = user.pubkey();
    let groups = health_groups(&env.svm, &u, &[usdc, sol, token], Some(&usdc), Some(&usdc));
    let oracles = [env.sol_price, env.usdc_price, feed];
    let borrow = ix_user_borrow(&u, &margin, &usdc, 1_700 * USDC, u128::MAX, &with_oracles(groups, &oracles));
    send(&mut env.svm, &user, &[borrow], &[]).unwrap();
    env.give(&u, &usdc, 0);
    let groups = health_groups(&env.svm, &u, &[usdc, sol, token], Some(&usdc), None);
    let take_loan_out = ix_user_withdraw_collateral(&u, &margin, &usdc, 1_700 * USDC, 0, &with_oracles(groups, &oracles));
    send(&mut env.svm, &user, &[take_loan_out], &[]).unwrap();

    let donor = funded_keypair(&mut env.svm);
    let source = env.give(&donor.pubkey(), &token, 1);
    let vault = margin_vault_ata(&margin, &token);
    let donate = [
        ix_create_vault(&donor.pubkey(), &margin, &token, &anchor_spl::token::ID),
        spl_token_interface::instruction::transfer(&spl_token_interface::ID, &source, &vault, &donor.pubkey(), &[], 1).unwrap(),
    ];
    send(&mut env.svm, &donor, &donate, &[]).unwrap();
    env.set_sol_price(15_000_000_000);
    let (liquidator, _, _) = env.liquidator(5_000 * USDC);
    Griefed { env, feed, token, user, margin, liquidator }
}

impl Griefed {
    fn set_token_price(&mut self, price: i64) {
        let now = self.env.now();
        set_pyth(&mut self.env.svm, TOKEN_FEED, price, -8, now);
    }

    fn liquidate(&mut self) -> TransactionResult {
        let (usdc, sol, token) = (self.env.usdc, self.env.sol, self.token);
        let oracles = [self.env.sol_price, self.env.usdc_price, self.feed];
        let ixs = close_out_ixs(&self.env.svm, &self.liquidator.pubkey(), &self.user.pubkey(), &[usdc, sol, token], &oracles);
        let liquidator = self.liquidator.insecure_clone();
        send(&mut self.env.svm, &liquidator, &ixs, &[])
    }
}

#[test]
fn o01_one_unit_of_a_token_whose_feed_reads_zero_cannot_block_a_liquidation() {
    let mut griefed = griefed();
    griefed.set_token_price(100_000_000);
    griefed.liquidate().expect("baseline: a live feed lets the liquidation through");

    let mut griefed = self::griefed();
    griefed.set_token_price(0);
    let res = griefed.liquidate();
    assert!(
        res.is_ok(),
        "O-01: anyone can send one base unit of a token to a margin, and while that token's feed reads zero the whole valuation reverts, so this margin with $1,500 of live SOL cannot be liquidated: {}",
        res.err().map_or(String::new(), |f| format!("{:?}", f.err))
    );
}

#[test]
fn a_held_token_with_no_price_holds_a_close_out_until_the_admin_delists_it() {
    let mut griefed = griefed();
    let (token, u, margin) = (griefed.token, griefed.user.pubkey(), griefed.margin);
    let user = griefed.user.insecure_clone();
    griefed.env.give(&u, &token, 5 * SOL);
    // The owner holds it from while the margin was healthy: one a close-out could take accepts no new token.
    let (usdc, sol) = (griefed.env.usdc, griefed.env.sol);
    let oracles = [griefed.env.sol_price, griefed.env.usdc_price, griefed.feed];
    let mut deposit = ix_user_deposit_collateral(&u, &margin, &token, 5 * SOL);
    deposit.accounts.extend(with_oracles(held_groups(&griefed.env.svm, &u, &[usdc, sol, token]), &oracles));
    assert_vanna_error(send(&mut griefed.env.svm, &user, &[deposit.clone()], &[]), VannaError::HealthTooLow);
    griefed.env.set_sol_price(20_000_000_000);
    send(&mut griefed.env.svm, &user, &[deposit], &[]).unwrap();
    griefed.env.set_sol_price(15_000_000_000);
    griefed.set_token_price(0);
    assert_vanna_error(griefed.liquidate(), VannaError::UnpricedCollateral);

    let a = griefed.env.admin.pubkey();
    griefed.env.admin_send(&[ix_admin_set_token_allowed(&a, &token, false)]).unwrap();
    griefed.liquidate().expect("without the unpriced token the margin is seized");
    assert_eq!(token_balance(&griefed.env.svm, &margin_vault_ata(&margin, &griefed.env.sol)), 0);
    assert_eq!(token_balance(&griefed.env.svm, &margin_vault_ata(&margin, &token)), 5 * SOL + 1, "the owner keeps the delisted token");
}
