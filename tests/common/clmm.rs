//! A real Raydium CLMM pool for the concentrated-liquidity tests: the program, a mainnet snapshot of GLDx/USDC, and the
//! calls a margin (or a wallet) makes about a position, laid out as the program lays them out.
use super::feeds::*;
use super::kamino::set_token_balance;
use super::longtail::*;
use super::lp::{call, Call};
use super::mainnet::gunzip;
use super::*;
use vanna_credit_layer::interface::{PriceQuery, PriceResult};
use vanna_validator::raydium::{self, CLMM as RAYDIUM_CLMM};

include!("../fixtures/clmm/snapshot.rs");

pub const GLDX_USDC: Pubkey = pubkey!("78ReVNMLGRWmjtf2HmBoHUe2pRcsctXTTbxJnbhchyze");
pub const GLDX_WEIGHT_BPS: u16 = 8_500;

const ELF: &[u8] = include_bytes!("../fixtures/clmm/clmm.so.gz");
const TOKEN: Pubkey = anchor_spl::token::ID;
const MEMO: Pubkey = pubkey!("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const OPEN_WITH_TOKEN22_NFT: [u8; 8] = [77, 255, 174, 82, 125, 29, 201, 46];
const TICKS_PER_ARRAY: i32 = 60;

fn load_clmm_fixtures(svm: &mut LiteSVM) {
    svm.add_program(RAYDIUM_CLMM, &gunzip(ELF)).unwrap();
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/clmm");
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().is_some_and(|extension| extension == "acct") {
            let blob = std::fs::read(&path).unwrap();
            super::mainnet::load_accounts(svm, &[(path.file_stem().unwrap().to_str().unwrap(), &blob)]);
        }
    }
    svm.warp_to_slot(CLMM_SNAPSHOT_SLOT);
    super::mainnet::set_unix_timestamp(svm, CLMM_SNAPSHOT_UNIX_TIMESTAMP);
}

pub fn clmm_price_e9(mint: &Pubkey) -> u64 {
    CLMM_PRICES_E9.iter().find(|(key, _)| *key == mint.to_string()).expect("one of the pool's tokens").1
}

/// `amount` of one of the pool's tokens at the snapshot's prices, in USD at 9 decimals.
pub fn clmm_usd(mint: &Pubkey, amount: u64) -> u128 {
    u128::from(amount) * u128::from(clmm_price_e9(mint)) / 10u128.pow(decimals(mint))
}

/// How much of one of the pool's tokens `usd` dollars buy at the snapshot's prices.
pub fn clmm_for_usd(mint: &Pubkey, usd: u64) -> u64 {
    (u128::from(usd) * u128::from(USD_E9) * 10u128.pow(decimals(mint)) / u128::from(clmm_price_e9(mint))) as u64
}

/// The protocol as `LongTail` sets it up, with GLDx registered as the deploy script does.
pub fn clmm_protocol() -> LongTail {
    let mut env = LongTail::new(load_clmm_fixtures);
    let a = env.admin.pubkey();
    let config = feed_config(&env.keeper.pubkey());
    let feed = price_feed_pda(&GLDX_MINT);
    env.admin_send(&[ix_open_price_feed(&a, &GLDX_MINT, config)]).unwrap();
    env.set_price(&GLDX_MINT, clmm_price_e9(&GLDX_MINT));
    env.set_price(&USDC_MINT, clmm_price_e9(&USDC_MINT));
    env.admin_send(&[
        ix_set_price_source_as(&a, &GLDX_MINT, SourceKind::CoinGecko, OracleConfig::default(), &[feed]),
        ix_register_token(&a, &a, &GLDX_MINT, &TOKEN_2022, &[feed], UNCAPPED, true),
        ix_admin_register_integration(&a, &a, &RAYDIUM_CLMM, VALIDATOR),
    ])
    .unwrap();
    env.mints.push(GLDX_MINT);
    env.extra_oracles.extend([feed, GLDX_USDC]);
    env.update_asset(ConfigUpdate::AssetWeight { bps: GLDX_WEIGHT_BPS }, &GLDX_MINT);
    env
}

