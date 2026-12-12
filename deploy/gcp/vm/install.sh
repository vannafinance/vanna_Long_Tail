#!/usr/bin/env bash
# On the VM, as root, from the copy that gcp.sh push unpacked at /opt/vanna.new: installs Node and surfpool once,
# puts the copy in place at /opt/vanna, installs the services and starts them. Safe to run again.
set -euo pipefail

NEW=/opt/vanna.new
APP=/opt/vanna
NODE_MAJOR=22
SURFPOOL_VERSION=1.10.0
SURFPOOL_SHA256=7176fc4aef3dc5bc04890fb1a1e97521f02a4057e237bfd450c348c632b10d8e

if ! command -v curl >/dev/null || ! command -v xz >/dev/null; then
  apt-get update -qq && apt-get install -y -qq curl ca-certificates xz-utils >/dev/null
fi

# Node: the latest 22.x from nodejs.org, checked against the checksum published with it.
if ! node --version 2>/dev/null | grep -q "^v$NODE_MAJOR\."; then
  base="https://nodejs.org/dist/latest-v$NODE_MAJOR.x"
  tmp="$(mktemp -d)"
  curl -fsSL -o "$tmp/SHASUMS256.txt" "$base/SHASUMS256.txt"
  file="$(grep -o "node-v[0-9.]*-linux-x64.tar.xz" "$tmp/SHASUMS256.txt" | head -1)"
  curl -fsSL -o "$tmp/$file" "$base/$file"
  (cd "$tmp" && grep " $file\$" SHASUMS256.txt | sha256sum -c --quiet -)
  rm -rf /usr/local/lib/nodejs && mkdir -p /usr/local/lib/nodejs
  tar -xJf "$tmp/$file" -C /usr/local/lib/nodejs --strip-components=1
  for bin in node npm npx; do ln -sf "/usr/local/lib/nodejs/bin/$bin" "/usr/local/bin/$bin"; done
  rm -rf "$tmp"
fi

# surfpool, the mainnet fork. The version the fork tests passed on.
if ! surfpool --version 2>/dev/null | grep -qx "surfpool $SURFPOOL_VERSION"; then
  tmp="$(mktemp -d)"
  curl -fsSL -o "$tmp/surfpool.tgz" "https://github.com/solana-foundation/surfpool/releases/download/v$SURFPOOL_VERSION/surfpool-linux-x64.tar.gz"
  echo "$SURFPOOL_SHA256  $tmp/surfpool.tgz" | sha256sum -c --quiet -
  tar -xzf "$tmp/surfpool.tgz" -C "$tmp"
  install -m 0755 "$tmp/surfpool" /usr/local/bin/surfpool
  rm -rf "$tmp"
fi

# The services run as this user; the fork writes its logs in its home.
id vanna >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/vanna --shell /usr/sbin/nologin vanna
install -d -m 0750 -o root -g vanna /etc/vanna
if [ ! -f /etc/vanna/settings.env ]; then
  printf '%s\n' '# NETWORK: the config the keeper runs on (scripts/config/<NETWORK>.json).' 'NETWORK=fork' \
    '# FORK_HOST: 127.0.0.1 keeps the fork RPC on this machine; gcp.sh open sets 0.0.0.0.' 'FORK_HOST=127.0.0.1' \
    > /etc/vanna/settings.env
fi

(cd "$NEW/scripts" && npm ci --no-audit --no-fund --loglevel=error)

systemctl stop vanna-keeper vanna-fork 2>/dev/null || true
rm -rf "$APP.old"
if [ -d "$APP" ]; then mv "$APP" "$APP.old"; fi
mv "$NEW" "$APP"
rm -rf "$APP.old"

install -m 0644 "$APP"/deploy/gcp/vm/vanna-*.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --quiet vanna-secrets vanna-fork vanna-keeper
systemctl restart vanna-secrets
systemctl start --no-block vanna-fork vanna-keeper
echo "started: the fork deploys Vanna in a few minutes, then the keeper posts prices (./deploy/gcp/gcp.sh logs)"
