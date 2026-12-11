/**
 * CoinGecko prices on a local fork. A fork keeps the accounts it has loaded while the market moves on, so a post would
 * soon disagree with the fork's pools and its Pyth prices: this copies them from mainnet again first.
 */
import * as anchor from "@coral-xyz/anchor";
import { Connection, PublicKey } from "@solana/web3.js";
import { loadPools } from "../config/pools";
import { agentAs, chainTime } from "../lib/chain";
import { CoinGecko } from "../lib/coingecko";
import { loadConfig, NetworkConfig, pythFeedsOf } from "../lib/config";
import { deepestPool, fetchPriceFeeds } from "../lib/feeds";
import { PriceKeeper } from "../keeper/keeper";
import { copyPools } from "./pools";
import { refreshPriceFeed } from "./pyth";

/** Everything a post on a fork is checked against, as mainnet has it now: each Pyth feed, and each pool with its vaults. */
export async function syncPricesOnFork(conn: Connection, wallet: anchor.Wallet, cfg: Pick<NetworkConfig, "assets">): Promise<void> {
  for (const feed of pythFeedsOf(cfg)) await refreshPriceFeed(conn, wallet, feed);
  const pools = loadPools();
  await copyPools(conn, [...new Set(pools.map((pool) => pool.mint))].flatMap((mint) => deepestPool(pools, new PublicKey(mint)) ?? []));
}

/** Makes every price `config/fork.json` sets fresh on a fork. The posts need `wallet` to be the feeds' keeper. */
export async function refreshPricesOnFork(conn: Connection, wallet: anchor.Wallet): Promise<void> {
  const cfg = loadConfig("fork");
  await syncPricesOnFork(conn, wallet, cfg);
  const mints = Object.values(cfg.assets).map((asset) => new PublicKey(asset.mint));
  const feeds = await fetchPriceFeeds(agentAs(conn, wallet.payer, "vanna_oracle"), mints);
  const ours = mints.filter((_, i) => feeds[i]?.config.authority.equals(wallet.publicKey));
  if (ours.length === 0) return;
  await new PriceKeeper({ conn, signer: wallet.payer, mints: ours, coingecko: new CoinGecko(), now: () => chainTime(conn), crossCheck: false }).round();
}
