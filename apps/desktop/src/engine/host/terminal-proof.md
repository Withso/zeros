# Remote terminal proof on Linux

This is an opt-in development test. The shipped app and the two-Mac SSH fixture do not start a shell backend.

Use a disposable, non-root Linux environment with unprivileged user namespaces, a trusted Bubblewrap executable (tested with 0.12), Bash, Python 3 and util-linux `script`. Use a synthetic checkout without secrets. The test makes its own private worktree. Run from the repository root.

```sh
ZEROS_TEST_BWRAP=/usr/bin/bwrap ZEROS_TEST_CLAUDE_SDK=1 pnpm test:git \
  apps/desktop/src/engine/host/__tests__/terminal.test.ts \
  apps/desktop/src/engine/host/__tests__/claude-command.test.ts \
  apps/desktop/electron/remote-hosts/__tests__/child-workspace.test.ts
```

Check for zero skips. Only the test harness reads these switches. With the executable unset, the controller exercises the denied path instead. The SDK test uses a synthetic loopback API, no login and no external model request.

## Access

- The device needs Read, Edit and Terminal on the repository. Terminal access allows changing or deleting workspace files. Each shell belongs to a controller, grant epoch, workspace and binding generation.
- Commands from an agent also require Run Agent and a separate opt-in at the host for that device and grant. The provider receives a bounded command tool. It cannot type into the user's interactive shell. The Cloud login path remains text-only.
- Terminal output is available only to the owning controller. The host retains a bounded window in memory. A reconnect can read that window while the process is alive. Shutdown, revocation or the session deadline ends access. Host restarts restore the workspace and pairing. They never replay commands or resurrect a shell.
- The sandbox exposes the writable checkout, hides its Git link, and uses a private network namespace, temporary home and read-only system binaries and libraries. Git mutations go through the checked workspace operations. No host shell fallback exists.

## Limits of this test

The host must control its private checkout and the sandbox executable. The proof does not establish protection against a hostile local account modifying mounts during startup, or resource isolation suitable for shared production machines. It does not provide package downloads, a container daemon, GPU access, host credentials or a macOS or Windows backend. A separate review is needed before enabling any of those capabilities.
