import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { PublicKey } from "@solana/web3.js";
import { pythFeedAccount, REPO_DIR } from "../lib/chain";
import { loadConfig, lpAssetsOf, NetworkConfig, pythSpecOf } from "../lib/config";
import { readPool } from "../lib/pools";
import { checkLimits, checkLpTokens, worstLiquidationAccounts } from "./checks";
import { feedConfigOf } from "./feeds";
import { lpTokens, oracleOf } from "./sources";

const cfg = loadConfig("fork");
const FIXTURES = path.join(REPO_DIR, "tests", "fixtures", "lp");

/** A mainnet account the Rust tests keep: its owner, lamports, the executable flag, then the data. */
function fixture(key: string) {
  const blob = fs.readFileSync(path.join(FIXTURES, `${key}.acct`));
  return { owner: new PublicKey(blob.subarray(0, 32)), lamports: 0, executable: false, data: blob.subarray(41) };
}

/** The config with one asset changed. */
function withAsset(name: string, change: (asset: NetworkConfig["assets"][string]) => void): NetworkConfig {
  const copy: NetworkConfig = structuredClone(cfg);
  change(copy.assets[name]);
  return copy;
}

test("every CoinGecko price of the config is checked against its pool or a Pyth feed, never both and never neither", () => {
  const admin = PublicKey.unique();
  const checked = Object.entries(cfg.assets).flatMap(([name, spec]) => {
    if (!spec.oracle.coingecko) return [];
    const { config, accounts } = feedConfigOf({ cfg, admin }, name, spec);
    const [byPool, byPyth] = [config.pool, config.reference.pythPrice].map((key) => !key.equals(PublicKey.default));
    assert.notEqual(byPool, byPyth, name);
    assert.deepEqual(accounts, byPyth ? [config.reference.pythPrice] : []);
    return [[name, byPool ? "pool" : "pyth"]];
  });
  assert.deepEqual(Object.fromEntries(checked), { usdc: "pyth", gldx: "pool", spyx: "pool", qqqx: "pool", crclx: "pool", jup: "pyth" });

  const both = withAsset("jup", (asset) => (asset.oracle.coingecko!.pool = true));
  const neither = withAsset("jup", (asset) => (asset.oracle.coingecko!.reference = undefined));
  for (const wrong of [both, neither]) assert.throws(() => feedConfigOf({ cfg: wrong, admin }, "jup", wrong.assets.jup), /jup: a CoinGecko price is checked against one second source/);
});

test("SOL, USDC and USDT are priced by Pyth, the rest by CoinGecko, and a pool's other token keeps a feed to check it with", () => {
  const kinds = Object.entries(cfg.assets).flatMap(([name, spec]) => (spec.oracle.lp ? [] : [[name, Object.keys(oracleOf(cfg, spec).kind)[0]]]));
  assert.deepEqual(Object.fromEntries(kinds), { usdc: "pyth", usdt: "pyth", wsol: "pyth", gldx: "coinGecko", spyx: "coinGecko", qqqx: "coinGecko", crclx: "coinGecko", jup: "coinGecko" });
  for (const name of ["usdc", "usdt", "wsol"]) {
    const { config, accounts } = oracleOf(cfg, cfg.assets[name]);
    const { pyth, maxAgeSecs, maxConfidenceBps } = pythSpecOf(cfg, cfg.assets[name].oracle);
    assert.deepEqual(accounts, [pythFeedAccount(pyth!)]);
    assert.deepEqual([config.pythPrice, config.maxAgeSecs, config.maxConfidenceBps], [accounts[0], maxAgeSecs, maxConfidenceBps]);
  }
  const unfed = withAsset("usdc", (asset) => (asset.oracle = asset.oracle.coingecko!.reference!));
  assert.throws(() => feedConfigOf({ cfg: unfed, admin: PublicKey.unique() }, "spyx", unfed.assets.spyx), /spyx: its pool trades against usdc, which has no CoinGecko price feed/);
});

test("every LP token of the config is the one its mainnet pool mints, with that pool's vaults and tokens", () => {
  const listed = lpAssetsOf(cfg);
  assert.ok(listed.length > 0);
  for (const { mint, lp } of listed) {
    const pool = readPool(fixture(lp.pool))!;
    assert.ok(pool.lpMint!.equals(mint));
    assert.deepEqual(pool.vaults.map(String), lp.vaults);
    assert.deepEqual(pool.mints.map(String), lpTokens(cfg, lp).map((token) => token.mint));
  }
});

test("an LP token is priced from its pool, the pool's vaults and its two tokens' own prices", () => {
  const { lp } = cfg.assets["sol-usdc-lp"].oracle;
  const { kind, config, accounts } = oracleOf(cfg, cfg.assets["sol-usdc-lp"]);
  assert.deepEqual(kind, { lp: {} });
  assert.deepEqual([config.receiptAccount.toBase58(), config.receiptProgram.toBase58()], [lp!.pool, fixture(lp!.pool).owner.toBase58()]);
  const feeds = ["wsol", "usdc"].map((token) => pythFeedAccount(pythSpecOf(cfg, cfg.assets[token].oracle).pyth!).toBase58());
  assert.deepEqual(accounts.map(String), [lp!.pool, ...lp!.vaults, ...feeds]);
});

test("an LP token weighs no more than its tokens, arrives only through a call, and its pool's program must be one margins call", () => {
  checkLpTokens(cfg);
  assert.throws(() => checkLpTokens(withAsset("wsol", (asset) => (asset.weightBps = 8_000))), /sol-usdc-lp: weightBps 10000 is above 8000/);
  assert.throws(() => checkLpTokens(withAsset("sol-usdc-lp", (asset) => (asset.deposit = true))), /"deposit": false/);
  assert.throws(() => checkLpTokens({ ...cfg, integrations: ["jupiter"] }), /raydium-amm-v4 is not an integration/);
  assert.throws(() => checkLpTokens(withAsset("sol-usdc-lp", (asset) => (asset.oracle.lp!.tokens = ["sol", "usdc"]))), /"sol", which is not an asset/);
});

test("the worst margin the config allows can be closed out in one transaction, and a config where it could not is refused", () => {
  const worst = worstLiquidationAccounts(cfg);
  assert.ok(worst <= cfg.accountLimit);
  assert.throws(() => checkLimits({ ...cfg, accountLimit: worst - 1 }, false), /a liquidation could need/);
});
