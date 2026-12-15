import assert from "node:assert/strict";
import { test } from "node:test";
import * as anchor from "@coral-xyz/anchor";
import { TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import { Connection, Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import { JUP, SPYX, USDC, WSOL } from "../config/solana";
import { agentAs } from "../lib/chain";
import { ORACLE, priceFeedPda } from "../lib/pda";
import { KeeperOptions, PriceKeeper } from "./keeper";

const NOW = 1_800_000_000;
const signer = Keypair.generate();
const PYTH_FEED = Keypair.generate().publicKey;
const coder = agentAs(new Connection("http://127.0.0.1:1"), signer, "vanna_oracle").coder;

interface FeedState {
  pauseReason?: object;
  pool?: PublicKey;
}

async function feedAccount(mint: PublicKey, { pauseReason, pool }: FeedState) {
  const none = PublicKey.default;
  const zero = new anchor.BN(0);
  const data = await coder.accounts.encode("priceFeed", {
    mint,
    decimals: 6,
    bump: 255,
    priceUsdE9: new anchor.BN(1_000_000_000),
    emaUsdE9: new anchor.BN(1_000_000_000),
    updatedAt: new anchor.BN(NOW - 30),
    paused: pauseReason !== undefined,
    pauseReason: pauseReason ?? { none: {} },
    config: {
      authority: signer.publicKey,
      maxStalenessS: 120,
      maxDevBps: 300,
      emaAlphaBps: 2_000,
      minPriceUsdE9: zero,
      maxPriceUsdE9: zero,
      poolKind: { none: {} },
      pool: pool ?? none,
      reference: {
        pythPrice: pool ? none : PYTH_FEED,
        receiptAccount: none,
        receiptProgram: none,
        maxAgeSecs: 180,
        maxTwapDivergenceBps: 0,
        maxConfidenceBps: 200,
      },
    },
    reserved: Array(64).fill(0),
  });
  return { data, owner: ORACLE, lamports: 1, executable: false, rentEpoch: 0 };
}

/** A Token-2022 mint whose wallets show `shown` tokens for each one it counts. */
function scaledMint(shown: number) {
  const data = Buffer.alloc(226);
  data[45] = 1;
  data[165] = 1;
  data.writeUInt16LE(25, 166);
  data.writeUInt16LE(56, 168);
  data.writeDoubleLE(shown, 202);
  data.writeDoubleLE(shown, 218);
  return { data, owner: TOKEN_2022_PROGRAM_ID, lamports: 1, executable: false, rentEpoch: 0 };
}

/** A keeper over stubs: a chain that holds `feeds`, and a CoinGecko that answers `prices`. */
function setup(mints: PublicKey[], alert?: KeeperOptions["alert"]) {
  const alerts: string[] = [];
  const state = {
    feeds: new Map<string, FeedState>(mints.map((mint) => [mint.toBase58(), {}])),
    prices: new Map(mints.map((mint) => [mint.toBase58(), "1.0"])),
    market: 1 as number | undefined,
    shown: 1,
    apiDown: false,
    refuse: (_posts: string[]): boolean => false,
    sent: [] as string[][],
    amounts: [] as bigint[],
  };
  const conn = {
    commitment: "confirmed",
    getMultipleAccountsInfo: async (keys: PublicKey[]) =>
      Promise.all(
        keys.map(async (key) => {
          if (mints.some((mint) => mint.equals(key))) return scaledMint(state.shown);
          const mint = mints.find((m) => priceFeedPda(m).equals(key));
          const feed = mint && state.feeds.get(mint.toBase58());
          return feed ? feedAccount(mint, feed) : null;
        }),
      ),
    getMultipleAccountsInfoAndContext: async (keys: PublicKey[]) => ({ context: { slot: 1 }, value: await conn.getMultipleAccountsInfo(keys) }),
    getAccountInfo: async () => null,
    getLatestBlockhash: async () => ({ blockhash: PublicKey.default.toBase58(), lastValidBlockHeight: 1 }),
    sendTransaction: async (tx: VersionedTransaction) => {
      const keys = tx.message.staticAccountKeys;
      const posts = tx.message.compiledInstructions
        .filter((ix) => keys[ix.programIdIndex].equals(ORACLE))
        .map((ix) => new PublicKey(ix.data.slice(8, 40)).toBase58());
      if (state.refuse(posts)) throw new Error("refused");
      state.sent.push(posts);
      state.amounts = tx.message.compiledInstructions.filter((ix) => keys[ix.programIdIndex].equals(ORACLE)).map((ix) => Buffer.from(ix.data).readBigUInt64LE(40));
      return "signature";
    },
    confirmTransaction: async () => ({ value: { err: null } }),
  };
  const options: KeeperOptions = {
    conn: conn as any,
    signer,
    mints,
    now: async () => NOW,
    log: () => {},
    alert: alert ?? (async (message) => void alerts.push(message)),
    coingecko: {
      tokenPrices: async () => {
        if (state.apiDown) throw new Error("HTTP 500");
        return state.prices;
      },
      marketPrices: async (wanted) => new Map(wanted.flatMap((mint) => (state.market === undefined ? [] : [[mint.toBase58(), state.market]]))),
      coinId: async (mint) => mint.toBase58(),
      simplePrices: async (ids) => new Map(ids.flatMap((id) => (state.market === undefined ? [] : [[id, state.market]]))),
    },
  };
  return { keeper: new PriceKeeper(options), alerts, state };
}

test("one round posts every mint in one transaction", async () => {
  const { keeper, alerts, state } = setup([USDC.mint, WSOL.mint]);
  const { posted, missed } = await keeper.round();
  assert.deepEqual(state.sent, [[USDC.mint.toBase58(), WSOL.mint.toBase58()]]);
  assert.equal(posted.length, 2);
  assert.deepEqual([missed, alerts], [[], []]);
});

test("a token with no on-chain price is posted at its market price, per token as the chain counts them", async () => {
  const { keeper, state } = setup([USDC.mint, SPYX.mint]);
  state.prices.delete(SPYX.mint.toBase58());
  Object.assign(state, { market: 700, shown: 1.01 });
  const { missed } = await keeper.round();
  assert.deepEqual(missed, []);
  assert.deepEqual(state.sent, [[USDC.mint.toBase58(), SPYX.mint.toBase58()]]);
  assert.deepEqual(state.amounts, [1_000_000_000n, 707_000_000_000n]);

  Object.assign(state, { market: undefined, sent: [] });
  assert.deepEqual((await keeper.round()).missed, [{ mint: SPYX.mint, reason: "CoinGecko returned no price" }]);
  assert.deepEqual(state.sent, [[USDC.mint.toBase58()]]);
});

test("three missed rounds alert once, and the next post ends it", async () => {
  const { keeper, alerts, state } = setup([USDC.mint]);
  state.apiDown = true;
  for (const expected of [0, 0, 1, 1]) {
    const { missed } = await keeper.round();
    assert.equal(missed[0].reason, "HTTP 500");
    assert.equal(alerts.length, expected);
  }
  assert.match(alerts[0], /USDC has had no post for 3 rounds/);
  state.apiDown = false;
  await keeper.round();
  assert.equal(alerts.length, 2);
  assert.match(alerts[1], /^over: USDC/);
});

test("a round between two misses starts the count again", async () => {
  const { keeper, alerts, state } = setup([USDC.mint]);
  for (const apiDown of [true, true, false, true, true]) {
    state.apiDown = apiDown;
    await keeper.round();
  }
  assert.deepEqual(alerts, []);
});

test("a mint the oracle refuses does not hold up the others", async () => {
  const { keeper, state } = setup([USDC.mint, WSOL.mint]);
  state.refuse = (posts) => posts.includes(USDC.mint.toBase58());
  const { posted, missed } = await keeper.round();
  assert.deepEqual(posted.map((feed) => feed.mint.toBase58()), [WSOL.mint.toBase58()]);
  assert.deepEqual(missed.map(({ mint, reason }) => [mint.toBase58(), reason]), [[USDC.mint.toBase58(), "refused"]]);
});

test("a mint CoinGecko has no price for is missed, and so is one whose pool cannot be read", async () => {
  const { keeper, state } = setup([USDC.mint, WSOL.mint, JUP.mint]);
  state.prices.delete(WSOL.mint.toBase58());
  state.market = undefined;
  state.feeds.set(JUP.mint.toBase58(), { pool: Keypair.generate().publicKey });
  const { posted, missed } = await keeper.round();
  assert.deepEqual(posted.map((feed) => feed.mint.toBase58()), [USDC.mint.toBase58()]);
  assert.match(missed.map(({ reason }) => reason).join("; "), /no price; .* is not a pool/);
});

test("a depeg is alerted when the feed pauses and when it recovers", async () => {
  const { keeper, alerts, state } = setup([USDC.mint]);
  state.feeds.set(USDC.mint.toBase58(), { pauseReason: { outsideBand: {} } });
  await keeper.round();
  await keeper.round();
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /USDC is paused: .*lost its peg/);
  state.feeds.set(USDC.mint.toBase58(), {});
  await keeper.round();
  assert.match(alerts[1], /^over: USDC is paused/);
});

test("a gap between CoinGecko's two prices is alerted but still posted", async () => {
  const { keeper, alerts, state } = setup([USDC.mint]);
  state.market = 1.05;
  const { posted } = await keeper.round();
  assert.equal(posted.length, 1);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /more than 3% from its market price/);
});

test("a stock's market price is of a token as wallets show it, and its on-chain price of one as the chain counts it", async () => {
  const { keeper, alerts, state } = setup([SPYX.mint]);
  // After a 2 for 1 split: each token counted is two shown, at half the price each.
  Object.assign(state, { market: 0.5, shown: 2 });
  await keeper.round();
  assert.deepEqual(alerts, []);
  state.shown = 1;
  await keeper.round();
  assert.match(alerts[0], /SPYx: CoinGecko's on-chain price is more than 3% from its market price/);
});

test("an alert that cannot be sent does not stop the keeper", async () => {
  const { keeper, state } = setup([USDC.mint], async () => {
    throw new Error("webhook down");
  });
  state.market = 1.05;
  assert.equal((await keeper.round()).posted.length, 1);
});
