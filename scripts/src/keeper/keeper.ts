/**
 * One round of the price keeper: one CoinGecko call for every mint (a second for any it has no on-chain price of), one post per feed, then what went wrong. The
 * oracle checks each post itself (pool or Pyth, and peg band), so the keeper posts what CoinGecko says and reports
 * a feed the oracle paused; it never decides that a price is good.
 */
import * as anchor from "@coral-xyz/anchor";
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { tokenByMint } from "../config/solana";
import { agentAs } from "../lib/chain";
import { CoinGecko } from "../lib/coingecko";
import { fetchPriceFeeds, fetchPrices, poolCheckAccounts, PriceFeed, shownPerToken, usdE9 } from "../lib/feeds";
import { oracleMetas } from "../lib/oracle";
import { priceFeedPda } from "../lib/pda";
import { sendV0 } from "../lib/send";

/** Alerts once a mint has gone this many rounds in a row without a post. */
export const MISSED_ALERT = 3;
/** What fits one transaction with every account the checks read. */
const POSTS_PER_TRANSACTION = 4;
const UNITS_PER_POST = 100_000;
/** How long one round may spend looking up CoinGecko ids. */
const LOOKUP_MS = 10_000;

export interface KeeperOptions {
  conn: Connection;
  /** The feeds' `authority`. */
  signer: Keypair;
  mints: readonly PublicKey[];
  coingecko: Pick<CoinGecko, "tokenPrices" | "marketPrices" | "coinId" | "simplePrices">;
  /** Unix seconds. A fork's clock can differ from this machine's, and the oracle refuses a post far from its own. */
  now?: () => Promise<number>;
  priorityMicroLamports?: number;
  /** False for a single post: the cross-check only raises alerts, and can wait out CoinGecko's rate limit for them. */
  crossCheck?: boolean;
  alert?: (message: string) => Promise<void>;
  log?: (message: string) => void;
}

export interface Round {
  posted: PriceFeed[];
  missed: { mint: PublicKey; reason: string }[];
}

const name = (mint: PublicKey) => tokenByMint(mint).symbol;
const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error)).split("\n")[0];

export class PriceKeeper {
  private readonly oracle: anchor.Program;
  private readonly now: () => Promise<number>;
  private readonly alert: (message: string) => Promise<void>;
  private readonly log: (message: string) => void;
  private readonly priorityMicroLamports: number;
  /** CoinGecko's id of each mint, looked up by address once. */
  private readonly coinIds = new Map<string, string>();
  private readonly misses = new Map<string, number>();
  /** The problems already alerted, so each is reported when it starts and when it ends. */
  private problems = new Map<string, string>();

  constructor(private readonly options: KeeperOptions) {
    this.oracle = agentAs(options.conn, options.signer, "vanna_oracle");
    this.now = options.now ?? (async () => Math.floor(Date.now() / 1000));
    this.alert = options.alert ?? (async () => {});
    this.log = options.log ?? console.log;
    this.priorityMicroLamports = options.priorityMicroLamports ?? 0;
  }

  /** Never throws: a round that fails as a whole is a miss for every mint. */
  async round(): Promise<Round> {
    const { mints } = this.options;
    const missed = new Map<string, string>();
    const problems = new Map<string, string>();
    let feeds: (PriceFeed | null)[] = mints.map(() => null);
    const posted = new Set<string>();
    let due: { feed: PriceFeed; price: string }[] = [];
    try {
      const sourceTs = await this.now();
      const prices = await fetchPrices(this.options.coingecko, this.options.conn, mints, sourceTs);
      feeds = await fetchPriceFeeds(this.oracle, mints);
      due = mints.flatMap((mint, i) => {
        const [feed, price] = [feeds[i], prices.get(mint.toBase58())];
        if (!feed) missed.set(mint.toBase58(), "its price feed is not open");
        else if (!price) missed.set(mint.toBase58(), "CoinGecko returned no price");
        else return [{ feed, price }];
        return [];
      });
      // A token's pool is valued with the price of the token on its other side, so those feeds are posted first.
      const usesPool = (feed: PriceFeed) => !feed.config.pool.equals(PublicKey.default);
      for (const group of [due.filter((d) => !usesPool(d.feed)), due.filter((d) => usesPool(d.feed))]) {
        for (let i = 0; i < group.length; i += POSTS_PER_TRANSACTION) {
          for (const [mint, failure] of await this.post(group.slice(i, i + POSTS_PER_TRANSACTION), sourceTs)) {
            if (failure === null) posted.add(mint);
            else missed.set(mint, failure);
          }
        }
      }
      feeds = await fetchPriceFeeds(this.oracle, mints);
    } catch (error) {
      for (const mint of mints) if (!posted.has(mint.toBase58())) missed.set(mint.toBase58(), reasonOf(error));
    }
    if (this.options.crossCheck ?? true) await this.crossCheck(due, problems);

    mints.forEach((mint, i) => {
      const key = mint.toBase58();
      const misses = missed.has(key) ? (this.misses.get(key) ?? 0) + 1 : 0;
      this.misses.set(key, misses);
      if (misses > 0) this.log(`✘ ${name(mint)}: ${missed.get(key)} (${misses} in a row)`);
      if (misses >= MISSED_ALERT) problems.set(`missed ${key}`, `${name(mint)} has had no post for ${MISSED_ALERT} rounds or more`);
      const feed = feeds[i];
      if (feed?.paused) problems.set(`paused ${key}`, `${name(mint)} is paused: ${pauseText(feed)}`);
    });
    await this.report(problems);
    return {
      posted: feeds.filter((feed): feed is PriceFeed => feed !== null && posted.has(feed.mint.toBase58())),
      missed: mints.filter((mint) => missed.has(mint.toBase58())).map((mint) => ({ mint, reason: missed.get(mint.toBase58())! })),
    };
  }