fn pda(seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &RAYDIUM_CLMM).0
}

pub fn personal_position_pda(nft_mint: &Pubkey) -> Pubkey {
    pda(&[b"position", nft_mint.as_ref()])
}

pub fn nft_account(owner: &Pubkey, nft_mint: &Pubkey) -> Pubkey {
    ata_for(owner, nft_mint, &TOKEN_2022)
}

fn key_at(data: &[u8], at: usize) -> Pubkey {
    Pubkey::new_from_array(data[at..at + 32].try_into().unwrap())
}

/// What the pool's own account says now.
#[derive(Clone)]
pub struct ClmmPool {
    pub key: Pubkey,
    pub config: Pubkey,
    pub mints: [Pubkey; 2],
    pub vaults: [Pubkey; 2],
    pub observation: Pubkey,
    pub tick_spacing: i32,
    pub sqrt_price_x64: u128,
    pub tick: i32,
}

/// A position between two ticks, by its NFT.
#[derive(Clone, Copy, Debug)]
pub struct Range {
    pub nft_mint: Pubkey,
    pub lower: i32,
    pub upper: i32,
}

impl ClmmPool {
    pub fn read(svm: &LiteSVM, key: &Pubkey) -> Self {
        let data = svm.get_account(key).expect("the pool").data;
        Self {
            key: *key,
            config: key_at(&data, 9),
            mints: [key_at(&data, 73), key_at(&data, 105)],
            vaults: [key_at(&data, 137), key_at(&data, 169)],
            observation: key_at(&data, 201),
            tick_spacing: u16::from_le_bytes(data[235..237].try_into().unwrap()).into(),
            sqrt_price_x64: u128::from_le_bytes(data[253..269].try_into().unwrap()),
            tick: i32::from_le_bytes(data[269..273].try_into().unwrap()),
        }
    }

    /// The two usable ticks `below` and `above` the pool's price by that many ticks.
    pub fn around(&self, below: i32, above: i32) -> [i32; 2] {
        let usable = |tick: i32| tick.div_euclid(self.tick_spacing) * self.tick_spacing;
        [usable(self.tick + below), usable(self.tick + above)]
    }

    fn array_start(&self, tick: i32) -> i32 {
        let span = self.tick_spacing * TICKS_PER_ARRAY;
        tick.div_euclid(span) * span
    }

    fn array(&self, tick: i32) -> Pubkey {
        pda(&[b"tick_array", self.key.as_ref(), &self.array_start(tick).to_be_bytes()])
    }

    fn bitmap_extension(&self) -> Pubkey {
        pda(&[b"pool_tick_array_bitmap_extension", self.key.as_ref()])
    }

    /// The account a call names for the liquidity of everyone in the range. The program no longer reads it.
    fn protocol_position(&self, lower: i32, upper: i32) -> Pubkey {
        pda(&[b"position", self.key.as_ref(), &lower.to_be_bytes(), &upper.to_be_bytes()])
    }

    fn token_programs(&self, svm: &LiteSVM) -> [Pubkey; 2] {
        self.mints.map(|mint| token_program_of(svm, &mint))
    }

    pub fn owners_accounts(&self, svm: &LiteSVM, owner: &Pubkey) -> [Pubkey; 2] {
        let programs = self.token_programs(svm);
        [0, 1].map(|i| ata_for(owner, &self.mints[i], &programs[i]))
    }

    /// The most liquidity between two ticks that `amounts` pay for at the pool's price, less a little for rounding.
    pub fn liquidity_for(&self, [lower, upper]: [i32; 2], amounts: [u64; 2]) -> u128 {
        let sqrt = |tick: i32| 1.0001f64.powf(f64::from(tick) / 2.0);
        let (low, high) = (sqrt(lower), sqrt(upper));
        let now = (self.sqrt_price_x64 as f64 / 2f64.powi(64)).clamp(low, high);
        let first = amounts[0] as f64 / (1.0 / now - 1.0 / high);
        let second = amounts[1] as f64 / (now - low);
        (first.min(second) * 0.999_999) as u128
    }

