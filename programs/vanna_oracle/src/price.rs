//! Dollar prices and what can be done with them: the fixed-point math every oracle shares.
use crate::OracleError;
use anchor_lang::prelude::*;
use vanna_credit_layer::interface::{PriceChecks, PriceResult};

pub const USD_VALUE_DECIMALS: u32 = 9;
/// 10^0 ..= 10^38.
const POW10: [u128; 39] = {
    let mut table = [1u128; 39];
    let mut i = 1;
    while i < 39 {
        table[i] = table[i - 1] * 10;
        i += 1;
    }
    table
};

/// The number of decimal digits in `x` (0 for 0).
fn digits(x: u128) -> usize {
    POW10.partition_point(|power| *power <= x)
}

/// A dollar price for one whole token: `value × 10^exponent`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Price {
    pub value: u64,
    pub exponent: i32,
}

impl Price {
    /// Drops the digits past an `i64`, rounding down: one division, two at most.
    pub fn new(mut value: u128, mut exponent: i32) -> Result<Self> {
        if value > i64::MAX as u128 {
            let mut excess = digits(value) - 19;
            if excess > 0 {
                value /= POW10[excess];
            }
            if value > i64::MAX as u128 {
                value /= 10;
                excess += 1;
            }
            exponent = exponent.checked_add(excess as i32).ok_or(OracleError::MathOverflow)?;
        }
        require!(value > 0, OracleError::InvalidPrice);
        Ok(Self { value: value as u64, exponent })
    }

    pub fn checked_mul(self, other: Price) -> Result<Self> {
        let exponent = self.exponent.checked_add(other.exponent).ok_or(OracleError::MathOverflow)?;
        Self::new(self.value as u128 * other.value as u128, exponent)
    }

    /// `self × numerator / denominator × 10^exponent_shift`, rounded down. The product is moved by one power of ten
    /// so the quotient has 18 or 19 digits.
    pub fn scaled(self, numerator: u128, denominator: u128, exponent_shift: i32) -> Result<Self> {
        require!(denominator > 0, OracleError::DivisionByZero);
        let wide = (self.value as u128).checked_mul(numerator).ok_or(OracleError::MathOverflow)?;
        require!(wide > 0, OracleError::InvalidPrice);
        let shift = (digits(denominator) + 18) as i32 - digits(wide) as i32;
        let power = *POW10.get(shift.unsigned_abs() as usize).ok_or(OracleError::MathOverflow)?;
        let quotient = match shift >= 0 {
            true => wide.checked_mul(power).ok_or(OracleError::MathOverflow)? / denominator,
            false => wide / power / denominator,
        };
        let exponent = self.exponent.checked_add(exponent_shift).and_then(|e| e.checked_sub(shift));
        Self::new(quotient, exponent.ok_or(OracleError::MathOverflow)?)
    }

    /// `1 / self`, rounded down.
    pub fn inverse(self) -> Result<Self> {
        let exponent = self.exponent.checked_neg().ok_or(OracleError::MathOverflow)?;
        Price { value: 1, exponent: 0 }.scaled(1, self.value.into(), exponent)
    }

    /// The square of a pool's square-root price, which has 64 fraction bits.
    pub fn from_sqrt_x64(sqrt_price: u128) -> Result<Self> {
        let sqrt = Self::new(sqrt_price, 0)?.scaled(1, 1 << 64, 0)?;
        sqrt.checked_mul(sqrt)
    }

    /// The square root of this price with 64 fraction bits, rounded down: the form a pool keeps its price in.
    pub fn to_sqrt_x64(self) -> Result<u128> {
        // An even exponent, and as many digits under the root as fit.
        let shift = 18 + (self.exponent % 2).unsigned_abs();
        let root = (u128::from(self.value) * POW10[shift as usize]).isqrt();
        let power = POW10.get(((self.exponent - shift as i32) / 2).unsigned_abs() as usize);
        let power = *power.ok_or(OracleError::MathOverflow)?;
        let wide = root.checked_mul(1 << 64).ok_or(OracleError::MathOverflow)?;
        match self.exponent > shift as i32 {
            true => wide.checked_mul(power).ok_or_else(|| OracleError::MathOverflow.into()),
            false => Ok(wide / power),
        }
    }

    /// The price of one raw unit of a token, from that of a whole one.
    pub fn per_raw_unit(self, decimals: u8) -> Result<Self> {
        let exponent = self.exponent.checked_sub(decimals.into()).ok_or(OracleError::MathOverflow)?;
        Ok(Self { exponent, ..self })
    }

    /// The sum of two prices, rounded down. One too small to change the other is left out.
    pub fn plus(self, other: Price) -> Result<Self> {
        match self.aligned(other) {
            Some((a, b)) => {
                Self::new(a.checked_add(b).ok_or(OracleError::MathOverflow)?, self.exponent.min(other.exponent))
            }
            None => Ok(if self.exponent > other.exponent { self } else { other }),
        }
    }

    /// `2 × sqrt(self × other)`, rounded down.
    pub fn twice_geometric_mean(self, other: Price) -> Result<Self> {
        let mut exponent = self.exponent.checked_add(other.exponent).ok_or(OracleError::MathOverflow)?;
        // Both values are under 2^63, so the product fits; an odd power of ten gives up one of its 38 digits.
        let mut product = self.value as u128 * other.value as u128;
        if exponent % 2 != 0 {
            product /= 10;
            exponent += 1;
        }
        Self::new(product.isqrt() * 2, exponent / 2)
    }

    /// As billionths of a dollar, the form feeds store; a price past an `i64` stops there.
    pub fn to_usd_e9(self) -> u64 {
        let value = self.value_of(1, 0, false).ok().and_then(|value| i64::try_from(value).ok());
        value.unwrap_or(i64::MAX) as u64
    }

