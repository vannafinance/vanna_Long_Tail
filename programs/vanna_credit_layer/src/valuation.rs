//! Pricing a margin's positions and the health that decides borrows, withdrawals, external calls and liquidations.
use crate::constants::{BASIS_POINTS, MAX_STALE_COLLATERAL_BPS, POSITION_WEIGHT_BPS, UNCAPPED, WAD};
use crate::errors::VannaError;
use crate::interface::{get_price, AgentAccounts, PriceChecks, PriceQuery, PriceResult};
use crate::math::{mul_div_floor, mul_div_ratio};
use crate::state::asset_config::AssetConfig;
use crate::state::margin_account::EMPTY_ASSET_INDEX;
use anchor_lang::prelude::*;

#[derive(Clone, Copy, Debug)]
pub struct Holding {
    pub asset_index: u16,
    pub oracle: Pubkey,
    pub query: PriceQuery,
    pub cap: u64,
    pub is_debt: bool,
    pub is_position: bool,
    pub lends: bool,
    pub weight_bps: u16,
}

impl Holding {
    pub fn token(asset: &AssetConfig, amount: u64, is_debt: bool) -> Self {
        Self {
            asset_index: asset.asset_index,
            oracle: asset.oracle,
            query: PriceQuery::token(asset.mint, amount, is_debt),
            cap: if is_debt { UNCAPPED } else { asset.max_collateral_per_margin },
            is_debt,
            is_position: false,
            lends: asset.collateral_enabled,
            weight_bps: asset.weight(),
        }
    }

    /// A liquidity position: its NFT, of which a margin holds 1 or 0. An NFT is in no asset config, so `oracle_for` says
    /// which oracle prices it.
    pub fn position(nft_mint: Pubkey, amount: u64) -> Self {
        Self {
            asset_index: EMPTY_ASSET_INDEX,
            oracle: Pubkey::default(),
            query: PriceQuery::token(nft_mint, amount, false),
            cap: UNCAPPED,
            is_debt: false,
            is_position: true,
            lends: true,
            weight_bps: POSITION_WEIGHT_BPS,
        }
    }

    pub fn held(&self) -> u64 {
        self.query.amount
    }

    pub fn counted(&self) -> u64 {
        self.query.amount.min(self.cap)
    }

    pub fn set_amount(&mut self, amount: u64) {
        self.query.amount = amount;
    }

    pub fn is_token(&self) -> bool {
        !self.is_debt && !self.is_position
    }

    fn is_priced(&self) -> bool {
        self.query.amount > 0
    }
}

// Health: what a margin holds over what it owes.

#[derive(Clone, Copy)]
pub struct CollateralValuation {
    pub collateral_value: u128,
    pub weight_bps: u16,
}

#[derive(Clone, Copy)]
pub struct DebtValuation {
    pub debt_value: u128,
}

/// A margin's health factor, as a WAD: the value it holds, each token times its weight, over the value it owes. An
/// action that adds risk must leave it at the borrow line or above; at or under the liquidation line, the margin can be
/// liquidated. `collateral_value` is unweighted, which leverage is measured on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HealthSnapshot {
    pub collateral_value: u128,
    pub weighted_value: u128,
    pub debt_value: u128,
    pub health_factor_wad: u128,
}

impl HealthSnapshot {
    /// No debt, or a health factor above `line_wad`.
    pub fn is_above(&self, line_wad: u128) -> bool {
        self.debt_value == 0 || self.health_factor_wad > line_wad
    }

    /// No debt, or a health factor of `line_wad` or more: what an action that adds risk must leave.
    pub fn is_at_least(&self, line_wad: u128) -> bool {
        self.debt_value == 0 || self.health_factor_wad >= line_wad
    }

    /// Total assets over total assets less debt, in whole bps rounded down, so that a debt rounded up by a fraction of
    /// a cent does not push a position at exactly the maximum over it. `None` once the debt takes up every asset.
    pub fn leverage_bps(&self) -> Result<Option<u128>> {
        if self.debt_value == 0 {
            return Ok(Some(u128::from(BASIS_POINTS)));
        }
        match self.collateral_value.checked_sub(self.debt_value) {
            None | Some(0) => Ok(None),
            Some(equity) => mul_div_floor(self.collateral_value, u128::from(BASIS_POINTS), equity).map(Some),
        }
    }

