//! Real Raydium pools for the LP tests: the AMM v4 and CPMM programs, one mainnet snapshot of each pool, and the calls a
//! margin (or a plain wallet) makes to them, laid out as the programs lay them out.
use super::kamino::set_token_balance;
use super::longtail::*;
use super::mainnet::gunzip;
use super::*;
use vanna_credit_layer::interface::{PriceQuery, PriceResult};
use vanna_validator::raydium;

include!("../fixtures/lp/snapshot.rs");

pub const BOME_SOL: Pubkey = pubkey!("DSUvc5qf5LJHHV5e2tD184ixotSnCnwj7i4jJa4Xsrmt");
pub const WIF_SOL: Pubkey = pubkey!("EP2ib6dYdEeqD8MfE2ezHCxX3kP3K2eLKkirfPm5eyMx");
pub const POPCAT_SOL: Pubkey = pubkey!("FRhB8L7Y9Qq41qZXYLtC2nw8An1RJfLLxRF2x9RwLLMo");
pub const RAY_USDC: Pubkey = pubkey!("6UmmUiYoBjSrhakAobJw8BvkmJtDVxaeBtbt7rxWo1mg");
pub const SOL_USDC: Pubkey = pubkey!("58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2");
pub const CPMM_SOL_USDC: Pubkey = pubkey!("47hq28mcL7q5GhBg7epyGF2dnuJd4MKFt8QhT7CzYUp4");
pub const LP_POOLS: [Pubkey; 6] = [BOME_SOL, RAY_USDC, WIF_SOL, POPCAT_SOL, SOL_USDC, CPMM_SOL_USDC];

const LP_PROGRAMS: [(Pubkey, &[u8]); 2] = [
    (raydium::AMM_V4, include_bytes!("../fixtures/lp/amm_v4.so.gz")),
    (raydium::CPMM, include_bytes!("../fixtures/lp/cpmm.so.gz")),
];

const TOKEN: Pubkey = anchor_spl::token::ID;
const MEMO: Pubkey = pubkey!("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

/// The programs and pools as they were, and their tokens' prices then.
pub fn load_lp_fixtures(svm: &mut LiteSVM) {
    for (program, elf) in LP_PROGRAMS {
        svm.add_program(program, &gunzip(elf)).unwrap();
    }
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/lp");
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().is_some_and(|extension| extension == "acct") {
            let blob = std::fs::read(&path).unwrap();
            super::mainnet::load_accounts(svm, &[(path.file_stem().unwrap().to_str().unwrap(), &blob)]);
        }
    }
    svm.warp_to_slot(LP_SNAPSHOT_SLOT);
    super::mainnet::set_unix_timestamp(svm, LP_SNAPSHOT_UNIX_TIMESTAMP);
}

pub fn lp_price_e9(mint: &Pubkey) -> u64 {
    LP_PRICES_E9.iter().find(|(key, _)| *key == mint.to_string()).expect("a sampled token").1
}

/// `amount` of a token at the snapshot's prices, in USD at 9 decimals.
pub fn usd(mint: &Pubkey, amount: u64) -> u128 {
    u128::from(amount) * u128::from(lp_price_e9(mint)) / 10u128.pow(decimals(mint))
}

/// How much of a token `usd` dollars buy at the snapshot's prices.
pub fn for_usd(mint: &Pubkey, usd: u64) -> u64 {
    (u128::from(usd) * u128::from(USD_E9) * 10u128.pow(decimals(mint)) / u128::from(lp_price_e9(mint))) as u64
}

/// The protocol as `LongTail` sets it up, with the snapshot's prices and these pools' LP tokens registered as the deploy
/// script registers them.
pub fn lp_protocol(pools: &[Pubkey]) -> LongTail {
    let mut env = LongTail::new(load_lp_fixtures);
    for mint in COLLATERAL {
        env.set_price(&mint, lp_price_e9(&mint));
    }
    let a = env.admin.pubkey();
    for (program, _) in LP_PROGRAMS {
        env.admin_send(&[ix_admin_register_integration(&a, &a, &program, VALIDATOR)]).unwrap();
    }
    for pool in pools {
        env.register_lp_token(&Pool::read(&env.svm, pool)).unwrap_or_else(|failure| panic!("register {pool}'s LP: {failure:?}"));
    }
    env
}

fn pda(program: &Pubkey, seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, program).0
}

fn key_at(data: &[u8], at: usize) -> Pubkey {
    Pubkey::new_from_array(data[at..at + 32].try_into().unwrap())
}

