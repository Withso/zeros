# Disposable native host checks

Only run these checks on designated test machines. Use a clean account without a previous `.local-zeros-dev`, the checkout at the revision under test, frozen dependencies built for that OS, Git, the bootstrap verifier and the official standalone Node 24 distribution with its license. The test harness builds the signed releases. The consumer bootstrap uses bundled Node. The checks use their own test issuer, Git checkout and unlock phrase. They opt in to storing that test unlock key for the service, including private file storage on older Ubuntu systems.

Each controller prints one JSON object and exits nonzero on a failed check or cleanup. Keep the controller outside any session being ended. A local process cannot survive its own OS reboot or desktop logout. The guest helper refuses to adopt an existing installation. Cleanup checks the run ID and installation identity before disabling the service, removing the stored key and deleting the test tree. If connectivity is lost, restore access to that same guest before cleaning up. The run-specific home directory is named `.batch-<id>`. The guest cleanup command is `node --import tsx scripts/internal-release/native-host.mjs cleanup <id>` in the original account.

On failure, `step` identifies the controller phase. For a child failure, `exitCode` is the child status (null if unavailable) and `lastStep` is the last recognized checkpoint. Windows may also include a fixed error category. Share only the JSON summary. Raw test output can include local paths and identifiers.

## Two people sharing an installed host on macOS, Windows or Linux

Run this from the checkout root in an ordinary disposable account on the machine under test. Use the prerequisites above, including dependencies for the desktop, control plane and Relay. Windows needs a short local NTFS user profile, Git for Windows and Windows PowerShell. Allow the pinned OpenCode download. An offline operator can set `ZEROS_TEST_OPENCODE_ARCHIVE` to the absolute path of the pinned archive for that platform.

```sh
node scripts/internal-release/native-shared.mjs
```

The command builds and installs one signed standalone release in a temporary home. It pairs three controllers over a local Relay, serves signed directory updates on loopback and runs real OpenCode against a scripted model. The controllers use test accounts and test key storage. The host restarts with a paused message while the directory is unreachable. The last check removes a member during an open permission request with another message from that member waiting. Their turn ends, their message drops and the next eligible sender runs once. No OS service, logout or reboot is required.

Share only the single JSON line. A successful run has `ok`, `cleaned` and every value under `checks` set to true. A false check failed or was never reached. `checks.terminal` verifies that an untrusted member gets no terminal, on any system. The runner stops the test after 13 minutes to leave time for cleanup.

## Installed host operations on macOS, Windows or Linux

Use the same prerequisites and disposable account as the shared-host check above. Set `ZEROS_TEST_OPENCODE_ARCHIVE` to the absolute path of the matching pinned archive for an offline run. Otherwise the test invokes the existing pinned OpenCode installer. Run from the checkout root.

```sh
node scripts/internal-release/native-c.mjs
```

To rerun just this test on Windows, open PowerShell in the same checkout under the same test account and repeat the command above. It selects only `native-c.test.mjs`. Keep the same Node, Git and pinned archive. The wrapper creates a fresh short `.zb-<id>` folder under the local user profile and sets the test home, temporary and application data folders together. Let it set `ZEROS_SHARED_RUN` and clean up. Running Vitest directly with a hand-made folder changes the bootstrap environment.

This builds a signed standalone release and runs it through the application service over a loopback Relay. The fixture owns the checkout, Git server, peers and signed personal directory. It runs the installed host grants command and answers both owner questions for each device while the host is running. The full terminal starts a background job and reads a marker in the disposable home. Another device cannot read that terminal. The terminal check passes only when the shell and its job disappear after close. On macOS and Linux this exercises the shell’s hangup handling. On Windows it exercises ConPTY and the kill-on-close job object with a child started by `start /b`. It runs real OpenCode with a local scripted model and approves only the expected fixture commands. The test kills its own host during a script, checks the captured process tree, restarts the host and checks the original run ID.

