/**
 * Snapshots mainnet pools for the oracle's tests (`tests/fixtures/pools`), with the prices CoinGecko gave at that
 * moment, so the program's pool math is tested on real account bytes:
 *
 *   npm run dump-pool-fixtures
 *
 * Read-only. Each `.acct` file is the owner, lamports, the executable flag, then the data, as the other fixtures.
 */
import { PublicKey } from "@solana/web3.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { findPool, loadPools } from "../config/pools";
import { BOME, JUP, POPCAT, RAY, Token, TOKENS, USDC, WIF, WSOL } from "../config/solana";
import { log, REPO_DIR } from "../lib/chain";
import { CoinGecko } from "../lib/coingecko";
import { mainnetConnection } from "../lib/env";
import { poolCheckAccounts, usdE9 } from "../lib/feeds";

const OUT = path.join(REPO_DIR, "tests", "fixtures", "pools");

/** No configured token has a CPMM pool as its deepest, so this small SOL/USDC one covers that layout. */
const CPMM = { address: new PublicKey("47hq28mcL7q5GhBg7epyGF2dnuJd4MKFt8QhT7CzYUp4"), token: WSOL.mint };

/** CLMM pools nobody trades in any more: WIF/SOL and JUP/USDC, both priced at more than twice the market. */
const ABANDONED = [
  { address: new PublicKey("BuavWdfsNTfmEQbnPt2PLc51B7pifRNhqNiDUtGLeNNn"), token: WIF.mint },
  { address: new PublicKey("5Z2YAbbCeagp8kMTAD61fvbT5bcw45Qjubz8t8YobtZR"), token: JUP.mint },
];

async function main(): Promise<void> {
  const conn = mainnetConnection();
  const pools = loadPools();
  const pool = (token: Token, quote: Token) => {
    const found = findPool(pools, token.mint, quote.mint);
    if (!found) throw new Error(`pools.json has no ${token.symbol}/${quote.symbol} pool`);
    return { address: new PublicKey(found.pool), token: token.mint };
  };
  const sampled = [pool(WSOL, USDC), pool(RAY, USDC), ...[BOME, WIF, POPCAT, JUP].map((token) => pool(token, WSOL)), CPMM, ...ABANDONED];
  const accounts = new Set(TOKENS.map((t) => t.mint.toBase58()));
  for (const { address, token } of sampled) {
    const [, , ...vaults] = await poolCheckAccounts(conn, address, token);
    for (const key of [address, ...vaults]) accounts.add(key.toBase58());
  }
  const keys = [...accounts];
  const prices = await new CoinGecko().tokenPrices(TOKENS.map((t) => t.mint));
  const { context, value } = await conn.getMultipleAccountsInfoAndContext(keys.map((key) => new PublicKey(key)));
  fs.mkdirSync(OUT, { recursive: true });
  for (const file of fs.readdirSync(OUT)) if (file.endsWith(".acct")) fs.unlinkSync(path.join(OUT, file));
  value.forEach((account, i) => {
    if (!account) throw new Error(`${keys[i]} does not exist`);
    const lamports = Buffer.alloc(8);
    lamports.writeBigUInt64LE(BigInt(account.lamports));
    const blob = Buffer.concat([account.owner.toBuffer(), lamports, Buffer.from([Number(account.executable)]), account.data]);
    fs.writeFileSync(path.join(OUT, `${keys[i]}.acct`), blob);
  });
  const time = (await conn.getBlockTime(context.slot)) ?? Math.floor(Date.now() / 1000);
  const rows = TOKENS.map(({ symbol, mint }) => {
    const price = prices.get(mint.toBase58());
    if (!price) throw new Error(`no price for ${symbol}`);
    return `    ("${mint.toBase58()}", ${usdE9(price)}), // ${symbol}`;
  });
  const snapshot = [
    "// Written by `npm run dump-pool-fixtures`: the accounts' block time, and CoinGecko's on-chain price of each token then.",
    `pub const POOL_SNAPSHOT_UNIX_TIMESTAMP: i64 = ${time};`,
    `pub const COINGECKO_PRICES_E9: [(&str, u64); ${rows.length}] = [`,
    ...rows,
    "];",
    "",
  ];
  fs.writeFileSync(path.join(OUT, "snapshot.rs"), snapshot.join("\n"));
  log(`${keys.length} accounts`, `slot ${context.slot}, ${OUT}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
