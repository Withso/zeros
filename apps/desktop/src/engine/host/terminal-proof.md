# Remote terminal checks on disposable hosts

This is an opt-in development test. The shipped app and the two-Mac SSH fixture do not start a shell backend.

Use synthetic checkouts without secrets. Run from the repository root. The tests create their own private worktrees. Each platform section requires its own native run.

## Linux

Use an unprivileged account with user namespaces, a trusted Bubblewrap executable, Bash, Python 3 and util-linux `script`. Run without ambient or inherited capabilities, as a normal login has: Bubblewrap refuses to start with them. Set `ZEROS_TEST_BWRAP` to a Bubblewrap with `--disable-userns` (0.8 or later; tested with 0.8 and 0.12) and `ZEROS_TEST_OLD_BWRAP` to one without it, such as Ubuntu 22.04's `/usr/bin/bwrap` 0.6.1. Without `--disable-userns` the host gives Bubblewrap a seccomp filter that refuses new user namespaces on x86-64 and arm64, and the tests check that a shell and an agent command still run while nested user namespaces are refused.

```sh
ZEROS_TEST_BWRAP=/usr/bin/bwrap ZEROS_TEST_CLAUDE_SDK=1 pnpm test:git \
  apps/desktop/src/engine/host/__tests__/terminal.test.ts \
  apps/desktop/src/engine/host/__tests__/linux-terminal-readiness.test.ts \
  apps/desktop/electron/remote-hosts/__tests__/child-workspace.test.ts
```

On stock Ubuntu 22.04, after `sudo apt install bubblewrap`:

```sh
ZEROS_TEST_OLD_BWRAP=/usr/bin/bwrap pnpm test:git \
  apps/desktop/src/engine/host/__tests__/terminal.test.ts \
  apps/desktop/src/engine/host/__tests__/linux-terminal-readiness.test.ts \
  apps/desktop/src/engine/host/__tests__/linux-userns-filter.test.ts \
  apps/desktop/src/engine/host/__tests__/bubblewrap-setting.test.ts
```

The stock Ubuntu command exercises all three 0.6.1 cases and skips four modern-only cases. Run the modern command separately on a supported host. Only the test harness reads these switches. With the executable unset, the controller exercises the denied path instead. With `ZEROS_TEST_CLAUDE_SDK=1` the child-workspace test also runs a Claude Code session on the host against a synthetic loopback API, with no login and no external model request.

## macOS

Use a non-root guest with the system `sandbox-exec` utility and a working native node-pty build.

```sh
ZEROS_TEST_MAC_SHELL=1 pnpm test:git \
  apps/desktop/src/engine/host/__tests__/mac-terminal.test.ts \
  apps/desktop/electron/remote-hosts/__tests__/child-workspace.test.ts
```

Expect four passes and one non-Mac case skipped. The checks cover the controlling terminal, foreground interruption, a command stopped by lost authority, blocked access outside the checkout and a reachable loopback listener that the sandbox cannot reach. Apple has deprecated sandbox-exec. Keep this backend confined to disposable tests.

## Windows

Use a disposable x64 guest with Node 24, ConPTY and .NET Framework 4.8, signed in as an ordinary account without administrator rights. Build the internal host package in this checkout, which compiles the reviewed helper with the Framework compiler, and test the `terminal.exe` it ships. Never substitute a downloaded executable. Run in PowerShell without changing TEMP or preparing a folder.

```powershell
$pkg = Join-Path $env:USERPROFILE ("zeros-host-" + [guid]::NewGuid().ToString("N"))
try {
  node scripts/build-internal-host.mjs $pkg
  if ($LASTEXITCODE) { throw "Build failed" }
  $env:ZEROS_TEST_WINDOWS_PTY = Join-Path $pkg "terminal.exe"
  pnpm test:git windows-terminal.test.ts native-worktree.test.ts --maxWorkers=1
  if ($LASTEXITCODE) { throw "Tests failed" }
} finally {
  Remove-Item Env:ZEROS_TEST_WINDOWS_PTY -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $pkg -Recurse -ErrorAction SilentlyContinue
}
```

Expect nine passes and one non-Windows case skipped. The profiles are made in `%USERPROFILE%` as `host init` makes one. The helper serves only a checkout inside the `workspaces` folder of a host profile that is owned by this account and admits only it. It refuses other folders without changing their access lists. For each terminal it creates a temporary AppContainer, grants it access to the checkout, protects the Git link and runs the shell in a job object. An AppContainer may not open the root of a disk, which `cmd` wants to before it lists or deletes anything. So the checkout is also a drive of its own for that one shell, and `dir`, `del` and `erase` at the start of a line use it. Closing a terminal must remove its grant and container while preserving inheritance flags, permission changes and any second terminal's access. Cleanup repeats the scan when entries move. Four consecutive changed scans report a cleanup error. Check that no helper, test folder or `Zeros.Workspace.*` container remains. Windows agent tools and a cross-machine terminal are separate checks.

## Claude Code session on Linux or macOS

Add `ZEROS_TEST_CLAUDE_SDK=1` to the child-workspace test alongside the platform switch. After the restart, a chat runs the pinned Claude Code as a host session, under the agent process supervisor and with a disposable home, against a synthetic loopback Messages endpoint. The endpoint asks for one edit of README.md. The controller sees the permission prompt through Relay, allows it, and reads the edit back once the turn ends. Without the switch the child runs a deterministic tool exercise instead.

## Access

- The device needs Read, Edit and Terminal on the repository. Terminal access allows changing or deleting workspace files. Each shell belongs to a controller, grant epoch, workspace and binding generation.
- Commands from an agent also require Run Agent and a separate opt-in at the host for that device and grant. The provider receives a bounded command tool. It cannot type into the user's interactive shell. The Cloud login path remains text-only.
- Terminal output is available only to the owning controller. The host retains a bounded window in memory. A reconnect can read that window while the process is alive. Shutdown, revocation or the session deadline ends access. Host restarts restore the workspace and pairing. They never replay commands or resurrect a shell.
- The Linux sandbox exposes the writable checkout, hides its Git link, and uses a private network namespace, temporary home and read-only system binaries and libraries. Git mutations go through the checked workspace operations. No host shell fallback exists.

## Limits of this test

The host must control its private checkout and the sandbox executable. The proof does not establish protection against a hostile local account modifying mounts during startup, containment of arbitrary detached jobs or resource isolation suitable for shared production machines. Package downloads, container daemons, GPU use and access to host credentials remain outside this test.
