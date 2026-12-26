# Internal host installation

## Packages for Alpha

People install `zeros` for Alpha on another computer with `curl -fsSL https://raw.githubusercontent.com/Withso/zeros/main/install.sh | sh`, on a Mac with an Apple chip or on Linux (x64, arm64) with glibc 2.34 or newer, such as Ubuntu 22.04, Debian 12 or Amazon Linux 2023. `install.sh` loads the native files once before it installs anything. It needs no administrator, changes no file of theirs and starts nothing. The program lies in `~/.local-zeros-alpha/install`, its sign-in in `~/.zeros-cli-alpha`. The same command again brings the newest version at once. `zeros uninstall` ends its service, removes the program and keeps the rest.

On Windows the command is `irm https://raw.githubusercontent.com/Withso/zeros/main/install.ps1 | iex` in PowerShell, for Windows 10 (version 1809), Windows 11 and Windows Server 2019 or newer. The package is for x64; Windows 11 on ARM runs it as it is. `install.ps1` stops before it loads anything where Smart App Control is on, since Windows then blocks the parts that Microsoft doesn't know. It checks the signature with Windows' own OpenSSH from 8.2 on, or with the one that Git for Windows brings. The start file is a command file, `zeros.cmd`: Windows 11 runs no PowerShell script by default. `zeros setup` makes `zeros` work by its name through a file in `%LOCALAPPDATA%\Microsoft\WindowsApps`, which every account has in its PATH.

**Production’s packages** are Alpha’s with other words, another address and a key of their own. People load them with `curl -fsSL https://zeros.build/install.sh | sh` or `irm https://zeros.build/install.ps1 | iex`; both files lie in `apps/web/public` and go out with the website. Never change them by hand, except for the key: change Alpha’s and run `node scripts/packages/installers.mjs`, and a test says so if they differ. The program goes into `~/.local-zeros`, its packages lie in the release `zeros`, and `https://zeros.build/packages/` leads there. Start “Production packages” by hand on the release branch whose app is out. The version people read is the branch's. It waits for an approval, does nothing while `scripts/packages/production.json` says `"enabled": false`, and has Apple check the Mac’s programs as well.

`.github/workflows/packages.yml` builds Alpha’s after each Alpha app, from the same commit, while `scripts/packages/alpha.json` says `"enabled": true`. The Relay’s address they have built in is `origin` in `apps/relay/deploy/alpha.json`; the workflow “Alpha Relay” prints it, and stops if the file names another. An empty one ends the build.

1. Four machines build with `scripts/packages/build.mjs`. They don't have the key. The build fails if a package of an agent's maker, or one without its licence text, is inside. On Linux it also fails if a native file needs a newer glibc than that (`scripts/packages/native.mjs`), and for arm64 it compiles SQLite itself, because the file its package brings needs glibc 2.38.
2. On a Mac, `scripts/packages/sign-mac.mjs` puts our own signature on the four programs in the Mac's package, with the app's certificate (`CSC_LINK`) and the rights in `mac-entitlements.plist`. It loads nothing, takes only the Node that its makers signed, and starts the signed one once. A Mac names whoever signed that Node when it says what runs in the background, and asks again for access to folders when the signer changes, so it stays the same one.
3. One job signs with `scripts/packages/sign.mjs`. It installs nothing, can't publish, and takes only builds of the same run and commit. The key (`ZEROS_PACKAGES_SIGNING_KEY`) has to belong to the public half in `install.sh` and `install.ps1`; otherwise nothing is signed and what is out stays valid. Start “Packages” by hand to print that public half.
4. `scripts/packages/try.sh` and, on Windows, `try.ps1` install the signed packages on all four systems. `node scripts/packages/try-own.mjs <new folder>` builds a checkout's own package with a key that is gone afterwards, for the same try in a pull request.
5. `scripts/packages/publish.mjs` uploads them to the release `zeros-alpha`, or `zeros` for Production. Each file is named by its SHA-256, and one signed list for each system names the newest version, so nobody gets a mix. Three versions stay. An older one is never published over a newer one.

