mod common;

use anchor_lang::prelude::*;
use anchor_lang::solana_program::clock::Clock;
use common::*;
use litesvm::LiteSVM;
use solana_keypair::Keypair;
use solana_signer::Signer as SvmSigner;
use vanna_credit_layer::constants::MIN_INITIAL_SHARES;
use vanna_credit_layer::errors::VannaError;

/// The protocol with USDC and wrapped SOL registered, a pool for each, and their Pyth prices.
struct Market {
    svm: LiteSVM,
    admin: Keypair,
    usdc_mint: Pubkey,
    wsol_mint: Pubkey,
    oracles: [Pubkey; 2],
}

fn market() -> Market {
    let mut svm = setup_svm();
    let admin = funded_keypair(&mut svm);
    let treasury = Pubkey::new_unique();

    set_upgrade_authority(&mut svm, &admin.pubkey());
    let res = send(&mut svm, &admin, &[ix_initialize_protocol(&admin.pubkey(), &treasury, &admin.pubkey(), 8)], &[]);
    assert!(res.is_ok(), "initialize_protocol failed: {res:?}");

    let usdc_mint = create_mint(&mut svm, &admin, &admin.pubkey(), USDC_DECIMALS);
    let wsol_mint = create_mint(&mut svm, &admin, &admin.pubkey(), WSOL_DECIMALS);

    let now = svm.get_sysvar::<Clock>().unix_timestamp;
    let usdc_price_update = set_pyth(&mut svm, USDC_FEED, USDC_PRICE, -8, now);
    let wsol_price_update = set_pyth(&mut svm, WSOL_FEED, WSOL_PRICE, -8, now);
    let oracles = [usdc_price_update, wsol_price_update];

    let res = send(
        &mut svm,
        &admin,
        &ix_admin_register_asset(&admin.pubkey(), &admin.pubkey(), &usdc_mint, USDC_FEED, UNCAPPED, 1_000, 3_600, true),
        &[],
    );
    assert!(res.is_ok(), "register USDC failed: {res:?}");

    let res = send(
        &mut svm,
        &admin,
        &ix_admin_register_asset(&admin.pubkey(), &admin.pubkey(), &wsol_mint, WSOL_FEED, UNCAPPED, 1_000, 3_600, true),
        &[],
    );
    assert!(res.is_ok(), "register WSOL failed: {res:?}");

    let res = send(
        &mut svm,
        &admin,
        &[ix_admin_initialize_reserve(&admin.pubkey(), &admin.pubkey(), &usdc_mint, DEFAULT_RATE_CURVE, 1_000, UNCAPPED, UNCAPPED, 0)],
        &[],
    );
    assert!(res.is_ok(), "init USDC reserve failed: {res:?}");

    let res = send(
        &mut svm,
        &admin,
        &[ix_admin_initialize_reserve(&admin.pubkey(), &admin.pubkey(), &wsol_mint, DEFAULT_RATE_CURVE, 1_000, UNCAPPED, UNCAPPED, 0)],
        &[],
    );
    assert!(res.is_ok(), "init WSOL reserve failed: {res:?}");
    Market { svm, admin, usdc_mint, wsol_mint, oracles }
}

