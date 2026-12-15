# Vanna on Solana: margin for tokenized stocks and long-tail tokens

Vanna is a credit layer on Solana. A margin account holds your collateral and borrows against it, up to 3x, and can swap what it holds into tokenized gold and stocks (GLDx, SPYx, QQQx, CRCLx) and JUP, or provide liquidity with it on Raydium, without the tokens leaving the account. The gold, the stocks and JUP are valued with CoinGecko prices, and SOL, USDC and USDT with Pyth's.

Built for [Long Tail](https://superteam.fun/earn/hackathon/long-tail), the CoinGecko API hackathon on Solana, in the Trading & Financial Markets track. Powered by [CoinGecko API](https://www.coingecko.com/en/api/).

**Live app:** https://test.longtail.vanna.finance (Solana mainnet fork, test funds, no access code) · **Demo video:** https://youtu.be/m45PQwhgPHQ

- [Screenshots](#screenshots)
- [Built during the hackathon](#built-during-the-hackathon): what is new since 1 December
- [Margin](#margin): what you can hold and borrow, and the limits on an account
- [Prices](#prices): which source prices each token, the CoinGecko keeper and the checks on each price
- [Swaps](#swaps): venues, routing, slippage
- [Leveraged LP](#leveraged-lp): pools, how LP tokens are priced, opening and closing
- [Concentrated liquidity](#concentrated-liquidity): price ranges in the xStocks' pools, held by their NFTs
- [Liquidation](#liquidation)
- [How CoinGecko API is used](#how-coingecko-api-is-used)
- [How Solana is used](#how-solana-is-used)
- [Run it on a local fork](#run-it-on-a-local-fork)
- [Tests](#tests)

## Screenshots

| Margin: deposit, borrow, and the price source of each token | Prices: CoinGecko, checked against Raydium |
|---|---|
| ![Margin page with the oracle list](docs/screenshots/margin.png) | ![Prices page](docs/screenshots/prices.png) |
| **Farm: Raydium pools that count as collateral** | **Risk Desk: simulate a loan on CoinGecko data** |
| ![Farm page](docs/screenshots/farm.png) | ![Risk Desk](docs/screenshots/risk-desk.png) |

## Built during the hackathon

Vanna's lending core on Solana is older than this hackathon. Lending pools, margin accounts, `margin_execute`, liquidation, and calls to Jupiter, Titan and Kamino existed before 1 December 2026. None of it used CoinGecko or Raydium.

New since 1 December:

| Feature | Where |
|---|---|
| **A CoinGecko price oracle on Solana**, for tokens that have no good oracle feed of their own. Each post is checked on-chain against a second source, and a disagreement pauses new risk | [coingecko.rs](programs/vanna_oracle/src/coingecko.rs) |
| **The price keeper**, which reads CoinGecko every 30 seconds and raises alerts | [scripts/src/keeper](scripts/src/keeper) |
| **Margin for tokenized stocks and long-tail tokens.** GLDx, SPYx, QQQx, CRCLx and JUP as collateral, with a 3x limit and a health factor floor of 1.45 | [valuation.rs](programs/vanna_credit_layer/src/valuation.rs), [fork.json](scripts/config/fork.json) |
| **Swaps on Raydium**, and a router that compares Jupiter, Titan and Raydium | [scripts/src/swap](scripts/src/swap) |
| **Leveraged LP.** Raydium LP tokens as collateral, priced on-chain from their two tokens' prices, with calls to preview, open and close a position | [raydium.rs](programs/vanna_oracle/src/raydium.rs), [lp.ts](scripts/src/margin/lp.ts) |
| **Concentrated liquidity as collateral.** A margin holds Raydium CLMM positions in the xStocks' pools by their NFTs, each valued on-chain from CoinGecko's price of the xStock | [raydium.rs](programs/vanna_oracle/src/raydium.rs), [clmm.ts](scripts/src/margin/clmm.ts) |
| **Pool discovery** with CoinGecko's pool data, checked on-chain | [find-top-pools.ts](scripts/src/tools/find-top-pools.ts) |

The project runs on a local fork of mainnet ([how to run it](#run-it-on-a-local-fork)). It is not deployed to mainnet, and the new code has not been audited.

## Margin

### Assets

| Token | Earn (lend) | Collateral | Borrow |
|---|---|---|---|
| USDC | Yes | Yes | Yes |
| USDT | Yes | Yes | Yes |
| SOL (as wSOL) | Yes | Yes | Yes |
| GLDx (gold) | – | Yes, at 85% of its value | – |
| SPYx (S&P 500) | – | Yes, at 85% of its value | – |
| QQQx (Nasdaq 100) | – | Yes, at 85% of its value | – |
| CRCLx (Circle) | – | Yes, at 85% of its value | – |
| JUP | – | Yes | – |
| The LP token of Raydium's SOL/USDC pool | – | Yes, [from the pool only](#leveraged-lp) | – |
| A position in a Raydium CLMM pool of two of these tokens | – | Yes, at 85% of its value, [opened in the account](#concentrated-liquidity) | – |

Tokens are always identified by mint address, never by symbol. The list is in [scripts/src/config/solana.ts](scripts/src/config/solana.ts).

**GLDx, SPYx, QQQx and CRCLx are xStocks**, Token-2022 tokens that each track a share. Two things set them apart:

- **Their issuer keeps control of them.** It can pause transfers, freeze an account or move tokens out of it. A token like this is registered only with an explicit flag, `acceptIssuerControls`, and counts for 85% of its value.
- **The balance a wallet shows is not the balance on-chain.** The issuer scales the shown amount when a dividend is paid. CoinGecko's on-chain price is for the amount on-chain, so the margin math needs no scaling. Its market price is for the shown amount, and the keeper scales that one before it compares the two.

The stock market closes at night and on weekends, and these tokens trade all the time. Their feeds follow the on-chain price, not the closing price of the share.

### Health factor

```
HF = Σ (balance × price × weight) / Σ (debt × price)
```

Borrowed funds that stay in the margin account, and the tokens bought with them, count as collateral. `weight` is set per asset: 0.85 for the xStocks and 1.0 for the rest. It can be changed for one token without a code change.

### Limits

| Setting | Value | Meaning |
|---|---|---|
| Maximum leverage | 3x | Total assets ÷ (total assets − debt). At weight 1.0, 3x is a health factor of 1.5. At 0.85 the action floor comes first, at about 2.4x. An app should offer a little less than 3x: see below |
| Action floor | 1.45 | The lowest health factor that borrowing, withdrawing or swapping may leave |
| Liquidation | 1.10 | At or below this, anyone may close the account |

All three are admin settings in the protocol's config account, set from [scripts/config/fork.json](scripts/config/fork.json).

| Action | Allowed when |
|---|---|
| Borrow | Leverage stays at or under 3x and the health factor at or above 1.45 |
| Withdraw | The health factor stays at or above 1.45, or there is no debt |
| Swap, or add or remove liquidity | The health factor stays at or above 1.45, or there is no debt. Between 1.10 and 1.45, only a call that loses no value, as removing liquidity does |
| Deposit | Always, with one exception below |
| Repay | Always |
| Liquidate | The health factor is at or below 1.10 |

- **A stale or paused price blocks borrowing, and any withdrawal, swap or liquidity change in an account with debt.** Deposits and repayments still work.
- **New risk is valued with caution.** A token priced by Pyth counts at the lower of its price and its moving average when held, and at the higher when owed. The two were 0.3% apart for SOL on 15 December 2026, and 0.01% for USDC. So a loan of exactly 3x is usually refused, and 2.95x fits. It also means that between 1.10 and 1.45, SOL can be sold for USDC while it trades above its average by more than the swap's fee. Buying more SOL is refused.
- **A pause does not stop liquidation.** A feed pauses when CoinGecko and the pool disagree by 3%, which happens in exactly the crashes liquidation exists for. While two prices disagree, a liquidation counts the one that is better for the account, so a single wrong price cannot liquidate anyone. It still needs a fresh price.
- **The deposit exception:** adding a *new* token to an account that has debt must leave it above the liquidation line. Otherwise a borrower could add dust of a new token just before each liquidation to make it fail. Topping up a token already held, or depositing one that is owed, is always allowed.

`getHealth(program, marginAccount)` in [scripts/src/margin/health.ts](scripts/src/margin/health.ts) returns the health factor, leverage, collateral, debt and how much more can be borrowed. It asks the on-chain oracle for the values, so it agrees with what the program will decide.

## Prices

| Tokens | Priced by |
|---|---|
| GLDx, SPYx, QQQx, CRCLx, JUP | CoinGecko, posted on-chain by Vanna's keeper |
| SOL, USDC, USDT | Pyth, read on-chain directly. A price older than 120 seconds for SOL, 180 for USDC or 300 for USDT is stale |

**The keeper** ([scripts/src/keeper](scripts/src/keeper)) makes one CoinGecko call every 30 seconds and posts the five prices on-chain. It also posts USDC's, which values the USDC side of the xStocks' pools in the check below and nothing else. Only the keeper's key may post. When CoinGecko has no on-chain price for a token, which happens now and then even for USDC, it posts the market price instead, and the on-chain checks apply as always. It retries with backoff, and alerts a webhook when a token goes three rounds without a post, when a feed pauses, and when CoinGecko's on-chain and market prices differ by more than 3%.

**The feed** is one account per posted token in the oracle program. It stores the price, a moving average, the time, and whether it is paused. A price older than 120 seconds is stale.

**The keeper is not trusted alone.** Each post is checked against a second source on-chain, and the feed pauses when they disagree. It recovers with the next post that passes.

| Tokens | Checked against |
|---|---|
| GLDx, SPYx, QQQx, CRCLx | The price in the token's deepest Raydium pool, a CLMM pool against USDC |
| JUP | Pyth. JUP's deepest Raydium pool holds about $37,000, so a small trade could push it away from a good price |
| USDC | Pyth, and a band of $0.98 to $1.02 |

The xStocks have no Pyth feed that is kept up to date on-chain, so they use a pool. The pool is quoted in USDC, so the check also needs a price for USDC. It uses the keeper's price if Pyth agrees with it, and Pyth's if not, so two wrong posts cannot confirm each other. If the second source cannot be read at all, the feed pauses, and a liquidation goes by the CoinGecko price alone.

A stablecoin counts at its Pyth price and is never assumed to be worth $1. If USDT falls to $0.85, every account that holds or owes it is valued at $0.85.

LP tokens and concentrated-liquidity positions have no price of their own. The oracle works theirs out on-chain from the prices of the pool's two tokens ([LP tokens](#how-an-lp-token-is-priced), [positions](#how-a-position-is-priced)).

## Swaps

### Venues

| Venue | Pool types | Routing |
|---|---|---|
| Jupiter | Its own choice | Finds its own route |
| Titan | Its own choice | Finds its own route. Needs `TITAN_API_KEY`, and is skipped without one |
| Raydium | AMM v4, CPMM, CLMM | One pool, or two through SOL |

Every venue implements the same interface, in [scripts/src/swap/types.ts](scripts/src/swap/types.ts): `quote()`, then `buildSwapIxs()` for a wallet or a margin account.

### How the router chooses

1. It asks all three venues at once and gives each quote 1.5 seconds.
2. It drops a venue that times out, fails, has no route, or would move the price by more than 3%.
3. It picks the quote that pays out the most. Pool fees are already taken out of that amount, so they are shown but not subtracted again.

When Raydium has no pool for the pair, the router joins two swaps through SOL. Both swaps go in one transaction, so either both happen or neither does. The second spends only what the first is guaranteed to pay, so a little wSOL can stay in the account.

A transaction can hold 64 accounts, and a margin's own positions use some of them. The client tells Jupiter how many are left, so it does not return a route too long to send. Titan is not told, so a long Titan route can still fail to send.

In `liquidation` mode, reliability comes before price: Jupiter first, then Titan, and Raydium directly only if both fail.

### Slippage and price impact

| Setting | Default | Where |
|---|---|---|
| Slippage | 0.5% | `slippageBps` on each request. For a CLMM pool with none given, the quoted price impact is added, because a swap across several ticks often misses a tighter minimum |
| Maximum price impact | 3% | `MAX_PRICE_IMPACT_BPS` |
| Quote timeout | 1.5 s | `timeoutMs` on the router |

The minimum output is part of the call the client builds, and the venue enforces it. Vanna's program caps what the call may spend and checks the health factor after it.

### Pools

[scripts/config/pools.json](scripts/config/pools.json) lists the deepest Raydium pools of each token. Each xStock has two CLMM pools: one against USDC, and one against SOL. Refresh the file with:

```sh
cd scripts && npm run find-pools
```

CoinGecko suggests the pools and the chain decides. A pool is kept only if one of Raydium's three programs owns it, its mints are the right pair, and it holds at least $100 on each side. Pools are ranked by what their vaults hold now. The xStocks' pools against SOL and JUP's pool are small, so large swaps there need Jupiter or Titan.

## Leveraged LP

A margin account can put its tokens, borrowed ones included, into a Raydium pool. The pool pays out LP tokens, and they sit in the account like any other token: they have a price, count in the health factor, and can be liquidated. No separate LP instruction exists.

### Pools

| Pool | Type | LP token in the config | Most that counts per account |
|---|---|---|---|
| SOL/USDC | Raydium AMM v4 | `sol-usdc-lp` | About $10,000 |

The limit is a fixed number of LP tokens, so its dollar value moves with the price. Tokens above it stay in the account but back no borrowing. There is no limit on all accounts together.

The xStocks have only CLMM pools of any size on Raydium. Liquidity there is an NFT with its own price range, not an LP token: see [Concentrated liquidity](#concentrated-liquidity). JUP's CLMM pool is for swaps only.

### Add a pool

An LP token is one more entry under `assets` in [scripts/config/fork.json](scripts/config/fork.json), and `npm run deploy` registers it like the others:

```json
"sol-usdc-lp": {
  "mint": "<LP mint>",
  "decimals": 9,
  "weightBps": 10000,
  "collateral": true,
  "deposit": false,
  "maxCollateralPerMargin": "52",
  "oracle": {
    "lp": { "program": "raydium-amm-v4", "pool": "<pool>", "vaults": ["<vault>", "<vault>"], "tokens": ["wsol", "usdc"] }
  }
}
```

The pool must be a Raydium AMM v4 or CPMM pool, and both of its tokens must be registered. `"deposit": false` means LP tokens only arrive by adding liquidity from the account. `npm run check-config` compares the entry with the pool on mainnet. The deploy refuses a weight above that of either token.

### How an LP token is priced

```
LP price = 2 × √(reserve A × price A × reserve B × price B) ÷ LP supply
```

A swap moves the two reserves in opposite directions and leaves their product almost unchanged. So pushing the pool's price does not change the LP price. The token prices are the ones from [Prices](#prices), never the pool's own rate, and the LP price is stale or paused when either of them is.

The supply is the one the pool itself counts, not the LP mint's. LP tokens that were burned are missing from the mint's supply, so that number would value each remaining one too high.

### Open and close

Both flows are one call each, in [scripts/src/margin/lp.ts](scripts/src/margin/lp.ts):

| Call | What it does |
|---|---|
| `openLeveraged` | Borrows `equity × (leverage − 1)`, swaps to the pool's two tokens in the pool's own ratio, and adds them |
| `closeLeveraged` | Removes everything, swaps both tokens to the borrowed one, and repays. A second transaction then sells what the pool paid above its guaranteed minimum |
| `previewLeveraged` | Returns what an open would leave, without sending anything: value, health factor, leverage, liquidation price and impermanent loss |

`add` and `remove` do one step of that on their own. Each flow is one transaction when it fits in Solana's limits, as it does when the swaps go through single Raydium pools. With a long Jupiter route it often does not. The steps are then sent one at a time, and the program holds the account to its limits after every step.

Each swap and each deposit keeps its own minimum, so an open leaves a few dollars per $100 of equity unspent in the account. They still count as collateral.

### Risks of leverage on liquidity

- **Impermanent loss grows with leverage.** At 3x with a USDC loan, a SOL/USDC position is liquidated when SOL falls about 46%.
- **The owner's way out narrows below 1.45.** Removing liquidity still works down to 1.10, but a swap costs a fee and needs a health factor of 1.45 or more. If the pool does not hold the borrowed token, the owner may need outside funds to repay.
- **At or below 1.10 the owner can only deposit or repay.** Removing liquidity is refused there, so that it cannot get in the way of a liquidator.
- **A stale or paused feed also stops a removal** while the account owes anything. It works again with the next good price.

Before lowering the weight of a token or taking it off the collateral list, lower the weight of its LP tokens first.

## Concentrated liquidity

In a Raydium CLMM pool each provider picks a price range, and the position is an NFT. A margin account can hold up to three of them, and they back its loans like a token.

To the core program a position is a token like any other: the account holds one or none of its NFT, and the oracle says what that NFT is worth. Only the oracle and the validator know anything about Raydium, each in its one `raydium.rs`.

| Pools the scripts offer | Tick spacing |
|---|---|
| GLDx, SPYx, QQQx and CRCLx, each against USDC | 10 |
| The same four, each against SOL | 60 |

Their addresses are under `clmmPools` in [scripts/config/fork.json](scripts/config/fork.json). The programs keep no list of pools. They accept a position in any Raydium CLMM pool of two allowed tokens, which is safe because the pool's own price never counts. JUP's pool is not offered, because it has paid rewards besides its fees, which a margin cannot collect.

Every position counts at 85% of its value in the health factor. That weight is a constant of the core program, so the deploy refuses a token that weighs less. There is no switch for a single pool: disabling Raydium's CLMM integration stops new liquidity in all of them, and taking liquidity out still works.

### How a position works

1. **Open.** The owner's wallet opens an empty position on Raydium, and its NFT goes straight to the margin account. Raydium has the signer pay for the new accounts, which a program-derived address cannot do, so this one step is outside `margin_execute`. It moves none of the margin's tokens.
2. **Add.** `margin_execute` puts the margin's tokens in, and from then on the account lists the position. Both steps go in one transaction when it fits.
3. **Remove or collect.** `margin_execute` takes liquidity out, with the fees it has earned. The same call with no liquidity collects only the fees.
4. **Close.** Once empty, the position is closed and no longer listed.

The validator allows these calls and no others, and only for a position whose NFT the margin holds. Both tokens a call pays in or out must be allowed ones, in the margin's own vaults. An NFT that someone else sends to the account counts for nothing. A listed position must be part of every borrow, withdrawal, swap and liquidation, so an owner cannot hide one, and it takes one of the account's five places for tokens.

In [scripts/src/margin/clmm.ts](scripts/src/margin/clmm.ts) these are `open`, `add`, `remove` and `collect`, with `positions` to list what an account holds, its price range and the fees waiting. Slippage here is how far the pool's price may move, and both limits are worked out at that price.

### How a position is priced

```
s     = √(price A ÷ price B), kept between the two ends of the range
value = L × (1/s − 1/s_upper) × price A + L × (s − s_lower) × price B
```

`L` is the position's liquidity. The prices are CoinGecko's for the xStock and Pyth's for SOL or USDC, and the pool's own price is never read. Pushing the pool changes which of the two tokens a position holds, not what it counts for. On a fork, a $30,000 swap that moved the GLDx/USDC pool by 1.9% left the value of a position there unchanged. The result is also the least the position can be worth at these two prices, whatever the pool's price is. Fees count once they are collected.

### Risks of a price range

- **Out of range it earns nothing.** Under the range all of it is the pool's first token, and over the range all of it is the second.
- **A narrow range loses more than a wide one** when the price leaves it, so it brings a leveraged account to liquidation sooner.
- **The health factor sees 85% of it.** Moving borrowed USDC, which counts in full, into a position lowers the health factor. It must still be at 1.45 or above after that.

## Liquidation

Anyone may liquidate an account whose health factor is at or below 1.10, with `public_liquidate`. The liquidator repays every debt in full and receives every token the account holds, LP tokens included, and the NFT of every concentrated-liquidity position. They redeem both at Raydium themselves, so a liquidation never depends on a pool.

An account may hold at most five different tokens, positions included, and two debts. A transaction can hold 64 accounts, and a liquidation needs 55 of them at most. The liquidator's own token accounts must exist beforehand: [scripts/src/margin/liquidate.ts](scripts/src/margin/liquidate.ts) opens the missing ones in a transaction of their own.

No liquidation bot is included. Someone has to run one before launch.

## How CoinGecko API is used

| Use | Endpoint | When |
|---|---|---|
| Prices of GLDx, SPYx, QQQx, CRCLx, JUP and USDC | `/onchain/simple/networks/solana/token_price/{mints}` | Every 30 seconds, one call for all |
| Cross-check with the market price | `/simple/price`, with ids from `/coins/solana/contract/{mint}` | Every 30 seconds. The ids are looked up once |
| A token with no on-chain price at the moment | `/simple/token_price/solana` | When the first call leaves a token out |
| Pool discovery | `/onchain/networks/solana/tokens/{mint}/pools` | When `npm run find-pools` runs |

The prices of the xStocks and JUP decide how much an account may borrow against them, what a liquidity position in an xStock pool is worth, and when the account can be liquidated. USDC's only serves the check on the xStocks. The client is [scripts/src/lib/coingecko.ts](scripts/src/lib/coingecko.ts).

The API key stays on the server, in a git-ignored `.env`. It is not in any client code. Without a key, the tools on a local fork fall back to GeckoTerminal's public API, which serves the same on-chain data at a much lower rate limit. The keeper refuses to run on any other network without one.

## How Solana is used

Three Anchor programs:

| Program | Role |
|---|---|
| [vanna_credit_layer](programs/vanna_credit_layer) | Lending pools, margin accounts, borrowing, calls to other protocols, liquidation |
| [vanna_oracle](programs/vanna_oracle) | Prices, with one file per protocol: CoinGecko, Pyth, Raydium and Kamino. [facade.rs](programs/vanna_oracle/src/facade.rs) picks the one that prices a token |
| [vanna_validator](programs/vanna_validator) | Approves each call to another protocol |

**Every call to another protocol goes through one instruction, `margin_execute`.** A swap, adding liquidity and removing it differ only in the program they call and the data they send. The account is a program-derived address, so no user key can move its tokens. In one instruction, `margin_execute`:

1. Checks that the target program is registered, and asks the validator about the exact call. The answer names the vaults it may spend from, how much, and the vaults it may pay into. All of them must be the account's own, for tokens on the allow-list.
2. Calls the program, signing as the margin account. The user's own signature is never passed on.
3. Reads the balances: no vault may have paid more than its limit, and none may have a new delegate or close authority.
4. Recomputes the health factor with the prices above, and reverts under 1.45 unless the call lost no value.
5. Emits `MarginExecuted` with what was spent and received.

What each protocol may be asked to do is in the validator, with one file per protocol. [raydium.rs](programs/vanna_validator/src/raydium.rs) allows a swap, a deposit and a withdrawal in each kind of pool, and closing an empty CLMM position.

Solana's composability is what makes this work: collateral can be traded on Raydium or through two aggregators, or earn fees in a Raydium pool, while it secures a loan. Borrowing, swapping, adding liquidity and the health check happen in one atomic transaction.

## Run it on a local fork

You need Rust 1.97.1 or later, the Solana CLI 3.1.10, Anchor 1.1.2, Node 22 or later and [Surfpool](https://github.com/solana-foundation/surfpool) 1.10 or later. Surfpool 1.0 cannot load Jupiter's current program.

```sh
anchor build --ignore-keys        # the fork uses the addresses in the source
cp .env.example .env              # and fill it in; a fork works with it empty
(cd scripts && npm install)

surfpool start --no-deploy        # in a terminal of its own
./scripts/bootstrap-fork.sh       # programs, assets, price feeds, lending pools, protocols
```

Then, in `scripts/`:

```sh
npm run keeper                                                     # in a terminal of its own: a price expires after 120 seconds
npm run integrations-fork -- fund --asset usdc --to <wallet> --amount 100
npm run devnet -- create-margin
npm run devnet -- deposit-collateral --asset usdc --amount 100
npm run devnet -- swap --from usdc --to spyx --amount 50
npm run devnet -- get-health-factor
```

A 2.95x liquidity position, from 100 USDC already deposited:

```sh
npm run devnet -- preview-leveraged-lp --pool sol-usdc-lp --equity 100 --leverage 2.95
npm run devnet -- open-leveraged-lp --pool sol-usdc-lp --equity 100 --leverage 2.95
npm run devnet -- close-leveraged-lp --pool sol-usdc-lp
```

A position in SPYx/USDC that reaches 10% each way, with SPYx and USDC already deposited:

```sh
npm run devnet -- open-position --pool spyx-usdc --amount-a 0.05 --amount-b 40 --range-pct 10
npm run devnet -- list-positions
npm run devnet -- collect-fees --nft <nft>
npm run devnet -- remove-position --nft <nft> --bps 10000
```

`npm run devnet` with no command lists the rest. Scripts sign with `ANCHOR_WALLET`, or the Solana CLI's default keypair.

### Settings

[.env.example](.env.example) describes every setting. The main two are `CG_KEY`, the CoinGecko API key, and `RPC_URL`, a mainnet RPC. The public RPC is rate-limited, and quotes from it often miss the 1.5-second timeout.

## Tests

| Command | Covers |
|---|---|
| `cargo test --manifest-path tests/Cargo.toml --no-fail-fast` | The programs: margin rules, price feeds, swap checks, liquidity, liquidation. Run `anchor build` first |
| `npm test` in `scripts/` | The router, keeper, health, preview and config logic, offline |
| `npm run test:mainnet` in `scripts/` | Quote, build and simulate on mainnet for every venue and pool. Sends nothing |
| `npm run test:e2e` in `scripts/` | Eleven end-to-end stories on a local fork, after the bootstrap above. About 7 minutes |
| `npm run test:fork` in `scripts/` | Those eleven, and every venue, pool, position and limit one by one, on the same fork |

The eleven stories are in [e2e.live.ts](scripts/src/fork/e2e.live.ts). Each opens its own margin account, and between them they use all four xStocks and JUP as collateral:

| # | Story | Swaps on |
|---|---|---|
| 1 | Every token's on-chain price agrees with CoinGecko, Pyth where it has a feed, and what Jupiter trades it for | |
| 2 | Every LP token is worth the two tokens its pool pays for it | |
| 3 | A wrong price, or two wrong prices that agree with each other, back no loan | |
| 4 | Each token borrows SOL as far as its weight and the 3x limit allow, and no further | |
| 5–6 | GLDx and CRCLx each borrow SOL, provide SOL/USDC liquidity on Raydium, and take everything back | Raydium, Jupiter |
| 7 | A leveraged SPYx long: a 10% rise earns over 20% | Raydium |
| 8 | A leveraged JUP long, opened and closed | Jupiter |
| 9 | A SOL short with CRCLx as collateral, closed at a profit after a 10% fall | Raydium |
| 10 | A SOL short with QQQx as collateral, liquidated after SOL rises | Jupiter |
| 11 | Two loans, liquidity and a trade in one account, unwound until it is empty and closed | Both |

[clmm.live.ts](scripts/src/fork/clmm.live.ts) does the same for positions: each of the eight pools from opening to closing, the fees from other people's swaps, and a leveraged position through a 39% crash, until a liquidator takes its NFT and redeems it.

The program tests run Raydium's own programs on recorded mainnet accounts: the GLDx/USDC pool for CLMM, and older pools (BOME, WIF, POPCAT, RAY) for AMM v4 and CPMM. Those four tokens are not offered here.
