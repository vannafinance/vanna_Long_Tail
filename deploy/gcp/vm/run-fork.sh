#!/usr/bin/env bash
# The vanna-fork service: a mainnet fork, RPC on port 8899 and WebSocket on 8900, with Vanna deployed on it.
# The fork holds its state in memory, so every start is a fresh fork and deploys Vanna again, at the same addresses.
set -euo pipefail

READY=/run/vanna-fork/ready
RPC=http://127.0.0.1:8899
rm -f "$READY"

args=(start --no-deploy --no-tui --no-studio -y --host "${FORK_HOST:-127.0.0.1}" --port 8899 --ws-port 8900
  --airdrop-keypair-path "$ANCHOR_WALLET")
# The mainnet RPC to fork from. Without one, surfpool reads the public endpoint, which is rate-limited.
if [ -n "${RPC_URL:-}" ]; then args+=(--rpc-url "$RPC_URL"); fi
surfpool "${args[@]}" &
fork=$!
trap 'kill "$fork" 2>/dev/null || true' EXIT

healthy() {
  curl -fsS -m 2 -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' "$RPC" 2>/dev/null | grep -q '"ok"'
}
for _ in $(seq 180); do
  healthy && break
  kill -0 "$fork" 2>/dev/null || { echo "surfpool exited before it was ready" >&2; exit 1; }
  sleep 1
done
healthy || { echo "the fork did not answer within 3 minutes" >&2; exit 1; }

DEVNET_RPC_URL="$RPC" bash /opt/vanna/scripts/bootstrap-fork.sh
touch "$READY"
echo "fork ready: Vanna is deployed"
wait "$fork"
