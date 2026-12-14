#!/usr/bin/env bash
# The designated lane for the remote host SSH carrier's real OpenSSH tests
# (gate 2, step 2.3). GitHub's Ubuntu runners ship the OpenSSH client but not
# a usable sshd, so the server package is provisioned here; the suite then
# runs with ZEROS_REQUIRE_LOOPBACK_SSHD=1, which fails it instead of skipping
# when any real OpenSSH scenario can't run. The fixture's sshd is disposable,
# listens on 127.0.0.1 only and runs as the runner user.
#
# Installing openssh-server must not start the system's SSH server: Ubuntu
# enables socket activation (ssh.socket) and starts it from the package's
# maintainer scripts. Starts are denied with policy-rc.d (honoured by
# invoke-rc.d and deb-systemd-invoke) and, where systemd runs, both units are
# masked first. The listening TCP sockets, the running sshd processes and the
# active system SSH units are compared before the install, after it and after
# the suite: any difference fails the lane.
set -euo pipefail

# Listening TCP sockets as local-address:port in /proc/net hex, one per line.
listeners() {
  local tables=()
  for table in /proc/net/tcp /proc/net/tcp6; do
    if [ -r "$table" ]; then tables+=("$table"); fi
  done
  awk 'FNR > 1 && $4 == "0A" { print FILENAME, $2 }' "${tables[@]}" | sort -u
}
# The system SSH units that are active. Some runner images ship openssh-server
# with ssh.socket already listening; only a change is the lane's doing.
active_ssh_units() {
  if [ -d /run/systemd/system ] && command -v systemctl >/dev/null; then
    for unit in ssh.socket ssh.service; do
      if systemctl is-active --quiet "$unit"; then echo "$unit"; fi
    done
  fi
}
# Running sshd processes; exited ones waiting to be reaped (state Z) are not counted.
sshd_processes() {
  ps -C sshd -o pid=,stat= | awk '$2 !~ /^Z/ { print $1 }' | sort || true
}
same_or_fail() {
  local what="$1" expected="$2" actual="$3"
  if [ "$expected" != "$actual" ]; then
    echo "::error::remote-ssh-loopback: $what changed"
    diff <(printf '%s\n' "$expected") <(printf '%s\n' "$actual") || true
    exit 1
  fi
}

listeners_before="$(listeners)"
sshd_before="$(sshd_processes)"
units_before="$(active_ssh_units)"

policy=/usr/sbin/policy-rc.d
created_policy=0
masked=()
restore() {
  if [ "$created_policy" = 1 ]; then sudo rm -f "$policy"; fi
  if [ "${#masked[@]}" -gt 0 ]; then sudo systemctl unmask "${masked[@]}" >/dev/null 2>&1 || true; fi
}
trap restore EXIT

if [ ! -x /usr/sbin/sshd ]; then
  if [ ! -e "$policy" ]; then
    printf '#!/bin/sh\n# remote-ssh-loopback: no service starts while openssh-server installs.\nexit 101\n' | sudo tee "$policy" >/dev/null
    sudo chmod 0755 "$policy"
    created_policy=1
  fi
  if [ -d /run/systemd/system ] && command -v systemctl >/dev/null; then
    for unit in ssh.socket ssh.service; do
      if [ "$(systemctl is-enabled "$unit" 2>/dev/null || true)" != masked ]; then
        sudo systemctl mask "$unit" >/dev/null
        masked+=("$unit")
      fi
    done
  fi
  bash scripts/ci/retry.sh sudo apt-get update -qq
  bash scripts/ci/retry.sh sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends openssh-server openssh-client
fi
same_or_fail "the listening TCP sockets after installing openssh-server" "$listeners_before" "$(listeners)"
same_or_fail "the running sshd processes after installing openssh-server" "$sshd_before" "$(sshd_processes)"
same_or_fail "the active system SSH units after installing openssh-server" "$units_before" "$(active_ssh_units)"

/usr/bin/ssh -V
# The cleanup checks run even when the suite fails; the suite's status wins.
suite=0
ZEROS_REQUIRE_LOOPBACK_SSHD=1 pnpm exec vitest run --config vitest.config.ts \
  apps/desktop/electron/remote-hosts/__tests__/ssh-carrier-loopback.test.ts || suite=$?
# Its own run: the carrier suite's listener inventory assumes no other sshd starts beside it.
ZEROS_REQUIRE_LOOPBACK_SSHD=1 pnpm exec vitest run --config vitest.config.ts \
  apps/desktop/electron/remote-hosts/__tests__/driver-loopback.test.ts || { code=$?; [ "$suite" -ne 0 ] || suite=$code; }

cleanup=0
(same_or_fail "the listening TCP sockets after the suite" "$listeners_before" "$(listeners)") || cleanup=1
(same_or_fail "the running sshd processes after the suite" "$sshd_before" "$(sshd_processes)") || cleanup=1
(same_or_fail "the active system SSH units after the suite" "$units_before" "$(active_ssh_units)") || cleanup=1
if [ "$suite" -ne 0 ]; then
  echo "::error::remote-ssh-loopback: the real OpenSSH suite failed (exit $suite)"
  exit "$suite"
fi
if [ "$cleanup" -ne 0 ]; then exit 1; fi
echo "remote-ssh-loopback: no listener or sshd process added or left behind"
