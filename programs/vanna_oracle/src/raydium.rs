//! Raydium: an AMM v4 or CPMM pool's LP token, and a CLMM position by its NFT. Both are priced from the pool's two
//! tokens, whose own prices `p0` and `p1` are asked of the facade, so pushing a pool does not move either price.
//!
//! ```text
//! LP token = 2 × sqrt(r0 × r1 × p0 × p1) / LP supply
//! position = L × (1/s − 1/s_upper) × p0 + L × (s − s_lower) × p1,   s = sqrt(p0 / p1) held between its two ticks
//! ```
//!
//! The first is adapted from https://blog.alphaventuredao.io/fair-lp-token-pricing: a swap moves the reserves along
//! `r0 × r1 = k`. The supply is the one the pool keeps and pays withdrawals by, not the mint's: the mint's also falls when
//! someone burns LP tokens, which would price every token left far above what the pool pays for it.
//!
//! The second is the least a position can be worth at these prices, whatever the pool's rate is. Fees it has earned are
//! not counted until they are collected. Any CLMM pool will do, as long as both of its tokens have a price in the book.
//!
//! A pool's own rate is read for one thing only: `coingecko` checks a posted price against the rate of the token's pool.
use crate::facade::{find_account, i32_at, pubkey_at, u128_at, u64_at, Oracle, PriceContext};
use crate::price::{OraclePrice, Price};
use crate::state::{PoolKind, PriceSource};
use crate::OracleError;
use anchor_lang::prelude::*;

pub const AMM_V4: Pubkey = pubkey!("675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8");
pub const CPMM: Pubkey = pubkey!("CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C");
pub const CLMM: Pubkey = pubkey!("CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK");

pub struct RaydiumLpOracle;

impl Oracle for RaydiumLpOracle {
    fn validate(source: &PriceSource, prices: &PriceContext) -> Result<()> {
        require!(source.config.is_receipt_only(), OracleError::InvalidOracleConfig);
        lp_pool(source, prices).map(|_| ())
    }

    fn get_price(source: &PriceSource, prices: &PriceContext) -> Result<OraclePrice> {
        let (pool, supply) = lp_pool(source, prices)?;
        let reserves = pool.reserves(prices.accounts)?;
        let tokens = prices.pair(&pool.mints)?;
        tokens.combine(prices.now, |token_prices| {
            fair_value(reserves, token_prices, tokens.decimals)?.scaled(1, supply.into(), source.decimals.into())
        })
    }
}

/// The pool the source names, which must be the pool of this LP token, and the LP supply it counts.
fn lp_pool(source: &PriceSource, prices: &PriceContext) -> Result<(Pool, u64)> {
    let account = find_account(prices.accounts, &source.config.receipt_account)?;
    require_keys_eq!(*account.owner, source.config.receipt_program, OracleError::InvalidPool);
    let pool = read_pool(account)?;
    match pool.lp_token {
        Some((mint, supply)) if mint == source.mint && supply > 0 => Ok((pool, supply)),
        _ => err!(OracleError::InvalidPool),
    }
}

/// `2 × sqrt(r0 × p0 × r1 × p1)`: the least a pool with these reserves' product can be worth at these prices, in dollars.
pub fn fair_value([r0, r1]: [u64; 2], [p0, p1]: [Price; 2], decimals: [u8; 2]) -> Result<Price> {
    let side = |reserve: u64, price: Price, decimals: u8| {
        let exponent = price.exponent.checked_sub(decimals.into()).ok_or(OracleError::MathOverflow)?;
        Price::new(u128::from(reserve) * u128::from(price.value), exponent)
    };
    side(r0, p0, decimals[0])?.twice_geometric_mean(side(r1, p1, decimals[1])?)
}

/// A pool as its own account describes it.
pub struct Pool {
    pub kind: PoolKind,
    pub mints: [Pubkey; 2],
    pub vaults: [Pubkey; 2],
    /// Fees still in each vault that the pool owes its protocol.
    pub owed: [u64; 2],
    /// How many raw units of the second token trade for one raw unit of the first; none when the reserves say it.
    pub rate: Option<Price>,
    /// The LP token and how much of it the pool counts; none when each position is an NFT instead.
    pub lp_token: Option<(Pubkey, u64)>,
}

pub fn read_pool(account: &AccountInfo) -> Result<Pool> {
    match *account.owner {
        AMM_V4 => amm_v4_pool(account),
        CPMM => cpmm_pool(account),
        CLMM => clmm_pool(account),
        _ => err!(OracleError::InvalidPool),
    }
}

impl Pool {
    /// What the vaults hold of the two tokens, less the fees owed.
    pub fn reserves(&self, accounts: &[AccountInfo]) -> Result<[u64; 2]> {
        let reserve = |i: usize| {
            let held = vault_amount(find_account(accounts, &self.vaults[i])?)?;
            held.checked_sub(self.owed[i]).ok_or_else(|| Error::from(OracleError::MathUnderflow))
        };
        Ok([reserve(0)?, reserve(1)?])
    }

