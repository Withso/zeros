# Headless CLI checks

These commands run from the source checkout with Node 24 and a frozen dependency install. The examples use `zeros` for `node --import tsx apps/desktop/src/cli.ts`. Use separate disposable profiles per environment. The desktop launcher and production controller remain disabled for remote admission.

## Set up your own computer

`zeros setup` takes a Mac or a Linux computer of your own from nothing to a connected device. It asks for its name and for one repository, a folder or an address to copy into `~/zeros` (`~/zeros-repositories` where `~/zeros` is something else), and then waits for your Mac. Press **Add** beside this computer under **Settings › Machines** there, or press **Add machine** and paste the line that setup prints. Type the code the Mac shows; whether that device also gets a full terminal is a question of its own. After **Add**, the Mac asks once whether this computer says “Connected.”, and setup waits for that answer. A Dev build needs `--relay <origin> --preview <slot>/<lease> --profile <new-folder>`.

On a Mac, macOS then says that software from the company behind Zeros can run in the background, or from “Node.js Foundation” where Zeros was installed before it had a signature of its own. Setup names it. Leave it on, or the Mac can’t be reached after a restart. You find it later in System Settings › General › Login Items & Extensions.

On a Mac with the Zeros app it makes a place of its own beside the app and leaves the app’s folder and keys alone.

On Linux it also lets this account’s programs run on after you sign out (`loginctl enable-linger`), so that the computer stays connected. Where the system wants an administrator for that, the last list names the command. `zeros uninstall` leaves it on, because something else may rely on it by then, and says how to turn it off.

A Linux without systemd, such as a container or a cloud workspace, starts nothing by itself. Zeros runs there as a process of its own, without the variables of your shell. After a restart or a sleep run `zeros setup` again. Updates come with the install command, not at night.

It only runs the commands below, with random phrases that nobody sees: the keys lie in the platform's secret store, and later commands use them without asking. A connected device may use every repository on this computer, also those added later.

Run it again to go on where it stopped, to add a repository or to connect another device. It never makes a second computer, except when the stored key is lost: then it says so, and after a yes it adds this computer as a new one. The old profile stays beside it, with the files of its workspaces. An address is copied with this computer's own Git sign-in, whole or not at all, and never into a folder that is already there. Its last list names what is missing, such as Git or Bubblewrap. Where every connected device has the full terminal, Bubblewrap isn't missing. On a computer that was removed from your account, `zeros` alone says so first. At the end `zeros` also works by its name, if `~/.local/bin` is there, in the `PATH`, and nothing else has that name: setup puts a small start file there and changes no shell file. Otherwise it says the full command. An installed `zeros` always names the form that works on this computer in its own sentences. `zeros uninstall` ends the service, removes the program and this start file, and keeps the computer’s key and everything else: installing again goes on with the same computer. To take it out of the account, remove it in the app. Where Claude is installed and the package came without its library, it loads that from npm, by Anthropic.

## Sign in to a Dev preview

Use the preview slot and lease from the Dev operator. Run in an interactive terminal. Choose an unlock phrase of at least 12 characters for the local encrypted record. It is independent of the password used in the browser. Commands that share a login take turns reading and renewing it, and a command waiting for its phrase does not hold it up. If another zeros command keeps the login busy for more than a few seconds, the command says so; retry once it finishes. When Zeros refuses a token early, for example because this computer's clock runs slow, the CLI renews the login once and retries the request once, then judges later tokens by their lifetime as received. A refusal after that is retried with the usual backoff, with one line saying so, unless Zeros reports that the sign-in ended (revoked, deleted, suspended, replaced, or needing sign-in again); then run `zeros logout` and `zeros login`.

```sh
zeros login --preview <slot>/<lease>
zeros whoami --preview <slot>/<lease>
zeros logout --preview <slot>/<lease>
```

Enter the temporary sign-in code only at the address printed by the CLI. The preview verifies the account before it can be saved. The CLI stores an encrypted login per lease under the user's home in `.zeros-cli-dev`. It never imports desktop credentials. A new sign-in requires signing out of the old one first. Sign out while the preview is still running. An unsuccessful server revocation leaves the encrypted record in place for retry. Signing out of the CLI does not revoke separate host grants.

A CLI login lasts as long as its Zeros sign-in. From 14 days before it ends, `whoami` and each Cloud mirror start print `This CLI login ends on <date> UTC. Mirrors using it stop then until you sign in again. Hosts keep running; registering a Relay room again needs a new sign-in.`, and a `--service` mirror repeats it once a day. The exit status does not change. A preview that does not report the end prints nothing. After the new sign-in, run `zeros connect` with `--resume` to go on with a mirror's folder, or `zeros mirror service start` for a mirror service. This works for 90 days after a sign-in that ran out, for the same account. The stored CLI login key is kept with it, also when the new login has another phrase. After `zeros logout`, a sign-out from another device or a Disconnect, connect a new folder. Do the same when a computer that was off lost its sign-in before the date it was told.

### Store the CLI login key

A service that starts after a reboot has no terminal for the phrase. Store a CLI login key with the platform's secret store, then add `--stored-unlock` to `whoami`, a Cloud mirror's `connect --cloud` or `disconnect --cloud`; those runs never prompt.

```sh
zeros login unlock-key store --preview <slot>/<lease>
zeros login unlock-key status --preview <slot>/<lease>
zeros login unlock-key remove --preview <slot>/<lease> [--without-phrase]
```

`store` asks for the phrase once, refuses one that does not open the login, and refuses while a Cloud mirror of this login runs: stop the running mirrors first. The storages and what each protects against are those of the host unlock key below, worded for the CLI login. `remove` asks for the phrase and re-seals the login and its mirror records under the phrase alone, so a copy of the key taken earlier opens nothing written later. `remove --without-phrase`, as when a service is turned off, forgets only the key; run `remove` with the phrase later to re-seal the records. A stored key the login refuses is removed. `zeros logout` forgets it too, and names a key it could not remove; `status` and `remove --without-phrase` still work after logout to find and remove one.

## Connect to a Cloud workspace

Sign in to the Dev preview first. From the destination machine, use the ID of a running workspace you can access. Supply an absolute path for a new folder under an existing physical directory.

```sh
zeros connect --cloud <workspace-id> --preview <slot>/<lease> --folder <new-absolute-folder>
zeros disconnect --cloud <workspace-id> --preview <slot>/<lease>
```

Connect creates a passive device tied to this CLI session and workspace. The initial copy includes supported files and available Git history. While the command runs, it checks for changes every 30 seconds. Cloud is authoritative. Local edits do not sync back. The device cannot accept Cloud commands or request terminal access through this registration.

Add `--once` for one snapshot. Press Ctrl+C to stop the running command, or use disconnect from another terminal with the same CLI login. A disconnected process stops at its next access check. The command renews its CLI login before each access token expires and runs until stopped. Signing out, or a login that can no longer be renewed, stops it. Disconnection preserves the files on disk. A new invocation needs a new folder. If an interrupted process left a registration behind, run disconnect before reconnecting.

