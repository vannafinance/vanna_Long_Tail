# Running the fork and the price keeper on Google Cloud

One Compute Engine VM runs two services:

- **vanna-fork**: a mainnet fork (surfpool) with Vanna deployed on it. RPC on port 8899, WebSocket on 8900.
- **vanna-keeper**: posts CoinGecko prices to the oracle every 30 seconds: the xStocks', JUP's and USDC's. On the fork it also copies Pyth's.

The fork holds its state in memory. Every restart is a fresh fork that deploys Vanna again, at the same addresses,
in a few minutes. Accounts and positions made on the old fork are gone.

Keys live in Secret Manager, never on disk in the repo or in the VM image. The VM reads them at start into
`/etc/vanna`, readable only by the `vanna` user.

## What you need

- `gcloud`, logged in (`gcloud auth login`), and a project with billing on.
- `KEYPAIR`, the key file the VM signs with. On the fork, the admin's: it deploys Vanna and also posts the prices
  (`priceFeeds.keeper` is `"admin"` in `scripts/config/fork.json`).
- The built programs: `anchor build --ignore-keys` (push sends `target/deploy/*.so` and `target/idl/*.json`).
- Optional, in `.env` or the environment:

  | Setting | What it is for |
  |---|---|
  | `CG_KEY`, `CG_PLAN` | CoinGecko prices. Without a key the fork uses the public GeckoTerminal API, which allows about ten calls a minute. |
  | `RPC_URL` | A mainnet RPC to fork from and to copy pools from. The public endpoint is rate-limited and often refuses cloud machines: set one. |
  | `PYTH_API_KEY` | Fresh Pyth prices on the fork. Without it the fork copies mainnet's last Pyth price. |
  | `KEEPER_WEBHOOK_URL` | A Slack or Discord webhook for the keeper's alerts. |

## Steps

```bash
export PROJECT=your-project-id          # ZONE defaults to asia-south1-a, VM to vanna-fork, MACHINE to e2-medium
KEYPAIR=/path/to/admin.json ./deploy/gcp/gcp.sh create         # once
./deploy/gcp/gcp.sh push                                        # every time the code changes
./deploy/gcp/gcp.sh logs                                        # wait for "fork ready", then the keeper's rounds
```

`create` turns on the APIs, makes a service account that can read only these secrets, stores the secrets from `.env`
and makes the VM. Run it again to change a secret, then `push` (or restart `vanna-secrets` on the VM).

## Using the fork

The RPC is closed to the internet by default. From your machine:

```bash
./deploy/gcp/gcp.sh tunnel      # then use http://127.0.0.1:8899 and ws://127.0.0.1:8900
```

For a hosted frontend or a judge's machine, open it to their addresses only:

```bash
./deploy/gcp/gcp.sh open 203.0.113.7/32    # prints the RPC URL; this restarts the fork
./deploy/gcp/gcp.sh close
```

Anyone who can reach a fork's RPC can rewrite any account on it with surfpool's cheatcodes. Open it only to
addresses you trust, and never put mainnet funds behind it.

## Day to day

```bash
./deploy/gcp/gcp.sh status
./deploy/gcp/gcp.sh logs
gcloud compute ssh vanna-fork --zone asia-south1-a -- sudo systemctl restart vanna-fork   # a fresh fork
gcloud compute instances stop vanna-fork --zone asia-south1-a                             # stop paying for the VM
```

The logs are also in Cloud Logging. An e2-medium costs about $25–30 a month while it runs; use `MACHINE=e2-standard-2`
if the fork runs out of memory.

## Files

| File | Where it runs | What it does |
|---|---|---|
| `gcp.sh` | your machine | `create`, `push`, `tunnel`, `open`, `close`, `status`, `logs` |
| `vm/install.sh` | VM, as root | installs Node 22 and surfpool 1.10.0 (checksums checked), the code in `/opt/vanna`, the services |
| `vm/secrets.mjs` | VM, `vanna-secrets` | Secret Manager to `/etc/vanna/keypair.json` and `/etc/vanna/vanna.env` |
| `vm/run-fork.sh` | VM, `vanna-fork` | starts surfpool, waits for it, runs `scripts/bootstrap-fork.sh` |
| `vm/vanna-*.service` | VM | the systemd units |

Settings that are not secret are in `/etc/vanna/settings.env` on the VM: `NETWORK` (the keeper's config) and `FORK_HOST`.

## Later, on mainnet

The keeper runs on any network that has a config in `scripts/config/`; today there is only `fork.json`. For mainnet:
add `mainnet.json` whose `priceFeeds.keeper` is a key of its own, never the admin's, and fund that key (one transaction
a round, about 0.43 SOL a month in fees). Then:

```bash
KEYPAIR=/path/to/keeper.json ./deploy/gcp/gcp.sh create     # the VM then holds only the keeper's key
gcloud compute ssh vanna-fork --zone asia-south1-a -- "sudo sed -i 's/^NETWORK=.*/NETWORK=mainnet/' /etc/vanna/settings.env && sudo systemctl disable --now vanna-fork && sudo systemctl restart vanna-secrets vanna-keeper"
```
