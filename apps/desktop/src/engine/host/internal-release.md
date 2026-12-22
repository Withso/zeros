# Internal host installation

These packages are for internal verification. Production admission stays disabled. Choose the build matching the target OS and architecture. The machine needs Git. Keep the login, host profile and workspaces outside the installation directory.

## Standalone installation

Use a trusted build machine with the complete official Node 24 distribution, including its license, and frozen repository dependencies. Supply the signing key on standard input as described below. Add `--standalone` after the new package directory when running `scripts/build-internal-release.mjs`. The build prints the SHA-256 of the platform installer. Deliver that digest independently through a trusted channel. Verify the installer against it before running any file from the package.

The target needs no separately installed Node, Bun, source checkout or build tools. On macOS or Linux use a new absolute path on local storage.

```sh
"$PACKAGE/install" "$INSTALL"
"$INSTALL/zeros" host doctor --json
"$INSTALL/zeros" host init --profile "$PROFILE"
```

On Windows use a new absolute path on a fixed NTFS volume and follow the machine's PowerShell execution policy.

```powershell
& "$Package\install.ps1" $Install
& "$Install\zeros.ps1" host doctor --json
& "$Install\zeros.ps1" host init --profile $Profile
```

The verified bootstrap includes its private Node executable, platform launcher, manager and Node license. Use the installed `zeros` or `zeros.ps1` in place of `node "$INSTALL/zeros.cjs"` for every command below, including updates and uninstall. Host updates keep the bootstrap and its executable path. Replacing Node itself requires a new trusted bootstrap and a stopped service.

Run `node scripts/check-internal-release.mjs --standalone` on each build platform. This checks the installed launcher with Node removed from the consumer's search path. On a disposable macOS or Linux account with a login service manager and secure storage, `node scripts/check-internal-service-update.mjs --standalone` also exercises updates to a registered service.

## Installed Mac desktop

From a clean checkout on Apple silicon run `ZEROS_CHANNEL=dev node scripts/electron-builder-run.mjs --dev-dir` for an offline package. Append `--env <slot>/<lease>` to build for an authorized Dev preview. The output is an ad hoc signed directory build under `.tmp/dev-desktop/mac-arm64/`. It has its own Dev identity and URL scheme. It cannot publish or update a release channel.

The app and its bundled CLI share an independent Dev profile. It has its own settings, login, workspaces and Chromium session, separate from hosted development checkouts. Start with the app, or run `"$ENGINE" engine start` in a terminal first using the executable below. Both orders use the same preview configuration. Closing windows and quitting the client preserve the engine. To check or stop it, use the same macOS account and instance as the app.

```sh
ENGINE=".tmp/dev-desktop/mac-arm64/Zeros Dev.app/Contents/Resources/zeros-engine"
"$ENGINE" engine status
"$ENGINE" engine stop
```

Wait for a confirmed stop before switching to a compatible earlier launcher. If the engine reports outstanding saves, reattach and finish them first. Never start another writer or remove a lock manually. Test on an isolated macOS account with an unlocked login Keychain using `node scripts/smoke-installed-engine.mjs --disposable-mac ".tmp/dev-desktop/mac-arm64/Zeros Dev.app"`. The check exercises the installed app and a populated profile. Authenticated workspace and cross-machine acceptance are separate runs.

## Distribution for machines with Node 24

### Build and verify

Run `node scripts/check-internal-release.mjs` for the disposable end-to-end test. It generates two unrelated test issuers in memory. It exercises the installed program, checks that a failed update leaves the old version usable, verifies the new version, and checks that uninstall refuses an unrelated file. On Windows the CLI lifecycle check covers provisioning and integrity. On macOS and Linux it also starts, stops and restarts the host.

Build a distribution on the target platform from a trusted checkout with frozen dependencies. Pipe an operator-managed Ed25519 private key in PEM format from the signing service directly to `node scripts/build-internal-release.mjs <positive-version> <new-package-directory>` on standard input. Keep the key out of shell arguments and logs. Retain the same issuer across updates and increase the build number. The builder prints the SHA-256 digest of the bootstrap manager.

Send the **bootstrap digest** via an independently authenticated channel. Verify the digest of `manager.cjs` on the target before first use. Never run a new package's manager to update an existing installation. Use the previously trusted installed launcher. A party that can replace that trusted launcher or control the OS user can change what runs.

### Operate

Use physical, absolute paths on local storage. Pick a new private installation path and a separate new host profile. On Windows use NTFS.

```sh
node "$PACKAGE/manager.cjs" install "$INSTALL" "$PACKAGE"
node "$INSTALL/zeros.cjs" build-version
node "$INSTALL/zeros.cjs" host doctor --json
node "$INSTALL/zeros.cjs" host init --profile "$PROFILE"
```