Share only the single JSON line. A successful run has `ok: true`, `cleaned: true` and every entry in `checks` true. A false entry failed or was not reached. On failure, use `failure.step` and, when present, `operation`, `reason`, and the fixture `file` and `line`. Enrollment, reconnect and access run between `publication` and `files`. Windows runs SSH after `restart`. The first failed check appears under `failure`. The `failures` array keeps the independent results when a later check also fails. For an agent command, `answered` is the host's acknowledgment, `alreadyAnswered` means this controller previously received an acknowledgment for that request, and `effect` records how far the disposable command got. The separate `ssh` field is true only after an unknown key was refused and a clone succeeded against a temporary loopback OpenSSH server. It says `"not available"` when the system server binary is missing. The runner never enables an OS service or changes account SSH settings. An SSH failure sets `ssh: false` and `ok: false` and leaves the later checks running. Read `sshFailure` separately from `failure`. A failed host command includes its exit code and a fixed reason when available. An SSH failure also reports whether the host is alive, its exit code, whether it answered an owner request, whether the Relay connector ended and whether a fresh connection could read. The controller stops the run after 13 minutes to leave time for cleanup.

## Ubuntu

**This requests a real reboot.** Run the controller from a separate machine. Provide a preconfigured SSH alias for an administrator with noninteractive sudo and a pinned host key, a different unprivileged disposable account with no sessions, the guest checkout and Node executable, and the expected guest machine ID. The guest needs systemd, loginctl, a writable user manager and the [Linux terminal prerequisites](../../apps/desktop/src/engine/host/terminal-proof.md). The checkout and builder must be available to the test user after reboot.

```sh
node scripts/internal-release/native-ubuntu.mjs --reboot-disposable-ubuntu "$ADMIN_ALIAS" "$TEST_USER" "$GUEST_REPO" "$GUEST_NODE" "$EXPECTED_MACHINE_ID"
```

The controller verifies the Ubuntu VM and machine ID, enables lingering only if needed and waits for a different kernel boot ID. It checks the registered unit from the admin session before running a program as the test user. It then checks the same host and profile on a different boot, pairs a test controller, reads a unique checkout file in the real terminal, upgrades to version 2 and exercises automatic rollback from a signed version 3, which migrates both databases, empties their tables and then fails to start. Every table must be as before. Version 4 opens them, waits and then dies in its whole start, and its updater is killed on the way back; the next `update` finishes it. Last, the paired controller presses Update for version 5 from a loopback feed. The updater service alone must install it, and the host must come back as version 5 and say how it ended. All of this adds about four minutes. It restores the original lingering setting.

## Mac

Use an ordinary disposable GUI account on AC power with the login Keychain unlocked and a working LaunchAgent domain.

```sh
node scripts/internal-release/native-mac.mjs --disposable-mac
```

The local run checks the LaunchAgent, the host PID’s caffeinate process and power assertion, upgrade, rollback and a pressed update. It reports sign-in as unverified. To add a real session change, run the controller outside the GUI session and pass an absolute lab driver path as the final argument. The driver receives a verb and a random run ID. For `prepare`, `verify` and `cleanup` it runs `node --import tsx scripts/internal-release/native-host.mjs <verb> <id>` in the guest checkout under the GUI user and returns that command’s JSON. For `cycle` it must complete logout and login of that same disposable account and return JSON with `ok`, `beforeSession` and `afterSession` from actual OS session identifiers. The host must come up again with its original identity and a fresh boot ID.

## Windows

Use 64-bit Windows PowerShell as an administrator in a persistent controller session on a disposable Windows machine with ConPTY, Git for Windows and a checkout and runtime accessible to ordinary users. The controller account creates and removes the test user. Bootstrap, DPAPI, the scheduled task and all host operations run in the new standard account. The checkout may be read-only. Ensure the account can read the dependencies themselves, including the targets of any links. The runner uses a private temporary Vite cache and disables tsx caching.

```powershell
& .\scripts\internal-release\native-windows.ps1 -DisposableWindows -SessionDriver $AbsoluteLabDriver
```