/// What a pool's own account says, and which accounts its program's calls need.
#[derive(Clone)]
pub struct Pool {
    pub key: Pubkey,
    pub program: Pubkey,
    pub mints: [Pubkey; 2],
    pub vaults: [Pubkey; 2],
    pub lp_mint: Pubkey,
    pub data: Vec<u8>,
}

/// An instruction of a pool's program. The owner of the tokens is not marked as a signer, as the core expects it.
#[derive(Clone, Debug)]
pub struct Call {
    pub data: Vec<u8>,
    pub accounts: Vec<AccountMeta>,
}

impl Call {
    /// The same call made by a wallet itself.
    pub fn signed_by(mut self, program: &Pubkey, wallet: &Pubkey) -> Instruction {
        self.accounts.iter_mut().filter(|meta| meta.pubkey == *wallet).for_each(|meta| meta.is_signer = true);
        Instruction { program_id: *program, accounts: self.accounts, data: self.data }
    }
}

/// A selector, the words after it, and the accounts with whether each is written.
pub fn call(selector: &[u8], amounts: &[u64], accounts: &[(Pubkey, bool)]) -> Call {
    let data = amounts.iter().fold(selector.to_vec(), |data, amount| [data.as_slice(), &amount.to_le_bytes()].concat());
    let accounts = accounts.iter().map(|(key, writable)| AccountMeta { pubkey: *key, is_signer: false, is_writable: *writable }).collect();
    Call { data, accounts }
}

impl Pool {
    pub fn read(svm: &LiteSVM, key: &Pubkey) -> Self {
        let account = svm.get_account(key).unwrap_or_else(|| panic!("pool {key}"));
        let data = account.data;
        let [mint_a, mint_b, vault_a, vault_b, lp_mint] = match account.owner == raydium::AMM_V4 {
            true => [400, 432, 336, 368, 464],
            false => [168, 200, 72, 104, 136],
        }
        .map(|at| key_at(&data, at));
        Self { key: *key, program: account.owner, mints: [mint_a, mint_b], vaults: [vault_a, vault_b], lp_mint, data }
    }

    pub fn is_amm_v4(&self) -> bool {
        self.program == raydium::AMM_V4
    }

    pub fn reserves(&self, svm: &LiteSVM) -> [u64; 2] {
        self.vaults.map(|vault| token_balance(svm, &vault))
    }

    /// The LP supply the pool itself counts.
    pub fn lp_supply(&self, svm: &LiteSVM) -> u64 {
        let at = if self.is_amm_v4() { 720 } else { 333 };
        u64::from_le_bytes(svm.get_account(&self.key).unwrap().data[at..at + 8].try_into().unwrap())
    }

    /// What the oracle reads to price the LP token.
    pub fn priced_by(&self) -> [Pubkey; 3] {
        [self.key, self.vaults[0], self.vaults[1]]
    }

    fn amm_v4_head(&self) -> [(Pubkey, bool); 7] {
        let [coin, pc] = self.vaults;
        [
            (TOKEN, false),
            (self.key, true),
            (pda(&self.program, &[b"amm authority"]), false),
            (key_at(&self.data, 592), true),
            (self.lp_mint, true),
            (coin, true),
            (pc, true),
        ]
    }

    /// A CPMM deposit's accounts, which a withdrawal starts with too.
    fn cpmm_accounts(&self, owner: &Pubkey) -> Vec<(Pubkey, bool)> {
        let [a, b] = self.mints.map(|mint| (ata_for(owner, &mint, &TOKEN), true));
        let [vault_a, vault_b] = self.vaults.map(|vault| (vault, true));
        vec![
            (*owner, false),
            (pda(&self.program, &[b"vault_and_lp_mint_auth_seed"]), false),
            (self.key, true),
            (ata_for(owner, &self.lp_mint, &TOKEN), true),
            a,
            b,
            vault_a,
            vault_b,
            (TOKEN, false),
            (TOKEN_2022, false),
            (self.mints[0], false),
            (self.mints[1], false),
            (self.lp_mint, true),
        ]
    }

    /// CPMM reserves less the fees it owes.
    fn cpmm_reserves(&self, svm: &LiteSVM) -> [u128; 2] {
        let data = svm.get_account(&self.key).unwrap().data;
        let owed = |at: [usize; 3]| at.map(|at| u64::from_le_bytes(data[at..at + 8].try_into().unwrap())).iter().sum::<u64>();
        let [x, y] = self.reserves(svm);
        [(x - owed([341, 357, 397])).into(), (y - owed([349, 365, 405])).into()]
    }