See the [host guide](cli.md) for operator commands and platform limitations. For an update, first stop any host or long-running connection that runs outside a host service. Then run the installed launcher.

```sh
node "$INSTALL/zeros.cjs" update "$NEXT_PACKAGE"
node "$INSTALL/zeros.cjs" build-version
```

The installer verifies the platform, architecture, issuer, inventory, file sizes and digests. It stages a complete directory before making its version visible. It refuses equal and older versions. Previous versions remain on disk until uninstall.

After an interruption, run `build-version` to check which release is active. A private `.stage-<UUID>` folder containing only regular package files can remain while the previous release runs or the update retries. No files in it are executed or reused. Inspect any leftover folder before uninstall, which refuses to remove unfinished work. A damaged current version or an unknown entry stops launch for inspection. Never delete the newest version to force a downgrade.

Zeros services that run from this installation (`zeros host service` today) are handled by `update` itself; it finds them by their label prefix and the launcher their definition runs:
1. It checks the running hosts’ profile databases and migration records before stopping any service. A missing or unreadable profile defers the update. For a running host, the launcher requests an idle stop through the private owner channel. Active turns, terminals, sign-ins and unfinished requests defer the update. A host that cannot confirm idle must be stopped manually when its work is done. The owner channel checks the boot ID and pauses new requests in the same step that accepts the stop. The supervisor exits on normal shutdown. A different boot must confirm idle independently. Each supervisor exits normally, so no service manager restarts it.
2. It publishes the new version, then starts those services again. Services that were stopped stay stopped.
3. A service counts as serving within 120 seconds: a host once it runs and `zeros host status` answers (Relay need not be reachable); a Cloud mirror once its current mirror last printed `Cloud mirror connected.` or `Cloud mirror resumed.`, or once the same mirror has run 30 seconds without exiting and last printed that it is syncing its first pull, interrupted and retrying, or waiting for its stopped workspace. Any exit in that window fails it, and so does a mirror that prints none of these. The update says which signal passed for each mirror.
4. If one does not serve, `update` requests a safe stop again. An unconfirmed stop pauses rollback for inspection. After confirmed stops it records the version in `rejected-build`. It then removes that version, the one this run published, under the run lock. The services start on the previous version and must serve there too; then the command exits 1.
5. The launcher checks the data directory, both database identities and migration records again before restart. Missing or changed storage keeps that host stopped for inspection. Migrations only go forward. A profile where the failed version left a pre-migration copy (`<name>.db.pre-migration-v<N>-<time>.bak` in its data folder) is not started on the previous version. That service, and any that does not serve on the previous version, stays stopped, and `update` exits 8. The message names the copy and the command that starts the service; restore the copy while the service is stopped, or update to a version that serves.

To restore a copy, keep the service stopped and work on both databases (`zeros.db` and `host.db`), since the two upgrade one after the other:
1. For each database that has a copy from the failed update, move the database together with its `-wal` and `-shm` files to a folder outside `data`. Never copy over a database while its old `-wal` file is present: SQLite replays that log into the restored file and silently brings the newer contents back.
2. Copy the `.bak` file to the database's original name and keep the `.bak` file. Restore both databases from the same update.
3. Start the service. Keep the moved files until you have checked the profile: they hold everything written after the update.

A failed migration leaves its database on the old schema, so a database without the newer schema needs no restore. Restore `host.db` only if the newer version never served. Once it has, its receipts exist only in the newer file, and a device retrying one of those operations could run it twice. Update forward instead.

`update` holds `update.lock` in the installation from its first stop to its last start, as does `update --roll-back`, so a second run is refused instead of interleaving with the first.

This automatic rollback is the only case where the newest version is deleted. If the removal fails, the services stay stopped, because the launcher would run the failed version, and `update` exits 8. Stop any host that still runs from the installation and run `node "$INSTALL/zeros.cjs" update --roll-back`, which removes only the recorded version. Then start each service again with the command the error names, such as `zeros host service start --profile <folder>`. A later `update` skips a rejected version unless you add `--retry`; a newer version clears the record. An update replaces the versioned program and keeps the original trusted launcher. Some older launchers refuse a running service. Others stop it without checking for active work. For an existing installation, confirm that work has finished and stop services manually before upgrading. To adopt these checks, use a verified new launcher in a separate fresh installation, then switch services while stopped. Preserve the existing profile and verify compatibility before starting.

Run `node "$INSTALL/zeros.cjs" uninstall` to remove verified program files and the launcher. The installation directory, login, profiles, grants, worktrees and repositories remain. Revoke device access, stop any startup entry and log out separately if retiring a machine.