Each installed host updates itself from there at night. `update-policy.json` can only switch that off (`{"enabled":false}`) or put it off until a date (`deferUntil`). The program follows each download wherever it is sent on to, up to five times and with HTTPS only: what comes is checked against the key.

**What an installed host loads besides:** the agents that somebody installs, from their makers, and Claude's library from npm, by Anthropic (`claudeLibraries` in `agent-releases.ts`). It comes with “Install” for Claude, or at the first chat where Claude is there already. Our package doesn't hold it, because we may not pass it on. Its version and `CLAUDE` move together.

A lost or stolen key can't be exchanged quietly: everybody has to install again with an `install.sh` or `install.ps1` that has a new public half.

These packages are for internal verification. Production admission stays disabled. Choose the build matching the target OS and architecture. The machine needs Git. Keep the login, host profile and workspaces outside the installation directory.

## Standalone installation

Use a trusted build machine with the complete official Node 24 distribution, including its license, and frozen repository dependencies. Supply the signing key on standard input as described below. Add `--standalone` after the new package directory when running `scripts/build-internal-release.mjs`. The build prints the SHA-256 of the platform installer. Deliver that digest independently through a trusted channel. Verify the installer against it before running any file from the package.

### One-command setup from a trusted script

Obtain the bootstrap script and the issuer’s one-line Ed25519 public key file independently through trusted channels. The standalone builder writes `issuer.pub` for the distributor. Never take the trust key from the download being verified. The target needs Git and OpenSSH 8.2 or later with `ssh-keygen -Y verify`. Git for Windows includes a current verifier. The Unix HTTP path also uses curl.

Supply an absolute package directory or an IPv4 loopback HTTP origin. For example, on macOS or Ubuntu run

```sh
sh ./bootstrap.sh http://127.0.0.1:41000 ./issuer.pub
```

In Windows PowerShell, under the machine's existing script execution policy, run

```powershell
& .\bootstrap.ps1 http://127.0.0.1:41000 .\issuer.pub
```

The scripts check the OpenSSH signature over `index`, match the OS and architecture, then check each file size and SHA-256 digest in a private folder before running bundled Node. They reserve `.local-zeros-dev` in the account home and place the verified installation in its `install` directory. Follow the printed command to initialize the separate `profile` directory and choose an unlock phrase. No service is enabled, shell files are untouched and no device is granted access. A repeat run verifies and reuses the same issuer's installation and leaves the profile intact. Use the update command to switch versions.

A distribution server would have to provide one consistent platform and architecture build per location, with `index`, `index.sig` and every asset named by the signed index at the same root. Only local files and loopback are supported here. A public channel would require an approved endpoint, authenticated transport and independent delivery of the bootstrap and trusted issuer key.

Run `node scripts/internal-release/check-bootstrap.mjs` from a trusted checkout to exercise the consumer with Node absent from its search path. The test uses a disposable home, local feed and test issuer.

### Manual standalone setup

The target needs no separately installed Node, Bun, source checkout or build tools. On macOS or Linux use a new absolute path on local storage.

```sh
"$PACKAGE/install" "$INSTALL"
"$INSTALL/zeros" host doctor --json
"$INSTALL/zeros" host init --profile "$PROFILE"
```

On Windows use a new absolute path on a fixed NTFS volume. Both start files are command files, so PowerShell's execution policy doesn't matter.

```powershell
& "$Package\install.cmd" $Install
& "$Install\zeros" host doctor --json
& "$Install\zeros" host init --profile $Profile
```

The verified bootstrap includes its private Node executable, platform launcher, manager and Node license, and on Windows the program that starts services without a window. Use the installed `zeros` (on Windows `zeros.cmd`) in place of `node "$INSTALL/zeros.cjs"` for every command below, including updates and uninstall. Host updates keep the bootstrap and its executable path. Replacing Node itself requires a new trusted bootstrap and a stopped service.