    /// `payer` opens an empty position whose NFT goes to `owner`.
    pub fn ix_open(&self, svm: &LiteSVM, payer: &Pubkey, owner: &Pubkey, range: &Range) -> Instruction {
        let Range { nft_mint, lower, upper } = *range;
        let [a, b] = self.owners_accounts(svm, owner);
        let writable = |key: Pubkey| AccountMeta::new(key, false);
        let readonly = |key: Pubkey| AccountMeta::new_readonly(key, false);
        let accounts = vec![
            AccountMeta::new(*payer, true),
            readonly(*owner),
            AccountMeta::new(nft_mint, true),
            writable(nft_account(owner, &nft_mint)),
            writable(self.key),
            readonly(self.protocol_position(lower, upper)),
            writable(self.array(lower)),
            writable(self.array(upper)),
            writable(personal_position_pda(&nft_mint)),
            writable(a),
            writable(b),
            writable(self.vaults[0]),
            writable(self.vaults[1]),
            readonly(solana_sysvar_rent()),
            readonly(anchor_lang::system_program::ID),
            readonly(TOKEN),
            readonly(anchor_spl::associated_token::ID),
            readonly(TOKEN_2022),
            readonly(self.mints[0]),
            readonly(self.mints[1]),
            writable(self.bitmap_extension()),
        ];
        let mut data = OPEN_WITH_TOKEN22_NFT.to_vec();
        for tick in [lower, upper, self.array_start(lower), self.array_start(upper)] {
            data.extend(tick.to_le_bytes());
        }
        // No liquidity, no amounts, no metadata, no base flag.
        data.extend([0; 16 + 8 + 8 + 1 + 1]);
        Instruction { program_id: RAYDIUM_CLMM, accounts, data }
    }

    /// Puts `liquidity` into a position of `owner`'s for at most `max` of the two tokens.
    pub fn increase(&self, svm: &LiteSVM, owner: &Pubkey, range: &Range, liquidity: u128, max: [u64; 2]) -> Call {
        let Range { nft_mint, lower, upper } = *range;
        let [a, b] = self.owners_accounts(svm, owner);
        let accounts = [
            (*owner, false),
            (nft_account(owner, &nft_mint), false),
            (self.key, true),
            (self.protocol_position(lower, upper), false),
            (personal_position_pda(&nft_mint), true),
            (self.array(lower), true),
            (self.array(upper), true),
            (a, true),
            (b, true),
            (self.vaults[0], true),
            (self.vaults[1], true),
            (TOKEN, false),
            (TOKEN_2022, false),
            (self.mints[0], false),
            (self.mints[1], false),
            (self.bitmap_extension(), true),
        ];
        let mut call = call(&raydium::INCREASE_LIQUIDITY_V2, &[liquidity as u64, (liquidity >> 64) as u64, max[0], max[1]], &accounts);
        call.data.push(0);
        call
    }

    /// Takes `liquidity` out of a position of `owner`'s for at least `min` of the two tokens, with the fees it earned.
    pub fn decrease(&self, svm: &LiteSVM, owner: &Pubkey, range: &Range, liquidity: u128, min: [u64; 2]) -> Call {
        let Range { nft_mint, lower, upper } = *range;
        let [a, b] = self.owners_accounts(svm, owner);
        let accounts = [
            (*owner, false),
            (nft_account(owner, &nft_mint), false),
            (personal_position_pda(&nft_mint), true),
            (self.key, true),
            (self.protocol_position(lower, upper), false),
            (self.vaults[0], true),
            (self.vaults[1], true),
            (self.array(lower), true),
            (self.array(upper), true),
            (a, true),
            (b, true),
            (TOKEN, false),
            (TOKEN_2022, false),
            (MEMO, false),
            (self.mints[0], false),
            (self.mints[1], false),
            (self.bitmap_extension(), true),
        ];
        call(&raydium::DECREASE_LIQUIDITY_V2, &[liquidity as u64, (liquidity >> 64) as u64, min[0], min[1]], &accounts)
    }

