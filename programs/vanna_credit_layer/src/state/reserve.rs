//! A lending pool: its account, its status, its rate curve, and the arithmetic of its shares and interest.
use crate::constants::{BASIS_POINTS, MAX_RATE_COEFF_WAD, MAX_RESERVE_FACTOR_BPS, RESERVE_SEED, SECONDS_PER_YEAR, WAD};
use crate::errors::VannaError;
use crate::math::{mul_div_ceil, mul_div_floor, u64_from_u128, wad_pow};
use crate::state::debt_position::DebtPosition;
use crate::state::protocol_config::{assert_protocol_action_allowed, ProtocolAction, ProtocolConfig};
use anchor_lang::prelude::*;

#[repr(u8)]
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum ReserveStatus {
    Active = 0,
    SupplyOnly = 1,
    RepayOnly = 2,
    Frozen = 3,
}

impl ReserveStatus {
    pub fn from_u8(value: u8) -> Option<Self> {
        match value {
            0 => Some(Self::Active),
            1 => Some(Self::SupplyOnly),
            2 => Some(Self::RepayOnly),
            3 => Some(Self::Frozen),
            _ => None,
        }
    }
}

/// A pool action runs only if the operating mode allows it and so does the pool's status. Supply-only stops borrowing,
/// repay-only also supplying, and frozen also redeeming. Repaying checks neither.
pub fn assert_pool_action_allowed(config: &ProtocolConfig, reserve: &Reserve, action: ProtocolAction) -> Result<()> {
    use ReserveStatus::*;
    assert_protocol_action_allowed(config, action)?;
    let status = ReserveStatus::from_u8(reserve.status).ok_or(VannaError::InvalidReserveStatus)?;
    let allowed = match action {
        ProtocolAction::Supply => matches!(status, Active | SupplyOnly),
        ProtocolAction::Redeem => status != Frozen,
        ProtocolAction::Borrow => status == Active,
        _ => true,
    };
    require!(allowed, VannaError::InvalidReserveStatus);
    Ok(())
}

#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, PartialEq, Eq)]
pub struct RateCurve {
    pub linear_coeff_wad: u64,
    pub jump_coeff_wad: u64,
    pub rate_multiplier_wad: u64,
}

impl RateCurve {
    pub fn validate(&self) -> Result<()> {
        for coeff in [self.linear_coeff_wad, self.jump_coeff_wad, self.rate_multiplier_wad] {
            require!(coeff > 0 && coeff <= MAX_RATE_COEFF_WAD, VannaError::InvalidRateModel);
        }
        Ok(())
    }

    /// The borrow rate per second, as a WAD, at utilization `util_wad`: a year's rate is
    /// `c3 * (c1 * u + c1 * u^32 + c2 * u^64)`.
    pub fn borrow_rate_per_second_wad(&self, util_wad: u128) -> Result<u128> {
        let linear = self.linear_coeff_wad as u128;
        let jump = self.jump_coeff_wad as u128;

        let linear_term = mul_div_floor(util_wad, linear, WAD)?;
        let steep_term = mul_div_floor(wad_pow(util_wad, 32)?, linear, WAD)?;
        let jump_term = mul_div_floor(wad_pow(util_wad, 64)?, jump, WAD)?;
        let polynomial = linear_term
            .checked_add(steep_term)
            .and_then(|v| v.checked_add(jump_term))
            .ok_or(VannaError::MathOverflow)?;

        let year_wad = (SECONDS_PER_YEAR as u128).checked_mul(WAD).ok_or(VannaError::MathOverflow)?;
        mul_div_floor(self.rate_multiplier_wad as u128, polynomial, year_wad)
    }
}

#[account]
#[derive(InitSpace)]
pub struct Reserve {
    pub asset_config: Pubkey,
    pub underlying_mint: Pubkey,
    /// The reserve's token account: lenders' cash, repayments and fees.
    pub liquidity_vault: Pubkey,
    /// The lenders' share token.
    pub share_mint: Pubkey,

    /// The most lenders may own, cash plus borrows.
    pub supply_cap: u64,
    pub borrow_cap: u64,
    /// The cash the pool counts: a token sent straight to the vault is not counted.
    pub accounted_liquidity_assets: u64,
    /// What borrowers owe, interest included.
    pub total_borrow_assets: u64,
    /// Debt shares across all positions.
    pub total_borrow_shares: u128,
    /// The treasury's share of interest not yet collected.
    pub accrued_protocol_fees: u64,
    /// When interest last accrued.
    pub last_update_timestamp: i64,