A package signs in to a Dev preview, which `--preview` names. With `ZEROS_PACKAGE_CHANNEL=alpha` and the public sign-in settings of the Alpha app (`VITE_CONTROL_PLANE_URL` and the four `AUTH_` values) the build has Alpha’s server built in instead: the program takes no `--preview` and keeps its login in `.zeros-cli-alpha`. Nothing on the target can change that. No other channel can be built.

Run `node scripts/check-internal-release.mjs --standalone` on each build platform, also with `ZEROS_RELEASE_FORMS=2` and `ZEROS_RELEASE_FORMS=1,2`. This checks the installed launcher with Node removed from the consumer's search path. On a disposable macOS or Linux account with a login service manager and secure storage, `node scripts/check-internal-service-update.mjs --standalone` also exercises updates to a registered service.

## Installed Mac desktop

From a clean checkout on Apple silicon run `ZEROS_CHANNEL=dev node scripts/electron-builder-run.mjs --dev-dir` for an offline package. Append `--env <slot>/<lease>` to build for an authorized Dev preview. The output is an ad hoc signed directory build under `.tmp/dev-desktop/mac-arm64/`. It has its own Dev identity and URL scheme. It cannot publish or update a release channel.

The app and its bundled CLI share an independent Dev profile. It has its own settings, login, workspaces and Chromium session, separate from hosted development checkouts. Start with the app, or run `"$ENGINE" engine start` in a terminal first using the executable below. Both orders use the same preview configuration. Closing windows and quitting the client preserve the engine. To check or stop it, use the same macOS account and instance as the app.

```sh
ENGINE=".tmp/dev-desktop/mac-arm64/Zeros Dev.app/Contents/Resources/zeros-engine"
"$ENGINE" engine status
"$ENGINE" engine stop
```

Wait for a confirmed stop before switching to a compatible earlier launcher. If the engine reports outstanding saves, reattach and finish them first. Never start another writer or remove a lock manually. Test on an isolated macOS account with an unlocked login Keychain using `node scripts/smoke-installed-engine.mjs --disposable-mac ".tmp/dev-desktop/mac-arm64/Zeros Dev.app"`. The check exercises the installed app and a populated profile. Authenticated workspace and cross-machine acceptance are separate runs.

## How the records are written
The program that a person installs first stays until it is exchanged, so it has to read what later versions write. There are two forms, and every program from Production's first package on reads both.

- **The first form** is Alpha's on macOS and Linux: `release.json` with `update.json` and `version.json` beside it, one signature each. Programs from before 25 December 2026 read only this one, strictly.
- **The second form** is Production's, and Windows' everywhere: `release.json` says everything, and `bootstrap.json` names no version. Both carry a list of signatures, each with the first 16 letters of its key's SHA-256. One from a key that the program has built in is enough. It takes any plain file name, reads in the record which file can be started (`start`), and passes over fields and signatures that it doesn't know. A version has to have `zeros.cjs`, nothing else.
- `scripts/packages/packages.mjs` decides the form (`formOf`). A build by hand gets the first one, or the second with `ZEROS_RELEASE_FORM=2`.
- Whatever begins with `.zeros-` in the installation's folder is left alone and goes with `uninstall`. A later version can put files there that this program doesn't know.
- `install.sh`, `install.ps1` and the program have the same public keys: `key`, and `spare` where a place has one. Either is enough. While one takes over from the other, `scripts/packages/sign.mjs` gets both and signs with both. On a Mac, `scripts/packages/make-keys.mjs` makes a key and its spare, and shows only their public halves.
- `protocol` in the first form stays 22. Those programs refuse every other number, and nothing on a computer speaks the app's own protocol.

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