    /// The token that `mint` trades against.
    pub fn other(&self, mint: &Pubkey) -> Result<&Pubkey> {
        match self.mints.iter().position(|own| own == mint) {
            Some(i) => Ok(&self.mints[1 - i]),
            None => err!(OracleError::InvalidPool),
        }
    }

    /// How many raw units of the other token the pool trades one raw unit of `mint` for.
    pub fn rate_of(&self, mint: &Pubkey, accounts: &[AccountInfo]) -> Result<Price> {
        let rate = match self.rate {
            Some(rate) => rate,
            None => {
                let [first, second] = self.reserves(accounts)?;
                Price::new(second.into(), 0)?.scaled(1, first.into(), 0)?
            }
        };
        if self.mints[0] == *mint {
            Ok(rate)
        } else {
            rate.inverse()
        }
    }
}

/// `amount` of a token account, at the same place in SPL Token and Token-2022.
fn vault_amount(vault: &AccountInfo) -> Result<u64> {
    const AMOUNT: usize = 64;
    let is_token_account = [anchor_spl::token::ID, anchor_spl::token_2022::ID].contains(vault.owner);
    let data = vault.try_borrow_data()?;
    require!(is_token_account && data.len() >= AMOUNT + 8, OracleError::InvalidPool);
    Ok(u64_at(&data, AMOUNT))
}

/// AMM v4's `AmmInfo`. It has no discriminator and is told by its exact size.
fn amm_v4_pool(account: &AccountInfo) -> Result<Pool> {
    let data = account.try_borrow_data()?;
    require!(data.len() == 752, OracleError::InvalidPool);
    Ok(Pool {
        kind: PoolKind::RaydiumAmmV4,
        // `coin_vault_mint`, `pc_vault_mint`.
        mints: [pubkey_at(&data, 400), pubkey_at(&data, 432)],
        // `coin_vault`, `pc_vault`.
        vaults: [pubkey_at(&data, 336), pubkey_at(&data, 368)],
        // `need_take_pnl_coin`, `need_take_pnl_pc`.
        owed: [u64_at(&data, 192), u64_at(&data, 200)],
        rate: None,
        // `lp_mint`, `lp_amount`.
        lp_token: Some((pubkey_at(&data, 464), u64_at(&data, 720))),
    })
}

/// CPMM and CLMM name their pool account alike.
const POOL_STATE: [u8; 8] = [247, 237, 227, 245, 215, 195, 222, 70];

/// CPMM's `PoolState`.
fn cpmm_pool(account: &AccountInfo) -> Result<Pool> {
    let data = account.try_borrow_data()?;
    require!(data.len() >= 637 && data.starts_with(&POOL_STATE), OracleError::InvalidPool);
    let sum = |fees: [usize; 3]| fees.iter().try_fold(0u64, |sum, at| sum.checked_add(u64_at(&data, *at)));
    Ok(Pool {
        kind: PoolKind::RaydiumCpmm,
        // `token_0_mint`, `token_1_mint`.
        mints: [pubkey_at(&data, 168), pubkey_at(&data, 200)],
        // `token_0_vault`, `token_1_vault`.
        vaults: [pubkey_at(&data, 72), pubkey_at(&data, 104)],
        // `protocol_fees`, `fund_fees` and `creator_fees` of each token.
        owed: [
            sum([341, 357, 397]).ok_or(OracleError::MathOverflow)?,
            sum([349, 365, 405]).ok_or(OracleError::MathOverflow)?,
        ],
        rate: None,
        // `lp_mint`, `lp_supply`.
        lp_token: Some((pubkey_at(&data, 136), u64_at(&data, 333))),
    })
}

/// CLMM's `PoolState`.
fn clmm_pool(account: &AccountInfo) -> Result<Pool> {
    let data = account.try_borrow_data()?;
    require!(data.len() >= 269 && data.starts_with(&POOL_STATE), OracleError::InvalidPool);
    Ok(Pool {
        kind: PoolKind::RaydiumClmm,
        // `token_mint_0`, `token_mint_1`.
        mints: [pubkey_at(&data, 73), pubkey_at(&data, 105)],
        // `token_vault_0`, `token_vault_1`.
        vaults: [pubkey_at(&data, 137), pubkey_at(&data, 169)],
        owed: [0; 2],
        // `sqrt_price_x64`.
        rate: Some(Price::from_sqrt_x64(u128_at(&data, 253))?),
        lp_token: None,
    })
}

/// A CLMM position as its own account describes it. Whoever holds the NFT owns it.
pub struct Position {
    pub nft_mint: Pubkey,
    pub pool: Pubkey,
    pub ticks: [i32; 2],
    pub liquidity: u128,
}

/// The furthest tick Raydium allows from 0.
pub const MAX_TICK: i32 = 443_636;

/// The position `nft_mint` stands for, if this call passed its account.
pub fn find_position(accounts: &[AccountInfo], nft_mint: &Pubkey) -> Option<Position> {
    accounts.iter().filter_map(read_position).find(|position| position.nft_mint == *nft_mint)
}