    pub fn is_within_leverage(&self, max_bps: u32) -> Result<bool> {
        Ok(self.leverage_bps()?.is_some_and(|leverage| leverage <= u128::from(max_bps)))
    }

    /// Debt, and a health factor at or under `line_wad` (the liquidation line).
    pub fn is_liquidatable(&self, line_wad: u128) -> bool {
        self.debt_value > 0 && self.health_factor_wad <= line_wad
    }
}

fn health_factor_wad(collateral_value: u128, debt_value: u128) -> Result<u128> {
    if debt_value == 0 {
        Ok(u128::MAX)
    } else {
        mul_div_floor(collateral_value, WAD, debt_value)
    }
}

pub fn calculate_health(collaterals: &[CollateralValuation], debts: &[DebtValuation]) -> Result<HealthSnapshot> {
    let mut total_collateral_value: u128 = 0;
    let mut total_weighted_value: u128 = 0;
    for c in collaterals {
        total_collateral_value =
            total_collateral_value.checked_add(c.collateral_value).ok_or(VannaError::MathOverflow)?;
        let weighted = mul_div_floor(c.collateral_value, c.weight_bps.into(), BASIS_POINTS.into())?;
        total_weighted_value = total_weighted_value.checked_add(weighted).ok_or(VannaError::MathOverflow)?;
    }

    let mut total_debt_value: u128 = 0;
    for d in debts {
        total_debt_value = total_debt_value.checked_add(d.debt_value).ok_or(VannaError::MathOverflow)?;
    }

    Ok(HealthSnapshot {
        collateral_value: total_collateral_value,
        weighted_value: total_weighted_value,
        debt_value: total_debt_value,
        health_factor_wad: health_factor_wad(total_weighted_value, total_debt_value)?,
    })
}

/// A margin's positions, priced. The health factor is the value of every token the margin holds (borrowed funds, farm
/// receipts, LP tokens and liquidity positions included), each times its weight, over the value of everything it owes:
///
/// | action           | allowed when, after it                                                                       |
/// |------------------|----------------------------------------------------------------------------------------------|
/// | borrow           | leverage within `max_leverage` and health at the borrow line                                 |
/// | withdraw         | health at the borrow line, or no debt                                                        |
/// | `margin_execute` | the same; or over the liquidation line and no lower than before the call                     |
/// | repay, deposit   | always (but a new token may not just stall a liquidation)                                    |
/// | liquidate        | health at or under the liquidation line                                                      |
///
/// The first three value each position at the oracle's `borrow_value` (a token at the lower of spot and its TWAP, a debt
/// at the higher; a CoinGecko feed has one price for both) and need every price the margin depends on fresh and not
/// paused. A liquidation values each position at `value`, in full, and goes on while a feed is paused: `value` is then
/// at whichever of the two prices that disagree is better for the margin, so one wrong price liquidates no one.
pub struct Valuation {
    pub prices: Vec<PriceResult>,
    is_debt: Vec<bool>,
    lends: Vec<bool>,
    weights_bps: Vec<u16>,
}

impl Valuation {
    /// Health after a borrow or a withdrawal, which must leave it at the borrow line; a borrow also within the maximum
    /// leverage.
    pub fn borrow_health(
        &self,
        required: PriceChecks,
        line_wad: u128,
        max_leverage_bps: Option<u32>,
    ) -> Result<HealthSnapshot> {
        self.require_usable()?;
        self.require_debt_checks(required)?;
        let health = self.health_with(|slot, price| {
            Ok(match self.is_debt[slot] {
                true => Some(price.borrow_value),
                false => match self.lends[slot] && PriceChecks(price.checks).contains(required) {
                    true => Some(price.borrow_value),
                    false => None,
                },
            })
        })?;
        if let Some(max_bps) = max_leverage_bps {
            if !health.is_within_leverage(max_bps)? {
                return Err(self.refusal(required, VannaError::LeverageTooHigh));
            }
        }
        if !health.is_at_least(line_wad) {
            return Err(self.refusal(required, VannaError::HealthTooLow));
        }
        Ok(health)
    }

