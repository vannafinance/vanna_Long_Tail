import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { PublicKey } from "@solana/web3.js";
import { REPO_DIR } from "../lib/chain";
import { loadConfig, lpAssetsOf, NetworkConfig } from "../lib/config";
import { priceFeedPda } from "../lib/pda";
import { readPool } from "../lib/pools";
import { checkLpTokens, worstLiquidationAccounts } from "./checks";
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
  assert.deepEqual(Object.fromEntries(checked), { usdc: "pyth", usdt: "pyth", wsol: "pyth", bome: "pool", wif: "pool", jup: "pyth", popcat: "pool", ray: "pool" });

  const both = withAsset("jup", (asset) => (asset.oracle.coingecko!.pool = true));
  const neither = withAsset("jup", (asset) => (asset.oracle.coingecko!.reference = undefined));
  for (const wrong of [both, neither]) assert.throws(() => feedConfigOf({ cfg: wrong, admin }, "jup", wrong.assets.jup), /jup: a CoinGecko price is checked against one second source/);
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
  const { lp } = cfg.assets["wif-sol-lp"].oracle;
  const { kind, config, accounts } = oracleOf(cfg, cfg.assets["wif-sol-lp"]);
  assert.deepEqual(kind, { lp: {} });
  assert.deepEqual([config.receiptAccount.toBase58(), config.receiptProgram.toBase58()], [lp!.pool, fixture(lp!.pool).owner.toBase58()]);
  const feeds = ["wif", "wsol"].map((token) => priceFeedPda(new PublicKey(cfg.assets[token].mint)).toBase58());
  assert.deepEqual(accounts.map(String), [lp!.pool, ...lp!.vaults, ...feeds]);
});

test("an LP token weighs no more than its tokens, arrives only through a call, and its pool's program must be one margins call", () => {
  checkLpTokens(cfg);
  assert.throws(() => checkLpTokens(withAsset("wif", (asset) => (asset.weightBps = 8_000))), /wif-sol-lp: weightBps 10000 is above 8000/);
  assert.throws(() => checkLpTokens(withAsset("wif-sol-lp", (asset) => (asset.deposit = true))), /"deposit": false/);
  assert.throws(() => checkLpTokens({ ...cfg, integrations: ["jupiter"] }), /raydium-amm-v4 is not an integration/);
  assert.throws(() => checkLpTokens(withAsset("wif-sol-lp", (asset) => (asset.oracle.lp!.tokens = ["wif", "sol"]))), /"sol", which is not an asset/);
});

test("the worst margin the config allows can be closed out in one transaction, and one more token could not", () => {
  assert.ok(worstLiquidationAccounts(cfg) <= cfg.accountLimit);
  const more = { ...cfg, protocol: { ...cfg.protocol, maxTokensPerMargin: cfg.protocol.maxTokensPerMargin + 1 } };
  assert.ok(worstLiquidationAccounts(more) > cfg.accountLimit);
});
