# Disposable native host checks

Only run these checks on designated test machines. Use a clean account without a previous `.local-zeros`, the checkout at the revision under test, frozen dependencies built for that OS, Git, the bootstrap verifier and the official standalone Node 24 distribution with its license. The test harness builds the signed releases. The consumer bootstrap uses bundled Node. The checks use their own test issuer, Git checkout and unlock phrase. They opt in to storing that test unlock key for the service, including private file storage on older Ubuntu systems.

Each controller prints one JSON object and exits nonzero on a failed check or cleanup. Keep the controller outside any session being ended. A local process cannot survive its own OS reboot or desktop logout. The guest helper refuses to adopt an existing installation. Cleanup checks the run ID and installation identity before disabling the service, removing the stored key and deleting the test tree. If connectivity is lost, restore access to that same guest before cleaning up. The run-specific home directory is named `.batch-<id>`. The guest cleanup command is `node --import tsx scripts/internal-release/native-host.mjs cleanup <id>` in the original account.

On failure, `step` identifies the controller phase. For a child failure, `exitCode` is the child status (null if unavailable) and `lastStep` is the last recognized checkpoint. Windows may also include a fixed error category. Share only the JSON summary. Raw test output can include local paths and identifiers.

## Ubuntu

**This requests a real reboot.** Run the controller from a separate machine. Provide a preconfigured SSH alias for an administrator with noninteractive sudo and a pinned host key, a different unprivileged disposable account with no sessions, the guest checkout and Node executable, and the expected guest machine ID. The guest needs systemd, loginctl, a writable user manager and the [Linux terminal prerequisites](../../apps/desktop/src/engine/host/terminal-proof.md). The checkout and builder must be available to the test user after reboot.

```sh
node scripts/internal-release/native-ubuntu.mjs --reboot-disposable-ubuntu "$ADMIN_ALIAS" "$TEST_USER" "$GUEST_REPO" "$GUEST_NODE" "$EXPECTED_MACHINE_ID"
```

The controller verifies the Ubuntu VM and machine ID, enables lingering only if needed and waits for a different kernel boot ID. It checks the registered unit from the admin session before running a program as the test user. It then checks the same host and profile on a different boot, pairs a test controller, reads a unique checkout file in the real terminal, upgrades to version 2 and exercises automatic rollback from a signed version 3 with a deliberate start failure. It restores the original lingering setting.

## Mac

Use an ordinary disposable GUI account on AC power with the login Keychain unlocked and a working LaunchAgent domain.

```sh
node scripts/internal-release/native-mac.mjs --disposable-mac
```

The local run checks the LaunchAgent, the host PID’s caffeinate process and power assertion, upgrade and rollback. It reports sign-in as unverified. To add a real session change, run the controller outside the GUI session and pass an absolute lab driver path as the final argument. The driver receives a verb and a random run ID. For `prepare`, `verify` and `cleanup` it runs `node --import tsx scripts/internal-release/native-host.mjs <verb> <id>` in the guest checkout under the GUI user and returns that command’s JSON. For `cycle` it must complete logout and login of that same disposable account and return JSON with `ok`, `beforeSession` and `afterSession` from actual OS session identifiers. The host must come up again with its original identity and a fresh boot ID.

## Windows

Use 64-bit Windows PowerShell as an administrator in a persistent controller session on a disposable Windows machine with ConPTY, Git for Windows and a checkout and runtime accessible to ordinary users. The controller account creates and removes the test user. Bootstrap, DPAPI, the scheduled task and all host operations run in the new standard account. The checkout may be read-only. Ensure the account can read the dependencies themselves, including the targets of any links. The runner uses a private temporary Vite cache and disables tsx caching.

```powershell
& .\scripts\internal-release\native-windows.ps1 -DisposableWindows -SessionDriver $AbsoluteLabDriver
```

The required interactive lab driver is external. It receives `-Action SignIn` or `-Action SignOut` and an in-memory `-Credential` PSCredential for the temporary account. It must finish within a bounded interval, throw on failure, leave the controller session running, and never persist or log credentials. The script checks for the actual user desktop, its disappearance, a second logon trigger, a new host boot and a connection to the original Relay room using the existing pairing. The standard user then updates the running service to version 2 and checks automatic rollback of a signed version 3 that refuses service startup. Each restart must preserve the host, profile, controller and workspace, with a fresh boot and a successful Relay read. The existing five-minute post-login limit covers both updates and cleanup. The test process stays in the controller session under the standard user's identity so its loopback Relay survives logout. A synthetic account uses the repository’s test issuer. No hosted preview or real provider is contacted. No autologon or machine login policy changes are made.

## Local fixture checks

`node scripts/internal-release/check-native.mjs` checks argument refusal and the Mac driver contract. On an isolated Linux user with the terminal prerequisites add `--foreground` to exercise the signed direct host and terminal without enabling a service. Run `pnpm exec vitest run --config scripts/internal-release/native.config.mjs` on Linux to exercise the signed loopback Relay peer, resume and terminal. These fixture checks cannot establish boot or logon behavior.