  /** Posts every mint in one transaction, or one by one when that fails. Answers each mint's failure, null for none. */
  private async post(due: { feed: PriceFeed; price: string }[], sourceTs: number): Promise<Map<string, string | null>> {
    const results = new Map<string, string | null>();
    const ixs: { mint: string; ix: TransactionInstruction }[] = [];
    for (const { feed, price } of due) {
      const mint = feed.mint.toBase58();
      try {
        ixs.push({ mint, ix: await this.updateIx(feed, usdE9(price), sourceTs) });
      } catch (error) {
        results.set(mint, reasonOf(error));
      }
    }
    if (ixs.length === 0) return results;
    try {
      await this.send(ixs.map(({ ix }) => ix));
      for (const { mint } of ixs) results.set(mint, null);
    } catch (error) {
      if (ixs.length === 1) return results.set(ixs[0].mint, reasonOf(error));
      for (const { mint, ix } of ixs) results.set(mint, await this.send([ix]).then(() => null, reasonOf));
    }
    return results;
  }

  /** `update_price` with every account the feed's own settings make the oracle read. */
  private async updateIx(feed: PriceFeed, priceUsdE9: bigint, sourceTs: number): Promise<TransactionInstruction> {
    const { pool, reference } = feed.config;
    const checks = pool.equals(PublicKey.default) ? [reference.pythPrice] : await poolCheckAccounts(this.options.conn, pool, feed.mint);
    return this.oracle.methods
      .updatePrice(feed.mint, new anchor.BN(priceUsdE9.toString()), new anchor.BN(sourceTs))
      .accounts({ authority: this.options.signer.publicKey, priceFeed: priceFeedPda(feed.mint) } as any)
      .remainingAccounts(oracleMetas(checks))
      .instruction();
  }

  private send(ixs: TransactionInstruction[]): Promise<string> {
    const budget = [ComputeBudgetProgram.setComputeUnitLimit({ units: UNITS_PER_POST * ixs.length })];
    if (this.priorityMicroLamports > 0) budget.push(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: this.priorityMicroLamports }));
    return sendV0(this.options.conn, this.options.signer, [...budget, ...ixs]);
  }

  /**
   * Looks up the CoinGecko ids still missing, after the posts so that it never holds one up. What a failure or the
   * time limit leaves over waits for the next round: until then those mints are posted but not cross-checked.
   */
  private async findCoinIds(): Promise<void> {
    const deadline = Date.now() + LOOKUP_MS;
    for (const mint of this.options.mints.filter((m) => !this.coinIds.has(m.toBase58()))) {
      if (Date.now() > deadline) return;
      try {
        this.coinIds.set(mint.toBase58(), await this.options.coingecko.coinId(mint));
      } catch (error) {
        return this.log(`! ${name(mint)} has no CoinGecko id yet: ${reasonOf(error)}`);
      }
    }
  }

  /**
   * Compares what was posted, CoinGecko's on-chain price, with its market price. A gap is alerted, not withheld:
   * without a post the feed would go stale, which stops liquidations too, while the oracle's own checks already pause
   * a bad price.
   */
  private async crossCheck(due: { feed: PriceFeed; price: string }[], problems: Map<string, string>): Promise<void> {
    await this.findCoinIds();
    const listed = due.flatMap(({ feed, price }) => {
      const id = this.coinIds.get(feed.mint.toBase58());
      return id ? [{ feed, price, id }] : [];
    });
    if (listed.length === 0) return;
    try {
      const [market, mints, now] = await Promise.all([
        this.options.coingecko.simplePrices(listed.map(({ id }) => id)),
        this.options.conn.getMultipleAccountsInfo(listed.map(({ feed }) => feed.mint)),
        this.now(),
      ]);
      for (const [i, { feed, price, id }] of listed.entries()) {
        const shown = market.get(id);
        if (shown === undefined) continue;
        const other = shown * shownPerToken(feed.mint, mints[i], now);
        const gapBps = Math.round((Math.abs(Number(price) - other) / other) * 10_000);
        if (gapBps <= feed.config.maxDevBps) continue;
        const what = `${name(feed.mint)}: CoinGecko's on-chain price is more than ${feed.config.maxDevBps / 100}% from its market price`;
        this.log(`! ${what} ($${price} and $${other})`);
        problems.set(`mismatch ${feed.mint.toBase58()}`, what);
      }
    } catch (error) {
      this.log(`! CoinGecko's market prices could not be read: ${reasonOf(error)}`);
    }
  }

  /** Alerts each problem once when it starts or changes, and once when it is over. */
  private async report(problems: Map<string, string>): Promise<void> {
    const started = [...problems].filter(([key, text]) => this.problems.get(key) !== text).map(([, text]) => text);
    const ended = [...this.problems].filter(([key]) => !problems.has(key)).map(([, text]) => `over: ${text}`);
    this.problems = problems;
    for (const text of [...started, ...ended]) {
      this.log(`! ${text}`);
      await this.alert(text).catch((error) => this.log(`! the alert could not be sent: ${reasonOf(error)}`));
    }
  }
}

function pauseText(feed: PriceFeed): string {
  const limit = `${feed.config.maxDevBps / 100}%`;
  switch (feed.pauseReason) {
    case "outsideBand":
      return "CoinGecko's price is outside its band, so the token may have lost its peg";
    case "poolDeviation":
      return `CoinGecko's price is more than ${limit} from the pool's`;
    case "referenceDeviation":
      return `CoinGecko's price is more than ${limit} from Pyth's`;
    case "unchecked":
      return "its pool or Pyth feed could not be read, or is stale";
    default:
      return "by the admin";
  }
}