    pub fn close(&self, owner: &Pubkey, range: &Range) -> Call {
        let accounts = [
            (*owner, true),
            (range.nft_mint, true),
            (nft_account(owner, &range.nft_mint), true),
            (personal_position_pda(&range.nft_mint), true),
            (anchor_lang::system_program::ID, false),
            (TOKEN_2022, false),
        ];
        call(&raydium::CLOSE_POSITION, &[], &accounts)
    }

    /// Sells `amount` of token `sell` (0 or 1), through up to three tick arrays.
    pub fn swap(&self, svm: &LiteSVM, owner: &Pubkey, sell: usize, amount: u64, min_out: u64) -> Call {
        let own = self.owners_accounts(svm, owner);
        let step = if sell == 0 { -1 } else { 1 } * self.tick_spacing * TICKS_PER_ARRAY;
        let mut accounts = vec![
            (*owner, false),
            (self.config, false),
            (self.key, true),
            (own[sell], true),
            (own[1 - sell], true),
            (self.vaults[sell], true),
            (self.vaults[1 - sell], true),
            (self.observation, true),
            (TOKEN, false),
            (TOKEN_2022, false),
            (MEMO, false),
            (self.mints[sell], false),
            (self.mints[1 - sell], false),
            (self.bitmap_extension(), true),
        ];
        accounts.extend((0..3).map(|i| (self.array(self.tick + i * step), true)).filter(|(key, _)| svm.get_account(key).is_some()));
        let mut call = call(&raydium::SWAP_V2, &[amount, min_out, 0, 0], &accounts);
        call.data.push(1);
        call
    }
}

fn solana_sysvar_rent() -> Pubkey {
    pubkey!("SysvarRent111111111111111111111111111111111")
}

/// The liquidity a position's account says it has; `None` once it is closed.
pub fn liquidity_of(svm: &LiteSVM, nft_mint: &Pubkey) -> Option<u128> {
    let account = svm.get_account(&personal_position_pda(nft_mint)).filter(|account| !account.data.is_empty())?;
    Some(u128::from_le_bytes(account.data[81..97].try_into().unwrap()))
}

impl LongTail {
    pub fn pool(&self) -> ClmmPool {
        ClmmPool::read(&self.svm, &GLDX_USDC)
    }

    /// `payer` opens an empty position for `owner` from `below` to `above` ticks of the pool's price.
    pub fn open_position(&mut self, payer: &Keypair, owner: &Pubkey, below: i32, above: i32) -> Range {
        let pool = self.pool();
        let [lower, upper] = pool.around(below, above);
        let nft = Keypair::new();
        let range = Range { nft_mint: nft.pubkey(), lower, upper };
        let programs = pool.token_programs(&self.svm);
        let accounts: Vec<Instruction> = [0, 1].map(|i| ix_create_vault(&payer.pubkey(), owner, &pool.mints[i], &programs[i])).to_vec();
        send(&mut self.svm, payer, &accounts, &[]).unwrap();
        let open = pool.ix_open(&self.svm, &payer.pubkey(), owner, &range);
        send(&mut self.svm, payer, &[compute_budget(), open], &[&nft]).unwrap_or_else(|failure| panic!("open: {failure:?}"));
        self.extra_oracles.push(personal_position_pda(&range.nft_mint));
        range
    }

