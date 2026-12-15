//! What the validator permits of each venue's swaps and liquidity calls: which account signs as the margin, which vaults
//! pay and how much at most, which receive, and everything else refused. The layouts are the programs' own.
use anchor_lang::prelude::{Pubkey, Result};
use vanna_credit_layer::interface::CallPermit;
use vanna_validator::{raydium, titan};

const AMOUNT: u64 = 1_000;

fn keys(count: usize) -> Vec<Pubkey> {
    (0..count).map(|_| Pubkey::new_unique()).collect()
}

fn permit(margin_indexes: &[u16], spent: u16, received: u16) -> CallPermit {
    CallPermit {
        margin_indexes: margin_indexes.to_vec(),
        tokens_in: vec![received],
        tokens_out: vec![spent],
        max_spent: vec![AMOUNT],
        position_nft: None,
    }
}

/// A selector, then the arguments' bytes.
fn call(selector: &[u8], arguments: &[&[u8]]) -> Vec<u8> {
    arguments.iter().fold(selector.to_vec(), |data, argument| [data.as_slice(), argument].concat())
}

type Review = fn(&[u8], &[Pubkey]) -> Result<CallPermit>;

/// Every venue refuses its call with another selector, cut short, extended where its length is fixed, for nothing, or
/// with an account missing.
fn refuses_what_is_not_the_swap(review: Review, data: &[u8], amount_at: usize, accounts: &[Pubkey]) {
    review(data, accounts).expect("the call itself is allowed");
    for byte in 0..amount_at.min(8) {
        let mut other = data.to_vec();
        other[byte] ^= 0x55;
        assert!(review(&other, accounts).is_err(), "another instruction, byte {byte}");
    }
    let mut nothing = data.to_vec();
    nothing[amount_at..amount_at + 8].fill(0);
    assert!(review(&nothing, accounts).is_err(), "a swap of nothing");
    for len in 0..amount_at + 8 {
        assert!(review(&data[..len], accounts).is_err(), "cut to {len} bytes");
    }
    assert!(review(data, &accounts[..accounts.len() - 1]).is_err(), "an account missing");
    assert!(review(data, &[]).is_err());
}

#[test]
fn raydium_amm_v4_swaps_an_exact_input() {
    let data = call(&[raydium::SWAP_BASE_IN_V2], &[&AMOUNT.to_le_bytes(), &990u64.to_le_bytes()]);
    assert_eq!(raydium::amm_v4_permit(&data, &keys(8)).unwrap(), permit(&[7], 5, 6));
    assert!(raydium::amm_v4_permit(&data, &keys(9)).is_err());
    assert!(raydium::amm_v4_permit(&[data.as_slice(), &[0]].concat(), &keys(8)).is_err());
    // `SwapBaseIn` (the OpenBook layout), `SwapBaseOut`, both `V2`s of them but the allowed one, a deposit, a withdrawal.
    for tag in [3, 4, 9, 11, 17] {
        let mut other = data.clone();
        other[0] = tag;
        assert!(raydium::amm_v4_permit(&other, &keys(8)).is_err(), "tag {tag}");
    }
    refuses_what_is_not_the_swap(raydium::amm_v4_permit, &data, 1, &keys(8));
}

#[test]
fn raydium_cpmm_swaps_an_exact_input() {
    let data = call(&raydium::SWAP_BASE_INPUT, &[&AMOUNT.to_le_bytes(), &990u64.to_le_bytes()]);
    assert_eq!(raydium::cpmm_permit(&data, &keys(13)).unwrap(), permit(&[0], 4, 5));
    assert!(raydium::cpmm_permit(&data, &keys(14)).is_err());
    refuses_what_is_not_the_swap(raydium::cpmm_permit, &data, 8, &keys(13));
}

#[test]
fn raydium_clmm_swaps_an_exact_input_and_never_an_exact_output() {
    let swap = |is_base_input: u8| {
        call(&raydium::SWAP_V2, &[&AMOUNT.to_le_bytes(), &990u64.to_le_bytes(), &0u128.to_le_bytes(), &[is_base_input]])
    };
    assert_eq!(raydium::clmm_permit(&swap(1), &keys(13)).unwrap(), permit(&[0], 3, 4));
    assert_eq!(raydium::clmm_permit(&swap(1), &keys(17)).unwrap(), permit(&[0], 3, 4), "tick arrays follow");
    for not_input in [0, 2, 255] {
        assert!(raydium::clmm_permit(&swap(not_input), &keys(17)).is_err(), "`amount` would be the output");
    }
    refuses_what_is_not_the_swap(raydium::clmm_permit, &swap(1), 8, &keys(13));
}