#[test]
fn full_protocol_flow() {
    let Market { mut svm, admin, usdc_mint, wsol_mint, oracles } = market();
    let lender = funded_keypair(&mut svm);
    mint_to_wallet(&mut svm, &admin, &usdc_mint, &admin, &lender.pubkey(), 1_000_000 * 10u64.pow(6));

    let res = send(&mut svm, &lender, &[ix_lender_supply(&lender.pubkey(), &usdc_mint, 500_000 * 10u64.pow(6), 1)], &[]);
    assert!(res.is_ok(), "lender_supply failed: {res:?}");

    let (reserve_usdc, _) = reserve_pda(&usdc_mint);
    let usdc_reserve_vault = get_associated_token_address(&reserve_usdc, &usdc_mint);
    assert_eq!(token_balance(&svm, &usdc_reserve_vault), 500_000 * 10u64.pow(6));

    let borrower = funded_keypair(&mut svm);
    mint_to_wallet(&mut svm, &admin, &wsol_mint, &admin, &borrower.pubkey(), 100 * 10u64.pow(9));

    let (margin, _) = margin_pda(&borrower.pubkey());
    let res = send(&mut svm, &borrower, &[ix_user_create_margin(&borrower.pubkey(), &borrower.pubkey())], &[]);
    assert!(res.is_ok(), "user_create_margin failed: {res:?}");

    let deposit_amount = 10 * 10u64.pow(9);
    let res = send(&mut svm, &borrower, &[ix_user_deposit_collateral(&borrower.pubkey(), &margin, &wsol_mint, deposit_amount)], &[]);
    assert!(res.is_ok(), "deposit WSOL collateral failed: {res:?}");


    let borrow_amount = 500 * 10u64.pow(6);
    let remaining = with_oracles(collateral_group_metas(&wsol_mint, &margin), &oracles);
    let res = send(
        &mut svm,
        &borrower,
        &[ix_user_borrow(&borrower.pubkey(), &margin, &usdc_mint, borrow_amount, u128::MAX, &remaining)],
        &[],
    );
    assert!(res.is_ok(), "user_borrow failed: {res:?}");

    let margin_usdc_vault = get_associated_token_address(&margin, &usdc_mint);
    assert_eq!(token_balance(&svm, &margin_usdc_vault), borrow_amount);

    let repay_amount = 200 * 10u64.pow(6);
    let res = send(&mut svm, &borrower, &[ix_user_repay_from_margin(&borrower.pubkey(), &margin, &usdc_mint, repay_amount, false)], &[]);
    assert!(res.is_ok(), "user_repay_from_margin failed: {res:?}");
    assert_eq!(token_balance(&svm, &margin_usdc_vault), borrow_amount - repay_amount);

    let mut remaining = collateral_group_metas(&usdc_mint, &margin);
    remaining.extend(debt_group_metas(&usdc_mint, &margin));
    let remaining = with_oracles(remaining, &oracles);
    let withdraw_amount = 1 * 10u64.pow(9);
    let res = send(
        &mut svm,
        &borrower,
        &[ix_user_withdraw_collateral(&borrower.pubkey(), &margin, &wsol_mint, withdraw_amount, 0, &remaining)],
        &[],
    );
    assert!(res.is_ok(), "user_withdraw_collateral failed: {res:?}");

    let borrower_wsol_wallet = get_associated_token_address(&borrower.pubkey(), &wsol_mint);
    assert_eq!(token_balance(&svm, &borrower_wsol_wallet), 90 * 10u64.pow(9) + withdraw_amount);

    let res = send(&mut svm, &lender, &[ix_lender_redeem(&lender.pubkey(), &usdc_mint, 1_000 * 10u64.pow(6), 1)], &[]);
    assert!(res.is_ok(), "lender_redeem failed: {res:?}");
}

