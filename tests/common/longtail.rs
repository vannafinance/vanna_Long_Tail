//! The protocol as the deploy config sets it up: eight collateral tokens priced by CoinGecko feeds, USDC, USDT and SOL
//! pools to borrow from, at most 3x, the 1.45 borrow line and the 1.1 liquidation line.
use super::feeds::*;
use super::kamino::set_token_balance;
use super::*;
use vanna_oracle::FeedConfig;

pub const COLLATERAL: [Pubkey; 8] = [USDC_MINT, USDT_MINT, SOL_MINT, BOME_MINT, WIF_MINT, JUP_MINT, POPCAT_MINT, RAY_MINT];
pub const BORROWABLE: [Pubkey; 3] = [USDC_MINT, USDT_MINT, SOL_MINT];

pub const USD_E9: u64 = 1_000_000_000;
pub const LIMITS: (u16, u16, u32) = (11_000, 14_500, 30_000);

pub struct LongTail {
    pub svm: LiteSVM,
    pub admin: Keypair,
    pub keeper: Keypair,
    /// Every registered token: the eight above, then the LP tokens an LP suite registers.
    pub mints: Vec<Pubkey>,
    /// The pools of those LP tokens.
    pub pools: Vec<Pubkey>,
    /// What else the oracle reads in a suite with concentrated liquidity: another feed, the pool and its positions.
    pub extra_oracles: Vec<Pubkey>,
}

/// Round prices: what a borrow or a swap does to health can be read off the amounts.
pub fn price_of_mint(mint: &Pubkey) -> u64 {
    match *mint {
        SOL_MINT => 200 * USD_E9,
        WIF_MINT => 2 * USD_E9,
        JUP_MINT => USD_E9 / 2,
        BOME_MINT => USD_E9 / 100,
        _ => USD_E9,
    }
}

pub fn decimals(mint: &Pubkey) -> u32 {
    match *mint {
        SOL_MINT | POPCAT_MINT => 9,
        GLDX_MINT => 8,
        _ => 6,
    }
}

/// `amount` whole tokens.
pub fn units(mint: &Pubkey, amount: u64) -> u64 {
    amount * 10u64.pow(decimals(mint))
}

/// `usd` dollars of the token at its starting price.
pub fn worth(mint: &Pubkey, usd: u64) -> u64 {
    (u128::from(units(mint, usd)) * u128::from(USD_E9) / u128::from(price_of_mint(mint))) as u64
}

impl LongTail {
    /// `load` adds whatever mainnet accounts and programs a suite needs, before the protocol is set up.
    pub fn new(load: impl FnOnce(&mut LiteSVM)) -> Self {
        let mut svm = setup_svm();
        load_pool_fixtures(&mut svm);
        load(&mut svm);
        let (admin, keeper) = (funded_keypair(&mut svm), funded_keypair(&mut svm));
        let mut env = Self { svm, admin, keeper, mints: COLLATERAL.to_vec(), pools: Vec::new(), extra_oracles: Vec::new() };
        let a = env.admin.pubkey();
        set_upgrade_authority(&mut env.svm, &a);
        let init = ix_initialize_protocol_lines(&a, &Pubkey::new_unique(), &a, 20, 2, 8, LIMITS);
        env.admin_send(&[init]).unwrap();
        for mint in COLLATERAL {
            let config = feed_config(&env.keeper.pubkey());
            env.admin_send(&[ix_open_price_feed(&a, &mint, config)]).unwrap();
            env.set_price(&mint, price_of_mint(&mint));
            let feed = price_feed_pda(&mint);
            env.admin_send(&[
                ix_set_price_source_as(&a, &mint, SourceKind::CoinGecko, OracleConfig::default(), &[feed]),
                ix_register_token(&a, &a, &mint, &anchor_spl::token::ID, &[feed], UNCAPPED, true),
            ])
            .unwrap_or_else(|failure| panic!("register {mint}: {failure:?}"));
        }
        let lender = funded_keypair(&mut env.svm);
        for mint in BORROWABLE {
            env.admin_send(&[ix_admin_initialize_reserve(&a, &a, &mint, DEFAULT_RATE_CURVE, 1_000, UNCAPPED, UNCAPPED, 0)]).unwrap();
            let amount = units(&mint, 10_000);
            set_token_balance(&mut env.svm, &lender.pubkey(), &mint, amount);
            send(&mut env.svm, &lender, &[ix_lender_supply(&lender.pubkey(), &mint, amount, 1)], &[]).unwrap();
        }
        env
    }