#[test]
fn titan_swaps_an_exact_input_with_no_fee() {
    let swap = |config: u8, fee: u16| {
        let fixed: [&[u8]; 7] = [&[config], &AMOUNT.to_le_bytes(), &990u64.to_le_bytes(), &50u16.to_le_bytes(), &[2], &fee.to_le_bytes(), &[0]];
        call(&[titan::SWAP_ROUTE_V3], &fixed)
    };
    let accounts = |count: usize| {
        let mut accounts = keys(count);
        accounts[9..12].fill(titan::TITAN);
        accounts
    };
    let data = swap(titan::KEEP_ACCOUNTS, 0);
    assert_eq!(titan::permit_for(&data, &accounts(12)).unwrap(), permit(&[0, 1], 3, 4));
    assert_eq!(titan::permit_for(&data, &accounts(30)).unwrap(), permit(&[0, 1], 3, 4), "the route follows");
    assert!(titan::permit_for(&swap(titan::KEEP_ACCOUNTS, 1), &accounts(30)).is_err(), "a provider fee");
    for config in [0, 1, 2, 4, 7, 11, 19, 35, 131] {
        assert!(titan::permit_for(&swap(config, 0), &accounts(30)).is_err(), "config {config}");
    }
    for slot in [9, 10, 11] {
        let mut named = accounts(30);
        named[slot] = Pubkey::new_unique();
        assert!(titan::permit_for(&data, &named).is_err(), "account {slot} set");
    }
    refuses_what_is_not_the_swap(titan::permit_for, &data, 2, &accounts(12));
}

// Liquidity

const A: u64 = 1_000;
const B: u64 = 2_000;

/// A liquidity call the margin signs at `margin`, paying at most `spent` and into `received`.
fn liquidity(margin: u16, spent: &[(u16, u64)], received: &[u16]) -> CallPermit {
    CallPermit {
        margin_indexes: vec![margin],
        tokens_in: received.to_vec(),
        tokens_out: spent.iter().map(|(index, _)| *index).collect(),
        max_spent: spent.iter().map(|(_, amount)| *amount).collect(),
        position_nft: None,
    }
}

fn words(amounts: &[u64]) -> Vec<u8> {
    amounts.iter().flat_map(|amount| amount.to_le_bytes()).collect()
}

/// The call with `count` accounts is `expected`; another instruction, one of another length, or one with an account
/// missing is refused, and so is one that may spend nothing of a token it names.
fn is_only(review: Review, data: &[u8], selector: usize, count: usize, expected: CallPermit, amounts_at: &[usize]) {
    assert_eq!(review(data, &keys(count)).unwrap(), expected);
    for byte in 0..selector {
        let mut other = data.to_vec();
        other[byte] ^= 0x55;
        assert!(review(&other, &keys(count)).is_err(), "another instruction, byte {byte}");
    }
    for len in 0..data.len() {
        assert!(review(&data[..len], &keys(count)).is_err(), "cut to {len} bytes");
    }
    assert!(review(&[data, &[0]].concat(), &keys(count)).is_err(), "something after it");
    for other in (0..count).chain([count + 1]) {
        assert!(review(data, &keys(other)).is_err(), "{other} accounts");
    }
    for at in amounts_at {
        let mut nothing = data.to_vec();
        nothing[*at..*at + 8].fill(0);
        assert!(review(&nothing, &keys(count)).is_err(), "nothing of the amount at {at}");
    }
}

#[test]
fn raydium_amm_v4_adds_and_removes_liquidity() {
    let review: Review = raydium::amm_v4_permit;
    let add = call(&[raydium::AMM_V4_DEPOSIT], &[&words(&[A, B, 0, 990])]);
    is_only(review, &add, 1, 11, liquidity(10, &[(7, A), (8, B)], &[9]), &[1, 9]);
    let remove = call(&[raydium::AMM_V4_WITHDRAW], &[&words(&[A, 1, 1])]);
    is_only(review, &remove, 1, 11, liquidity(10, &[(7, A)], &[8, 9]), &[1]);
    // The longer OpenBook layouts, where the margin is somewhere else.
    for count in [14, 22] {
        assert!(review(&add, &keys(count)).is_err() && review(&remove, &keys(count)).is_err(), "{count} accounts");
    }
    // A pool's own administration: initialize, withdraw the protocol's fees, and the rest.
    for tag in (0..=20).filter(|tag| ![raydium::SWAP_BASE_IN_V2, raydium::AMM_V4_DEPOSIT, raydium::AMM_V4_WITHDRAW].contains(tag)) {
        for data in [&add, &remove] {
            let mut other = data.clone();
            other[0] = tag;
            assert!(review(&other, &keys(11)).is_err(), "tag {tag}");
        }
    }
}

