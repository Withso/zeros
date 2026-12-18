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

See the [host guide](cli.md) for operator commands and platform limitations. For an update, first stop the host and any long-running connections. Then run the installed launcher.

```sh
node "$INSTALL/zeros.cjs" update "$NEXT_PACKAGE"
node "$INSTALL/zeros.cjs" build-version
```

The installer verifies the platform, architecture, issuer, inventory, file sizes and digests. It stages a complete directory before making its version visible. It refuses equal and older versions. Previous versions remain on disk until uninstall. An incomplete staging directory, a damaged current version or an unknown file requires operator inspection. Never repair by deleting the newest version to force a downgrade.

Run `node "$INSTALL/zeros.cjs" uninstall` to remove verified program files and the launcher. The installation directory, login, profiles, grants, worktrees and repositories remain. Revoke device access, stop any startup entry and log out separately if retiring a machine.
