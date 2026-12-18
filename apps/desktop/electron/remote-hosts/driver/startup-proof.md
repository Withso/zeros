# Per-user restart verification

Use the source checkout on a disposable guest with Node 24, Git, pnpm 10.28 and the platform build of better-sqlite3. Run from the repository root with a frozen install. Keep provider credentials and agent environment variables out of the test.

The test uses the real offline workspace host with a synthetic checkout, a private inherited channel and no Relay connector. Each invocation waits for engine readiness, disconnects the channel and checks that the host exits successfully. No operating system task is installed by the script. The test is outside all packaged entries.

1. Pick a short, absolute, physical path for a **new** folder under a private test directory. Use a local NTFS volume on Windows. On macOS use the real path to the temporary folder.
2. Run `node --import tsx apps/desktop/electron/remote-hosts/__tests__/startup-proof.ts init <new-folder>`. Retain the returned descriptor digest privately for this test. It identifies the original sealed record. Do not copy the startup file, change the digest or run init on an existing host.
3. Use `resume <folder> <digest>` in place of `init <new-folder>`. A successful process writes one new `resumed-<uuid>` file after the host has shut down. Verify two launches produce two distinct markers. A changed descriptor or missing device key must fail without provisioning a replacement.
4. Unload and remove only the temporary entry you created. Always run `cleanup <folder> <digest>` with the same checkout and account before removing the disposable files. It validates the digest again and deletes the proof's Keychain item on macOS. A cleanup error requires inspection before deleting the folder.

## Platform checks

- On macOS use a temporary per-user LaunchAgent with a fresh label, RunAtLoad, no KeepAlive, an absolute Node executable, direct arguments and the checkout as the working directory. Bootstrap, wait for success, boot out, repeat and remove the test plist. Confirm the temporary Keychain item is gone after cleanup.
- On Windows use one temporary task at logon for just the interactive user. Select limited privileges, no saved password, direct arguments and the checkout as the working directory. Start twice, waiting for completion each time. Verify removal of the task. Startup keys use current-user DPAPI.
- On headless Linux the proof uses a separate unlock phrase entered at a terminal, with at least 12 characters. No password belongs in the command line, environment or filesystem. With stdin closed, resume must report `unlock-required` and create no marker. Verify an incorrect phrase fails, then resume with the original phrase. Do not register an unattended task for this method.

A manual task start checks the service manager, OS credential store, host initialization and graceful shutdown. Report actual login, reboot, reconnect through a deployed Relay and live agent use separately.
