//! Checked integer arithmetic and nothing else: `a * b / d` rounded down or up, a value scaled by a ratio of two token
//! amounts, a WAD power and the narrowing to `u64`. What the numbers mean lives with the state they describe: a pool's
//! shares, rate and interest in `state::reserve`, a margin's health in `valuation`.
use crate::constants::WAD;
use crate::errors::VannaError;
use anchor_lang::prelude::*;

// Integer `a * b / d`, rounded down or up as each caller chooses. Kamino builds the same on the `fixed` and `uint`
// crates. Here plain `u128` is enough: token amounts and shares are `u64` and `WAD` is 1e18, so a product past 128
// bits (refused, `MathOverflow`) would take a margin worth hundreds of billions of dollars; the one value of any size
// scaled here, by a ratio of token amounts, uses `mul_div_ratio`.

/// `a * b / denom`, rounded down.
pub fn mul_div_floor(a: u128, b: u128, denom: u128) -> Result<u128> {
    require!(denom != 0, VannaError::DivisionByZero);
    Ok(a.checked_mul(b).ok_or(VannaError::MathOverflow)? / denom)
}

/// `a * b / denom`, rounded up.
pub fn mul_div_ceil(a: u128, b: u128, denom: u128) -> Result<u128> {
    require!(denom != 0, VannaError::DivisionByZero);
    Ok(a.checked_mul(b).ok_or(VannaError::MathOverflow)?.div_ceil(denom))
}

/// `value * numerator / denominator`, rounded down, for a ratio of two token amounts: exact for every `value`, with no
/// 256-bit product. With `value = q * denominator + r`, the result is `q * numerator + r * numerator / denominator`,
/// and `r * numerator` fits 128 bits because both are under 2^64.
pub fn mul_div_ratio(value: u128, numerator: u64, denominator: u64) -> Result<u128> {
    require!(denominator != 0, VannaError::DivisionByZero);
    let (n, d) = (u128::from(numerator), u128::from(denominator));
    let whole = (value / d).checked_mul(n).ok_or(VannaError::MathOverflow)?;
    whole.checked_add(value % d * n / d).ok_or_else(|| VannaError::MathOverflow.into())
}

pub fn u64_from_u128(value: u128) -> Result<u64> {
    u64::try_from(value).map_err(|_| VannaError::MathOverflow.into())
}

/// `base ^ exp` for a WAD `base`, each product rounded to the nearest WAD.
pub fn wad_pow(mut base: u128, mut exp: u32) -> Result<u128> {
    const HALF_WAD: u128 = WAD / 2;
    let wad_mul_round = |a: u128, b: u128| -> Result<u128> {
        let product = a.checked_mul(b).ok_or(VannaError::MathOverflow)?;
        Ok(product.checked_add(HALF_WAD).ok_or(VannaError::MathOverflow)? / WAD)
    };

    if base == 0 {
        return Ok(if exp == 0 { WAD } else { 0 });
    }
    let mut result = if exp % 2 == 1 { base } else { WAD };
    exp /= 2;
    while exp > 0 {
        base = wad_mul_round(base, base)?;
        if exp % 2 == 1 {
            result = wad_mul_round(result, base)?;
        }
        exp /= 2;
    }
    Ok(result)
}
