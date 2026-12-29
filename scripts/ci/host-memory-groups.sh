#!/usr/bin/env bash
# Runs apps/desktop/src/engine/host/__tests__/linux-groups-real.ts with this computer's systemd, as an account that exists
# only for it. Fails where there is no user manager or no Bubblewrap.
#
# Usage: bash scripts/ci/host-memory-groups.sh [folder of an earlier build]
set -euo pipefail

user=zeros-groups
dir=$(mktemp -d)
cleanup() {
  status=$?
  if uid=$(id -u "$user" 2>/dev/null); then
    sudo loginctl disable-linger "$user" || status=1
    sudo systemctl stop "user@$uid.service" || status=1
    sudo userdel -r "$user" 2>/dev/null || status=1
  fi
  sudo rm -rf "$dir"
  exit "$status"
}
trap cleanup EXIT

if [ $# -gt 0 ]; then
  cp "$1"/* "$dir"
else
  # Only its import needs the database.
  pnpm exec esbuild apps/desktop/src/engine/host/__tests__/linux-groups-real.ts --bundle --platform=node --target=node22 \
    --define:__ZEROS_HOST_PACKAGE__=true --alias:better-sqlite3=node:os --log-level=error --outfile="$dir/run.cjs"
  cp apps/desktop/src/engine/agents/containment/host-process-supervisor.mjs "$dir"
fi
cp "$(node -p process.execPath)" "$dir/node"
chmod -R a+rX "$dir"

sudo useradd -m -s /bin/bash "$user"
uid=$(id -u "$user")
sudo loginctl enable-linger "$user"
# The computer's swap would only make the run slow.
sudo systemctl set-property --runtime "user-$uid.slice" MemorySwapMax=0
cd /
sudo -u "$user" env -i HOME="/home/$user" USER="$user" PATH=/usr/local/bin:/usr/bin:/bin XDG_RUNTIME_DIR="/run/user/$uid" \
  timeout 170 "$dir/node" "$dir/run.cjs"