The updater finds host and Cloud mirror services by their label prefix and registered launcher.
1. It checks the running hosts’ profile databases and migration records before stopping any service. A missing or unreadable profile defers the update. For a running host, the launcher requests an idle stop through the private owner channel. Active turns, terminals, sign-ins and unfinished requests defer the update. A host that cannot confirm idle must be stopped manually when its work is done. The owner channel checks the boot ID and pauses new requests in the same step that accepts the stop. The supervisor exits on normal shutdown. A different boot must confirm idle independently. Each supervisor exits normally, so no service manager restarts it.
2. It publishes the new version, then starts those services again. Services that were stopped stay stopped. Until every one of them got as far, a host of the new version opens its databases, answers `zeros host status` and `stop`, and does nothing else: no device, no queued message and no other command gets in. Then `update` lets the hosts make their whole start. `zeros host status` says that Zeros is being updated. Without an update a start costs one look at a file.
3. A service counts as serving within 120 seconds: a host first once `zeros host status` answers, then once its whole start is done (Relay need not be reachable); a Cloud mirror once its current mirror last printed `Cloud mirror connected.` or `Cloud mirror resumed.`, or once the same mirror has run 30 seconds without exiting and last printed that it is syncing its first pull, interrupted and retrying, or waiting for its stopped workspace. Any exit in that window fails it, and so does a mirror that prints none of these. The update says which signal passed for each mirror.
4. If one does not serve, `update` stops them all. Only when a host of the new version already does something for somebody does that version stay: `update` then exits 8 and names the service that did not start. An unconfirmed stop pauses rollback for inspection. After confirmed stops it records the version in `rejected-build`. It then removes that version, the one this run published, under the run lock. The services start on the previous version and must serve there too; then the command exits 1.
5. The launcher checks the data directory, both database identities and migration records again before restart. Missing or changed storage keeps that host stopped for inspection. Migrations only go forward. Where the failed version migrated a database, `update` puts back the copy that version made first (`<name>.db.pre-migration-v<N>-<time>.bak` in the data folder), before the previous version starts. This is safe because the host did nothing for anybody yet: right before it does, it removes `update-wait` from its profile, and from then on its changes are kept. The copy is moved into place, so it needs no space, and an interrupted run goes on where it stopped. A version without that wait may have changed data for someone, so its changes are kept: that service, and any that does not serve on the previous version, stays stopped, and `update` exits 8. The message names the copy and the command that starts the service.

To restore such a copy by hand, keep the service stopped and work on both databases (`zeros.db` and `host.db`), since the two upgrade one after the other:
1. For each database that has a copy from the failed update, move the database together with its `-wal` and `-shm` files to a folder outside `data`. Never copy over a database while its old `-wal` file is present: SQLite replays that log into the restored file and silently brings the newer contents back.
2. Copy the `.bak` file to the database's original name and keep the `.bak` file. Restore both databases from the same update.
3. Start the service. Keep the moved files until you have checked the profile: they hold everything written after the update.

A failed migration leaves its database on the old schema, so a database without the newer schema needs no restore. Restore `host.db` only if the newer version never served. Once it has, its receipts exist only in the newer file, and a device retrying one of those operations could run it twice. Update forward instead.

`update` holds `update.lock` in the installation from its first stop to its last start, as does `update --roll-back`, so a second run is refused instead of interleaving with the first. A manual stop or disable waits up to ten minutes for an active update or rollback to finish. Press Ctrl-C while waiting to cancel the command and leave the update running.

If an update is interrupted, run the same `update` command again. Until then the computer stays closed to devices, and its log and `zeros host status` say so. Before each stop the launcher saves a private recovery record in the installation. It checks the signed builds, current registrations and storage identities before starting anything. Before publication it restores service on the original version, then retries. After publication it checks the new version and finishes or rolls back. Use this installation’s `host service stop` or `mirror service stop` to leave a service stopped across recovery. A direct stop through an OS tool cannot record that choice.

A remount can change the volume's device number. Recovery checks the installation and profile paths, file and directory inodes, service settings, signed releases and migration evidence. Older records that included device numbers require manual inspection, as do damaged records. Owner stop and disable commands still run. Disabling a service excludes it from recovery. Before uninstalling with a pending update, explicitly stop or disable every service in that update.