    /// Through a lookup table once there are pools, as their many accounts need on mainnet.
    pub fn send(&mut self, user: &Keypair, ixs: &[Instruction]) -> TransactionResult {
        match self.pools.is_empty() && self.extra_oracles.is_empty() {
            true => send(&mut self.svm, user, ixs, &[]),
            false => send_v0(&mut self.svm, user, ixs).0,
        }
    }

    pub fn admin_send(&mut self, ixs: &[Instruction]) -> TransactionResult {
        let admin = self.admin.insecure_clone();
        send(&mut self.svm, &admin, ixs, &[])
    }

    pub fn update_asset(&mut self, update: ConfigUpdate, mint: &Pubkey) {
        let ix = ix_admin_update_config(&self.admin.pubkey(), update, Some(mint));
        self.admin_send(&[ix]).expect("update the asset");
    }

    /// A post one second after the last, so it is always newer.
    pub fn set_price(&mut self, mint: &Pubkey, price_usd_e9: u64) {
        advance_time(&mut self.svm, 1);
        let now = self.svm.get_sysvar::<Clock>().unix_timestamp;
        let keeper = self.keeper.insecure_clone();
        send(&mut self.svm, &keeper, &[ix_update_price(&keeper.pubkey(), mint, price_usd_e9, now, &[])], &[]).expect("post a price");
    }

    /// From now on the token's posts are checked against a Pyth feed, and a stablecoin's against its band, as the deploy
    /// config has it.
    pub fn check_against_pyth(&mut self, mint: &Pubkey) {
        let now = self.svm.get_sysvar::<Clock>().unix_timestamp;
        let feed = mint.to_bytes();
        set_pyth(&mut self.svm, feed, price_of_mint(mint) as i64, -9, now);
        let mut config = FeedConfig { reference: pyth_oracle(&feed, 120, 200), ..feed_config(&self.keeper.pubkey()) };
        if [USDC_MINT, USDT_MINT].contains(mint) {
            (config.min_price_usd_e9, config.max_price_usd_e9) = PEG_BAND;
        }
        let ix = ix_set_price_feed(&self.admin.pubkey(), mint, config);
        self.admin_send(&[ix]).expect("check the feed against Pyth");
    }

    /// A post of a token checked that way, with what Pyth says of it.
    pub fn post_against(&mut self, mint: &Pubkey, posted_usd_e9: u64, pyth_usd_e9: u64) {
        advance_time(&mut self.svm, 1);
        let now = self.svm.get_sysvar::<Clock>().unix_timestamp;
        let pyth = set_pyth(&mut self.svm, mint.to_bytes(), pyth_usd_e9 as i64, -9, now);
        let keeper = self.keeper.insecure_clone();
        let ix = ix_update_price(&keeper.pubkey(), mint, posted_usd_e9, now, &[pyth]);
        send(&mut self.svm, &keeper, &[ix], &[]).expect("post a price");
    }

    pub fn pause(&mut self, mint: &Pubkey, paused: bool) {
        let ix = ix_pause_price_feed(&self.admin.pubkey(), mint, paused);
        self.admin_send(&[ix]).expect("pause a feed");
    }

    /// Lets `stale` go stale while every other feed keeps being posted.
    pub fn let_go_stale(&mut self, stale: &Pubkey) {
        advance_time(&mut self.svm, 121);
        for mint in COLLATERAL.iter().filter(|mint| *mint != stale) {
            let price = fetch_price_feed(&self.svm, mint).price_usd_e9;
            self.set_price(mint, price);
        }
    }

    pub fn user(&mut self) -> (Keypair, Pubkey) {
        let user = funded_keypair(&mut self.svm);
        let u = user.pubkey();
        send(&mut self.svm, &user, &[ix_user_create_margin(&u, &u)], &[]).unwrap();
        (user, margin_pda(&u).0)
    }

    /// A margin holding `collateral` (in whole USDC) and owing `debt` USDC, which it keeps.
    pub fn borrower(&mut self, collateral: u64, debt: u64) -> (Keypair, Pubkey) {
        let (user, margin) = self.user();
        self.deposit(&user, &USDC_MINT, units(&USDC_MINT, collateral)).unwrap();
        self.borrow(&user, &USDC_MINT, units(&USDC_MINT, debt)).unwrap();
        (user, margin)
    }

