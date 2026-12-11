import assert from "node:assert/strict";
import { test } from "node:test";
import { PublicKey } from "@solana/web3.js";
import { PoolEntry } from "../config/pools";
import { DEX_PROGRAMS, USDC, WIF, WSOL } from "../config/solana";
import { deepestPool, feedState, PriceFeed, usdE9 } from "./feeds";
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
  const pool = (poolType: string, thinSideUsd: number, mint = WIF.mint) => ({ poolType, thinSideUsd, mint: mint.toBase58(), pool: `${poolType} ${thinSideUsd}` }) as PoolEntry;
  const pools = [pool("cpmm", 10), pool("amm_v4", 50), pool("clmm", 1_000, WSOL.mint)];
  assert.equal(deepestPool(pools, WIF.mint)?.pool, "amm_v4 50");
  assert.equal(deepestPool(pools, USDC.mint), undefined);
});

test("a feed may back new risk only while it is fresh and not paused", () => {
  const feed = { paused: false, pauseReason: "none", priceUsdE9: 1n, updatedAt: 1_000, config: { maxStalenessS: 120 } } as PriceFeed;
  assert.equal(feedState(feed, 1_120), "live");
  assert.equal(feedState(feed, 1_121), "stale (121s)");
  assert.equal(feedState({ ...feed, paused: true, pauseReason: "poolDeviation" }, 1_000), "paused (poolDeviation)");
  assert.equal(feedState({ ...feed, priceUsdE9: 0n }, 1_000), "no price yet");
});

const key = (n: number) => new PublicKey(Buffer.alloc(32, n));
const amm = DEX_PROGRAMS.find((d) => d.poolType === "amm_v4")!.program;

test("pools are ranked by the side that holds less, and only real pools of the pair count", async () => {
  const accounts = new Map<string, { owner: PublicKey; data: Buffer }>();
  const addPool = (n: number, owner: PublicKey, mints: [PublicKey, PublicKey], wif: number, sol: number) => {
    const data = Buffer.alloc(752);
    mints[0].toBuffer().copy(data, 400);
    mints[1].toBuffer().copy(data, 432);
    key(n + 1).toBuffer().copy(data, 336);
    key(n + 2).toBuffer().copy(data, 368);
    accounts.set(key(n).toBase58(), { owner, data });
    [wif * 1e6, sol * 1e9].forEach((amount, i) => {
      const vault = Buffer.alloc(165);
      vault.writeBigUInt64LE(BigInt(amount), 64);
      accounts.set(key(n + 1 + i).toBase58(), { owner: key(200), data: vault });
    });
  };
  const pair: [PublicKey, PublicKey] = [WIF.mint, WSOL.mint];
  addPool(10, amm, pair, 1_000_000, 1);
  addPool(20, amm, pair, 10_000, 100);
  addPool(30, key(99), pair, 1e9, 1e6);
  addPool(40, amm, [WIF.mint, key(98)], 1e9, 1e6);
  const conn = { getMultipleAccountsInfo: async (keys: PublicKey[]) => keys.map((k) => accounts.get(k.toBase58()) ?? null) };
  const usd = new Map([
    [WIF.mint.toBase58(), 0.5],
    [WSOL.mint.toBase58(), 60],
  ]);
  const addresses = [10, 20, 30, 40, 60].map((n) => key(n).toBase58());
  const ranked = await rankPools(conn as any, addresses, WIF, [WSOL, USDC], usd);
  assert.deepEqual(
    ranked.map((pool) => [pool.address.toBase58(), pool.thinSideUsd, pool.reserveUsd]),
    [
      [key(20).toBase58(), 5_000, 11_000],
      [key(10).toBase58(), 60, 500_060],
    ],
  );
});