An invalid or stale record or changed storage requires inspection (exit 8). Keep the installation and profile intact. Check the mount, service configuration, database versions and migration copies before retrying. If removal of a failed version was interrupted, retry the update to resume rollback. `update --roll-back` only removes a recorded rejection when no recovery is pending.

A later `update` skips a rejected version unless you add `--retry`; a newer version clears the record. An update replaces the versioned program and keeps the original trusted launcher. Some older launchers refuse a running service. Others stop it without checking for active work. For an existing installation, confirm that work has finished and stop services manually before upgrading. To adopt these checks, use a verified new launcher in a separate fresh installation, then switch services while stopped. Preserve the existing profile and verify compatibility before starting.

Run `node "$INSTALL/zeros.cjs" uninstall` to remove verified program files and the launcher. The installation directory, login, profiles, grants, worktrees and repositories remain. Revoke device access, stop any startup entry and log out separately if retiring a machine.

### Automatic updates in an isolated installation

Automatic checks are off by default. Use a fresh internal launcher for this exercise. The build signs `update.json` alongside `release.json`, binding the release digest to its Node major, Local protocol, supported remote client versions and both database schema versions. Older packages remain available for manual updates. Automatic updates require both signed descriptions, matching platform and architecture, Node 24, for programs from before 25 December 2026 an unchanged Local protocol, schemas that are not older, and support for all previously supported remote clients.

A feed serves those two files and the signed inventory’s assets from one folder: `feed` names an HTTPS address, `port` an IPv4 loopback HTTP server for tests. No redirect is followed, and the release's signature decides whatever the address. There is no production feed. The installation owner can atomically place a private `update-policy.json` in the installation directory (mode 0600 on Unix, inherited private ACL on Windows). Example for a disposable feed listening on port 41000, with an optional UTC maintenance hour and optional deferral until a UTC timestamp.

```json
{"enabled":true,"port":41000,"hourUTC":3,"deferUntil":"2027-01-01T00:00:00Z"}
```

`zeros host service enable` also sets up the updater of the installation, a service of its own that runs `zeros update --automatic` at sign-in or boot and once a night between 2 and 5, and ends by itself. The last `host service disable` removes it. One run first finishes an interrupted update, also with updates disabled. Then it installs a newer release when a day has passed since the last run that came to an end, or at once when `update-request` in the installation names a press; `update-result` says how that one ended. A host that is busy leaves everything as it was, and a press waits. Whatever else stops it ends the press, and `update-result` says so. Afterwards the installation keeps its first version, the one before and the newest. `zeros update --check` only writes what the feed has to `update-feed`. Remove the policy or replace it with `{"enabled":false}` to disable installing. The policy file belongs to the administrator and remains after uninstall.

The launcher verifies and stages a release before requesting any idle stops. A busy service defers activation. The next check verifies the feed metadata again and can reuse the staged files. The launcher rechecks the policy before stopping each service and before publication. Recovery of an interrupted update takes priority over scheduling a new one. Failed health checks follow the same rollback and migration rules as manual updates. Managed Cloud runtime distribution is independent.

### Linux storage rehearsal

Run `node scripts/internal-release/check-storage.mjs "$MOUNT"` as an unprivileged user with no capabilities, from a trusted checkout with standalone Node 24. Supply an empty, disposable, executable tmpfs mount owned by that user with mode 0700 and size 224 MiB in a private mount namespace. Keep the checkout and temporary build directory on a different filesystem. Never supply a shared volume. The check refuses a non-tmpfs, a nonempty root and volumes over 256 MiB.

The check builds two signed releases and forces actual permission and space failures during installation and update. It runs version 1 again after each refused update, checks the CLI while space is still limited, then updates to version 2 and uninstalls. The test cleans its own directories. The caller owns the mount.