    /// `DefaultRateModel`'s c1, c2 and c3.
    pub rate_curve: RateCurve,
    /// The treasury's share of interest, in bps.
    pub reserve_factor_bps: u16,
    /// `ReserveStatus`.
    pub status: u8,
    pub bump: u8,
    /// Lender shares, the first supply's unminted `MIN_INITIAL_SHARES` included.
    pub total_supply_shares: u64,
    /// The fractions of a unit of interest and of fee left by rounding down, carried to the next accrual.
    pub interest_remainder_wad: u128,
    pub fee_remainder: u64,
    pub reserved: [u8; 112],
}

impl Reserve {
    /// The reserve's PDA seeds, for signing as its liquidity vault's owner and its share mint's authority.
    pub fn seeds(&self) -> [&[u8]; 3] {
        [RESERVE_SEED, self.underlying_mint.as_ref(), std::slice::from_ref(&self.bump)]
    }

    pub fn accrue_interest(&mut self, now: i64) -> Result<()> {
        let accrual = accrue(self, now)?;
        self.total_borrow_assets = accrual.new_total_borrow_assets;
        self.accrued_protocol_fees = accrual.new_accrued_protocol_fees;
        self.interest_remainder_wad = accrual.new_interest_remainder_wad;
        self.fee_remainder = accrual.new_fee_remainder;
        self.last_update_timestamp = now;
        Ok(())
    }

    pub fn lender_assets(&self) -> Result<u64> {
        lender_total_assets(self.accounted_liquidity_assets, self.total_borrow_assets, self.accrued_protocol_fees)
    }

    /// What a position owes, in the reserve's token, rounded up. Interest must be accrued first.
    pub fn owed_by(&self, position: &DebtPosition) -> Result<u64> {
        debt_shares_to_assets_up(position.borrow_shares, self.total_borrow_shares, self.total_borrow_assets)
    }

    pub fn repay(&mut self, position: &mut DebtPosition, received: u64, debt: u64) -> Result<u128> {
        let shares = match received >= debt {
            true => position.borrow_shares,
            false => mul_div_floor(received as u128, self.total_borrow_shares, self.total_borrow_assets as u128)?
                .min(position.borrow_shares),
        };
        self.accounted_liquidity_assets =
            self.accounted_liquidity_assets.checked_add(received).ok_or(VannaError::MathOverflow)?;
        self.total_borrow_assets = self.total_borrow_assets.saturating_sub(received.min(debt));
        self.burn_debt_shares(position, shares)?;
        Ok(shares)
    }

    fn burn_debt_shares(&mut self, position: &mut DebtPosition, shares: u128) -> Result<()> {
        self.total_borrow_shares = self.total_borrow_shares.checked_sub(shares).ok_or(VannaError::MathUnderflow)?;
        position.debit_shares(shares)?;
        if self.total_borrow_shares == 0 {
            self.total_borrow_assets = 0;
            self.interest_remainder_wad = 0;
        }
        Ok(())
    }

    /// The pool's settings, as `admin_initialize_reserve` and `ConfigUpdate::Reserve` set them: each bound is checked
    /// here, so both check the same.
    pub fn configure(
        &mut self,
        rate_curve: RateCurve,
        reserve_factor_bps: u16,
        supply_cap: u64,
        borrow_cap: u64,
        status: u8,
    ) -> Result<()> {
        rate_curve.validate()?;
        require!(reserve_factor_bps <= MAX_RESERVE_FACTOR_BPS, VannaError::InvalidRateModel);
        ReserveStatus::from_u8(status).ok_or(VannaError::InvalidReserveStatus)?;
        self.rate_curve = rate_curve;
        self.reserve_factor_bps = reserve_factor_bps;
        self.supply_cap = supply_cap;
        self.borrow_cap = borrow_cap;
        self.status = status;
        Ok(())
    }
}

// Shares: a lender's part of a pool's assets, and a borrower's part of its debt. Every rounding favours the pool: a
// lender gets shares and assets rounded down, a borrower takes debt shares and owes debt rounded up.

/// What the lenders own: cash plus what borrowers owe, minus the treasury's fees. Tokens sent
/// straight to the vault are not cash, so they count for nobody. Two `u64` amounts always add in `u128`.
pub fn lender_total_assets(cash: u64, borrows: u64, fees: u64) -> Result<u64> {
    let gross = u128::from(cash) + u128::from(borrows);
    u64_from_u128(gross.checked_sub(u128::from(fees)).ok_or(VannaError::MathOverflow)?)
}

/// The cash lenders may redeem: the vault's cash beyond the treasury's fees.
pub fn available_lender_cash(cash: u64, fees: u64) -> u64 {
    cash.saturating_sub(fees)
}

