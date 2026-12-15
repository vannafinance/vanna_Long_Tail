import assert from "node:assert/strict";
import { test } from "node:test";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import { PoolEntry } from "../config/pools";
import { DEX_PROGRAMS, JUP, SPYX, USDC, WSOL } from "../config/solana";
import { deepestPool, feedState, PriceFeed, shownPerToken, usdE9 } from "./feeds";
import { rankPools } from "./pools";

test("a price string becomes whole billionths of a dollar, rounded down", () => {
  const cases: [string, bigint][] = [
    ["60.037917733", 60_037_917_733n],
    ["1", 1_000_000_000n],
    ["0.000406124999999", 406_124n],
    ["4.06124e-4", 406_124n],
    ["1.5E+1", 15_000_000_000n],
    ["123456789.123456789123", 123_456_789_123_456_789n],
  ];
  for (const [price, expected] of cases) assert.equal(usdE9(price), expected, price);
});

test("anything that is not a plain positive number is refused", () => {
  for (const price of ["", "-1", "NaN", "Infinity", "0x10", "1,5", "1.2.3"]) assert.throws(() => usdE9(price), /is not a price/, price);
});

test("the pool check uses the token's deepest pool", () => {
  const pool = (poolType: string, thinSideUsd: number, mint = JUP.mint) => ({ poolType, thinSideUsd, mint: mint.toBase58(), pool: `${poolType} ${thinSideUsd}` }) as PoolEntry;
  const pools = [pool("cpmm", 10), pool("amm_v4", 50), pool("clmm", 1_000, WSOL.mint)];
  assert.equal(deepestPool(pools, JUP.mint)?.pool, "amm_v4 50");
  assert.equal(deepestPool(pools, USDC.mint), undefined);
});

test("a feed may back new risk only while it is fresh and not paused", () => {
  const feed = { paused: false, pauseReason: "none", priceUsdE9: 1n, updatedAt: 1_000, config: { maxStalenessS: 120 } } as PriceFeed;
  assert.equal(feedState(feed, 1_120), "live");
  assert.equal(feedState(feed, 1_121), "stale (121s)");
  assert.equal(feedState({ ...feed, paused: true, pauseReason: "poolDeviation" }, 1_000), "paused (poolDeviation)");
  assert.equal(feedState({ ...feed, priceUsdE9: 0n }, 1_000), "no price yet");
});

test("a wallet shows a token as often as its issuer's multiplier in force says", () => {
  const account = (owner: PublicKey) => {
    // A Token-2022 mint padded to 165 bytes, its account type, then one extension: `ScaledUiAmount`, number 25 of 56 bytes.
    const data = Buffer.alloc(226);
    data[45] = 1;
    data[165] = 1;
    data.writeUInt16LE(25, 166);
    data.writeUInt16LE(56, 168);
    data.writeDoubleLE(1.005, 202);
    data.writeBigInt64LE(1_000n, 210);
    data.writeDoubleLE(1.007, 218);
    return { owner, data, lamports: 1, executable: false };
  };
  assert.equal(shownPerToken(SPYX.mint, account(TOKEN_2022_PROGRAM_ID), 999), 1.005);
  assert.equal(shownPerToken(SPYX.mint, account(TOKEN_2022_PROGRAM_ID), 1_000), 1.007);
  assert.equal(shownPerToken(JUP.mint, account(TOKEN_PROGRAM_ID), 1_000), 1);
  assert.equal(shownPerToken(JUP.mint, null, 1_000), 1);
});

const key = (n: number) => new PublicKey(Buffer.alloc(32, n));
const amm = DEX_PROGRAMS.find((d) => d.poolType === "amm_v4")!.program;

test("pools are ranked by the side that holds less, and only real pools of the pair count", async () => {
  const accounts = new Map<string, { owner: PublicKey; data: Buffer }>();
  const addPool = (n: number, owner: PublicKey, mints: [PublicKey, PublicKey], jup: number, sol: number) => {
    const data = Buffer.alloc(752);
    mints[0].toBuffer().copy(data, 400);
    mints[1].toBuffer().copy(data, 432);
    key(n + 1).toBuffer().copy(data, 336);
    key(n + 2).toBuffer().copy(data, 368);
    accounts.set(key(n).toBase58(), { owner, data });
    [jup * 1e6, sol * 1e9].forEach((amount, i) => {
      const vault = Buffer.alloc(165);
      vault.writeBigUInt64LE(BigInt(amount), 64);
      accounts.set(key(n + 1 + i).toBase58(), { owner: key(200), data: vault });
    });
  };
  const pair: [PublicKey, PublicKey] = [JUP.mint, WSOL.mint];
  addPool(10, amm, pair, 1_000_000, 1);
  addPool(20, amm, pair, 10_000, 100);
  addPool(30, key(99), pair, 1e9, 1e6);
  addPool(40, amm, [JUP.mint, key(98)], 1e9, 1e6);
  const conn = { getMultipleAccountsInfo: async (keys: PublicKey[]) => keys.map((k) => accounts.get(k.toBase58()) ?? null) };
  const usd = new Map([
    [JUP.mint.toBase58(), 0.5],
    [WSOL.mint.toBase58(), 60],
  ]);
  const addresses = [10, 20, 30, 40, 60].map((n) => key(n).toBase58());
  const ranked = await rankPools(conn as any, addresses, JUP, [WSOL, USDC], usd);
  assert.deepEqual(
    ranked.map((pool) => [pool.address.toBase58(), pool.thinSideUsd, pool.reserveUsd]),
    [
      [key(20).toBase58(), 5_000, 11_000],
      [key(10).toBase58(), 60, 500_060],
    ],
  );
});