A workspace of several repositories is mirrored into one subfolder per repository, named by the repository's folder in the workspace, where Zeros offers it. The mirror folder then holds only those subfolders and its index, `.zeros-sync-project.json`, which names the subfolder it created for each repository. Each repository syncs through its own grant. A repository it cannot mirror is named once with its reason, and the others keep syncing: one without a folder yet, a folder name that is reserved (`.git`, or beginning with `.zeros`), not portable (a Windows device name, or ending in a dot or space) or the same as another repository's on a case-insensitive volume, a subfolder that holds another repository's files, or the mirror going over the workspace's size or file limits, which count every repository together in the workspace's order. A repository that leaves the workspace, or moves to another folder, stops; its subfolder is kept as it is and never deleted, and a moved repository is mirrored into its new folder. A subfolder is never used for another repository. A mirror of one repository keeps today's layout, so an existing mirror resumes unchanged; a mirror folder never switches between the two layouts. Choose a new folder if the workspace gains or loses repositories. A [mirror service](#start-a-mirror-at-sign-in-or-boot) runs either layout.

During continuous sync, a network interruption, sleep, a lapsed login or a change during a download is retried after 1, 3, 10 and 30 seconds, then every minute, while the command runs. When Zeros or the sync connection answers that it is briefly unavailable (503) or busy (429), including while it confirms the account at start, the mirror waits as long as its Retry-After (seconds or a date) asks, at most five minutes, renewing the CLI login as it waits; an open sync connection keeps syncing while a grant renewal waits, and the next renewal tries again. Only a sign-in that Zeros ended stops it. A stopped workspace is checked every minute and never woken. The mirror resumes when it runs again. Each attempt needs a fresh grant for the original device. A successful pull resets the delay. An access refusal or divergence stops the mirror. A file it cannot mirror (too large, a link outside the workspace, a special file, a name this computer cannot hold, or a local file in the way) is named once with its reason and skipped, and the mirror keeps syncing the rest; so does a Git checkout that is missing or fails to update. A failed update is retried after 1, 5 and 15 minutes, then hourly. A new cloud HEAD may be tried once sooner in each wait. The CLI prints the next scheduled attempt's time. A one-time snapshot with skipped files exits with an error after saving the rest. If the login ended or the network was down during cleanup, sign in if needed and run `zeros disconnect --cloud` with the original workspace ID and preview. One-time snapshots do not retry. This command does not start by itself after a restart; to keep a mirror running after sign-out or a reboot, use [a mirror service](#start-a-mirror-at-sign-in-or-boot).

## Pair this computer from a Cloud chat

A Dev preview with device pairing turned on can pair a Mac, Linux or Windows computer with a Cloud workspace you created. Ask for a code in the workspace's chat, then run this in an interactive terminal on the computer, signed in to the same account:

```sh
zeros connect zc-<code> --preview <slot>/<lease> [--name <name>]
zeros machine status --preview <slot>/<lease>
zeros machine forget --preview <slot>/<lease> [--local-only]
```

A code works once, for 10 minutes, and only for the account that asked for it. The CLI shows the workspace, exchanges a random value with the Zeros app (the app commits to its value before it sees this computer's), then shows a six-character comparison code. The Zeros app shows its own code for the same pairing. Type `yes` only when they match; anything else cancels the pairing. Each side then confirms by signing the other's key. The computer verifies the app's signature itself before it trusts that app's key to approve its commands, so the server cannot complete a pairing alone.

The first pairing makes this computer's machine key, sealed like the CLI login key (Keychain, DPAPI, systemd-creds, or a file only this user can read), beside a record of what it is paired with. `zeros logout` keeps both. After the next `zeros login` the computer moves its pairing to the new login with a proof from its key. `status` shows the pairing and the app keys it trusts. `forget` removes the pairing in Zeros first, then both files; `--local-only` removes only the files. If either file is missing or damaged, run `forget`, then pair again with a new code.

### Serve commands on a paired computer

With device commands also turned on in the preview, a paired Mac, Linux or Windows computer can run commands that an agent in a linked Cloud workspace asks for. Run this in an interactive terminal on the computer, and leave it running:

```sh
zeros connect --preview <slot>/<lease> [--name <name>]
```

Each request shows the command, folder, time limit, workspace and chat exactly as Zeros sent them. Control characters, escape sequences and bidirectional marks are shown as `\uXXXX`, so a command can't repaint the terminal. One request is asked at a time. Only `y` or `yes` then Enter runs it, and any other answer declines it. Keys typed before a request appears are discarded. A request you don't answer within its two minutes expires and is not run. Ctrl-C stops serving and stops a running command, as does closing the terminal window. The command is reported as interrupted: it may have run.

Registration and every decision are signed by this computer's machine key over a fresh challenge from Zeros. A copy of the CLI login on another computer can't receive or claim this computer's commands. Each request runs at most once. Before a command starts, the CLI records it in a private journal beside the login (`<lease>.commands`, private Windows ACLs or folder 0700 and files 0600, request IDs and states only). After a crash or restart, a request that had been approved is reported interrupted and "did not start". One that had started is reported interrupted and "may have run". Neither runs again.

On macOS and Linux, a command runs in your login shell (`-l -c`) as this OS account, with that account's files and network. The CLI passes only HOME, USER, LOGNAME, SHELL, PATH, LANG, LC_*, TZ, TMPDIR and the XDG folders, with TERM=dumb and no input. Zeros' own environment never reaches the command: ZEROS_* variables, tokens, NODE_OPTIONS, loader variables and the SSH agent socket. This is not containment. Your shell profile still runs and may set any of these again, SSH_AUTH_SOCK included, and the command can read whatever this account can, including the CLI's stored login key. Use a dedicated OS account for a computer that serves commands. Each stream keeps its first 1 MiB, and limits and timeouts are the same as for a Mac.

On Windows, the CLI uses PowerShell 7 from a supported installation on PATH or Windows PowerShell from System32. The runner passes selected system and user profile variables. The command has the current Windows account's access to files and the network. Use a dedicated account. The command journal requires private storage.

A request can also be approved by an app key this computer pinned at pairing. The approval is a signature over the request, this computer's own challenge for it, and every field it would run. The computer checks that signature itself, and the server can't make one. Whichever decision reaches this computer first wins. Always allow belongs to one workspace. At the terminal, `a` then the exact word `always` turns it on for the workspace that asks, as does an "Always allow" approval from a pinned key. The computer then runs that workspace's requests without asking, and still asks for every other workspace. A workspace that is paired here or connected in the Zeros app starts without it. Only one that has it already keeps it when it is paired again, and pairing says so: "Always allow is on for it, so they run without asking." It is a private file beside the login (`<lease>.always-allow.json`, private Windows ACLs or 0600), and anything else in its place counts as off. A computer that can't keep it runs the one command and goes on asking. `zeros machine always-allow off --preview <slot>/<lease>` ends it for every workspace, even while serving, as does "Ask each time" in the Zeros app while this computer serves. Revoking the key that turned it on ends it where that key did. Without a terminal, serving says which approvals it accepts, or that requests will expire unanswered. An unattended `--service` mode comes later.

### Approve commands from the CLI (Dev previews only)

Until the Zeros app can show approvals, a Dev preview can stand in for the app with the Dev approver. It works only against a Zeros Dev preview's own control plane and refuses any other origin.

```sh
zeros machine approver pair --workspace <workspace-id> --chat <chat-id> --preview <slot>/<lease>
zeros machine approver list --preview <slot>/<lease>
zeros machine approver approve|always|deny <request-id> --preview <slot>/<lease>
zeros machine approver forget --preview <slot>/<lease>
```

`pair` prints a code to enter with `zeros connect` on the computer. It then shows the same comparison code as the app would, and confirms only after you type `yes`. The computer pins the approver's own key, sealed like the CLI login key (`<lease>.approver-key`, beside `<lease>.approver.json`). To Zeros the approver is an app install named "<computer> (Dev approver)". It never serves commands, so it is listed as a Mac that is never connected. `list` shows each waiting request's command, folder, time limit, description, reasons, platform and shell in full, escaped as above, with the workspace and chat by id. `approve` asks for `yes`, `always` asks for `always`, and `deny` sends at once. `forget` revokes the approver's key in Zeros, removes its registration and deletes both files.

## Use a host with the Zeros app on the same computer

On macOS and Linux a host, direct or through Relay, also opens a private controller socket and lists itself for the same OS user. An internal Zeros Dev app signed in on that computer finds the one running host and attaches without a typed code: only that OS user can reach the host's admin channel, which approves the request and compares its keys and code. Workspaces, chats and folders stay on the host under their own ids. Nothing is copied.

- **Account:** a Relay host accepts the account that enrolled it. Otherwise the first account that attaches is recorded. Any other account needs a code.
- **Access:** every approved repository, including ones approved later, whatever `--own-workspaces` says. Its grant epoch does not change when repositories do.
- **One app at a time:** a second app of the account waits while the first is connected. Once it is closed, a reinstalled app, or one that lost its device key, attaches and ends the grant it replaces.
- **Missing folders:** the app attaches with the repositories whose folders are there. The others return with their folders.
- **Ending it:** after `zeros disconnect`, attaching again needs a code. Forget in the app is remembered by that app until it is paired again.
- **Stopped host:** the app shows it as stopped and reconnects when it runs. It never starts one.

`zeros engine status|start|stop [--app <path>]` manages the app's own engine on a Mac, on the app's own profile. It never creates another engine for that profile.

## Review an existing pairing

Use the disposable SSH test setup in [the controller guide](../../../electron/remote-hosts/driver/README.md). Start the fixture host and approve a repository first. When the controller confirms its signed request, the owner can review it from the host terminal.

```sh
zeros host pair <comparison-code> --profile <host-directory>
zeros devices --profile <host-directory> --json
zeros disconnect <controller-id> --profile <host-directory>
zeros host stop --profile <host-directory>
```

The six characters compare a single pending signed pairing. They cannot locate a host, establish transport or grant access alone. The owner still selects the permissions for each repository and approves explicitly. `zeros connect <comparison-code> --profile <host-directory>` remains as the older name of `zeros host pair`. Use `zeros host pairing review` to enter the comparison code at a prompt instead of on the command line.

To limit a new pairing, run `zeros host pair <comparison-code> --profile <host-directory> --own-workspaces` or use the same flag with `zeros connect`. The device can list and open only workspaces it creates with that pairing. Grant Read and Create workspace on the intended repositories. A new pairing has a new identity. Revoking and pairing again does not recover the old pairing's workspaces. Existing pairings keep their original repository access.

For a foreground Relay host, `zeros host start --relay <origin> --profile <host-directory> --own-workspaces` applies this limit to every new pairing approved during that run, including approvals from another terminal. Restarting preserves the limit on those pairings. The option limits workspace visibility in the host protocol. Git history remains shared, and approved commands and agents still run as the host user. Only grant those capabilities to trusted devices.

On an enrolled personal host, choose **All my personal projects, now and later** for one of the owner's listed devices. Use the controller id from `zeros devices`. Run these commands on the host.

```sh
zeros host devices projects <controller-id> --profile <host-directory>
zeros host devices projects <controller-id> --all-personal --grant read,create-workspace --profile <host-directory>
zeros host devices projects <controller-id> --selected --profile <host-directory>
```

The first command shows the current choice. The second lists the repositories it adds and asks for confirmation. It includes later approvals and repositories cloned by the owner’s other devices. Choose permissions the pairing already has together on one repository. Explicit grants and workspace restrictions stay in force. On the device that cloned a repository, its separate permissions for that clone take precedence. Both listings show the continuing choice and its permissions under `allPersonalProjects` in JSON. The third command ends the additional access and stops work that depended on it.

On an enrolled host, a device that got Terminal is asked about once more right after it is paired, on an organization's computer only when its person's level there includes a full terminal at that moment: whether it may have a full terminal, which runs commands as the host user outside the separated terminal. Anything but `yes` keeps it limited: such a terminal sees only its workspace, has neither Git nor the network, and says so in its first line. Change it later with `zeros host grants full-terminal (allow | withdraw | show) <controller-id> --profile <host-directory>`. On an organization's computer the person also needs `--full-terminal` in `zeros host people set`.

Use `zeros host grants untracked-files (allow | withdraw | show) <controller-id> --profile <host-directory>` for files Git does not track. On an enrolled computer whoever owns a workspace always sees its new files, so this is for people in workspaces that others share with them, and for a computer nobody enrolled. Files that look like secrets stay hidden from everyone. The owner confirms each permission on the host computer. An unlocked Mac app attached to that host can show the question. Otherwise the command asks in the terminal. Closing the app while answering leaves access unchanged. Withdrawing a full terminal ends commands that require it.

`zeros host devices --profile <host-directory>` lists active devices, permissions granted here and the last missing permission requested during this host session. The devices and grants lists mark a restricted pairing as `own workspaces only` and include `ownWorkspaces: true` in its JSON entry. The devices list excludes revoked controllers. Where exactly one computer is set up here, this command and `zeros host status` also work without `--profile`. `zeros host grants list` includes their history. Disconnect permanently revokes the selected controller. Shutdown goes through the same private administrator channel. It acknowledges the request before the foreground host drains. Wait for that process to finish before restarting. These device commands apply to the Mac and Linux foreground host. Windows currently runs the separate inherited-channel harness.

## Let a device bring its own repositories

A paired device can use only what the owner granted. To let one start work in a repository the host doesn't have yet, choose where such repositories go, then give the device the permission. Without a folder the host doesn't offer it.

```sh
zeros host preparation folder <folder> --profile <host-directory>
zeros host preparation allow <controller-id> --source https://<server>/<organization> --grant read,edit,create-workspace --profile <host-directory>
zeros host preparation withdraw <controller-id> --profile <host-directory>
```

The folder must exist, belong to this account with no one else able to write to it, and be outside the host profile and every desktop profile. On Windows an ordinary folder takes its access from its parent, so name one that doesn't exist yet: the command makes it private to this account. `zeros host preparation show` reports it, and `folder --none` stops offering preparation. Once a folder is set, `zeros host pair` and `zeros host pairing review` ask for the same addresses and capabilities, so a host with no approved repository can pair. A device on an older version of Zeros can't take that pairing: it is refused, and the terminal says to update Zeros there or approve a repository first.

An address allows itself and everything below it, compared by server, port and whole path parts: `https://git.example/org` doesn't allow `https://git.example/org-evil`. A `file:///<folder>` address needs its own `--source`. Plain HTTP works only for this computer. An organization machine reuses approved checkouts only. An enrolled personal machine can also clone over SSH when its owner selects a key and grants an SSH source.

The host reuses a checkout the device may already work in and asks once when several match. An explicit request for another copy creates a separate folder where cloning is allowed. An HTTPS address can also match an existing checkout with a corresponding SSH origin. The clone follows no redirect and runs no hook, template or submodule. For HTTPS, put any credential helper or proxy in the profile’s own `state/git-home/gitconfig`. A shallow or empty repository is refused, as is a `file://` folder whose repository is somewhere else, such as a linked worktree.

On an enrolled personal machine, run these commands on the host. Verify the Git server’s host key independently and add it to the host account’s `~/.ssh/known_hosts` first. Unknown or changed keys stop the clone.

```sh
zeros host clone-key set <key-file> --profile <host-directory>
zeros host clone-key show --profile <host-directory>
zeros host preparation allow <controller-id> --source git@git.example:org/web.git --grant read,create-workspace --profile <host-directory>
zeros host clone-key clear --profile <host-directory>
```

The host stores the file path. `show` reports only whether a key is selected. Clearing it stops SSH clones in progress and leaves the key file alone. For an encrypted key, load it into an SSH agent available to the host process before cloning. Zeros never prompts for the passphrase. A background service might have no access to the agent in your login session.

Grant the exact SSH account, server and path prefix. An SSH URL such as `ssh://git@git.example:2222/org/web.git` uses an absolute path. The relative path in `git@git.example:org/web.git` needs a separate grant. SSH clones ignore SSH configuration aliases and Git URL rewrites.

The device then has the `--grant` capabilities in what it brought. `zeros host grants list` marks those repositories and shows the permission. Allowing other addresses or capabilities takes effect at once, on the connection the device has, and disturbs none of its work: it keeps everything it brought from an address still allowed. Withdrawing the permission, no longer allowing an address, or revoking the device ends that access, its agents there and a clone still running, and nothing of an unfinished clone is kept. Finished clones stay on disk and stay approved for the owner to grant or retire.

For a foreground Relay host, add `--prepare <address>` (repeatable), `--prepare-folder <folder>` and `--grant` to `zeros host start --relay`.

## Archive a workspace from an app

Whoever made a workspace, and whoever administers the computer, can archive it from an app and restore it later. Its folder goes. The branch, the chats, the files that nobody committed and `.context` (hidden and private files in it up to 1 GB) are kept and come back. Other files that Git ignores, such as installed packages and build output, are not.

## Retire and remove one workspace on an installed host

Stop the host and wait for it to exit. Run these commands on the host machine with the signed internal launcher. Use the same profile path each time.

```sh
node "$INSTALL/zeros.cjs" host workspaces list --profile "$PROFILE"
node "$INSTALL/zeros.cjs" host workspaces retire <workspace-id> --generation <generation> --profile "$PROFILE"
```

List prints JSON. Check the repository ID and use the workspace ID and generation of an active row. If the generation has changed, review the latest list before acting.

**Retirement is permanent.** It removes the workspace from every controller's active list and prevents further remote access through that workspace ID. It keeps the checkout, branch, local files, history and receipts. It does not free disk space, revoke repository grants or erase copies a controller already received. A controller with permission to create another workspace can still do so. Revoke that controller separately if needed.

To reclaim the disk space of a retired workspace, remove its checkout with the same workspace ID and generation:

```sh
node "$INSTALL/zeros.cjs" host workspaces remove <workspace-id> --generation <generation> --profile "$PROFILE"
```

Removal applies only to a retired workspace, and only after the host proves the folder is that workspace's managed checkout inside the profile. It refuses uncommitted or untracked changes unless you add `--discard-changes`. The workspace branch is kept. Add `--delete-branch` to delete it too, which the host refuses while the branch holds commits that no other branch, tag or remote-tracking branch contains. Receipts, transcripts, the retired ID and the repository are kept. That includes what somebody took back in a chat: apps, searches and agents no longer get it, but the host keeps it. The list shows `"removal": "complete"` afterwards. If removal is interrupted, rerun the same command with the same options to finish it.

While a host serves the profile, these commands go to the running host through its owner-only admin channel, and the host keeps serving. A retired workspace's terminals close within a second. What agents left running there ends before anything is removed. Removal refuses while a turn, a terminal that has not exited yet, or another removal still uses the workspace; try again once it ends. A turn waiting on a prompt nobody can answer ends when the prompt expires or the host stops. With no host running, the commands take exclusive ownership of the profile instead. An older running host refuses these commands, and an older Relay host offers no admin channel; update or stop it. The first open upgrades the host ledger to version 16. Keep the pre-upgrade backup private. Older builds refuse the upgraded profile.

To verify this with a real installed child and local Relay, run `ZEROS_TEST_INSTALLED_RELAY=1 ZEROS_TEST_RETIRED_WORKSPACE=1 pnpm test:git installed-relay.test.ts`.

## Host diagnostics and provider sign-in

```sh
zeros host doctor --json
zeros agents list
zeros agents install opencode
zeros agents login opencode
zeros agents login antigravity
zeros agents status claude
zeros agents login codex
zeros agents use claude /absolute/path/to/claude
zeros agents use claude --clear
zeros agents disallow codex
zeros agents allow codex
```

The host account can run `zeros agents install <provider>` for `claude`, `codex` or `opencode` on macOS, Linux or Windows x64, and for `cursor` on macOS or Linux, from an authorized terminal or SSH session. Each comes from its maker's own address, in the one version this Zeros knows, with its size and checksum checked and, for Claude Code on a Mac, its signature. It goes into `~/.zeros-host/agent-runtimes`, in a folder per version, and sessions use it from the next check on. The account's own CLI is never changed. Install leaves one alone that this host can run, and puts its own beside one that is too old, too new for OpenCode, or that someone else can change. A CLI chosen with `zeros agents use` stays in use. The new program must start and must read a sign-in the one before it could; otherwise what was there stays. Login is separate, and an existing one is used.

Cursor is three packages for Node rather than one program: its SDK, the SDK's files for this system and `zod`, which the SDK asks for. They come from npm's registry as Cursor and `zod` publish them, and Zeros changes nothing in them. Whoever installs Cursor is subject to [Cursor's terms](https://cursor.com/terms-of-service). Of the packages only the files a host uses are kept, and only the SDK's file search can be started as a program. One checksum covers all of them, and it is read again before each session and sign-in: with one byte changed, Cursor doesn't run until it is installed again. It needs Node 22.13 or later. Sign in to it from Zeros, and `zeros agents status cursor` tells that sign-in; `zeros agents login cursor` signs in to the separate Cursor CLI. A copy installed this way is used before one that the host package was built with.

A device that may manage this computer's agents can do the same with `hostAgents.install`, which answers at once, and `hostAgents.cancel`. One installation per agent runs at a time. `hostAgents.list` with `installs` says how far it is and how the last one ended. After a Zeros update a running host updates its own copies by itself, one after the other, while no turn of that agent runs. A failed download is tried again after a day or a restart, and a version that couldn't take over only when someone asks for it. The version before stays beside the new one. Claude Code installed this way doesn't update itself.

On Windows the installation is kept in `%USERPROFILE%\.zeros-host\agent-runtimes`, a folder accessible only to the host account. The installer uses Windows `tar.exe` and checks the version with only System32 on PATH. If an existing folder is shared, installation stops and its permissions stay unchanged. The host checks the access lists and the pinned executable before starting a new session or sign-in.

The managed executable must match the exact release even if it reports the expected version. A damaged installation is never run and blocks automatic selection of another CLI until `zeros agents install <provider>` replaces it, or a trusted executable is selected with `zeros agents use <provider> <absolute-path>`.

A host can run Claude Code, Codex, OpenCode, Antigravity and Cursor chats with the host account's own login. The host checks session eligibility separately from installation and sign-in. A controller needs Run agent, Read, Edit and Terminal on the repository to start a turn and keep it running, because an approved command or edit runs as the host account. Each chat keeps one provider session in its workspace's checkout. Sessions start in the provider's ask-before-acting mode. OpenCode reads `AGENTS.md` and `CLAUDE.md` through links, so an OpenCode chat won't start or run a turn while the checkout's root, or any committed folder, has one that links outside the checkout (in an initialized submodule too, with Git 2.35 or later; hosts don't initialize submodules); a link made later needs a command, which asks first. An OpenCode session loads none of the checkout's own OpenCode configuration (`opencode.json`, `.opencode/` and `.claude/skills`, with their plugins, skills and permission rules) and doesn't update itself; the host reads the checkout's root `AGENTS.md`, as a plain file of at most 64 KiB, and gives it to OpenCode as instructions. A controller with the same four grants can choose a chat's mode and model with `AGENT_SET_MODE` and `AGENT_SET_MODEL`. The choice is saved with the chat, keeps through a rename and applies from its next turn; a turn already running keeps what it started with. The modes are only those that still ask before edits and commands, or make none: Default and Plan for Claude Code, Ask First and Read-Only for Codex, Ask First for Antigravity, Ask First and Plan for Cursor. A model is one the provider lists now, by its own id, and is billed to this account's login; `agents.list` with `models` shows each list. A model can be chosen with an `effort` and a `speed` it lists, `fast` or `ultrafast`; `agents.list` shows the speeds only when asked with `speeds` too. One that isn't named stays as the chat has it, as far as the model has it; `null` and `off` go back to the provider's own. `AGENT_PROMPT` takes the same for one message. A provider lists none until one of its sessions has run since the host started, so until then a model can't be chosen and a saved one isn't used. OpenCode offers neither choice yet. Each turn checks the saved mode and model again; one the host can't use is replaced by the ask mode or the provider's default model, and the turn first says so. Work that another agent handed over with a model never runs on a different one: it is refused when the host's list doesn't have that model, and fails when only the opened session shows that it isn't there. Approving a plan carries it out in the ask mode, and a mode the provider moves to that isn't one of these is undone. Each permission is answered once, by the controller that started the turn, and an allow covers that one request only: no rule for the session or the checkout is saved. A host runs one turn for each GB of its memory at once, at least eight and at most 64, and one in each chat. A turn that waits for an answer doesn't count, up to twice as many in all. Whoever has no turn running gets one. A turn has no time limit. It ends after an hour in which nothing came from the agent, while none of its steps runs and no question waits, and says so. A session with no turn for 15 minutes ends, as does the least recently used one beyond eight; neither ends a session whose turn is running or waiting on an answer. The chat keeps its provider's own session reference (its binding) in the host profile, as Local does, so its next turn resumes that session, also after the host restarts. A resumed session runs under the host's policy and ask mode as a new one does, whatever it ran under before; what the provider replays while it loads is never shown, and a prompt it left open is declined. A binding of another provider or checkout is dropped. If the session can't be resumed, the turn runs in a new one and first says: "The agent couldn't resume this chat's earlier session on the host, so it started a new one." The host log names only the provider and the failure's kind. A session the credential tripwire ended is never resumed. Claude Code and Codex also keep their own record of a chat in this account's home, `~/.claude/projects` and `~/.codex/sessions`. It stays when the chat or the workspace is removed.

The host records a session's full activity: reply and thinking text, tool calls with their plans and to-do lists, and mode changes. Paths in it are shown relative to the checkout or as `~/…`; other paths are left out. A tool's output keeps its start and end, with the number of characters left out between them: at most 64 KiB of output and diffs per update, 4 KiB of each output while the tool runs, and output it already showed isn't sent again. Changes within 100 ms go out as one update. All turns on the host share at most 15 Relay records and 448 KiB a second, taking turns, and a turn with more than 4 MiB or 384 updates waiting to be delivered fails. Controllers that predate agent sessions see only the reply text, and a failed turn as cancelled. Before anything of a turn is published, the host checks it against the credentials it can read: the Claude, Codex, OpenCode, Antigravity, Cursor, Git and GitHub logins this account keeps in files, environment variables named like secrets, and the host's own Relay, device and unlock keys and admin channel token. A turn that repeats one, as written or encoded, ends with a fixed message, and the chat's next turn starts a new provider session. The host log names only which credential matched. On macOS, Claude's login in the Keychain is read once, through `security`; one it can't read without a prompt isn't covered, and the host log says so. Antigravity's login in the Keychain isn't read, so it isn't covered. An OpenCode database larger than 1 GiB, or a login file larger than 16 MiB, isn't read either; the host log names it once. The check catches a credential an agent repeats, not one it deliberately disguises.

On a host, Codex runs each command in its own sandbox. Commands can't read or write the host profile, apart from the chat's own checkout, nor the Zeros desktop and CLI folders, the provider logins or this account's other credentials. They write only the checkout and temp folders and the repository's Git data stays read-only, so a commit needs the host's commit action. A command you let run outside the sandbox starts in the checkout too, or doesn't start, and the same paths stay hidden from it. On macOS and Linux a command sees the names of what lies beside the checkout in the profile, not what it holds. A checkout made while Codex works on a message, and on Linux a login too, is hidden from the chat's next message on, once none of its commands still runs. Only Ask First allows network. On a Mac, a command you approve can also connect to programs that listen on that Mac, such as an SSH agent or Docker. On macOS hosts, provider sandboxes can't block reading login Keychain items that trust `/usr/bin/security`, such as the host's stored unlock key and Claude Code's login. The host profile itself stays hidden from sandboxed commands, so the key alone doesn't open it. Use a dedicated macOS account for a host that runs agents.

Claude Code runs each command in its own sandbox with the same hidden paths, on macOS and on Linux where bubblewrap and socat can start one. Elsewhere, Windows included unless Claude's Windows sandbox is installed, an approved command runs with this account's access, as on Local; there Claude asks before everything except reading and searching inside the checkout, its own questions, its to-do list and plans, and starting a subagent, whatever this account's rules allow. Its own file tools still can't open the hidden paths. In the sandbox on a Mac a command can read, but not change, one folder of the profile: `runtime/agent-shells`, by which the host finds what commands leave running. Everywhere, Claude's file tools can't write anywhere in the host profile or another hidden folder outside the checkout, even where an allow rule covers the write; on Windows they also can't write a path that doesn't lead to a drive, such as a network share. Claude can't make or enter a worktree on a host, and its subagents can't run isolated in one or remotely: a host session stays in its own checkout. A command Claude retries outside its sandbox always asks again, can be allowed only once and, once allowed, runs with this account's access, as on Local. A host's Claude sessions load only this account's own settings and, from the checkout, the text of its root `CLAUDE.md`, `.claude/CLAUDE.md` and `AGENTS.md`, each a plain file in the checkout of at most 64 KB. The host doesn't expand `@` imports or load rules folders, `CLAUDE.local.md`, nested `CLAUDE.md` files, hooks, permissions or MCP servers.

An allow rule in this account's own Codex or Claude Code settings can let a sandboxed command run without a question; the sandbox stays. Rules in the checkout are never read.

OpenCode has no sandbox, so on a host it asks before everything except reading and searching inside the checkout, its own questions, its to-do list and starting a subagent; what a subagent does asks in the same way. A path that leads outside the checkout through a link asks too. An allow rule, in this account's OpenCode settings or in an agent it defines, never skips the question, and what the account denies stays denied. OpenCode's own scheduled jobs, worktrees, other sessions and connected machines aren't available on a host.

Antigravity runs on macOS and Linux hosts from version 1.5.23, not on Windows. On a host it asks before everything except reading a file inside the checkout; a helper it starts asks in the same way. Antigravity has no search of its own: it searches with commands, so each search asks. It runs from a folder of its own, `~/.zeros-host/antigravity`, so this account's Antigravity settings aren't used: what they allow never skips a question, what they deny stays denied, and the account's connected MCP servers aren't loaded. Of the checkout it uses the root `AGENTS.md`, as OpenCode does, and the names and descriptions of its skills; hooks, servers, plugins and agents in the checkout never run. Web search, timers and workflows aren't available on a host.

Cursor runs on macOS and Linux hosts, not on Windows, once it is installed or when the host package was built with it. On a host it asks before each change to a file, each command and each tool of a connected server, whatever this account's Cursor settings allow; reading and searching inside the checkout need no question. Its file tools never leave the checkout, through a link either: only a command reaches further, and it asks first. In Plan nothing is changed. What this account denies in Cursor's own settings isn't read; the person is asked instead. The checkout's and this account's Cursor settings, rules, hooks, servers, skills and plugins aren't loaded; of the checkout it uses the root `AGENTS.md`, as OpenCode does. A command gets no input, runs for at most ten minutes, and what it leaves running ends with it. Background commands, web search and pages, image generation and helpers aren't available on a host. If Cursor used a tool that isn't offered here all the same, the turn ends as failed and says so.

What an agent's commands leave running goes on after the turn, also once the chat had no turn for 15 minutes and its session has ended. It ends when whoever sent the chat's last message may no longer run agents there, when the workspace is removed, and when the host stops, updates or starts again. An update that nobody asked for waits for it, up to 12 hours after the chat's last message and at most three nights in a row. One that somebody starts doesn't wait. Everything that such a program started ends with it, also when others use it by then: a `tmux` or a database that an agent started belongs to that agent. To keep one, start it in a terminal or with Run. An update waits while it runs. What has to go on for good belongs in a service of the computer's own. A Zeros host that an agent started goes on. The host finds these programs by a random mark in their variables, `ZEROS_AGENT_SESSION`, which says nothing about whose it is and opens nothing. So one that hides or clears its variables, such as `ssh-agent`, may go on, and so may one that something else starts for the agent, such as Docker, a scheduled job or a process manager of your own. On a Mac so may one of Apple's own programs that a script started in a group of its own before the script ended. On Windows only what still runs below the agent ends, together with its session.

A terminal stays open while its programs run, including quiet background jobs. After 10 minutes with no typing, output or running program, it can make room for a new terminal and stops holding up updates. A host update closes idle terminals. After 4 idle hours a terminal closes on its own. If the computer cannot tell whether anything runs, it treats the terminal as busy. A device that stays disconnected for seven days loses its terminals. Losing access ends them immediately.

Each device can open four terminals per workspace, and the computer can run 32 in total. At either limit, the oldest idle terminal belonging to the same person makes room first. At the workspace limit it must be one of those four. A terminal stays private to the device that opened it.

On Windows, Setup, Run and the archive script run in the shell of Git for Windows, so a repository's scripts do the same there as on a Mac or Linux. When a script ends or somebody presses Stop, everything it started ends with it. A terminal stays Windows' own.

On an organization's computer, Git in an agent's commands uses no login of the account that runs the host: no credential helper, `.netrc`, SSH key or agent, or Git settings of that account, and `gh` finds none of its logins. Public repositories can still be read. Pushing is the host's own Git action, with the access of the person who asked. On a personal computer Git works in an agent's commands as it does in a terminal there. This keeps a push from going out under the wrong name. It doesn't hide a login from a command written to look for one: an agent whose commands aren't sandboxed can read this account's files, on macOS a sandboxed command can read some Keychain items, and a login written into a repository's own settings stays usable. A turn that repeats a login from `gh`'s `hosts.yml`, `.git-credentials` or `.netrc` ends, as one that repeats a provider login does; a login kept only in the system's key store isn't covered.

On a person's own computer, `git` and `gh` use its repositories' projects on GitHub as that person, through Zeros' GitHub App: in agents' commands, in full terminals, in Run and in setup. The dialog that adds the computer names each of them, and one that comes later is asked about when you first work in it. Every program of yours there can push to that repository in your name, as in Cloud. A login the computer has of its own stays, and everything else on GitHub uses it. **Settings › GitHub** stops it for all your computers, and they lose access within a minute. By itself it ends 30 days after an app of yours last reached the computer.

On an enrolled computer, agents have one tool of the host's own, `open_pull_request`. A call shows the person who sent the message a card with the title, the text, the repository and the branches. Allow signs exactly these words on their device. The host then commits what Changes shows under their Git name and pushes the workspace's branch, and Zeros opens the pull request as them through the GitHub App. New files that Changes hides, such as `.env`, stay in the workspace, and the card and the agent name them. New files leave only with someone who may see them. The host never gets that right, and the agent sees no token. It needs Commit, Publish and the repository's GitHub project, as the Git button does. After 30 minutes without an answer the agent hears that nobody answered, and the work stays. If the workspace changed in the meantime, nothing is committed. During an unfinished merge or rebase nobody is asked.

Where a person's own computer has their GitHub access for the repository, an agent whose chat doesn't ask opens the pull request without a card, as it could with `git` and `gh` there. Accept Edits asks, and so does work that another place handed over.

Doctor and list inspect standard install locations without running any provider. For OpenCode they also honor the selected executable and detect the managed installation. Status runs the provider's own check in an isolated temporary working directory. A running host's check reads the logins its sessions use: it passes the host's HOME, CODEX_HOME, CLAUDE_CONFIG_DIR and XDG folders as a session gets them. A status check can contact the provider. Login starts an interactive provider command on the host. OpenCode's runs with `--standalone`, so it leaves no background OpenCode service running after it ends. Use a trusted installation. The provider stores its credentials under the host account. No controller receives those credentials or gains permission to use them from this command. The Cursor CLI login is separate from the SDK account selected in Zeros. Antigravity signs in only on the computer itself. On macOS its one login is in the Keychain, so a host uses the login that is there, and the command starts one only if there is none. On Linux a host has a login of its own.

For remote sessions, the host looks for each CLI in the standard locations, then on the host account's login-shell PATH without relative entries or entries inside the host profile or a repository. Claude's older `~/.claude/local` install is found too. A script runs under the interpreter its first line names, found on that PATH, and both are pinned. An npm Codex install runs its native binary. On Windows, an npm `.cmd` shim is never run: the host uses the native Codex binary it would start, or reports the CLI as not installed. A CLI that someone other than this account or root could change, or that sits in such a folder, is reported as in an untrusted location. On macOS, folders the `admin` group may write, as Homebrew leaves them, count as trusted, because every admin can already use sudo. Another account's Homebrew still belongs to that account, so for a host in a dedicated account, install each agent CLI into that account with the provider's own install script. If the host does not find an installation, `zeros agents use` chooses one. It must be an absolute path to an executable that only this account or root can change. The choice is saved privately in `~/.zeros-host/agents.json` and is read at the host's next check.

`zeros agents disallow` turns an agent off for every device and in every repository, and `allow` turns it on again. New messages to it are refused; a turn already running finishes. The rule is saved privately in `~/.zeros-host/agent-rules.json`. A device that may manage this computer's agents can set it too, with `hostAgents.allow`. While the file can be written by someone else or can't be read, no agent starts.

### Signing in from a controller

**On the computer itself.** The `hostAgents.*` operations take the host as their destination and need no workspace, so an empty computer can be signed in: `hostAgents.list`, `hostAgents.signIn` for a terminal (then `hostAgents.write`, `hostAgents.resize` and `hostAgents.terminal`), `hostAgents.signInLink` with `hostAgents.signInState`, and `hostAgents.signInCancel`. Who may use them is worked out when they are asked for and never stored in a grant: an organization's administrators on its computer, elsewhere the owner's own devices, and never a device limited to repositories without Run agent. Another device sees that a sign-in runs, and nothing else of it. The rest of this section applies to them too. The older operations below start from a workspace and stay for apps that don't know these.


The internal desktop service and development driver negotiate agent sessions with `session.capabilities`. Only an accepted session can send `AGENT_SIGN_IN` or see `lastSignIn`. The released desktop controller stays disabled. A controller with Run agent, Read, Edit and Terminal in a workspace's repository can then sign in to Claude Code, Codex or OpenCode for the host. The host opens a terminal that runs the provider's own login, which needs no browser on the host: `claude auth login` prints a link and asks for the code that page shows, `codex login --device-auth` prints a code to enter on the provider's page, and `opencode auth login --standalone` asks for a provider and its key or code. It runs the CLI sessions run, checked again just before it starts, in a new private folder. It gets the PATH and provider homes (HOME, CODEX_HOME, CLAUDE_CONFIG_DIR and the XDG folders) a session gets, no display, no provider key from the host's environment, and BROWSER always set to a program that does nothing (`/usr/bin/true` or `/bin/true`, else a script in its private folder). Claude Code opens its link through BROWSER on macOS too, and doesn't look `open` up on PATH, so no browser opens on the host. OpenCode signs in only at version 2.4.4. Windows hosts don't offer a sign-in from another device yet, and say so in their list of operations.

A sign-in is host-wide: the account then serves every controller with Run agent on this host, in every repository. One sign-in per provider runs at a time. Only the controller that opened it can see, read, type into, resize or close its terminal; opening it again returns the same terminal, and anyone else is told it is busy. Its output stays in memory and is dropped when the login exits. Once it ends, the host replaces the request digests its write receipts kept, which could give away each key typed, with a fixed marker, erasing the old bytes from host.db and its log; a retry of such a write is refused as changed. If the host stops abruptly first, those digests stay until the receipts are pruned. The host log names only the provider, the controller and the outcome. It ends when the login exits, after 10 minutes, when that controller's access changes, or when the host stops.

The outcome comes from the host's next check of the login, never from the login's exit code. `agents.list` reports it on the provider's row as `lastSignIn`: `signed-in`, `signed-out`, `keychain-locked` (Claude Code on macOS finished but saved no login, as happens when the login Keychain is locked for a host started over SSH), or `device-code-unavailable` (Codex refused its device-code sign-in, which a ChatGPT workspace admin can turn off).

Codex can also be signed in to without a terminal. `AGENT_SIGN_IN_LINK` (`{ provider: "codex" }`, with the same grants) starts Codex's own app-server device-code login, as the Local app's sign-in runs it, with the same pinned runtime, private folder and environment, and answers a sign-in id. The `agents.signIn` read then answers `starting`, then `waiting` with the link (only `https://auth.openai.com/codex/device`) and its one-time code, then `checking`, then `ended` with the outcome. Only the controller that started it is told any of it; anyone else, and anything from before a host restart, reads as ended with no outcome. `AGENT_SIGN_IN_CANCEL` ends it early. The code is never written to host.db, its receipts or the host log. A link sign-in and a terminal sign-in to the same provider count as one, and it ends the same ways a terminal sign-in does. Both need a session that negotiated agent sessions.

A host with the Cursor SDK can be signed in to Cursor the same way, `AGENT_SIGN_IN_LINK` with `{ provider: "cursor" }`. The host runs the SDK's own login (`Cursor.auth.login`) under its own Node with no browser, in the same private folder and environment, after checking the SDK's files again. It answers a link and no code: only `https://cursor.com/loginDeepControl`, with exactly its challenge, id, `mode=login` and `redirectTarget=sdk`. Whoever opens that link and signs in signs the host in, so the link is as secret as a code: it is never written to host.db, its receipts or the host log, and it is dropped when the login ends. Once the person finishes, the SDK saves an expiring key in its own store, `~/.cursor/sdk/auth.json` under the host account (mode 0600). `agents.list` reports Cursor as `configured` while that store holds an unexpired key for Cursor's own backend. Like the other provider logins, that file is hidden from sandboxed commands and watched by the credential tripwire. Cancelling ends the SDK's login, and nothing is saved.

## Internal standalone host

On the target OS and architecture, use Node 24 with the frozen dependencies to build a new private directory. The second command runs a portable smoke check from scratch with a temporary home.

```sh
node scripts/build-internal-host.mjs <new-private-directory>
node scripts/check-internal-host.mjs <private-directory>
```

Transfer the whole directory over a trusted channel and verify the printed SHA-256 of `zeros.cjs` independently before launch. Each internal build generates its own signing key and pins the public half in this launcher. It checks the platform and signed payloads before loading. The payloads include the agent process supervisor that every agent session's provider process starts under. A build with `ZEROS_INTERNAL_CURSOR=1` also signs Cursor's session host `cursor-host.cjs` with its SDK `cursor.cjs` and the SDK's own `cursor-rg` and, where Cursor ships one for the platform, `cursor-sandbox`; the host runs those files and no others for Cursor, and lists a packaged Cursor without `cursor-sandbox` as `unsupported-platform`. A launcher refuses a package missing any payload, and a host that can't find its supervisor or a Cursor file it was built with refuses to start and says so. This requires trusting the launcher. A replacement launcher could trust a different signing key. Keep these development bundles out of public distribution.

The target needs Node 24 and Git. Use `node --no-global-search-paths /absolute/path/zeros.cjs` for `zeros` below. A direct host on macOS or Linux starts with an owner-only profile and an interactive unlock. Keep the phrase private. Losing it requires a new profile and new pairings.

```sh
zeros host init --profile <new-absolute-folder>
zeros host start --profile <absolute-folder>
```

While the computer is plugged in, the host asks to prevent only sleep. The screen may turn off and lock as usual. On battery, the computer can sleep as usual.

On Linux, logind may refuse the sleep request when nobody is signed in. The host waits up to 10 seconds for confirmation. If the request fails, the host keeps serving, warns once and retries every 30 seconds while plugged in. While the sleep block is active, choosing Suspend may require administrator approval.

A host stops within about two seconds when its profile folder is unmounted, moved or replaced, without changing anything at that path. Restore the folder, then start the host again.

In a second terminal use the existing host repository and pairing commands. The restricted SSH command is `zeros host attach --profile <absolute-folder>` with absolute paths to the executable and launcher. It only reaches the controller socket. An optional `--terminal` on start enables the isolated backend for separately granted terminals. Linux requires Bubblewrap 0.8 or later at /usr/bin/bwrap: its isolation uses `--disable-userns`, which older releases, such as 0.6.1 on Ubuntu 22.04, reject. When the host starts with `--terminal`, it launches Bubblewrap once with that isolation in an empty private folder. If the launch fails, the host's console says why (missing, too old, locked by AppArmor as on Ubuntu 24.04 and newer, or unable to create user namespaces) and repeats it each start until fixed; a controller is only told terminals are unavailable. Files, Git and chats keep working meanwhile, and nothing is installed or replaced: install Bubblewrap yourself, or [use a private Bubblewrap](#use-a-private-bubblewrap-on-linux). On Windows direct SSH hosting is unavailable. Provisioning and Cloud device commands can run separately.

### Use a private Bubblewrap on Linux

Where the distribution's `/usr/bin/bwrap` is older than 0.8, install Bubblewrap 0.8 or later privately, without replacing the distribution's file, and record its path and an independently checked SHA-256 in the profile while the host is stopped:

```sh
zeros host bubblewrap set --profile <absolute-folder> --executable <absolute-path> --sha256 <digest>
zeros host bubblewrap status --profile <absolute-folder>
zeros host bubblewrap clear --profile <absolute-folder>
```

`set` refuses a path too long to record (the setting holds 4096 bytes), an executable reached through a link, one that you or root don't own, one that another account could change through write access to it or a folder above it, one whose digest doesn't match, and one that can't start the isolated shell. A refused `set` keeps the previous setting. Every start with `--terminal` (in a terminal, as a service or through Relay) checks the file the same way, and before each terminal or agent command confirms the file itself is unchanged. If a check fails, or the setting changes while the host is starting, terminals stay unavailable, and the host never falls back to `/usr/bin/bwrap`. Its console says why and what to run, and files, Git and chats keep working. `status` checks it now. `clear` returns to `/usr/bin/bwrap` from the next start. The setting is kept in the profile's private `bubblewrap.json`. Only these commands change it, and no controller can. The isolation is the same with either executable, and nothing is downloaded.

### Let somebody run programs without trusting them

On a Linux computer of an organization, someone you set to **Isolated** gets a terminal, Setup and Run in their own workspaces. All three share one closed space per workspace: it sees that checkout, a home folder of its own and the programs in `/usr`, and nothing else of this computer. It has at most half of the memory (8 GB at most) and 2,048 processes. Agents need trust.

```sh
zeros host spaces status --profile <absolute-folder>
zeros host people set <account> --project <project>=read,edit --isolated --preview <slot>/<lease> --profile <absolute-folder>
zeros host spaces allow packages.example.com --profile <absolute-folder>
zeros host spaces add-tools /opt/node --profile <absolute-folder>
```

- **`status`** names everything this computer lacks, with the commands to run. None of them needs a restart of the host, except where it says so. `zeros host doctor` shows the same.
- **The way out** is HTTPS to the usual package registries and to the names you allow, and nothing else: no other port, and no address in your own network. All of GitHub can be reached, so somebody can send their files there. Only the name is checked, so another site behind the same provider as an allowed one may be reachable too.
- **Private packages** need a sign-in that the space doesn't have. Someone can add their own in its home folder, which stays until the workspace is removed.
- **`add-tools`** puts a folder into every space, read-only, with its `bin` first in the path. It refuses folders that hold files only this account may read, such as sign-ins, and those that others can change. Each opening looks again, and leaves such a folder out.
- **What a space can still see:** the names of folders on this computer that lead to its own checkout, with the name of this account in them.
- **A space that takes too much ends:** more than 20 GB or two million files, the most of what is left when this computer has less than 10 GB or little memory free, or more than 500 requests to the internet a second. Its terminal says why. Files stay, and it opens again only when that person asks.
- **Once somebody isolated ran something in a workspace, it stays closed for everybody,** also when you trust them later: no agent and no full terminal there. Its files can still be read, committed and pushed. Make a new workspace from the branch to go on with an agent, after you have looked at what is in it.
- **Handing a workspace to somebody isolated** shows them every file in it, also ignored ones with keys.

### Store the unlock key

`host init` offers to store the profile's unlock key so the host can start without the phrase, as a startup service must after a reboot. Answer `y` to store it, or store it later while the host is stopped:

```sh
zeros host unlock-key store --profile <absolute-folder>
zeros host unlock-key status --profile <absolute-folder>
zeros host unlock-key remove --profile <absolute-folder>
```

`store` asks for the phrase once and refuses a phrase that does not open the profile. `status` names the storage and what it protects against:

- **keychain** (macOS): sealed by your login Keychain. Any program running as you on this Mac can start this host; a copy of the disk or a backup cannot.
- **dpapi** (Windows): sealed by Windows for your account, with the same protection.
- **systemd-creds-tpm2** (Linux with a TPM and systemd 256 or later): sealed by the machine's TPM for your account, with the same protection.
- **systemd-creds-host** (Linux, systemd 256 or later without a TPM): sealed by the machine's systemd host key. A copy of your files cannot start the host, but a full copy of the machine's disk can.
- **user-file** (any other Linux): kept in a file only your account can read. Any program running as you, an administrator, or anyone with a copy of the disk or a backup can start this host. The command says so when it stores the key.

The key never leaves the machine and is never printed. A stored key the profile refuses is removed, and the profile needs `unlock-key store` again. A profile that cannot be read, because its database is busy or damaged, keeps the key. Run `unlock-key remove` before deleting a profile folder: on macOS the Keychain item stays behind otherwise. Changing the phrase means storing the key again.

Add `--stored-unlock` to `host start` (direct or `--relay`) to start from the stored key. That start never asks for anything, so a startup service can run it, and its exit code says whether starting it again can help:

| Exit | Meaning | Restarted |
| --- | --- | --- |
| 0 | Stopped as asked | No |
| 1 | Failed | Yes |
| 2 | The command is wrong, or direct hosting on Windows | No |
| 4 | Relay no longer has this host's room | No |
| 5 | The CLI login ended; run `zeros login` again | No |
| 7 | No usable stored key; store it again | No |
| 8 | Needs the owner: a Relay room to reserve, or a profile that is damaged or fails its checks | No |
| 75 | Try again later: another process holds the profile, its database is busy, its folder is missing (as on a disk not mounted yet), the Keychain is locked, or the login could not renew yet | Yes |

A Relay start reserves a room only in a terminal: reserving signs in with the CLI login, which asks for its own phrase, so an unattended first start exits 8. `host start --relay` and `host remove-room` use the same exit codes without `--stored-unlock`. `remove-room --stored-unlock` reads the stored key instead of the host phrase but still asks for the CLI login's phrase.

### Start a host at sign-in or boot

With the unlock key stored, a host profile can start on its own: at sign-in on macOS and Windows, and at boot on Linux when lingering is on. Without lingering, Linux ends it when you sign out.

```sh
zeros host service enable --profile <absolute-folder> [--relay <origin>] [--terminal]
zeros host service status --profile <absolute-folder>
zeros host service stop --profile <absolute-folder>
zeros host service start --profile <absolute-folder>
zeros host service disable --profile <absolute-folder>
```

`enable` runs while the host is stopped. It records the Node executable and launcher it runs from, and refuses a launcher in a temporary folder, because a later restart could not find it. When a stable link resolves to the same executable, it records the link, so a package manager upgrade that replaces the versioned executable keeps the service working. It looks first for Homebrew's link for the running major (`/opt/homebrew/opt/node@24/bin/node`), then `/opt/homebrew/bin/node` or `/usr/local/bin/node`, then a `node` on `PATH`. A link is used only when each folder and link on its way belongs to you or root and no one else can change it; otherwise the executable itself is recorded. An executable in a temporary folder is refused, even through a link. The package runs on Node 24 only: `status` names a recorded executable that is gone, or one that now starts another major. Install Node 24 and run `enable` again. It then installs a LaunchAgent (macOS), a systemd user unit (Linux) or a logon task with limited rights and no saved password (Windows), and starts it. On Windows, the service needs `--relay`.

The service runs a supervisor that starts `host start … --stored-unlock` and reads only its exit code. It never handles the key. After a failure, a crash or exit 75, it starts the host again after 30 seconds, doubling the wait up to 10 minutes. A host that ran for 10 minutes starts the wait over. After a permanent exit (2, 4, 5, 6, 7 or 8 in the table above), the supervisor records why in the profile and stops. The service manager does not restart it, and the next sign-in or boot stays stopped. `status` shows the reason and the command that clears it, and `start` clears it. A second sign-in or a manual `host service run` leaves a running supervisor alone.

`stop` asks the supervisor to stop the host and waits until it has stopped. The host starts again at the next sign-in or boot, or with `start`. `disable` stops it, removes the service, and removes the stored key and the service settings, so starting the host needs the phrase again. A plain `zeros host stop` also ends the service until the next sign-in.

A profile on another disk is waited for:
- **Linux**: the unit requires the profile folder's mount.
- **macOS**: a volume under `/Volumes` does not exist until it mounts, so the supervisor keeps waiting, and `status` says the folder is not available.

A profile that exists but fails its checks exits 8 and stays stopped.

On Linux, enable lingering with `loginctl enable-linger` to start before you sign in and to go on after you sign out. A Linux without systemd starts nothing by itself: there `enable` and `start` run the service as a process of its own, and `status`, `stop` and `disable` work as elsewhere. The user manager takes a few seconds to start after that, and `enable` waits up to 10 seconds for it. Without a user session (for example over SSH without `XDG_RUNTIME_DIR`), `enable` explains what is missing.

On Linux with systemd, each agent, terminal, Setup and Run gets a memory group of its own inside the service. When memory runs out:
- **While it gets short**, the commands of the one whose commands hold most are marked for the kernel. It ends a marked command much more likely than an agent, but it still weighs the size: an agent that is larger than such a command by more than a fifth of the memory can end first.
- **When the computer stands still**, the host ends the biggest of these commands, only as many as it takes, and says so in `logs/service.log`. That needs less than 5% of the computer's memory available (at least 128 MB, at most 1 GB), swap used up (less than a tenth of it free, and less than that amount), and waiting for memory between two looks: programs of the service for 3% of the time, and any on the computer for 30%. A program that reads far more files than fit into memory can look like a freeze for two seconds, and a command can end then. The host itself is slow by then: it can take minutes or not succeed, and the kernel can be faster. Once memory is gone, the host reads all programs only every half minute, because its reading holds up the kernel. If an agent has given memory back since then and its command has taken as much, a command of the second largest group can end instead.
- **Otherwise** the kernel decides alone, as without groups. That is also so where it doesn't measure the waiting (`memory.pressure` in the service's group and `/proc/pressure/memory`).

An agent whose command ended goes on and sees that it failed. An MCP server counts as a command. The agent, a shell in a terminal, the program of Setup or Run and programs of another account don't. An agent started through a wrapper that gives it an input of its own counts as a command too. Where `systemd-oomd` acts, it ends one whole group, so that agent ends with its commands, and the others and the host go on. A `MemoryMax` on the service or the account counts for the marks. When it is reached, the kernel decides alone. This needs cgroup v2 and `Delegate=memory`, which the service sets for itself in `60-zeros-groups.conf` beside its unit. Without it, for example in a container, everything shares one group and `logs/service.log` says so.

On Windows, the logon task starts the supervisor through `zeros-start.exe`, a small program beside the installation's Node, so no window opens. An installation without that program opens a console window for a moment at each start. To change that, uninstall Zeros, install it again and rerun `enable`. The profile stays. Task Scheduler sees only the task's own process. `status` therefore finds the supervisor through its lock in the profile, and `stop` reaches it through a request file in the profile. A supervisor that crashes on Windows stays down until the next sign-in or `start`.

The supervisor logs to `logs/service.log` in the profile (1 MiB, three older files kept), and also to the journal on Linux and the unified log on macOS. It never logs the key or the phrase.

### Host through Relay with a Zeros account

A Relay host needs no inbound port. The first run uses the CLI login for a Dev preview to reserve a room for that account, then seals the room key in the profile under the unlock phrase. Later runs reconnect with the phrase alone.

```sh
zeros login --preview <slot>/<lease>
zeros host start --relay <origin> --profile <absolute-folder> --preview <slot>/<lease> --repository <id>=<absolute-folder> --grant read,edit
```

The account must hold the developer or platform owner role on that preview, and the Relay must bind the preview's issuer keys. A staff session reads them from `GET /v1/remote-hosts/relay/issuer`. Each account holds at most ten rooms and thirty reservations an hour. Rooms are staging rooms and end at the Relay's run deadline. `http://127.0.0.1:<port>` reaches a local Relay running the staging environment with the same keys.

With `--repository` the run prints a pairing invitation for one device, valid for 10 minutes. When the device asks to pair, compare the code it shows, then type that code to grant each listed repository the `--grant` capabilities (read by default). Press Enter or a different code to refuse. A new invitation follows each outcome. Stop with Ctrl-C.

On a computer already serving Relay, run `zeros host invite` in a terminal and paste the single invitation into Add machine on the Mac. If the Zeros app and a separate host both serve this Mac, choose `zeros host invite --app` for the app or `zeros host invite --profile <absolute-folder>` for the separate host. The command identifies the selected host before printing the invitation. The app asks only for the code and uses the personal projects selected in Machines for the owner’s other computers. On a personal computer, choose approved repository IDs and capabilities. Enter `=` to repeat a displayed choice. On an organization computer the signed project directory decides access. Type the Mac’s code on the host to approve that device. Cancelling before approval gives it no access. Treat the invitation as private.

A running Relay host also opens the owner-only admin channel that `host start` uses. From another terminal of the same user, `zeros host status`, `zeros host stop`, the grant and repository commands and `zeros host workspaces` reach it. Its admin requests `relay.invite` (with an optional `mode` of `pair` or `reentry`), `relay.review`, `relay.approve` and `relay.refuse` take the same pairing steps as this terminal: approval needs the device's confirmed request and its code, and one wrong code refuses the request. A request answered there withdraws this terminal's prompt.

On Windows the channel is a named pipe with a random name for each run. The name and the run's token are published only in `runtime\admin\endpoint` inside the private profile folder, whose access list admits this user alone, and the CLI checks that list before it reads them. No other process can create that pipe name while the host runs. Windows lets other accounts open a pipe read-only: such a connection can send no request, receives nothing and is closed after 10 seconds. Requests prove the token instead of sending it, and the CLI accepts only replies that prove it back, so a pipe someone else creates under an old name after the host stops is refused. Each admin command on Windows checks two access lists with PowerShell, the profile's and the endpoint's, which takes about a second each. To check this with a second local account, follow [the Windows admin channel check](__tests__/windows-admin/README.md).

A lost connection is retried after 1, 3 and 9 seconds, then every 30 seconds. When Relay refuses the host twice in the same way, the wait grows from a minute to an hour, and lost connections in between do not shorten it, so a refused host costs Relay at most about 45 requests on its first day and 30 on each later one. When Relay's clock shows this computer's clock is outside what it accepts, the run says so once.

A room expires after 30 idle days unless a paired device's re-entry pass lasts longer. If Relay no longer has the room, the run stops with exit code 4 and makes no further requests. Start it again with `--preview <slot>/<lease>` and a current `zeros login` to register the same room ID and key. The new registration starts a new room epoch, so devices paired before then can no longer use their passes, except a recovery pass. A host keeps the ID, epoch and expiry of each recovery pass it issued, and after each connection to a room registered again it signs them again with the room key and restores them, ten a second at most. It skips any pass within an hour of its expiry, retires one the room refuses as expired, invalid or revoked, and waits 30 seconds, doubling to 10 minutes, after a full room. Its log names only how many passes it restored or had refused. A device session that negotiates `relay-recovery` may ask the running host for its recovery pass (`relay.recoveryPass`) while the host's room keeps them, naming the pass it holds. While that pass is the device's live one and lasts more than 30 more days, or as long as the grant, the host answers that it is current, with no new pass and no Relay write. Otherwise the answer is a new pass, for a year and never past the device's grant, at most one every 10 minutes per device, and the host revokes the device's previous one in the room. The 10 minutes count from each new pass the host starts to issue, so a device whose request failed waits up to 10 minutes, or for a host restart, before it can get one. A revoke the room misses is sent again before the next pass is issued. A new pair after admission never revokes it. Revoking the device or removing its Relay carrier does. The pass admits only the device key it was issued to. Admission on it gives a welcome with a new pair, as a re-entry pass does. A controller asks at every session start, so an answer it lost, after which it still holds a pass the host already replaced, is put right by its next session. It keeps the pass in its own sealed file beside the pair, removed with the Relay route or the pairing, never when the room refuses it: between a new registration and the host's restore the room does not know it yet. When the room refuses both passes of its pair, or both have ended, it presents the recovery pass once per Connect and keeps the new pair from the welcome. The desktop app and the development driver ask for one; releases up to 0.1.32 do not. While the host runs, `zeros host invite --reentry --profile <absolute-folder>` prints a re-entry invitation, valid for 10 minutes; paste it into a paired device's pairing screen. Only a device this host already knows can use it: it keeps its grant and receives new passes, and nobody approves it at the host. Run it once for each device. A device the host does not know is refused, and a revoked or expired grant stays ended.

To free one of the account's rooms, stop the host and run `zeros host remove-room --relay <origin> --profile <absolute-folder> --preview <slot>/<lease>`. Devices paired through that room can no longer reach the host. If Relay already forgot the room, the command only removes the profile's record of it; a room Relay still keeps for another login is left alone. A later start with `--preview` reserves a new room and needs new pairings.

To open a hosted Dev preview on a Mac with Local and SSH host support, use `ZEROS_CHANNEL=dev ZEROS_INTERNAL_DIRECT_HOSTS=1 pnpm electron:dev --env <slot>/<lease>`. The launcher uses the selected controller for the build and starts isolated copies without forwarding the build settings. The same two variables work with `pnpm electron:compile` for a standalone build.

To include Relay, replace `ZEROS_INTERNAL_DIRECT_HOSTS=1` with either `ZEROS_INTERNAL_RELAY_PORT=<port>` for a loopback Dev Relay or `ZEROS_INTERNAL_RELAY_ORIGIN=<staging origin>` for the dedicated staging Worker. Choose one. These options do not deploy a Worker. The account, window, role, feature and pairing checks still apply. Without an option the build omits the controller. Release builds reject all three options.

## Resume a verified Dev Cloud mirror

A continuous mirror seals a checkpoint under the current CLI login's unlock phrase; add `--remember` to do the same with `--once`. On a later run add `--resume`, keeping the same preview, account, workspace and physical directory. A successful resume still requires fresh server authorization. It never restores a saved access grant.

A resumed mirror replaces the same folder's earlier run of this CLI login, for example after a crash, and that run stops at its next grant. A run that stopped before its new folder existed is replaced the same way, with or without `--resume`. A run that stopped after creating its folder but before the mirror saved its first state there is resumed with `--resume` or `--service`, provided the folder is the same physical directory and holds only the mirror's own `.zeros-sync` metadata; otherwise choose a new folder. A mirror that may not read or write its folder or its `.zeros-sync` metadata stops and names the path, without downloading over the folder or resealing its checkpoint. An entry it may not reach is named once as not readable or writable, keeps its record and is retried on each pull, while the rest keeps syncing. A mirror never sends local changes to the workspace. On macOS a service has no privacy access to Desktop, Documents, Downloads, iCloud Drive or removable volumes: allow it under System Settings › Privacy & Security, or choose another folder. A stop after the first checkpoint is sealed but before the first state is written also resumes. A mirror is listed only in its own workspace's devices and never receives local commands. It counts toward the account's 20 devices while it syncs and for 7 days after it last enrolled; at the limit the CLI says so. Any other second mirror of the workspace under this login is refused while the first one is in use; stop it, or run `zeros disconnect --cloud <workspace-id> --preview <slot>/<lease>` first.

Existing folders without a checkpoint are refused. If the folder was copied, the metadata changed unexpectedly, or the phrase changed, start again in a new folder. Keep local changes separately. This command runs in the foreground until stopped and asks for the unlock phrase on every start.

A run of a mirror, including `--once`, holds a lock in the CLI login's private folder from before it enrolls until it exits. Another run of the same folder under the same CLI login, from a terminal or a service, is refused while it holds it, and never takes over the running one: "This mirror is already running in process <pid>. Stop it first." A `--service` run exits 75, so its service manager tries again later. A crashed run's lock is retired at the next start, which then replaces its registration. `zeros disconnect --cloud` takes no lock, and the running mirror stops at its next grant.

## Run a Dev Cloud mirror as a service

`--service` runs a continuous mirror for a service manager, which starts the command; it takes no other option.

```sh
zeros connect --cloud <workspace-id> --preview <slot>/<lease> --folder <absolute-folder> --service
```

The first start enrolls the new folder, as a continuous mirror does. A stop (SIGTERM or Ctrl-C) leaves its registration open, so a reboot does not disconnect it. Each later start resumes the folder and proves the sealed registration: it may renew the registration only while it is open, never revoked and held by this CLI login, or by this account's login before it when that one ran out by itself in the last 90 days. After a Disconnect from the app or `zeros disconnect --cloud`, or a replacement, the next start stops without enrolling again. Add `--stored-unlock` after storing the CLI login key so a start never asks for the phrase.

Once syncing, a service mirror prints `Cloud mirror connected.` A supervisor that starts it may add `--stop-on-stdin-close` after `--service`, which requires `--stored-unlock`. The mirror then reads and discards stdin, and stops when stdin ends, closes or fails, exactly as on SIGTERM: exit 0 with its registration open. Use it where there is no SIGTERM (Windows), and so that a mirror whose supervisor died stops too. Without the flag stdin is ignored, so a service manager that gives stdin `/dev/null` is unaffected.

A supervisor can follow whether the mirror is syncing from whole status lines: `Cloud mirror interrupted. Retrying.` or `Cloud workspace is not running. Waiting for it to start.` when it stops syncing, and `Cloud mirror resumed.` when it syncs again.

Exit codes (shared with the host service):

| Code | Meaning | Restart |
| --- | --- | --- |
| 0 | Stopped by a signal, or by the end of stdin with `--stop-on-stdin-close` | No |
| 1 | Any other failure | With back-off |
| 2 | Bad arguments | No |
| 5 | Sign in again: the login was signed out, expired or ended | No, until `zeros login` |
| 6 | Ended: disconnected, replaced, revoked, or no access to the workspace | No |
| 7 | `--stored-unlock` without a usable CLI login key | No, until it is stored again |
| 8 | Needs the owner: the folder or its metadata changed or cannot be read, its record cannot be opened, the workspace exceeds sync limits, has several repositories that this Zeros cannot list, or changed between one and several, or the account is at the device limit | No |
| 75 | Try later: network, a server error or rate limit, a workspace runtime due an update, a busy login or folder, a secret store not ready yet | With back-off |

Without `--service` every failure exits with 1, as before.

### Start a mirror at sign-in or boot

With the CLI login key stored, a mirror can run as a service: at sign-in on macOS and Windows, and at boot on Linux when lingering is on. Without lingering, Linux ends it when you sign out.

```sh
zeros mirror service enable --cloud <workspace-id> --preview <slot>/<lease> --folder <absolute-folder>
zeros mirror service status --cloud <workspace-id> --folder <absolute-folder>
zeros mirror service stop --cloud <workspace-id> --folder <absolute-folder>
zeros mirror service start --cloud <workspace-id> --folder <absolute-folder>
zeros mirror service disable --cloud <workspace-id> --folder <absolute-folder>
```

Each workspace and folder has one service, whichever way the folder is spelled: it is named by the folder's real path, as the mirror's own records are. A service only resumes a mirror; it never creates a folder or downloads into an empty one. So connect the folder once in a terminal first (`zeros connect --cloud … --folder <new-folder> --service`), then stop it. Without `--service`, stopping it disconnects the mirror, and a service never takes up a disconnected one. `enable` refuses a folder that is not this workspace's mirror for this CLI login, as its `.zeros-sync/root.json` or, for a workspace of several repositories, its `.zeros-sync-project.json` names it (a folder holding both is refused), refuses while a `zeros connect` of that folder runs outside the service, naming its process (so does `start`), refuses until `zeros login unlock-key store` has stored the key, and refuses a launcher or folder in a temporary folder. It records the preview, the Node executable (through a stable link, as for a host) and the launcher, installs a LaunchAgent, a systemd user unit or a logon task, as for a host, and starts it. The definition names the service only by its label. Running `enable` again with another preview updates the same service.

The service runs a supervisor that starts `connect --cloud … --service --stop-on-stdin-close --stored-unlock` and reads only its output and exit code. Restarts, back-off and permanent stops follow the table above and the host service: after exit 2, 5, 6, 7 or 8 the reason and the next command are recorded in the log and shown by `status`, and the mirror stays stopped until `start`. After exit 6 the mirror was disconnected: remove its service with `disable`. After exit 5, run `zeros login`, then `start`. `status` exits 0 only while the supervisor's current mirror last printed `Cloud mirror connected.` or `Cloud mirror resumed.`, and 3 otherwise, including while it prints `Cloud mirror syncing.` during its first pull, after `Cloud mirror interrupted. Retrying.` or while it waits for a stopped workspace; a file left by a run before a power loss does not count. `zeros update` stops and restarts mirror services with host services; see the update steps in [internal-release.md](internal-release.md).

`stop` ends the mirror's stdin, on every platform: it stops in order, keeps its registration, and is ended after 30 seconds if it has not stopped. It starts again at the next sign-in or boot, or with `start`. A supervisor that is killed closes the pipe as well, so its mirror stops too. `disable` removes the service and its settings and keeps the registration and the folder. It also removes the CLI login's stored key when no other service under this home uses that login, and says so; otherwise it keeps the key and says how many services still use it. An `enable` or `disable` of any service under this home waits for one in progress, up to 10 seconds, so an `enable` never leaves a service without its settings or its key. To end the mirror, run `zeros disconnect --cloud`.

The settings, lock, stop record, readiness and `logs/service.log` live in a private folder under `.zeros-cli-dev/services/`, because the mirror folder's metadata must stay unchanged. A folder on another disk is waited for: the Linux unit requires its mount, and the supervisor waits until the folder and its metadata exist, while `status` names the missing folder. On Linux, enable lingering as for a host.

On macOS a LaunchAgent cannot read Desktop, Documents, Downloads, iCloud Drive or removable volumes without a privacy grant, even when the same folder works from Terminal. Keep a service mirror elsewhere in the home folder.

To check it with the platform's service manager, see `scripts/check-internal-mirror-service.mjs`.

## Synchronize selected Cloud files to another workspace

This Dev command runs under the signed-in creator's two editor connections. It requires two running single-repository workspaces in the same organization and preview. Start with matching UTF-8 text in each checkout at the same relative path. The maximum size is 96 KiB per file.

```sh
zeros connect --cloud <source-id> --preview <slot>/<lease> --to-cloud <destination-id> --file src/example.ts --file src/types.ts
```

Repeat `--file` for up to eight distinct, non-sensitive paths. The CLI checks every selected file for conflicts before starting a pass. Each write has its own checkpoint. A disconnection or a concurrent edit can interrupt a pass after some files have been saved. After a conflict, resolve it and rerun the same command. Files that already match need no write.

The CLI checks every 30 seconds while running. Add `--once` for a single cycle. It stores the encrypted digest of the last confirmed version. After a lost reply the next run accepts matching files. If the source moved again before confirmation, reconcile the two copies manually. Both workers must support exact UTF-8 reads and the destination must support guarded publication. Older versions refuse the transfer. The destination briefly moves aside the previous file and installs the incoming file without replacing any intervening edit. After an interruption or a second writer, check the same folder for a hidden `.zeros-write-*.previous` recovery file before continuing. While running it renews the CLI login, renews each editor connection in place before its sign-in token ends in a shared workspace (reconnecting quietly if the relay ends a connection that lasted at least 30 seconds at that time), and retries a disconnection, sleep, a lapsed login, a rate limit or an unavailable service after 1, 3, 10 and 30 seconds, then every minute, or after the Retry-After Zeros sends (at most five minutes). A stopped workspace is checked every minute. The next pass then reconnects both editors and continues from the confirmed checkpoints. It stops on divergence, a missing file, a worker error, an archived workspace or a change of owner or organization. Reconcile a conflict manually and restart the command. It never wakes either workspace or grants a passive receiver write access.

### Link files on the server

Where a Dev preview offers file links, Zeros copies files between two of your own personal Cloud workspaces itself, so nothing needs to keep running on this computer:

```sh
zeros link create --from <source-id> --to <destination-id> docs/plan.md --folder src/shared --preview <slot>/<lease>
zeros link list --preview <slot>/<lease>
zeros link status|pause|resume|remove <link-id> --preview <slot>/<lease>
zeros link paths <link-id> --add <path> --remove <path> --add-folder <path> --remove-folder <path> --preview <slot>/<lease>
```

A link copies up to 500 text files of up to 2 MB each, one way, about once a minute while both workspaces run. It never wakes either one. For a workspace of several repositories, name the repository by its folder with `--from-repository` or `--to-repository`. A linked folder brings the files Git tracks or would add, follows new ones, and leaves out everything Git ignores, hidden files, `node_modules` and files named like secrets. A folder that would take the link past 500 files is left out whole until it fits.

The first copy creates missing files, and replaces a file that is still exactly what the source's branch began with. Any other destination file that differs, or that you change later, is never overwritten: `zeros link status` lists it with any other file that can't be copied and the reason, and the rest go on. Make both files equal, or delete the one at the destination, and it is copied again. Deleting a source file is never copied, and with links both ways a deleted file stays deleted until the other one changes. Removing a link keeps the files already copied.

## Installed-host integration checks

Run these on disposable profiles. The Relay check uses local workerd, a signed build of the actual CLI, an inherited control channel and an in-memory test key sealer. It opens no controller or admin socket. It pairs, creates and edits a workspace, verifies restart and revokes the device.

```sh
ZEROS_TEST_INSTALLED_RELAY=1 pnpm test:git installed-relay.test.ts
ZEROS_TEST_INSTALLED_SSH=1 pnpm test:git installed-ssh.test.ts
```

The SSH test requires Linux and loopback sshd. To exercise the terminal with Relay, add `ZEROS_INSTALLED_TERMINAL=1` and the prerequisites in [terminal checks](terminal-proof.md). A private Linux build of Bubblewrap may be supplied with `ZEROS_TEST_BWRAP`. Windows requires the x64 Framework C# compiler. Its native helper serves only checkouts in the `workspaces` folder of a private host profile and refuses other folders.

### Remote Git checks

The Linux installed Relay test uses a disposable smart HTTP server on loopback. The host stays offline for Git transfers unless its parent explicitly configures publication for the paired controller, profile, grant epoch, repository, workspace and binding generation. The parent selects the target, either that loopback fixture or an exact GitHub project with a host-held token. The controller cannot configure a remote, choose a branch or force a push.

Both fetch and push require Read and Publish. On a person's own computer whose repository has a GitHub project, both use the checked-out branch's own name, or the branch a workspace continues, and Git follows it after the first push. Everywhere else, and for a branch that is on GitHub under it already, the name is `zeros/<workspace-id>`. An app names the branch it saw, and nothing is sent when another one is checked out since. Push compares the expected commit on each side and verifies ancestry before sending. Check the remote tip after an unknown result. Never automatically retry a push. Merge accepts only a clean fast-forward to the exact fetched commit and requires Read, Edit and Commit locally. Divergence needs manual reconciliation.

### One-turn Cursor Auto check

Only the internal build with `ZEROS_INTERNAL_CURSOR=1` includes the separate signed Cursor SDK payload. The trusted host launcher must send the key as a buffer over its inherited startup channel. Never pass it in command arguments or give it to the controller. Use a disposable home, a private temporary directory and an empty environment except for required OS paths in the host child.

The host permits one SDK send per provisioned instance, with Auto, transport retries off, no external MCP servers or built-in file or shell tools, and one isolated workspace command. The device requires Run agent, Read, Edit and Terminal. The SDK limits steps and output but cannot enforce a dollar ceiling. Obtain separate operator approval for any paid turn.

### Internal Claude and Codex checks

Build with `ZEROS_INTERNAL_CLAUDE=1` or `ZEROS_INTERNAL_CODEX=1` to include the corresponding pinned runtime. Use a new package directory. The host's Claude Code and Codex sessions run it as the packaged runtime, with the host account's own login, as described in [Host diagnostics and provider sign-in](#host-diagnostics-and-provider-sign-in). A paid turn is an ordinary session turn on a disposable checkout. Live calls require owner approval.

This Linux and macOS check runs the pinned Claude Code as a session on a child host, against a synthetic local model. It uses no provider login. The controller allows the one edit the model asks for, through Relay, and reads it back. On macOS use `ZEROS_TEST_MAC_SHELL=1` in place of `ZEROS_TEST_BWRAP`.

```sh
ZEROS_TEST_CLAUDE_SDK=1 ZEROS_TEST_BWRAP=/usr/bin/bwrap pnpm test:git child-workspace.test.ts
```

`ZEROS_TEST_CLAUDE_SDK=1 pnpm test:git host-claude-plan.test.ts` runs a host chat's plan through the pinned Claude Code in the same way. The test approves the plan and denies the edit that follows it. It checks that Claude itself returns to Default, that the edit still asks, and that the checkout stays unchanged.

### Windows managed OpenCode check

On Windows x64, verify the public `@opencode/cli-windows-x64` 2.4.4 archive against its registry integrity and run these checks in a disposable private worktree.

```powershell
$env:ZEROS_TEST_OPENCODE_WINDOWS_ARCHIVE = "<absolute path to cli-windows-x64-2.4.4.tgz>"
pnpm test:git apps/desktop/src/engine/host/__tests__/windows-opencode-install.test.ts
```

The test serves that archive in place of the registry, then runs the real `tar.exe`, access-list checks and `opencode.exe --version`. It covers install and reuse, a corrupted download, a changed `opencode.exe`, loosened or pre-existing storage, and an older version beside the current one. Check for zero skips.

The installed Relay check exercises the same archive through the desktop service. It uses a private test account and a scripted local model to verify tool approval, denial, cancellation and history after a host restart. Run it on an isolated host without a preinstalled OpenCode.

```powershell
$env:ZEROS_TEST_RELAY_OPENCODE_ARCHIVE = $env:ZEROS_TEST_OPENCODE_WINDOWS_ARCHIVE
pnpm test:git apps/desktop/electron/remote-hosts/__tests__/installed-relay.test.ts -t "resumes managed OpenCode"
```

### Internal Antigravity check

The parent pins an Antigravity CLI the owner installed, by absolute path and SHA-256, and sends the owner's Gemini API key over the inherited startup channel. The host never uses a Google sign-in, a Keychain item or the owner's Antigravity profile. Each turn gets a private home and profile and an empty working directory marked as its own repository, so rules, skills and hooks from folders above it never load. A hook in that profile refuses all of Antigravity's own tools, including web search and schedules. A permission request, a completed tool or a reply that repeats the key ends the turn unanswered. Workspace commands go only through the host's isolated command backend, one per launch, with the same grants as Claude and Codex. macOS and Linux only. Live calls require owner approval.

Set `ZEROS_TEST_ANTIGRAVITY_CLI` to a verified 1.5.23 CLI to run it against a synthetic local model:

```sh
ZEROS_TEST_ANTIGRAVITY_CLI=<absolute path> pnpm test:git installed-agent.test.ts installed-antigravity.test.ts
```