    /// `amount` of the token, put in the owner's wallet first. A token new to a margin that owes something brings the
    /// held positions with it.
    pub fn deposit(&mut self, user: &Keypair, mint: &Pubkey, amount: u64) -> TransactionResult {
        let u = user.pubkey();
        set_token_balance(&mut self.svm, &u, mint, amount);
        let mut ix = ix_user_deposit_collateral_with(&u, &margin_pda(&u).0, mint, &token_program_of(&self.svm, mint), amount);
        let margin = fetch_margin(&self.svm, &u);
        let index = fetch_asset_config(&self.svm, mint).asset_index;
        if margin.debt_count > 0 && !margin.held_tokens().holds(index) {
            ix.accounts.extend(with_oracles(self.held(&u), &self.oracles()));
        }
        self.send(user, &[compute_budget(), ix])
    }

    pub fn feeds(&self) -> Vec<Pubkey> {
        COLLATERAL.iter().map(price_feed_pda).collect()
    }

    /// The feeds, then what prices the LP tokens and the positions.
    pub fn oracles(&self) -> Vec<Pubkey> {
        let mut accounts = self.feeds();
        accounts.extend(self.pools.iter().flat_map(|pool| lp::Pool::read(&self.svm, pool).priced_by()));
        accounts.extend(&self.extra_oracles);
        accounts
    }

    /// The positions of `user`'s margin as a liquidation lists them.
    pub fn held(&self, user: &Pubkey) -> Vec<AccountMeta> {
        held_groups(&self.svm, user, &self.mints)
    }

    /// The positions of `user`'s margin with every allowed token, less the ones an instruction names itself.
    pub fn health(&self, user: &Pubkey, named_token: Option<&Pubkey>, named_debt: Option<&Pubkey>) -> Vec<AccountMeta> {
        health_groups(&self.svm, user, &self.mints, named_token, named_debt)
    }

    pub fn borrow(&mut self, user: &Keypair, mint: &Pubkey, amount: u64) -> TransactionResult {
        let u = user.pubkey();
        let groups = self.health(&u, Some(mint), Some(mint));
        let ix = ix_user_borrow(&u, &margin_pda(&u).0, mint, amount, u128::MAX, &with_oracles(groups, &self.oracles()));
        self.send(user, &[compute_budget(), ix])
    }

    pub fn withdraw(&mut self, user: &Keypair, mint: &Pubkey, amount: u64) -> TransactionResult {
        let u = user.pubkey();
        set_token_balance(&mut self.svm, &u, mint, 0);
        let groups = self.health(&u, Some(mint), None);
        let program = token_program_of(&self.svm, mint);
        let ix = ix_user_withdraw_collateral_with(&u, &margin_pda(&u).0, mint, &program, amount, 0, &with_oracles(groups, &self.oracles()));
        self.send(user, &[compute_budget(), ix])
    }

    pub fn repay(&mut self, user: &Keypair, mint: &Pubkey, amount: u64) -> TransactionResult {
        let u = user.pubkey();
        self.send(user, &[ix_user_repay_from_margin(&u, &margin_pda(&u).0, mint, amount, false)])
    }

    /// Someone who can repay any debt here.
    pub fn liquidator(&mut self) -> Keypair {
        let liquidator = funded_keypair(&mut self.svm);
        for mint in BORROWABLE {
            set_token_balance(&mut self.svm, &liquidator.pubkey(), &mint, units(&mint, 10_000));
        }
        liquidator
    }

    /// A close-out by such a liquidator.
    pub fn liquidate(&mut self, user: &Keypair) -> TransactionResult {
        let liquidator = self.liquidator();
        let (l, u) = (liquidator.pubkey(), user.pubkey());
        let ixs = close_out_ixs(&self.svm, &l, &u, &self.mints, &self.oracles());
        self.send(&liquidator, &ixs)
    }

    pub fn balance(&self, margin: &Pubkey, mint: &Pubkey) -> u64 {
        let vault = ata_for(margin, mint, &token_program_of(&self.svm, mint));
        self.svm.get_account(&vault).map_or(0, |_| token_balance(&self.svm, &vault))
    }

    /// Turns what the margin holds of one token into another, as a swap at `out` would, without calling a venue.
    pub fn convert(&mut self, user: &Keypair, from: &Pubkey, to: &Pubkey, out: u64) {
        let margin = margin_pda(&user.pubkey()).0;
        self.deposit(user, to, 1).expect("the margin holds the token it receives");
        set_token_balance(&mut self.svm, &margin, from, 0);
        set_token_balance(&mut self.svm, &margin, to, out);
    }
}