/// Shares for a supply, rounded down; 1:1 into an empty pool.
pub fn assets_to_supply_shares_down(assets: u64, total_shares: u64, lender_assets: u64) -> Result<u64> {
    if total_shares == 0 {
        return Ok(assets);
    }
    require!(lender_assets > 0, VannaError::VaultAccountingInvariantFailed);
    u64_from_u128(mul_div_floor(assets.into(), total_shares.into(), lender_assets.into())?)
}

/// Assets for redeemed shares, rounded down.
pub fn supply_shares_to_assets_down(shares: u64, total_shares: u64, lender_assets: u64) -> Result<u64> {
    if total_shares == 0 {
        return Ok(0);
    }
    u64_from_u128(mul_div_floor(shares.into(), lender_assets.into(), total_shares.into())?)
}

/// Debt shares for a borrow, rounded up; 1:1 with no debt.
pub fn assets_to_debt_shares_up(assets: u64, total_shares: u128, total_debt: u64) -> Result<u128> {
    if total_shares == 0 || total_debt == 0 {
        return Ok(assets.into());
    }
    mul_div_ceil(assets.into(), total_shares, total_debt.into())
}

/// What a position owes, rounded up.
pub fn debt_shares_to_assets_up(shares: u128, total_shares: u128, total_debt: u64) -> Result<u64> {
    if total_shares == 0 {
        require!(shares == 0, VannaError::VaultAccountingInvariantFailed);
        return Ok(0);
    }
    u64_from_u128(mul_div_ceil(shares, total_debt.into(), total_shares)?)
}

// Interest: how much of a pool is borrowed, and what its debt accrues at the rate curve.

pub fn utilization_wad(accounted_liquidity_assets: u64, total_borrow_assets: u64) -> Result<u128> {
    let gross = (accounted_liquidity_assets as u128)
        .checked_add(total_borrow_assets as u128)
        .ok_or(VannaError::MathOverflow)?;
    if gross == 0 {
        return Ok(0);
    }
    mul_div_floor(total_borrow_assets as u128, WAD, gross)
}

pub struct AccrualResult {
    pub new_total_borrow_assets: u64,
    pub new_accrued_protocol_fees: u64,
    pub new_interest_remainder_wad: u128,
    pub new_fee_remainder: u64,
    pub interest_accrued: u64,
}

pub fn accrue(reserve: &Reserve, now: i64) -> Result<AccrualResult> {
    let elapsed = now.checked_sub(reserve.last_update_timestamp).ok_or(VannaError::MathOverflow)?;
    require!(elapsed >= 0, VannaError::TimestampRegression);

    if elapsed == 0 || reserve.total_borrow_assets == 0 {
        return Ok(AccrualResult {
            new_total_borrow_assets: reserve.total_borrow_assets,
            new_accrued_protocol_fees: reserve.accrued_protocol_fees,
            new_interest_remainder_wad: if reserve.total_borrow_assets == 0 {
                0
            } else {
                reserve.interest_remainder_wad
            },
            new_fee_remainder: reserve.fee_remainder,
            interest_accrued: 0,
        });
    }

    let lender_cash = available_lender_cash(reserve.accounted_liquidity_assets, reserve.accrued_protocol_fees);
    let util = utilization_wad(lender_cash, reserve.total_borrow_assets)?;
    let rate_per_second = reserve.rate_curve.borrow_rate_per_second_wad(util)?;

    let growth_wad = rate_per_second.saturating_mul(elapsed as u128);
    let scaled =
        (reserve.total_borrow_assets as u128).saturating_mul(growth_wad).saturating_add(reserve.interest_remainder_wad);
    let headroom = u128::from(u64::MAX - reserve.total_borrow_assets);
    let clamped = scaled / WAD > headroom;
    let interest = match clamped {
        true => headroom as u64,
        false => u64_from_u128(scaled / WAD)?,
    };
    let new_interest_remainder_wad = if clamped { 0 } else { scaled % WAD };

    let fee_scaled = (interest as u128)
        .checked_mul(reserve.reserve_factor_bps as u128)
        .and_then(|v| v.checked_add(reserve.fee_remainder as u128))
        .ok_or(VannaError::MathOverflow)?;
    let protocol_fee = u64_from_u128(fee_scaled / BASIS_POINTS as u128)?.min(u64::MAX - reserve.accrued_protocol_fees);
    let new_fee_remainder = (fee_scaled % BASIS_POINTS as u128) as u64;

    let new_total_borrow_assets = reserve.total_borrow_assets + interest;
    let new_accrued_protocol_fees = reserve.accrued_protocol_fees + protocol_fee;

    Ok(AccrualResult {
        new_total_borrow_assets,
        new_accrued_protocol_fees,
        new_interest_remainder_wad,
        new_fee_remainder,
        interest_accrued: interest,
    })
}