    /// Health after an external call; `margin_execute` decides what it must be. A margin with no debt depends on no
    /// price.
    pub fn exec_health(&self) -> Result<HealthSnapshot> {
        if self.is_debt.contains(&true) {
            self.require_usable()?;
        }
        self.require_debt_checks(PriceChecks::LIQUIDATION)?;
        for (price, is_debt) in self.prices.iter().zip(&self.is_debt) {
            let checks = PriceChecks(price.checks);
            if *is_debt && !checks.contains(PriceChecks::ALL) {
                require!(checks.contains(PriceChecks::TWAP_FRESH), VannaError::PriceTooDivergentFromTwap);
            }
        }
        self.health_with(|slot, price| {
            let trusted = PriceChecks(price.checks).contains(PriceChecks::ALL);
            Ok(match (self.is_debt[slot], trusted && self.lends[slot]) {
                (true, _) => Some(price.borrow_value),
                (false, true) => Some(price.borrow_value),
                (false, false) => None,
            })
        })
    }

    /// Health for a liquidation, each position at its `value`, in full. Every debt is priced fresh. A token priced
    /// stale counts for nothing; one priced fresh but too uncertain (a confidence interval wider than its bound) counts
    /// at its value. Such tokens together may be at most `MAX_STALE_COLLATERAL_BPS` of the collateral (`PriceStale`,
    /// or `ConfidenceTooWide` once an uncertain price tips it over), and uncertain debts at most that share of the
    /// debt. So a dust holding or a dust debt can never block a close-out.
    pub fn liquidation_health(&self) -> Result<HealthSnapshot> {
        self.require_debt_checks(PriceChecks::FRESH)?;
        let add = |sum: u128, value: u128| sum.checked_add(value).ok_or(VannaError::MathOverflow);
        let (mut stale, mut uncertain, mut total) = (0u128, 0u128, 0u128);
        let (mut uncertain_debt, mut total_debt) = (0u128, 0u128);
        for (slot, price) in self.prices.iter().enumerate() {
            let checks = PriceChecks(price.checks);
            let confident = checks.contains(PriceChecks::CONFIDENCE_OK);
            if self.is_debt[slot] {
                total_debt = add(total_debt, price.value)?;
                if !confident {
                    uncertain_debt = add(uncertain_debt, price.value)?;
                }
                continue;
            }
            total = add(total, price.value)?;
            if !checks.contains(PriceChecks::FRESH) {
                stale = add(stale, price.value)?;
            } else if !confident {
                uncertain = add(uncertain, price.value)?;
            }
        }
        require!(is_minor(stale, total)?, VannaError::PriceStale);
        require!(
            is_minor(add(stale, uncertain)?, total)? && is_minor(uncertain_debt, total_debt)?,
            VannaError::ConfidenceTooWide
        );
        self.health_with(|slot, price| {
            let fresh = PriceChecks(price.checks).contains(PriceChecks::FRESH);
            Ok((self.is_debt[slot] || fresh).then_some(price.value))
        })
    }

    /// The error a refused borrow, withdrawal or call reports: the price check a counted position failed (a SOL price
    /// too far from its TWAP, so SOL did not count), or else `otherwise`. A token that is not collateral never counts
    /// toward borrowing, so its price does not decide the error.
    pub(crate) fn refusal(&self, required: PriceChecks, otherwise: VannaError) -> Error {
        let checks = (0..self.prices.len())
            .filter(|slot| self.is_debt[*slot] || self.lends[*slot])
            .fold(PriceChecks::ALL, |checks, slot| checks.intersection(PriceChecks(self.prices[slot].checks)));
        match require_checks(checks, required) {
            Err(error) => error,
            Ok(()) => otherwise.into(),
        }
    }

    /// Every price the margin depends on is fresh and its feed not paused: of each debt, and of each token it holds
    /// that counts as collateral.
    fn require_usable(&self) -> Result<()> {
        for (slot, price) in self.prices.iter().enumerate() {
            if self.is_debt[slot] || self.lends[slot] {
                require_checks(PriceChecks(price.checks), PriceChecks::USABLE)?;
            }
        }
        Ok(())
    }

    fn require_debt_checks(&self, required: PriceChecks) -> Result<()> {
        for (price, is_debt) in self.prices.iter().zip(&self.is_debt) {
            if *is_debt {
                require_checks(PriceChecks(price.checks), required)?;
            }
        }
        Ok(())
    }