The required interactive lab driver is external. It receives `-Action SignIn` or `-Action SignOut` and an in-memory `-Credential` PSCredential for the temporary account. It must finish within a bounded interval, throw on failure, leave the controller session running, and never persist or log credentials. The script checks for the actual user desktop, its disappearance, a second logon trigger, a new host boot and a connection to the original Relay room using the existing pairing. The standard user then updates the running service to version 2 and checks automatic rollback of a signed version 3 that refuses service startup. Last, the controller presses Update over Relay, and the updater task installs version 5. From the second login on, a task in the user's own desktop session watches for console windows of the installation. None may still be open at the end. It first has to find a window it opened itself. `windows` in the report names how many it saw and the seconds of the longest. Each restart must preserve the host, profile, controller and workspace, with a fresh boot and a successful Relay read. A 30-minute limit after the second login covers all updates and cleanup. If the third updater can't be killed on its way back, `detail` says where it stopped and what it said. The test process stays in the controller session under the standard user's identity so its loopback Relay survives logout. A synthetic account uses the repository’s test issuer. No hosted preview or real provider is contacted. No autologon or machine login policy changes are made.

## The installed app and two hosts through the staging Relay

One signed-in installed app on a disposable Mac works on a Linux and a Windows host at the same time. The staging Relay answers for six minutes, so everything slow happens before it opens, and only two files per host cross machines while it is open. The device tells each host to restart and to revoke it through files in its own workspace.

Every handover is a file in one folder per machine, readable and writable by its account alone (`0600`). Copy each one whole to the same name on the other machine and remove the original.

| File | From | To | When |
|---|---|---|---|
| `sign-in-<name>.json` | host | whoever signs in: open `url`, enter `code` | before |
| `account.json`, `role.json` | operator | Mac | before |
| `invitation-<name>.json` | host | Mac | while Relay answers |
| `code-<name>.json` | Mac | host | while Relay answers |

**Each host** needs this checkout with its dependencies installed, Git, the official Node 24 distribution and, on Linux, the [terminal prerequisites](../../apps/desktop/src/engine/host/terminal-proof.md). Use an ordinary account whose Zeros login may reserve Relay rooms on that preview. `<name>` is `linux` or `windows`.

```sh
node --import tsx apps/desktop/electron/remote-hosts/__tests__/relay-journey-host.ts --name <name> --relay <staging origin> --preview <slot>/<lease> --handover <folder>
```

It builds, installs and initializes a host in a home of its own, installs OpenCode with a loopback model, writes the sign-in file and waits up to 40 minutes (`--wait-minutes`) for Relay. Its window starts with Relay's first answer and lasts 315 seconds (`--window-seconds`), because the Worker's own six minutes start before its deployment finishes. Progress goes to stderr, and one JSON summary with what is on disk goes to stdout.

**The Mac** needs an app built with `ZEROS_CHANNEL=dev ZEROS_INTERNAL_RELAY_ORIGIN=<staging origin>` for that preview.

```sh
ZEROS_TEST_INSTALLED_APP='<Zeros Dev.app>' ZEROS_TEST_RELAY_HOSTS=linux,windows ZEROS_TEST_HANDOVER=<folder> pnpm test:git apps/desktop/electron/remote-hosts/__tests__/installed-desktop.test.ts --disable-console-intercept
```

Open Relay once the Mac says `ready for linux and windows` and both hosts say `wait for Relay`. Compare each `[relay-journey]` line's `files` with the same host's `disk.workspaces[0].files`: only `in-terminal.txt` is the host's alone.

Each side ends by itself when Relay never answers, a host never pairs or the window closes, removes what it made and names the step it reached. A host stops 25 seconds before its window ends to free its Relay room. If it says `left to expire`, the room ends with the Worker's window.

`ZEROS_TEST_RELAY_JOURNEY=1 pnpm test:git apps/desktop/electron/remote-hosts/__tests__/relay-journey.test.ts` rehearses all of it on Linux with two real hosts, the local Relay and the app's main service in place of its window. `ZEROS_JOURNEY_DELAY=45` adds that many seconds to every handover. `ZEROS_TEST_BWRAP=<file>` uses a private Bubblewrap.

## Local fixture checks

`node scripts/internal-release/check-native.mjs` checks argument refusal and the Mac driver contract. On an isolated Linux user with the terminal prerequisites add `--foreground` to exercise the signed direct host and terminal without enabling a service. Run `pnpm exec vitest run --config scripts/internal-release/native.config.mjs` on Linux to exercise the signed loopback Relay peer, resume and terminal. These fixture checks cannot establish boot or logon behavior.
