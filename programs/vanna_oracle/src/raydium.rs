//! Raydium: the price of an AMM v4 or CPMM pool's LP token, from the pool's two tokens.
//!
//! ```text
//! LP price = 2 × sqrt(r0 × r1 × p0 × p1) / LP supply
//! ```
//!
//! Adapted from https://blog.alphaventuredao.io/fair-lp-token-pricing. A swap moves the reserves along `r0 × r1 = k`, so
//! pushing the pool does not move this price. `p0` and `p1` are the tokens' own prices, asked of the facade. The supply
//! is the one the pool keeps and pays withdrawals by, not the mint's: the mint's also falls when someone burns LP tokens,
//! which would price every token left far above what the pool pays for it.
//!
//! A CLMM pool has no LP token: each position is an NFT. Only its own rate is read here: `coingecko` checks a posted
//! price against the rate of the token's pool.
use crate::facade::{find_account, pubkey_at, u128_at, u64_at, Oracle, PriceContext};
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
