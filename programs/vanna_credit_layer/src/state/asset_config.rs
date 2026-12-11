use crate::constants::BASIS_POINTS;
use crate::errors::VannaError;
use anchor_lang::prelude::*;

#[account]
#[derive(InitSpace)]
pub struct AssetConfig {
    pub mint: Pubkey,
    pub token_program: Pubkey,
    /// The asset's Earn pool, once `admin_initialize_reserve` opens one: only an asset with a pool can be borrowed, and
    /// the pool's `status` says whether it may be borrowed now.
    pub reserve: Pubkey,
    /// How much of this token one margin may count toward borrowing; a liquidation counts all of it.
    pub max_collateral_per_margin: u64,
    pub asset_index: u16,
    pub decimals: u8,
    pub collateral_enabled: bool,
    pub bump: u8,
    /// Whether an owner may deposit this token into a margin. A farm's receipt (kSOL, kUSDC, kUSDT) or a pool's LP token
    /// is collateral that only arrives through `margin_execute`: it counts and can be seized, but is not deposited
    /// directly.
    pub deposits_enabled: bool,
    pub oracle: Pubkey,
    pub issuer_controls_accepted: bool,
    /// How much of this token's value counts as collateral in the health factor. 0 in a config created before this
    /// field: `weight` reads 100% then.
    pub weight_bps: u16,
    pub reserved: [u8; 36],
}

impl AssetConfig {
    pub fn weight(&self) -> u16 {
        match self.weight_bps {
            0 => BASIS_POINTS as u16,
            bps => bps,
        }
    }

    /// From 1 bp to 100%. Lowering it can put margins holding the token under the liquidation line at once.
    pub fn set_weight(&mut self, bps: u16) -> Result<()> {
        require!(bps > 0 && u64::from(bps) <= BASIS_POINTS, VannaError::InvalidRiskParameters);
        self.weight_bps = bps;
        Ok(())
    }
}