    /// `margin_execute` of a CLMM call.
    pub fn ix_execute_clmm(&self, user: &Pubkey, call: Call) -> Instruction {
        let named = self.pool().mints;
        let (groups, tokens) = listed_groups(&self.svm, user, &self.mints, None, None, &named);
        let rest = with_oracles(groups, &self.oracles());
        ix_margin_execute_listed(user, &RAYDIUM_CLMM, call.data, &call.accounts, &rest, tokens)
    }

    pub fn execute_clmm(&mut self, user: &Keypair, call: Call) -> TransactionResult {
        let ix = self.ix_execute_clmm(&user.pubkey(), call);
        self.send(user, &[compute_budget(), ix])
    }

    /// Puts in as much liquidity as `max` of the two tokens pay for.
    pub fn add_to_position(&mut self, user: &Keypair, range: &Range, max: [u64; 2]) -> TransactionResult {
        let pool = self.pool();
        let liquidity = pool.liquidity_for([range.lower, range.upper], max);
        // Raydium rounds up, and the validator wants a limit on both.
        let call = pool.increase(&self.svm, &margin_pda(&user.pubkey()).0, range, liquidity, max.map(|amount| amount + 1));
        self.execute_clmm(user, call)
    }

    pub fn take_out(&mut self, user: &Keypair, range: &Range, bps: u128) -> TransactionResult {
        let liquidity = liquidity_of(&self.svm, &range.nft_mint).unwrap() * bps / 10_000;
        let call = self.pool().decrease(&self.svm, &margin_pda(&user.pubkey()).0, range, liquidity, [0, 0]);
        self.execute_clmm(user, call)
    }

    pub fn close_position(&mut self, user: &Keypair, range: &Range) -> TransactionResult {
        let call = self.pool().close(&margin_pda(&user.pubkey()).0, range);
        self.execute_clmm(user, call)
    }

    /// A debt-free margin with `usd` dollars of each of the pool's tokens.
    pub fn clmm_holder(&mut self, usd: u64) -> (Keypair, Pubkey) {
        let (user, margin) = self.user();
        for mint in self.pool().mints {
            self.deposit(&user, &mint, clmm_for_usd(&mint, usd)).unwrap();
        }
        (user, margin)
    }

    pub fn clmm_vaults(&self, margin: &Pubkey) -> [u64; 2] {
        self.pool().mints.map(|mint| self.balance(margin, &mint))
    }

    /// Someone else's swap in the pool: `usd` dollars of token `sell`.
    pub fn push_clmm(&mut self, sell: usize, usd: u64) {
        let pool = self.pool();
        let wallet = funded_keypair(&mut self.svm);
        for (i, mint) in pool.mints.iter().enumerate() {
            set_token_balance(&mut self.svm, &wallet.pubkey(), mint, if i == sell { clmm_for_usd(mint, usd) } else { 0 });
        }
        let ix = pool.swap(&self.svm, &wallet.pubkey(), sell, clmm_for_usd(&pool.mints[sell], usd), 0).signed_by(&RAYDIUM_CLMM, &wallet.pubkey());
        send(&mut self.svm, &wallet, &[compute_budget(), ix], &[]).unwrap_or_else(|failure| panic!("swap: {failure:?}"));
    }

    /// What a position's NFT is worth to the oracle, asked as a plain instruction.
    pub fn position_value(&mut self, nft_mint: &Pubkey) -> PriceResult {
        let payer = funded_keypair(&mut self.svm);
        let mut accounts = oracle_metas(&[price_book()]);
        accounts.extend(oracle_metas(&self.oracles()));
        let data = vanna_oracle::instruction::GetPrice { queries: vec![PriceQuery::token(*nft_mint, 1, false)] }.data();
        let ix = Instruction { program_id: ORACLE, accounts, data };
        let meta = send(&mut self.svm, &payer, &[compute_budget(), ix], &[]).unwrap_or_else(|failure| panic!("get_price: {failure:?}"));
        let answers: Vec<PriceResult> = AnchorDeserialize::deserialize(&mut meta.return_data.data.as_slice()).unwrap();
        answers[0]
    }
}