    /// Adds as much liquidity as `max` of both tokens pays for, at the pool's price now.
    pub fn add(&self, svm: &LiteSVM, owner: &Pubkey, max: [u64; 2]) -> Call {
        if !self.is_amm_v4() {
            let [x, y] = self.cpmm_reserves(svm);
            let supply = u128::from(self.lp_supply(svm));
            // One unit in a million under what the smaller side pays for, so that rounding up stays inside `max`.
            let lp = (u128::from(max[0]) * supply / x).min(u128::from(max[1]) * supply / y) * 999_999 / 1_000_000;
            return call(&raydium::CPMM_DEPOSIT, &[lp as u64, max[0], max[1]], &self.cpmm_accounts(owner));
        }
        // The base side is the one the other covers.
        let [x, y] = self.reserves(svm).map(u128::from);
        let base = u64::from(u128::from(max[0]) * y > u128::from(max[1]) * x);
        let mut accounts = self.amm_v4_head().to_vec();
        accounts.extend([self.mints[0], self.mints[1], self.lp_mint].map(|mint| (ata_for(owner, &mint, &TOKEN), true)));
        accounts.push((*owner, false));
        call(&[raydium::AMM_V4_DEPOSIT], &[max[0], max[1], base, 0], &accounts)
    }

    /// Burns `lp` LP tokens for at least `min` of the pool's two.
    pub fn remove(&self, owner: &Pubkey, lp: u64, min: [u64; 2]) -> Call {
        if !self.is_amm_v4() {
            let mut accounts = self.cpmm_accounts(owner);
            accounts.push((MEMO, false));
            return call(&raydium::CPMM_WITHDRAW, &[lp, min[0], min[1]], &accounts);
        }
        let mut accounts = self.amm_v4_head().to_vec();
        accounts.extend([self.lp_mint, self.mints[0], self.mints[1]].map(|mint| (ata_for(owner, &mint, &TOKEN), true)));
        accounts.push((*owner, false));
        call(&[raydium::AMM_V4_WITHDRAW], &[lp, min[0], min[1]], &accounts)
    }

    /// Sells `amount` of token `sell` (0 or 1) for at least `min_out` of the other.
    pub fn swap(&self, owner: &Pubkey, sell: usize, amount: u64, min_out: u64) -> Call {
        let [pays, gets] = [sell, 1 - sell].map(|i| (ata_for(owner, &self.mints[i], &TOKEN), true));
        if self.is_amm_v4() {
            let [token, pool, authority, _, _, vault_a, vault_b] = self.amm_v4_head();
            let accounts = [token, pool, authority, vault_a, vault_b, pays, gets, (*owner, false)];
            return call(&[raydium::SWAP_BASE_IN_V2], &[amount, min_out], &accounts);
        }
        let [vault_in, vault_out] = [sell, 1 - sell].map(|i| (self.vaults[i], true));
        let accounts = [
            (*owner, false),
            (pda(&self.program, &[b"vault_and_lp_mint_auth_seed"]), false),
            (key_at(&self.data, 8), false),
            (self.key, true),
            pays,
            gets,
            vault_in,
            vault_out,
            (TOKEN, false),
            (TOKEN, false),
            (self.mints[sell], false),
            (self.mints[1 - sell], false),
            (key_at(&self.data, 296), true),
        ];
        call(&raydium::SWAP_BASE_INPUT, &[amount, min_out], &accounts)
    }
}

impl LongTail {
    /// What the deploy script does for a pool's LP token: its price source, then its asset with deposits off, which puts
    /// it on the allow-list.
    pub fn register_lp_token(&mut self, pool: &Pool) -> TransactionResult {
        let a = self.admin.pubkey();
        let config = OracleConfig { receipt_account: pool.key, receipt_program: pool.program, ..OracleConfig::default() };
        let priced_by = [self.feeds(), pool.priced_by().to_vec()].concat();
        let source = ix_set_price_source_as(&a, &pool.lp_mint, SourceKind::Lp, config, &priced_by);
        let mut register = ix_register_token(&a, &a, &pool.lp_mint, &TOKEN, &priced_by, UNCAPPED, true);
        register.data = vanna_credit_layer::instruction::AdminRegisterAsset {
            max_collateral_per_margin: UNCAPPED,
            collateral_enabled: true,
            accept_issuer_controls: true,
            deposits_enabled: false,
        }
        .data();
        let meta = self.admin_send(&[source, register])?;
        self.mints.push(pool.lp_mint);
        self.pools.push(pool.key);
        Ok(meta)
    }