#[test]
fn raydium_cpmm_adds_and_removes_liquidity() {
    let add = call(&raydium::CPMM_DEPOSIT, &[&words(&[5, A, B])]);
    is_only(raydium::cpmm_permit, &add, 8, 13, liquidity(0, &[(4, A), (5, B)], &[3]), &[16, 24]);
    let remove = call(&raydium::CPMM_WITHDRAW, &[&words(&[A, 1, 1])]);
    is_only(raydium::cpmm_permit, &remove, 8, 14, liquidity(0, &[(3, A)], &[4, 5]), &[8]);
}

/// The one call is `expected` for `count` accounts and more: Raydium reads optional accounts and reward vaults after them.
fn is_only_with_more_accounts(data: &[u8], count: usize, expected: CallPermit, amounts_at: &[usize]) {
    let review: Review = raydium::clmm_permit;
    for extra in [0, 1, 6] {
        assert_eq!(review(data, &keys(count + extra)).unwrap(), expected);
    }
    for byte in 0..8 {
        let mut other = data.to_vec();
        other[byte] ^= 0x55;
        assert!(review(&other, &keys(count)).is_err(), "another instruction, byte {byte}");
    }
    for len in 0..data.len() {
        assert!(review(&data[..len], &keys(count)).is_err(), "cut to {len} bytes");
    }
    for other in 0..count {
        assert!(review(data, &keys(other)).is_err(), "{other} accounts");
    }
    for at in amounts_at {
        let mut nothing = data.to_vec();
        nothing[*at..*at + 8].fill(0);
        assert!(review(&nothing, &keys(count)).is_err(), "nothing of the amount at {at}");
    }
}

#[test]
fn raydium_clmm_changes_the_liquidity_of_a_position_the_margin_holds() {
    let position = |permit: CallPermit, nft_account: u16| CallPermit { position_nft: Some(nft_account), ..permit };
    let liquidity_words = words(&[5, 0, A, B]);

    let add = call(&raydium::INCREASE_LIQUIDITY_V2, &[&liquidity_words, &[0]]);
    is_only_with_more_accounts(&add, 15, position(liquidity(0, &[(7, A), (8, B)], &[]), 1), &[24, 32]);
    // With a base flag, Raydium works the liquidity out of one of the two amounts, still within both.
    let by_amount = call(&raydium::INCREASE_LIQUIDITY_V2, &[&liquidity_words, &[1, 1]]);
    assert!(raydium::clmm_permit(&by_amount, &keys(15)).is_ok());
    assert!(raydium::clmm_permit(&[by_amount, vec![0]].concat(), &keys(15)).is_err());

    let remove = call(&raydium::DECREASE_LIQUIDITY_V2, &[&liquidity_words]);
    is_only_with_more_accounts(&remove, 16, position(liquidity(0, &[], &[9, 10]), 1), &[]);
    assert!(raydium::clmm_permit(&[remove, vec![0]].concat(), &keys(16)).is_err());

    is_only_with_more_accounts(&raydium::CLOSE_POSITION, 6, position(liquidity(0, &[], &[]), 2), &[]);
    assert!(raydium::clmm_permit(&[raydium::CLOSE_POSITION.to_vec(), vec![0]].concat(), &keys(6)).is_err());
}

/// Raydium has the signer pay for a new position's accounts, which a margin cannot. The older calls name other accounts.
#[test]
fn raydium_clmm_opens_no_position_and_takes_no_older_call() {
    let refused = [
        ("open_position", [135, 128, 47, 77, 15, 152, 240, 49]),
        ("open_position_v2", [77, 184, 74, 214, 112, 86, 241, 199]),
        ("open_position_with_token22_nft", [77, 255, 174, 82, 125, 29, 201, 46]),
        ("increase_liquidity", [46, 156, 243, 118, 13, 205, 251, 178]),
        ("decrease_liquidity", [160, 38, 208, 111, 104, 91, 44, 1]),
    ];
    for (name, selector) in refused {
        for len in [0, 8, 16, 17, 32, 33, 34, 50, 101] {
            let data = call(&selector, &[&vec![1; len]]);
            for count in [6, 7, 11, 13, 14, 15, 16, 20, 30] {
                assert!(raydium::clmm_permit(&data, &keys(count)).is_err(), "{name}, {len} bytes, {count} accounts");
            }
        }
    }
}
