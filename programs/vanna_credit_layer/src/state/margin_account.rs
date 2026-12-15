use crate::constants::{MARGIN_SEED, MAX_ASSETS, MAX_POSITIONS};
use crate::errors::VannaError;
use crate::state::protocol_config::TokenLimit;
use anchor_lang::prelude::*;

pub const EMPTY_ASSET_INDEX: u16 = u16::MAX;

/// Asset indexes a margin's held-token bitmap can name.
pub const HELD_TOKEN_SLOTS: u16 = 256;

#[account]
#[derive(InitSpace)]
pub struct MarginAccount {
    pub authority: Pubkey,
    /// How many of `debt_asset_indexes` are in use.
    pub debt_count: u8,
    /// The assets this margin owes, `EMPTY_ASSET_INDEX` in unused slots.
    pub debt_asset_indexes: [u16; MAX_ASSETS],
    /// Counts this margin's events, so an indexer can order them and notice a gap.
    pub event_sequence: u64,
    pub bump: u8,
    /// One bit per asset index: the allowed tokens this margin holds. Only these count as its collateral.
    pub held_token_bits: [u64; 4],
    /// The NFT mints of the liquidity positions this margin holds, the default key in unused slots. Like the held tokens,
    /// these are the ones its owner used through `margin_execute`: an NFT anyone else sends counts for nothing.
    pub position_mints: [Pubkey; MAX_POSITIONS as usize],
    pub reserved: [u8; 5],
}

/// The tokens whose vault balances count as a margin's collateral, as an instruction sees them.
///
/// A margin counts only the tokens it holds: the ones it deposited, borrowed, or moved through a `margin_execute`
/// call. A balance anyone else sends to one of its vaults does not count, so it can neither push the margin past the
/// protocol's per-margin token limit nor make a liquidation read more accounts.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct HeldTokens {
    pub bits: [u64; 4],
}

impl HeldTokens {
    /// Whether the margin holds this token, so its vault balance counts as collateral.
    pub fn holds(&self, asset_index: u16) -> bool {
        asset_index < HELD_TOKEN_SLOTS && self.bits[usize::from(asset_index) / 64] & (1 << (asset_index % 64)) != 0
    }

    pub fn hold(&mut self, asset_index: u16) -> Result<()> {
        require!(asset_index < HELD_TOKEN_SLOTS, VannaError::TooManyAssets);
        self.bits[usize::from(asset_index) / 64] |= 1 << (asset_index % 64);
        Ok(())
    }

    pub fn release(&mut self, asset_index: u16) {
        if asset_index < HELD_TOKEN_SLOTS {
            self.bits[usize::from(asset_index) / 64] &= !(1 << (asset_index % 64));
        }
    }

    /// The tokens held: the number the per-margin limit counts. A token taken off the allow-list still takes its slot
    /// until the owner withdraws it, so putting it back on the list can never leave a margin over the limit, which
    /// bounds what a liquidation close-out has to list.
    pub fn count(&self) -> usize {
        self.bits.iter().map(|word| word.count_ones() as usize).sum()
    }

    fn release_empty(&mut self, observed: &[(u16, u64)]) {
        for (index, _) in observed.iter().filter(|(_, amount)| *amount == 0) {
            self.release(*index);
        }
    }

    /// Whether this holds a token `other` does not.
    fn adds_to(&self, other: &Self) -> bool {
        self.bits.iter().zip(&other.bits).any(|(ours, theirs)| ours & !theirs != 0)
    }
}

impl MarginAccount {
    pub fn new_empty(authority: Pubkey, bump: u8) -> Self {
        Self {
            authority,
            debt_count: 0,
            debt_asset_indexes: [EMPTY_ASSET_INDEX; MAX_ASSETS],
            event_sequence: 0,
            bump,
            held_token_bits: [0; 4],
            position_mints: [Pubkey::default(); MAX_POSITIONS as usize],
            reserved: [0u8; 5],
        }
    }

    /// The margin's PDA seeds, for signing as the owner of its vaults.
    pub fn seeds(&self) -> [&[u8]; 3] {
        [MARGIN_SEED, self.authority.as_ref(), std::slice::from_ref(&self.bump)]
    }

    /// The held tokens an instruction works with.
    pub fn held_tokens(&self) -> HeldTokens {
        HeldTokens { bits: self.held_token_bits }
    }