    /// What `amount` of a pool's LP token is worth to the oracle, asked as a plain instruction.
    pub fn lp_value(&mut self, pool: &Pubkey, amount: u64) -> PriceResult {
        let mint = Pool::read(&self.svm, pool).lp_mint;
        let payer = funded_keypair(&mut self.svm);
        let mut accounts = oracle_metas(&[price_book()]);
        accounts.extend(oracle_metas(&self.oracles()));
        let data = vanna_oracle::instruction::GetPrice { queries: vec![PriceQuery::token(mint, amount, false)] }.data();
        let ix = Instruction { program_id: ORACLE, accounts, data };
        let meta = send(&mut self.svm, &payer, &[compute_budget(), ix], &[]).unwrap_or_else(|failure| panic!("get_price: {failure:?}"));
        let answers: Vec<PriceResult> = AnchorDeserialize::deserialize(&mut meta.return_data.data.as_slice()).unwrap();
        answers[0]
    }

    /// A wallet with `amounts` of a pool's two tokens, and an empty account for its LP token.
    pub fn wallet_with(&mut self, pool: &Pool, amounts: [u64; 2]) -> Keypair {
        let wallet = funded_keypair(&mut self.svm);
        for (mint, amount) in pool.mints.iter().zip(amounts).chain([(&pool.lp_mint, 0)]) {
            set_token_balance(&mut self.svm, &wallet.pubkey(), mint, amount);
        }
        wallet
    }

    /// Someone else's swap in the pool: `usd` dollars of token `sell`.
    pub fn push_pool(&mut self, pool: &Pubkey, sell: usize, usd: u64) -> TransactionResult {
        let pool = Pool::read(&self.svm, pool);
        let amount = for_usd(&pool.mints[sell], usd);
        let wallet = self.wallet_with(&pool, if sell == 0 { [amount, 0] } else { [0, amount] });
        let ix = pool.swap(&wallet.pubkey(), sell, amount, 0).signed_by(&pool.program, &wallet.pubkey());
        send(&mut self.svm, &wallet, &[compute_budget(), ix], &[])
    }

    /// The margin's vaults for a pool's two tokens and its LP token, created if they are missing.
    pub fn ix_vaults(&self, user: &Pubkey, pool: &Pool) -> Vec<Instruction> {
        let mints = [pool.mints[0], pool.mints[1], pool.lp_mint];
        mints.iter().map(|mint| ix_create_vault(user, &margin_pda(user).0, mint, &TOKEN)).collect()
    }

    /// `margin_execute` of a pool's call, listing every token the margin holds and the pool's three.
    pub fn ix_execute(&self, user: &Pubkey, pool: &Pool, call: Call) -> Instruction {
        let named = [pool.mints[0], pool.mints[1], pool.lp_mint];
        let (groups, tokens) = listed_groups(&self.svm, user, &self.mints, None, None, &named);
        let rest = with_oracles(groups, &self.oracles());
        ix_margin_execute_listed(user, &pool.program, call.data, &call.accounts, &rest, tokens)
    }

    pub fn execute(&mut self, user: &Keypair, pool: &Pubkey, call: Call) -> TransactionResult {
        let (u, pool) = (user.pubkey(), Pool::read(&self.svm, pool));
        let ixs = [vec![compute_budget()], self.ix_vaults(&u, &pool), vec![self.ix_execute(&u, &pool, call)]].concat();
        self.send(user, &ixs)
    }

    /// Adds at most `max` of the pool's two tokens, for its LP token.
    pub fn lp_add(&mut self, user: &Keypair, pool: &Pubkey, max: [u64; 2]) -> TransactionResult {
        let call = Pool::read(&self.svm, pool).add(&self.svm, &margin_pda(&user.pubkey()).0, max);
        self.execute(user, pool, call)
    }

    /// Burns `bps` of the margin's LP tokens for the pool's two.
    pub fn lp_remove(&mut self, user: &Keypair, pool: &Pubkey, bps: u64) -> TransactionResult {
        let margin = margin_pda(&user.pubkey()).0;
        let call = Pool::read(&self.svm, pool).remove(&margin, self.lp(&margin, pool) * bps / 10_000, [0, 0]);
        self.execute(user, pool, call)
    }

    /// The margin's LP tokens of a pool.
    pub fn lp(&self, margin: &Pubkey, pool: &Pubkey) -> u64 {
        self.balance(margin, &Pool::read(&self.svm, pool).lp_mint)
    }

    /// Puts `amounts` of a pool's two tokens straight into the margin's vaults and has it hold them, as swaps into them
    /// would: what it owes does not matter.
    pub fn stock(&mut self, user: &Keypair, pool: &Pubkey, amounts: [u64; 2]) {
        let margin = margin_pda(&user.pubkey()).0;
        for (mint, amount) in Pool::read(&self.svm, pool).mints.into_iter().zip(amounts) {
            let already = self.balance(&margin, &mint);
            self.deposit(user, &mint, 1).expect("the margin holds the token");
            set_token_balance(&mut self.svm, &margin, &mint, already + amount);
        }
    }
}
