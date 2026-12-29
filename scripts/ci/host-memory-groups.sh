#!/usr/bin/env bash
# Runs apps/desktop/src/engine/host/__tests__/linux-groups-real.ts with this computer's systemd, as an account that exists
# only for this run. Fails where there is no user manager or no Bubblewrap.
#
# Usage: bash scripts/ci/host-memory-groups.sh [folder of an earlier build]
set -euo pipefail

user=zeros-groups-$$-$RANDOM
uid=
left=
dir=$(mktemp -d)
swap=$(swapon --show=NAME --noheadings)
cleanup() {
  status=$?
  [ -z "$left" ] || kill "$left" 2>/dev/null || true
  if [ -n "$uid" ]; then
    sudo loginctl disable-linger "$user" || status=1
    sudo systemctl stop "user@$uid.service" || status=1
    # Another account can get the number.
    sudo systemctl revert "user-$uid.slice" || status=1
    sudo userdel -r "$user" 2>/dev/null || status=1
  fi
  for one in $swap; do sudo swapon "$one" || status=1; done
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

# As long as swap is free, the host waits.
[ -z "$swap" ] || sudo swapoff -a
sudo useradd -m -s /bin/bash "$user"
uid=$(id -u "$user")
as() { sudo -u "$user" env -i HOME="/home/$user" USER="$user" PATH=/usr/local/bin:/usr/bin:/bin XDG_RUNTIME_DIR="/run/user/$uid" "$@"; }
sudo loginctl enable-linger "$user"
sudo systemctl start "user@$uid.service"
# An administrator's limit, which the host follows. So the computer itself never runs out.
sudo systemctl set-property --runtime "user-$uid.slice" MemoryMax=2G MemorySwapMax=0
cd /
# Services get what /etc/environment says, and on a GitHub runner that is the folder of the runner's own account.
as systemctl --user show-environment | grep XDG_RUNTIME_DIR || true
as systemctl --user set-environment "XDG_RUNTIME_DIR=/run/user/$uid"
# Leaves a program of root's in the group that the run asks for, as `sudo` does.
(until group=$(sudo cat "/home/$user/profile/leave" 2>/dev/null) && [ -n "$group" ]; do sleep 1; done
  sudo sh -c 'echo $$ >"$0/cgroup.procs"; exec sleep 45' "$group") &
left=$!
as timeout 170 "$dir/node" "$dir/run.cjs"