    fn health_with(&self, counts: impl Fn(usize, &PriceResult) -> Result<Option<u128>>) -> Result<HealthSnapshot> {
        let mut collaterals = Vec::new();
        let mut debts = Vec::new();
        for (slot, price) in self.prices.iter().enumerate() {
            match (counts(slot, price)?, self.is_debt[slot]) {
                (Some(value), true) => debts.push(DebtValuation { debt_value: value }),
                (Some(value), false) => collaterals
                    .push(CollateralValuation { collateral_value: value, weight_bps: self.weights_bps[slot] }),
                (None, _) => {}
            }
        }
        calculate_health(&collaterals, &debts)
    }
}

/// Whether `part` is at most `MAX_STALE_COLLATERAL_BPS` of `whole`: how much untrusted value a liquidation tolerates.
fn is_minor(part: u128, whole: u128) -> Result<bool> {
    let part = part.checked_mul(u128::from(BASIS_POINTS)).ok_or(VannaError::MathOverflow)?;
    let allowed = whole.checked_mul(u128::from(MAX_STALE_COLLATERAL_BPS)).ok_or(VannaError::MathOverflow)?;
    Ok(part <= allowed)
}

pub fn require_checks(checks: PriceChecks, required: PriceChecks) -> Result<()> {
    let missing = checks.missing(required);
    require!(!missing.contains(PriceChecks::FRESH), VannaError::PriceStale);
    require!(!missing.contains(PriceChecks::LIVE), VannaError::PricePaused);
    require!(!missing.contains(PriceChecks::TWAP_OK), VannaError::PriceTooDivergentFromTwap);
    require!(!missing.contains(PriceChecks::CONFIDENCE_OK), VannaError::ConfidenceTooWide);
    Ok(())
}

/// The oracles that price `holdings`, each once: the programs whose accounts an instruction's agent segments carry.
pub fn agents_of(holdings: &[Holding]) -> Vec<Pubkey> {
    let mut agents: Vec<Pubkey> = Vec::new();
    for key in holdings.iter().filter(|h| !h.is_position).map(|h| h.oracle) {
        if !agents.contains(&key) {
            agents.push(key);
        }
    }
    agents
}

/// The oracle that prices a holding: its asset's, and for a liquidity position the one that prices the margin's tokens.
fn oracle_for(holding: &Holding, holdings: &[Holding]) -> Pubkey {
    let asset = if holding.is_position { holdings.iter().find(|h| !h.is_position) } else { Some(holding) };
    asset.map_or(Pubkey::default(), |asset| asset.oracle)
}

#[inline(never)]
pub fn value_holdings(holdings: &[Holding], agents: &AgentAccounts) -> Result<Valuation> {
    let mut prices = vec![PriceResult { value: 0, borrow_value: 0, checks: PriceChecks::ALL.0 }; holdings.len()];
    let mut done: Vec<bool> = holdings.iter().map(|holding| !holding.is_priced()).collect();
    for i in 0..holdings.len() {
        if done[i] {
            continue;
        }
        let oracle = oracle_for(&holdings[i], holdings);
        let members: Vec<usize> =
            (i..holdings.len()).filter(|j| !done[*j] && oracle_for(&holdings[*j], holdings) == oracle).collect();
        let queries: Vec<PriceQuery> = members.iter().map(|j| holdings[*j].query).collect();
        let (program, accounts) = agents.get(&oracle)?;
        let answers = get_price(program, accounts, &queries)?;
        for (j, answer) in members.into_iter().zip(answers) {
            prices[j] = answer;
            done[j] = true;
        }
    }
    // Borrowing counts the oracle's `borrow_value`, down to what the asset's per-margin cap lets count.
    for (price, holding) in prices.iter_mut().zip(holdings) {
        if holding.counted() < holding.held() {
            price.borrow_value = mul_div_ratio(price.borrow_value, holding.counted(), holding.held())?;
        }
    }
    Ok(Valuation {
        prices,
        is_debt: holdings.iter().map(|holding| holding.is_debt).collect(),
        lends: holdings.iter().map(|holding| holding.lends).collect(),
        weights_bps: holdings.iter().map(|holding| holding.weight_bps).collect(),
    })
}