/// One wallet is both lender and borrower: it supplies USDC to the pool, then borrows USDC from that same pool through
/// its margin, against SOL. Each role keeps its own USDC account (the wallet's funds the pool, the margin's vault
/// receives the loan), the wallet cannot take back the part of its supply that is lent out (to itself), its share
/// token cannot back a loan, and the round trip costs it the treasury's fee on the interest it paid itself.
#[test]
fn one_wallet_lends_and_borrows() {
    let Market { mut svm, admin, usdc_mint, wsol_mint, oracles } = market();
    let usdc = 10u64.pow(6);
    let user = funded_keypair(&mut svm);
    let wallet_usdc = mint_to_wallet(&mut svm, &admin, &usdc_mint, &admin, &user.pubkey(), 10_000 * usdc);
    mint_to_wallet(&mut svm, &admin, &wsol_mint, &admin, &user.pubkey(), 100 * 10u64.pow(9));

    // As lender: 5,000 USDC go from the wallet's USDC account to the pool's vault, and the shares come back.
    send(&mut svm, &user, &[ix_lender_supply(&user.pubkey(), &usdc_mint, 5_000 * usdc, 1)], &[]).unwrap();
    let pool_vault = get_associated_token_address(&reserve_pda(&usdc_mint).0, &usdc_mint);
    let share_mint = share_mint_pda(&usdc_mint).0;
    let shares = token_balance(&svm, &get_associated_token_address(&user.pubkey(), &share_mint));
    assert_eq!(shares, fetch_reserve(&svm, &usdc_mint).total_supply_shares - MIN_INITIAL_SHARES);
    assert_eq!(token_balance(&svm, &wallet_usdc), 5_000 * usdc);
    assert_eq!(token_balance(&svm, &pool_vault), 5_000 * usdc);

    // As borrower: a margin (a PDA of the same wallet) holding 10 SOL, $2,000.
    let (margin, _) = margin_pda(&user.pubkey());
    send(&mut svm, &user, &[ix_user_create_margin(&user.pubkey(), &user.pubkey())], &[]).unwrap();
    send(&mut svm, &user, &[ix_user_deposit_collateral(&user.pubkey(), &margin, &wsol_mint, 10 * 10u64.pow(9))], &[])
        .unwrap();

    // The share token is no registered asset, so the wallet cannot borrow against its own deposit.
    let res = send(&mut svm, &user, &[ix_user_deposit_collateral(&user.pubkey(), &margin, &share_mint, shares)], &[]);
    assert_custom_error(res, anchor_lang::error::ErrorCode::AccountNotInitialized as u32);

    // The loan lands in the margin's own USDC vault, owned by the margin PDA: a second USDC account, apart from the
    // wallet's, which the loan never touches.
    let remaining = with_oracles(collateral_group_metas(&wsol_mint, &margin), &oracles);
    let borrow = ix_user_borrow(&user.pubkey(), &margin, &usdc_mint, 1_000 * usdc, u128::MAX, &remaining);
    send(&mut svm, &user, &[borrow], &[]).unwrap();
    let margin_usdc = margin_vault_ata(&margin, &usdc_mint);
    assert_ne!(margin_usdc, wallet_usdc);
    assert_eq!(&svm.get_account(&margin_usdc).unwrap().data[32..64], margin.as_ref(), "the vault's owner");
    assert_eq!(token_balance(&svm, &margin_usdc), 1_000 * usdc);
    assert_eq!(token_balance(&svm, &wallet_usdc), 5_000 * usdc);
    assert_eq!(token_balance(&svm, &pool_vault), 4_000 * usdc);

    // Its supply is lent out, to itself: the pool holds 4,000 in cash, so the wallet cannot redeem its 5,000.
    let redeem_all = ix_lender_redeem(&user.pubkey(), &usdc_mint, shares, 1);
    assert_vanna_error(send(&mut svm, &user, &[redeem_all.clone()], &[]), VannaError::InsufficientLiquidity);

    // A year on, it tops the margin's vault up from the wallet (a deposit of the owed token) and repays everything.
    advance_time(&mut svm, 365 * 24 * 3600);
    let top_up = 500 * usdc;
    send(&mut svm, &user, &[ix_user_deposit_collateral(&user.pubkey(), &margin, &usdc_mint, top_up)], &[]).unwrap();
    send(&mut svm, &user, &[ix_user_repay_from_margin(&user.pubkey(), &margin, &usdc_mint, 0, true)], &[]).unwrap();
    assert_eq!(fetch_debt_position(&svm, &margin, &usdc_mint).borrow_shares, 0);
    assert_eq!(fetch_margin(&svm, &user.pubkey()).debt_count, 0);
    let interest = top_up - token_balance(&svm, &margin_usdc);
    let fees = fetch_reserve(&svm, &usdc_mint).accrued_protocol_fees;
    assert!(fees > 0 && fees.abs_diff(interest / 10) <= 1, "the 10% reserve factor: {fees} of {interest}");

    // With the cash back, it redeems everything: its 5,000 and the interest it paid itself, less the treasury's fee
    // and the dust the unminted shares keep.
    send(&mut svm, &user, &[redeem_all], &[]).unwrap();
    let redeemed = token_balance(&svm, &wallet_usdc) - (5_000 * usdc - top_up);
    let owed_back = 5_000 * usdc + interest - fees;
    assert!(redeemed <= owed_back && owed_back - redeemed < usdc / 100, "redeemed {redeemed} of {owed_back}");

    // Every unit is still in one of the three USDC accounts, and the wallet ends with less than it started with.
    let (wallet, left) = (token_balance(&svm, &wallet_usdc), token_balance(&svm, &margin_usdc));
    assert_eq!(wallet + left + token_balance(&svm, &pool_vault), 10_000 * usdc);
    assert!(wallet + left < 10_000 * usdc);
}