/// CLMM's `PersonalPositionState`. Only Raydium can write one, and it writes one per NFT.
fn read_position(account: &AccountInfo) -> Option<Position> {
    const PERSONAL_POSITION: [u8; 8] = [70, 111, 150, 126, 230, 15, 25, 117];
    let data = account.try_borrow_data().ok()?;
    if *account.owner != CLMM || data.len() < 97 || !data.starts_with(&PERSONAL_POSITION) {
        return None;
    }
    Some(Position {
        // `nft_mint`, `pool_id`, `tick_lower_index`, `tick_upper_index`, `liquidity`.
        nft_mint: pubkey_at(&data, 9),
        pool: pubkey_at(&data, 41),
        ticks: [i32_at(&data, 73), i32_at(&data, 77)],
        liquidity: u128_at(&data, 81),
    })
}

/// The price of a position's NFT: all the liquidity it stands for.
pub fn position_price(position: &Position, prices: &PriceContext) -> Result<OraclePrice> {
    let account = find_account(prices.accounts, &position.pool)?;
    require_keys_eq!(*account.owner, CLMM, OracleError::InvalidPool);
    let tokens = prices.pair(&read_pool(account)?.mints)?;
    let range = [sqrt_price_at(position.ticks[0])?, sqrt_price_at(position.ticks[1])?];
    tokens.combine(prices.now, |token_prices| {
        Price::new(position.liquidity, 0)?.checked_mul(unit_value(range, token_prices, tokens.decimals)?)
    })
}

/// What one unit of liquidity between two square-root prices is worth at the tokens' prices, in dollars.
pub fn unit_value([lower, upper]: [u128; 2], [p0, p1]: [Price; 2], decimals: [u8; 2]) -> Result<Price> {
    require!(lower < upper, OracleError::InvalidPool);
    // The price of one raw unit of each token.
    let [v0, v1] = [p0.per_raw_unit(decimals[0])?, p1.per_raw_unit(decimals[1])?];
    let sqrt_price = v0.scaled(1, v1.value.into(), neg(v1.exponent)?)?.to_sqrt_x64()?.clamp(lower, upper);

    let first = (sqrt_price < upper)
        .then(|| {
            // 2^64 × (upper − s) / (s × upper), all three with 64 fraction bits.
            let (s, upper_price) = (Price::new(sqrt_price, 0)?, Price::new(upper, 0)?);
            Price::new(upper - sqrt_price, 0)?
                .scaled(1 << 64, s.value.into(), neg(s.exponent)?)?
                .scaled(1, upper_price.value.into(), neg(upper_price.exponent)?)?
                .checked_mul(v0)
        })
        .transpose()?;
    let second = (sqrt_price > lower)
        .then(|| Price::new(sqrt_price - lower, 0)?.scaled(1, 1 << 64, 0)?.checked_mul(v1))
        .transpose()?;
    match (first, second) {
        (Some(first), Some(second)) => first.plus(second),
        (Some(only), None) | (None, Some(only)) => Ok(only),
        (None, None) => err!(OracleError::InvalidPool),
    }
}

fn neg(exponent: i32) -> Result<i32> {
    exponent.checked_neg().ok_or_else(|| OracleError::MathOverflow.into())
}

/// `1.0001^(−2^i / 2)` with 64 fraction bits, for each bit `i` of a tick: the factors Raydium itself multiplies, so a
/// tick's square-root price here is the pool's to the last bit.
const TICK_FACTORS: [u128; 19] = [
    0xfffcb933bd6fb800,
    0xfff97272373d4000,
    0xfff2e50f5f657000,
    0xffe5caca7e10f000,
    0xffcb9843d60f7000,
    0xff973b41fa98e800,
    0xff2ea16466c9b000,
    0xfe5dee046a9a3800,
    0xfcbe86c7900bb000,
    0xf987a7253ac65800,
    0xf3392b0822bb6000,
    0xe7159475a2caf000,
    0xd097f3bdfd2f2000,
    0xa9f746462d9f8000,
    0x70d869a156f31c00,
    0x31be135f97ed3200,
    0x9aa508b5b85a500,
    0x5d6af8dedc582c,
    0x2216e584f5fa,
];

/// The square root of the price at `tick`, with 64 fraction bits.
pub fn sqrt_price_at(tick: i32) -> Result<u128> {
    let distance = tick.unsigned_abs();
    require!(distance <= MAX_TICK as u32, OracleError::InvalidPool);
    // Each factor is under 2^64 and the product never over it, so no step passes 128 bits.
    let ratio = TICK_FACTORS
        .iter()
        .enumerate()
        .filter(|(i, _)| distance & (1 << i) != 0)
        .fold(1u128 << 64, |ratio, (_, factor)| (ratio * factor) >> 64);
    Ok(if tick > 0 { u128::MAX / ratio } else { ratio })
}