    /// Saves `held` at the end of an instruction that may add tokens. The `added` tokens (the instruction moved
    /// them in or out of the margin for its owner) become held when they are allowed, and each `observed` vault
    /// left empty is released. Growing past the limit fails; a margin over it (the admin lowered it) keeps working with
    /// the tokens it already holds.
    pub fn commit_held_tokens(
        &mut self,
        mut held: HeldTokens,
        limit: &TokenLimit,
        added: &[u16],
        observed: &[(u16, u64)],
    ) -> Result<()> {
        for index in added.iter().copied().filter(|index| limit.is_allowed(*index)) {
            held.hold(index)?;
        }
        held.release_empty(observed);
        let count = held.count() + self.positions().count();
        require!(
            !held.adds_to(&self.held_tokens()) || count <= usize::from(limit.max_tokens),
            VannaError::TooManyTokensHeld
        );
        self.held_token_bits = held.bits;
        Ok(())
    }

    /// The liquidity positions the margin holds, by NFT mint.
    pub fn positions(&self) -> impl Iterator<Item = Pubkey> + '_ {
        self.position_mints.iter().copied().filter(|mint| *mint != Pubkey::default())
    }

    pub fn holds_position(&self, mint: &Pubkey) -> bool {
        self.positions().any(|held| held == *mint)
    }

    /// Lists a position whose NFT the margin holds, or takes a closed one off the list. A position counts against the token
    /// limit like a token, since a liquidation has to list it too.
    pub fn track_position(&mut self, mint: Pubkey, is_held: bool, limit: &TokenLimit) -> Result<()> {
        if self.holds_position(&mint) == is_held {
            return Ok(());
        }
        let (from, to) = if is_held { (Pubkey::default(), mint) } else { (mint, Pubkey::default()) };
        let slot = self.position_mints.iter_mut().find(|held| **held == from).ok_or(VannaError::TooManyPositions)?;
        *slot = to;
        let count = self.held_tokens().count() + self.positions().count();
        require!(!is_held || count <= usize::from(limit.max_tokens), VannaError::TooManyTokensHeld);
        Ok(())
    }

    /// Every position went to a liquidator.
    pub fn clear_positions(&mut self) {
        self.position_mints = Default::default();
    }

    /// Releases each held token whose vault an instruction `observed` empty. Releasing never fails and never
    /// lowers health (an empty vault counts for nothing), so instructions that add no tokens call this alone.
    pub fn release_empty_tokens(&mut self, observed: &[(u16, u64)]) {
        let mut held = self.held_tokens();
        held.release_empty(observed);
        self.held_token_bits = held.bits;
    }

    pub fn is_debt_active(&self, asset_index: u16) -> bool {
        self.debt_asset_indexes.contains(&asset_index)
    }

    pub fn add_active_debt(&mut self, asset_index: u16) -> Result<()> {
        require!(!self.is_debt_active(asset_index), VannaError::DuplicateAssetIndex);
        let slot =
            self.debt_asset_indexes.iter_mut().find(|v| **v == EMPTY_ASSET_INDEX).ok_or(VannaError::TooManyAssets)?;
        *slot = asset_index;
        self.debt_count = self.debt_count.checked_add(1).ok_or(VannaError::MathOverflow)?;
        Ok(())
    }

    pub fn remove_active_debt(&mut self, asset_index: u16) -> Result<()> {
        let slot = self
            .debt_asset_indexes
            .iter_mut()
            .find(|v| **v == asset_index)
            .ok_or(VannaError::IncompletePositionAccounts)?;
        *slot = EMPTY_ASSET_INDEX;
        self.debt_count = self.debt_count.checked_sub(1).ok_or(VannaError::MathUnderflow)?;
        Ok(())
    }

    pub fn active_debt_indexes(&self) -> impl Iterator<Item = u16> + '_ {
        self.debt_asset_indexes.iter().copied().filter(|v| *v != EMPTY_ASSET_INDEX)
    }

    /// No debt left: the margin may be closed. It may still hold tokens.
    pub fn is_debt_free(&self) -> bool {
        self.debt_count == 0
    }

    pub fn next_event_sequence(&mut self) -> Result<u64> {
        self.event_sequence = self.event_sequence.checked_add(1).ok_or(VannaError::MathOverflow)?;
        Ok(self.event_sequence)
    }
}
