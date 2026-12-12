#!/usr/bin/env bash
# Runs the mainnet fork, with Vanna deployed on it, and the CoinGecko price keeper on one Compute Engine VM.
#
#   ./deploy/gcp/gcp.sh create        once: APIs, service account, secrets, VM
#   ./deploy/gcp/gcp.sh push          code and build to the VM, then install and restart both services
#   ./deploy/gcp/gcp.sh tunnel        the VM's fork at http://127.0.0.1:8899 on this machine
#   ./deploy/gcp/gcp.sh open CIDR     let these addresses reach the fork's RPC directly
#   ./deploy/gcp/gcp.sh close         undo open
#   ./deploy/gcp/gcp.sh status | logs
#
# Settings: PROJECT (required), ZONE, VM, MACHINE; KEYPAIR for create. See deploy/gcp/README.md.
set -euo pipefail

PROJECT="${PROJECT:?set PROJECT to your GCP project id}"
ZONE="${ZONE:-asia-south1-a}"
VM="${VM:-vanna-fork}"
MACHINE="${MACHINE:-e2-medium}"
SA_NAME="${SA_NAME:-vanna-fork}"
SA="$SA_NAME@$PROJECT.iam.gserviceaccount.com"
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
FIREWALL_RULE="vanna-fork-rpc"
# Setting name in .env, then the secret it is stored as.
SECRETS=(CG_KEY:vanna-cg-key CG_PLAN:vanna-cg-plan RPC_URL:vanna-rpc-url PYTH_API_KEY:vanna-pyth-api-key KEEPER_WEBHOOK_URL:vanna-webhook-url)

g() { gcloud --project "$PROJECT" "$@"; }
on_vm() { g compute ssh "$VM" --zone "$ZONE" --command "$1"; }

# A setting from the environment, else from the repo's .env. Never printed.
setting() {
  local name="$1"
  if [ -n "${!name:-}" ]; then printf '%s' "${!name}"; return; fi
  [ -f "$REPO/.env" ] || return 0
  { grep -E "^$name=" "$REPO/.env" || true; } | tail -1 | cut -d= -f2- | sed -E 's/^"(.*)"$/\1/'
}

# Stores stdin as the latest version of secret $1, readable by the VM's service account.
put_secret() {
  if g secrets describe "$1" >/dev/null 2>&1; then
    g secrets versions add "$1" --data-file=- >/dev/null
  else
    g secrets create "$1" --replication-policy=automatic --data-file=- >/dev/null
  fi
  # A service account just made can take a few seconds to be usable here.
  local try
  for try in 1 2 3 4 5 6; do
    g secrets add-iam-policy-binding "$1" --member="serviceAccount:$SA" --role=roles/secretmanager.secretAccessor >/dev/null 2>&1 && break
    [ "$try" = 6 ] && { echo "could not let $SA read secret $1" >&2; exit 1; }
    sleep 10
  done
  echo "secret $1 stored"
}

create() {
  local keypair="${KEYPAIR:?set KEYPAIR to the key file the VM signs with}"
  g services enable compute.googleapis.com secretmanager.googleapis.com iam.googleapis.com
  if ! g iam service-accounts describe "$SA" >/dev/null 2>&1; then
    g iam service-accounts create "$SA_NAME" --display-name="Vanna fork and price keeper"
  fi
  put_secret vanna-keypair < "$keypair"
  local pair value
  for pair in "${SECRETS[@]}"; do
    value="$(setting "${pair%%:*}")"
    if [ -n "$value" ]; then printf '%s' "$value" | put_secret "${pair#*:}"; fi
  done
  if ! g compute instances describe "$VM" --zone "$ZONE" >/dev/null 2>&1; then
    g compute instances create "$VM" --zone "$ZONE" --machine-type "$MACHINE" \
      --image-family debian-12 --image-project debian-cloud --boot-disk-size 30GB \
      --service-account "$SA" --scopes cloud-platform --tags vanna-fork
  fi
  echo "next: ./deploy/gcp/gcp.sh push"
}

push() {
  local dir file
  dir="$(mktemp -d)"
  cd "$REPO"
  for file in target/deploy/vanna_credit_layer.so target/deploy/vanna_oracle.so target/deploy/vanna_validator.so \
    target/idl/vanna_credit_layer.json target/idl/vanna_oracle.json target/idl/vanna_validator.json; do
    [ -f "$file" ] || { echo "missing $file: run anchor build --ignore-keys first" >&2; exit 1; }
  done
  # Every file git would commit (so never .env or a key), plus the built programs and their IDLs.
  { git ls-files -co --exclude-standard | while IFS= read -r file; do [ -f "$file" ] && echo "$file"; done
    ls target/deploy/*.so target/idl/*.json; } | COPYFILE_DISABLE=1 tar --no-xattrs -czf "$dir/vanna.tgz" -T -
  g compute scp "$dir/vanna.tgz" "$VM:/tmp/vanna.tgz" --zone "$ZONE"
  on_vm 'set -e; sudo rm -rf /opt/vanna.new; sudo mkdir -p /opt/vanna.new; sudo tar -xzf /tmp/vanna.tgz -C /opt/vanna.new; rm -f /tmp/vanna.tgz; sudo bash /opt/vanna.new/deploy/gcp/vm/install.sh'
  rm -rf "$dir"
}

set_host() {
  on_vm "sudo sed -i 's/^FORK_HOST=.*/FORK_HOST=$1/' /etc/vanna/settings.env && sudo systemctl restart vanna-fork"
}

cmd_open() {
  local cidr="${1:?give the addresses allowed in, for example 203.0.113.7/32}"
  if g compute firewall-rules describe "$FIREWALL_RULE" >/dev/null 2>&1; then
    g compute firewall-rules update "$FIREWALL_RULE" --source-ranges "$cidr"
  else
    g compute firewall-rules create "$FIREWALL_RULE" --allow tcp:8899,tcp:8900 --source-ranges "$cidr" --target-tags vanna-fork
  fi
  set_host 0.0.0.0
  echo "RPC http://$(g compute instances describe "$VM" --zone "$ZONE" --format='get(networkInterfaces[0].accessConfigs[0].natIP)'):8899"
  echo "the fork restarted, so it is a fresh one: the deploy runs again, which takes a minute or two"
}

cmd_close() {
  g compute firewall-rules delete "$FIREWALL_RULE" --quiet 2>/dev/null || true
  set_host 127.0.0.1
}

case "${1:-}" in
  create) create ;;
  push) push ;;
  tunnel) g compute ssh "$VM" --zone "$ZONE" -- -N -L 8899:127.0.0.1:8899 -L 8900:127.0.0.1:8900 ;;
  open) shift; cmd_open "$@" ;;
  close) cmd_close ;;
  status) on_vm 'systemctl --no-pager status vanna-fork vanna-keeper | head -40' ;;
  logs) g compute ssh "$VM" --zone "$ZONE" -- sudo journalctl -u vanna-fork -u vanna-keeper -n 100 -f ;;
  *) sed -n '2,11p' "$0"; exit 1 ;;
esac
