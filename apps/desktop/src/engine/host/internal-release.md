# Internal host installation

This is an offline distribution check for operators. The target machine needs Node 24, Git and a matching OS and architecture. It needs no source checkout, build tools or provider secrets to install the base package. Production admission stays disabled. Keep login, profile and workspace folders outside the installation directory.

## Build and verify

Run `node scripts/check-internal-release.mjs` for the disposable end-to-end test. It generates two unrelated test issuers in memory. It exercises the installed program, checks that a failed update leaves the old version usable, verifies the new version, and checks that uninstall refuses an unrelated file. On Windows the CLI lifecycle check covers provisioning and integrity. On macOS and Linux it also starts, stops and restarts the host.

Build a distribution on the target platform from a trusted checkout with frozen dependencies. Pipe an operator-managed Ed25519 private key in PEM format from the signing service directly to `node scripts/build-internal-release.mjs <positive-version> <new-package-directory>` on standard input. Keep the key out of shell arguments and logs. Retain the same issuer across updates and increase the build number. The builder prints the SHA-256 digest of the bootstrap manager.

Send the **bootstrap digest** via an independently authenticated channel. Verify the digest of `manager.cjs` on the target before first use. Never run a new package's manager to update an existing installation. Use the previously trusted installed launcher. A party that can replace that trusted launcher or control the OS user can change what runs.

## Operate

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

The installer verifies the platform, architecture, issuer, inventory, file sizes and digests. It stages a complete directory before making its version visible. It refuses equal and older versions. Previous versions remain on disk until uninstall. An incomplete staging directory, a damaged current version or an unknown file requires operator inspection. Never repair by deleting the newest version to force a downgrade.

Zeros services that run from this installation (`zeros host service` today) are handled by `update` itself; it finds them by their label prefix and the launcher their definition runs:
1. It checks the running hosts’ profile databases and migration records before stopping any service. A missing or unreadable profile defers the update. For a running host, the launcher requests an idle stop through the private owner channel. Active turns, terminals, sign-ins and unfinished requests defer the update. A host that cannot confirm idle must be stopped manually when its work is done. The owner channel checks the boot ID and pauses new requests in the same step that accepts the stop. The supervisor exits on normal shutdown. A different boot must confirm idle independently. Each supervisor exits normally, so no service manager restarts it.
2. It publishes the new version, then starts those services again. Services that were stopped stay stopped.
3. A service counts as serving within 120 seconds: a host once it runs and `zeros host status` answers (Relay need not be reachable); a Cloud mirror once its current mirror last printed `Cloud mirror connected.` or `Cloud mirror resumed.`, or once the same mirror has run 30 seconds without exiting and last printed that it is syncing its first pull, interrupted and retrying, or waiting for its stopped workspace. Any exit in that window fails it, and so does a mirror that prints none of these. The update says which signal passed for each mirror.
4. If one does not serve, `update` requests a safe stop again. An unconfirmed stop pauses rollback for inspection. After confirmed stops it records the version in `rejected-build`. It then removes that version, the one this run published, under the run lock. The services start on the previous version and must serve there too; then the command exits 1.
5. The launcher checks the data directory, both database identities and migration records again before restart. Missing or changed storage keeps that host stopped for inspection. Migrations only go forward. A profile where the failed version left a pre-migration copy (`<name>.db.pre-migration-v<N>-<time>.bak` in its data folder) is not started on the previous version. That service, and any that does not serve on the previous version, stays stopped, and `update` exits 8. The message names the copy and the command that starts the service; restore the copy while the service is stopped, or update to a version that serves.

`update` holds `update.lock` in the installation from its first stop to its last start, as does `update --roll-back`, so a second run is refused instead of interleaving with the first.

This automatic rollback is the only case where the newest version is deleted. If the removal fails, the services stay stopped, because the launcher would run the failed version, and `update` exits 8. Stop any host that still runs from the installation and run `node "$INSTALL/zeros.cjs" update --roll-back`, which removes only the recorded version. Then start each service again with the command the error names, such as `zeros host service start --profile <folder>`. A later `update` skips a rejected version unless you add `--retry`; a newer version clears the record. An update replaces the versioned program and keeps the original trusted launcher. Some older launchers refuse a running service. Others stop it without checking for active work. For an existing installation, confirm that work has finished and stop services manually before upgrading. To adopt these checks, use a verified new launcher in a separate fresh installation, then switch services while stopped. Preserve the existing profile and verify compatibility before starting.

Run `node "$INSTALL/zeros.cjs" uninstall` to remove verified program files and the launcher. The installation directory, login, profiles, grants, worktrees and repositories remain. Revoke device access, stop any startup entry and log out separately if retiring a machine.
