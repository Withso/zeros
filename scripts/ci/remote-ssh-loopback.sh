#!/usr/bin/env bash
# The designated lane for the remote host SSH carrier's real OpenSSH tests
# (gate 2, step 2.3). GitHub's Ubuntu runners ship the OpenSSH client but not
# a usable sshd, so the server is provisioned here; the suite then runs with
# ZEROS_REQUIRE_LOOPBACK_SSHD=1, which fails it instead of skipping when any
# real OpenSSH scenario can't run. The fixture's sshd is disposable, listens
# on 127.0.0.1 only and runs as the runner user.
set -euo pipefail
if [ ! -x /usr/sbin/sshd ]; then
  bash scripts/ci/retry.sh sudo apt-get update -qq
  bash scripts/ci/retry.sh sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends openssh-server openssh-client
fi
/usr/bin/ssh -V
ZEROS_REQUIRE_LOOPBACK_SSHD=1 pnpm exec vitest run --config vitest.config.ts \
  apps/desktop/electron/remote-hosts/__tests__/ssh-carrier-loopback.test.ts
