/**
 * The CoinGecko API, server-side only: `CG_KEY` is read from the environment and sent in a header, never in a URL.
 * `CG_PLAN` picks the host and header, since a Demo key does not work on the Pro host. Without a key the on-chain
 * endpoints go to GeckoTerminal, CoinGecko's public API for the same data: enough to develop with, not to run on.
 */
import { PublicKey } from "@solana/web3.js";

const PLANS = {
  pro: { url: "https://pro-api.coingecko.com/api/v3", header: "x-cg-pro-api-key" },
  demo: { url: "https://api.coingecko.com/api/v3", header: "x-cg-demo-api-key" },
} as const;
const GECKO_TERMINAL_URL = "https://api.geckoterminal.com/api/v2";
/** The public API allows about ten calls a minute. */
const KEYLESS_INTERVAL_MS = 7_000;
const DEFAULT_ATTEMPTS = 5;
const TIMEOUT_MS = 10_000;

export interface CoinGeckoOptions {
  key?: string;
  plan?: string;
  /** How often one call is tried. The keeper tries less, since its next round is 30 seconds away. */
  attempts?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

/** A pool as the API lists it. Nothing here is trusted until the pool's owner program is checked on chain. */
export interface ListedPool {
  address: string;
  dex: string;
  baseMint: string;
  quoteMint: string;
  reserveUsd: number;
}

export class CoinGecko {
  readonly keyed: boolean;
  private readonly plan: (typeof PLANS)[keyof typeof PLANS];
  private readonly headers: Record<string, string>;
  private readonly fetchFn: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly attempts: number;
  private nextKeylessCall = 0;

  constructor(options: CoinGeckoOptions = {}) {
    const key = options.key ?? process.env.CG_KEY ?? "";
    const plan = options.plan ?? (process.env.CG_PLAN || "pro");
    if (!(plan in PLANS)) throw new Error(`CG_PLAN must be pro or demo, not "${plan}"`);
    this.keyed = key !== "";
    this.plan = PLANS[this.keyed ? (plan as keyof typeof PLANS) : "demo"];
    this.headers = { accept: "application/json", ...(this.keyed ? { [this.plan.header]: key } : {}) };
    this.attempts = options.attempts ?? DEFAULT_ATTEMPTS;
    this.fetchFn = options.fetch ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /** What answers the on-chain calls, for logs. */
  get source(): string {
    return this.keyed ? "CoinGecko API" : "GeckoTerminal public API (no CG_KEY set)";
  }

  /** One page of a token's pools, most traded first. */
  async tokenPools(mint: PublicKey, page = 1): Promise<ListedPool[]> {
    const body = await this.onchain(`/networks/solana/tokens/${mint.toBase58()}/pools?include=dex,base_token,quote_token&page=${page}`);
    const address = (relation: any): string => String(relation?.data?.id ?? "").replace(/^solana_/, "");
    return (body.data as any[]).map((pool) => ({
      address: pool.attributes.address,
      dex: pool.relationships.dex.data.id,
      baseMint: address(pool.relationships.base_token),
      quoteMint: address(pool.relationships.quote_token),
      reserveUsd: Number(pool.attributes.reserve_in_usd) || 0,
    }));
  }

  /** The on-chain price of each mint, as the decimal strings the API returns. A mint with no price is left out. */
  async tokenPrices(mints: readonly PublicKey[]): Promise<Map<string, string>> {
    const body = await this.onchain(`/simple/networks/solana/token_price/${mints.map((m) => m.toBase58()).join(",")}`);
    const prices = body.data?.attributes?.token_prices ?? {};
    return new Map(Object.entries(prices).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  }

  /** CoinGecko's aggregated market price of each mint, of a token as a wallet shows it. */
  async marketPrices(mints: readonly PublicKey[]): Promise<Map<string, number>> {
    const body = await this.request(`${this.plan.url}/simple/token_price/solana?contract_addresses=${mints.map((m) => m.toBase58()).join(",")}&vs_currencies=usd&precision=full`);
    return usdPrices(body);
  }

  /** The CoinGecko id of a mint, found by address and never by symbol. */
  async coinId(mint: PublicKey): Promise<string> {
    const body = await this.request(`${this.plan.url}/coins/solana/contract/${mint.toBase58()}`);
    if (typeof body.id !== "string") throw new Error(`CoinGecko has no id for ${mint.toBase58()}`);
    return body.id;
  }

  /** The aggregated market price of each CoinGecko id. */
  async simplePrices(ids: readonly string[]): Promise<Map<string, number>> {
    const body = await this.request(`${this.plan.url}/simple/price?ids=${ids.join(",")}&vs_currencies=usd`);
    return usdPrices(body);
  }

  private async onchain(path: string): Promise<any> {
    if (this.keyed) return this.request(`${this.plan.url}/onchain${path}`);
    const wait = this.nextKeylessCall - Date.now();
    if (wait > 0) await this.sleep(wait);
    this.nextKeylessCall = Date.now() + KEYLESS_INTERVAL_MS;
    return this.request(`${GECKO_TERMINAL_URL}${path}`);
  }

  /** Retries rate limits, server errors and timeouts with a doubling wait; any other refusal fails at once. */
  private async request(url: string): Promise<any> {
    for (let attempt = 1; ; attempt++) {
      let failure: string;
      let waitMs = (this.keyed ? 1_000 : 5_000) * 2 ** (attempt - 1);
      try {
        const response = await this.fetchFn(url, { headers: this.headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
        if (response.ok) return await response.json();
        failure = `HTTP ${response.status}`;
        if (response.status !== 429 && response.status < 500) throw new Fatal(`${failure} from ${url}`);
        waitMs = Math.max(waitMs, 1_000 * (Number(response.headers.get("retry-after")) || 0));
      } catch (error) {
        if (error instanceof Fatal) throw error;
        failure = error instanceof Error ? error.message : String(error);
      }
      if (attempt === this.attempts) throw new Error(`${failure} from ${url} after ${this.attempts} attempts`);
      await this.sleep(waitMs);
    }
  }
}

const usdPrices = (body: object) => new Map(Object.entries(body).flatMap(([key, price]: [string, any]) => (typeof price?.usd === "number" ? [[key, price.usd]] : [])));

class Fatal extends Error {}