    pub fn value_of(self, amount: u128, decimals: u8, round_up: bool) -> Result<u128> {
        normalize_token_value(amount, self.value as i64, self.exponent, decimals, round_up)
    }

    /// Both values at one exponent, unless the prices are too far apart for that.
    fn aligned(self, other: Price) -> Option<(u128, u128)> {
        let exponent = self.exponent.min(other.exponent);
        let scaled = |p: Price| -> Option<u128> {
            let shift = u32::try_from(p.exponent - exponent).ok()?;
            (p.value as u128).checked_mul(*POW10.get(shift as usize)?)
        };
        Some((scaled(self)?, scaled(other)?))
    }

    /// Two prices of the same token, the lower first.
    pub fn sorted(self, other: Price) -> Result<[Self; 2]> {
        let (a, b) = self.aligned(other).ok_or(OracleError::MathOverflow)?;
        Ok(if b < a { [other, self] } else { [self, other] })
    }

    pub fn diverges_from(self, other: Price, max_bps: u16) -> bool {
        let Some((a, b)) = self.aligned(other) else {
            return true;
        };
        match (a.abs_diff(b).checked_mul(10_000), a.checked_mul(max_bps as u128)) {
            (Some(diff), Some(limit)) => diff > limit,
            _ => true,
        }
    }
}

/// What every oracle answers: the price, a second source's price while the two disagree, the TWAP, the price's time and
/// the checks it passed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct OraclePrice {
    pub price: Price,
    pub disputed: Option<Price>,
    pub twap: Option<Price>,
    pub timestamp: i64,
    pub checks: PriceChecks,
}

impl OraclePrice {
    /// The lowest and the highest price the sources give.
    pub fn range(&self) -> Result<[Price; 2]> {
        self.disputed.map_or(Ok([self.price; 2]), |disputed| self.price.sorted(disputed))
    }

    /// What `amount` raw units are worth to a margin. Where prices differ, new risk counts the worst of them, the TWAP
    /// included (`borrow_value`: a holding at the lowest, a debt at the highest), and a liquidation the better of the
    /// two sources' (`value`), so it has to be right by both.
    pub fn value_of(&self, amount: u64, decimals: u8, liability: bool) -> Result<PriceResult> {
        let worth = |price: Price| price.value_of(amount.into(), decimals, liability);
        let [low, high] = self.range()?.map(worth);
        let (low, high) = (low?, high?);
        let twap = self.twap.map(worth).transpose()?;
        let (value, borrow_value) = match liability {
            true => (low, twap.map_or(high, |twap| twap.max(high))),
            false => (high, twap.map_or(low, |twap| twap.min(low))),
        };
        Ok(PriceResult { value, borrow_value, checks: self.checks.0 })
    }

    /// Every price passed through `f`.
    pub fn map_prices(self, f: impl Fn(Price) -> Result<Price>) -> Result<Self> {
        Ok(Self {
            price: f(self.price)?,
            disputed: self.disputed.map(&f).transpose()?,
            twap: self.twap.map(&f).transpose()?,
            ..self
        })
    }
}

/// The prices of a pool's two tokens, in the pool's order, with their decimals.
pub struct TokenPair {
    pub prices: [OraclePrice; 2],
    pub decimals: [u8; 2],
}

impl TokenPair {
    /// The checks both prices pass: one that is stale or paused makes the pair so.
    pub fn checks(&self) -> PriceChecks {
        self.prices[0].checks.intersection(self.prices[1].checks)
    }

    /// One price made by `f` out of both: at their lowest, at their highest while either is disputed, and at their TWAPs.
    /// It is as old as the older of the two.
    pub fn combine(&self, now: i64, f: impl Fn([Price; 2]) -> Result<Price>) -> Result<OraclePrice> {
        let [a, b] = &self.prices;
        let ([low_a, high_a], [low_b, high_b]) = (a.range()?, b.range()?);
        let is_disputed = a.disputed.is_some() || b.disputed.is_some();
        let has_twap = a.twap.is_some() || b.twap.is_some();
        Ok(OraclePrice {
            price: f([low_a, low_b])?,
            disputed: is_disputed.then(|| f([high_a, high_b])).transpose()?,
            twap: has_twap.then(|| f([a.twap.unwrap_or(low_a), b.twap.unwrap_or(low_b)])).transpose()?,
            timestamp: stalest(now, a.timestamp, b.timestamp),
            checks: self.checks(),
        })
    }
}

fn pow10(exp: i64) -> Result<u128> {
    usize::try_from(exp).ok().and_then(|exp| POW10.get(exp).copied()).ok_or_else(|| OracleError::MathOverflow.into())
}

pub fn normalize_token_value(
    amount: u128,
    price: i64,
    price_exponent: i32,
    token_decimals: u8,
    round_up: bool,
) -> Result<u128> {
    require!(price > 0, OracleError::InvalidPrice);
    let base = amount.checked_mul(price as u128).ok_or(OracleError::MathOverflow)?;
    let net_exp = price_exponent as i64 - token_decimals as i64 + USD_VALUE_DECIMALS as i64;
    if net_exp >= 0 {
        base.checked_mul(pow10(net_exp)?).ok_or_else(|| OracleError::MathOverflow.into())
    } else {
        let factor = pow10(-net_exp)?;
        Ok(if round_up { base.div_ceil(factor) } else { base / factor })
    }
}

pub fn within_age(now: i64, timestamp: i64, max_age_secs: u32) -> bool {
    now.abs_diff(timestamp) <= u64::from(max_age_secs)
}

/// Of two times, the one further from now.
pub fn stalest(now: i64, a: i64, b: i64) -> i64 {
    if now.abs_diff(a) >= now.abs_diff(b) {
        a
    } else {
        b
    }
}
