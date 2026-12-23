# Gate 2 two-Mac test (development only)

This guide drives the real SSH path from Terminal on two Macs. It needs no app UI.
Everything here runs from a source checkout. None of it is in a shipped build.

- The **host Mac** serves a disposable fixture profile with a fixture provider.
- The **controller Mac** runs the test driver (`driver/entry.ts`) against its own driver profile. The driver's sealing key lives in your default Keychain (normally the login Keychain).

Your own Zeros app, its profiles and its Keychain items are not touched.

The steps run in order. Native evidence (sections 1 and 2) comes before any SSH setup: if it fails or is inconclusive, stop there.

## 0. Both Macs

- Use the same commit of this repository, with Node `>=22.18.0` and pnpm `10.28.0`. Run `pnpm install` in the checkout.
- Run every command from the checkout root, in zsh or bash.
- Make one fresh proof folder per Mac. `mktemp` makes a new, empty folder each time, so nothing already on the Mac is reused or overwritten. Don't start the folder's name with `zeros`: the profile checks refuse a folder in your home whose name starts with `zeros`, since it could be a Zeros desktop folder.

```sh
P=$(mktemp -d "$HOME/remote-proof.XXXXXX") && echo "proof folder: $P" || echo "STOP: no proof folder was made"
```

If it prints `STOP`, or any command below fails, stop there: don't go on to the next step. Every path below is inside `$P`. Keep the printed path. If you open a new Terminal tab, set `P` again to that same path.

## 1. Host Mac: native suites

```sh
pnpm vitest run apps/desktop/src/engine/host apps/desktop/src/engine/transport/__tests__/remote-host*.test.ts
```

All must pass. Note the commit (`git rev-parse HEAD`), `sw_vers -productVersion` and `uname -m`.

## 2. Host Mac: offline evidence (SIP stays on)

This shows that the host, the attach helper and every Git child they start make no network connection and open no listener. It runs before Remote Login is turned on.

1. Save the Mac's listening sockets before the run:

   ```sh
   sudo lsof -nP -iTCP -sTCP:LISTEN -iUDP > "$P/listeners-before.txt"
   ```

   In one tab, start a watch on network calls by command name, so short-lived Git children are covered from their first call:

   ```sh
   sudo fs_usage -w -f network node git git-remote-http git-remote-https ssh > "$P/fs_usage.txt"
   ```

   Git's HTTPS helper runs as `git-remote-http` (`git-remote-https` is a link to it), so both names are watched.

2. In a second tab, while the watch runs, first run a suite that starts no host (the baseline: the test runner's own calls), then the host process proof suite. Run Vitest from `node_modules/.bin`, not through `npx` or `pnpm`, which make network calls of their own. Note the time before and after each, in local time, which is what `fs_usage` prints:

   ```sh
   date +%T; ./node_modules/.bin/vitest run apps/desktop/src/engine/host/__tests__/host-pairing.test.ts; date +%T
   date +%T; ./node_modules/.bin/vitest run apps/desktop/src/engine/host/__tests__/host-network.test.ts apps/desktop/src/engine/host/__tests__/host-serve.test.ts apps/desktop/src/engine/host/__tests__/host-attach.test.ts; date +%T
   ```

   The runner itself makes one name lookup (to mDNSResponder) in each window. The host suite's window must show nothing beyond the baseline.

3. Run the five positive controls in the same second tab. Each must show up in `fs_usage.txt`; if any does not, the watch can't see that kind of call and the evidence is **inconclusive**:

   ```sh
   node -e 'require("net").connect(443, "example.com").on("connect", s => process.exit(0)).on("error", () => process.exit(0))'   # outbound TCP connect
   node -e 'require("dns").resolve4("example.com", () => process.exit(0))'                                                        # DNS query (lookup() may answer from a cache)
   node -e 'const s = require("net").createServer().listen(0, "127.0.0.1", () => s.close())'                                     # TCP listener
   node -e 'const s = require("dgram").createSocket("udp4"); s.send("x", 9, "127.0.0.1", () => s.close())'                        # UDP send
   git ls-remote https://example.com/none.git 2>/dev/null; true                                                                     # a Git child's connect
   ```

4. Stop the watch with Ctrl-C in its own tab. Don't signal every `fs_usage` on the Mac, only this recording. Then save the listening sockets again and compare:

   ```sh
   sudo lsof -nP -iTCP -sTCP:LISTEN -iUDP > "$P/listeners-after.txt"
   diff "$P/listeners-before.txt" "$P/listeners-after.txt"
   ```

   In `fs_usage.txt`, the controls appear and the suite's host, helper and Git processes show no `connect`, `bind`/`listen` on a TCP or UDP socket, or `sendto`. Their only sockets are the host's private Unix sockets. The `diff` shows no new listener left by the suites (a line that differs only by an unrelated app's process is fine; name it in the notes).

## 3. Host Mac: profile, host and repository

```sh
export ZEROS_REMOTE_DRIVER=1
# A disposable repository with a tracked README.md, in the new proof folder.
mkdir "$P/repo" && git -C "$P/repo" init -q -b main && echo x > "$P/repo/README.md" \
  && git -C "$P/repo" add README.md && git -C "$P/repo" commit -qm x
node --import tsx apps/desktop/src/engine/host/fixture-entry.ts init --profile "$P/host"
```

Start the host in its own tab and leave it running. A fresh profile can only approve a repository once the host has started.

```sh
ZEROS_HOST_DEVICE_ADMISSION=1 node --import tsx apps/desktop/src/cli.ts host start --profile "$P/host"
```

No `origin` remote is required. When a workspace create fails, the host prints one `host-diagnostic` JSON line to its error output with the operation id, the stage (`reserve`, `engine-create` or `bind`), a known error code (or `UNEXPECTED`, never the error's text) and the outcome. The controller sees one of two outcomes:

- `host-operation-failed`: nothing was created.
- `outcome-unknown`: the create or its record could not be confirmed. The host tries to reconcile the reservation at its next start, but the operation keeps reporting `outcome-unknown` either way, and a reservation the host can't verify may stay unresolved.

In another tab, approve the repository:

```sh
node --import tsx apps/desktop/src/cli.ts host repositories approve web "$P/repo" --profile "$P/host"
```

Note whether Remote Login is on now (`sudo systemsetup -getremotelogin`), so cleanup can put it back. Then turn it on for your user in System Settings → General → Sharing.

## 4. Controller Mac: a dedicated SSH key

```sh
ssh-keygen -t ed25519 -f "$P/zeros_driver_ed25519" -C zeros-driver
ssh-add -t 4h "$P/zeros_driver_ed25519"
```

The passphrase is not stored anywhere: the agent forgets the key after 4 hours or at logout. The driver reads only the `.pub` file. Copy `zeros_driver_ed25519.pub` to the host Mac's `$P`.

## 5. Host Mac: enroll the key

```sh
node --import tsx apps/desktop/src/engine/host/fixture-entry.ts enroll --profile "$P/host" --key "$P/zeros_driver_ed25519.pub" > "$P/enroll.json" && cat "$P/enroll.json"
```

This saves and prints `{"type":"authorized-key","line":"restrict,command=…"}`.

1. Back up `~/.ssh/authorized_keys` to `$P/authorized_keys.before` (or note that it didn't exist).
2. Append the JSON-decoded `line` value to it, as one line. Decode it rather than copy it by hand: the forced command holds quotes that must stay exactly as written:

   ```sh
   node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).line + "\n")' "$P/enroll.json" >> ~/.ssh/authorized_keys
   ```

The forced command runs only this checkout's attach helper for this profile. It ignores whatever the controller asks to run. `enroll` refuses a path holding a double quote or a control character.

The line names the exact `node` binary that ran `enroll`. With Homebrew that is a versioned path such as `/opt/homebrew/Cellar/node@24/<version>/bin/node`, which a `brew upgrade` removes. After upgrading Node, remove the old line and enroll the key again.

## 6. Controller Mac: driver profile, scan, pair

```sh
export ZEROS_REMOTE_DRIVER=1 ZEROS_REMOTE_LIVE_ADMISSION=1
zr() { node --import tsx apps/desktop/electron/remote-hosts/driver/entry.ts "$@"; }
zr init --profile "$P/controller"
zr scan --profile "$P/controller" --host <host>.local
```

`init` stores a new key in your default Keychain (normally the login Keychain) and may ask for permission. The profile is usable only once `init` printed `initialized`. A missing Keychain item blocks the profile; it is never silently replaced.

Compare the scanned `ssh-ed25519` fingerprint with the host's own key. On the host Mac, run `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`. Stop if the two differ.

Start the pairing:

```sh
zr pair --profile "$P/controller" --user <host user> --host <host>.local \
  --identity "$P/zeros_driver_ed25519.pub" --host-key "ssh-ed25519 <key from scan>" --name "Controller Mac"
```

The driver prints `code` and asks you to confirm. Type `yes` to send the confirmation.

Then, on the host Mac:

1. Run `node --import tsx apps/desktop/src/cli.ts host pairing review --profile "$P/host"`.
2. Type the same code.
3. Grant `read create-workspace run-agent edit`.
4. Answer `yes`.

Read access includes all existing and future remote workspaces, tracked files, Git history, conversations and diffs in this repository, including those created by other paired devices. The review prints this right after the capability list, and the driver's `paired` line carries it as `readScope`.

The controller prints `paired` with the host id. `zr hosts --profile "$P/controller"` lists it.

## 7. Controller Mac: one long connection

```sh
zr connect <host-id> --profile "$P/controller"
```

Wait for `connected`, then type one JSON command per line. The driver and the internal desktop service announce agent sessions after admission. The driver's `connected` message reports `agentSessions: true` when the host accepted them, and events then include a provider's activity (`update`) and every stop reason. It also announces `relay-recovery`: on a pairing with a Relay route, the driver asks the host at each session start for the pairing's Relay recovery pass, naming the one it holds, and seals a new one beside its pair, which lets it back in after the host's room was registered again. Each reply is `{"type":"response","id":…}`. Events and syncs print as they arrive. Ids are lower-case UUIDs: make a chat id with `uuidgen | tr A-F a-f`.

```json
{"id":1,"op":"operate","operation":"workspace.create","destination":{"repository":"web"},"params":{}}
{"id":2,"op":"operate","operation":"chats.upsert","destination":{"workspace":"<workspaceId>"},"params":{"chat":{"chatId":"<chatId>"}}}
{"id":3,"op":"operate","operation":"AGENT_PROMPT","destination":{"workspace":"<workspaceId>"},"params":{"chatId":"<chatId>","prompt":"fix it"}}
{"id":4,"op":"answer","requestId":"<requestId of the permission event>","decision":"allow"}
```

Wait for the event of kind `done`, then:

```json
{"id":5,"op":"read","operation":"git.diff","destination":{"workspace":"<workspaceId>"}}
{"id":6,"op":"read","operation":"messages.window","destination":{"workspace":"<workspaceId>"},"params":{"chatId":"<chatId>"}}
{"id":7,"op":"disconnect"}
{"id":8,"op":"reconnect"}
```

- A question takes `"text":"…"` in place of `"decision"`. An `AGENT_CANCEL` operation stops a turn.
- Every command is checked exactly: an unknown field, a missing `params` on `operate`, or a destination naming another host is refused and nothing is sent.
- Other commands: `{"op":"pending"}` lists waiting prompts; `{"op":"uncertain"}`, `{"op":"status","operationId":…}`, `{"op":"retry","operationId":…}` and `{"op":"dismiss","operationId":…}` handle sends whose result never arrived.
- Ctrl-C stops the driver at any point, mid-connection or mid-admission.

The fixture provider edits `README.md` in the workspace's own worktree on the host, never in `$P/repo`.

To review the tracked checkout, use these commands in the connected session before quitting.

```json
{"op":"read","operation":"checkout.list","destination":{"workspace":"<workspaceId>"}}
{"op":"read","operation":"checkout.read","destination":{"workspace":"<workspaceId>"},"params":{"path":"README.md"}}
{"op":"operate","operation":"checkout.write","destination":{"workspace":"<workspaceId>"},"params":{"path":"README.md","expectedDigest":"<digest from checkout.read>","text":"Reviewed text\n"}}
{"op":"operate","operation":"git.stage","destination":{"workspace":"<workspaceId>"},"params":{"paths":["README.md"]}}
{"op":"read","operation":"git.status","destination":{"workspace":"<workspaceId>"}}
```

Text reads and writes require a single tracked UTF-8 file of at most 96 KiB. A stale digest refuses the save. For binary files, use `encoding: "base64"` and supply `base64` instead of `text` on create or write. The limit is 2 MiB before encoding. Binary reads default to 512 KiB for compatibility. Set `maxBytes` on a binary read to request a different limit. The host refuses a larger file without returning a partial copy.

```json
{"op":"read","operation":"checkout.read","destination":{"workspace":"<workspaceId>"},"params":{"path":"logo.png","encoding":"base64","maxBytes":2097152}}
```

Files up to 100 MiB move in chunks of at most 2 MiB. Add `offset` to a binary read. The reply carries that chunk, the file's `size` and the whole file's `digest`. Read on from the next offset while the digest stays the same. Check the assembled bytes against it. An upload sends `checkout.upload` chunks under one `uploadId`. Each chunk repeats the file's `path`, `size` and `digest`, and adds `expectedDigest` to replace a tracked file. The host stages chunks in the host profile and replies `receiving` with the bytes received. It places the file once the last byte arrives and the digest matches, then replies `written`. A chunk may repeat bytes already received but not skip any. After a lost reply, send the chunk again from the last confirmed offset. `restart` means the host no longer holds that upload, for example after a day without chunks. Start again under a new id. In the app, `uploadFile` and `downloadFile` in `checkout-transfer.ts` do these steps. They keep a checkpoint to continue on a new connection and stay under the Relay's rate limit, which ends a connection that sends too fast.

```json
{"op":"operate","operation":"checkout.upload","destination":{"workspace":"<workspaceId>"},"params":{"uploadId":"<new lowercase uuid>","path":"assets/video.mp4","size":5242880,"digest":"<sha256 of the whole file>","offset":0,"encoding":"base64","base64":"<first chunk>"}}
{"op":"read","operation":"checkout.read","destination":{"workspace":"<workspaceId>"},"params":{"path":"assets/video.mp4","encoding":"base64","offset":2097152,"maxBytes":2097152}}
```

Stage and unstage take explicit paths and require Edit. Status covers tracked files. A local commit requires the separate `commit-local` grant, a configured host repository author and the reviewed status. Copy `git.status`’s `indexFingerprint` into the commit request’s `expectedIndexFingerprint`. The host stays offline.

For optional history checks, take the full commit id from `git.log`. Only commits reachable from the workspace HEAD qualify. Blame returns commit ids and line numbers. Remote branches are locally stored tracking refs. No fetch occurs.

The repository shares its Git stash stack across worktrees. With Read, `git.stashList` returns the newest metadata first, including the commit ID, date, message and current index. Its `offset` and `limit` select a page. A long message sets `messageTruncated`. The index can change between calls. Use the commit ID to recognize an entry.

```jsonl
{"op":"read","operation":"git.log","destination":{"workspace":"<workspaceId>"},"params":{"limit":1}}
{"op":"read","operation":"git.stashList","destination":{"workspace":"<workspaceId>"},"params":{"limit":1}}
{"op":"read","operation":"git.show","destination":{"workspace":"<workspaceId>"},"params":{"sha":"<sha>","path":"README.md"}}
{"op":"read","operation":"git.blame","destination":{"workspace":"<workspaceId>"},"params":{"sha":"<sha>","path":"README.md","start":1,"limit":10}}
{"op":"read","operation":"git.changeCounts","destination":{"workspace":"<workspaceId>"}}
{"op":"read","operation":"git.changeLineCounts","destination":{"workspace":"<workspaceId>"}}
{"op":"read","operation":"git.listAllBranches","destination":{"workspace":"<workspaceId>"}}
```

With `commit-local` on a disposable repository, `git.createBranch` and `git.tagCreate` each take `{"name":"<new-name>","expectedHead":"<full-current-sha>"}`. They create a new local reference only when HEAD still matches. They leave the workspace on its existing branch.

With publishing enabled, `git.merge` brings in the branch `git.fetch` last fetched. It needs Edit as well as `commit-local`, and no uncommitted changes to tracked files, files added with `checkout.create` included, otherwise it replies `dirty`. Untracked files stay where they are unless the merge would overwrite them or sit in a folder it replaces with a file, ignored ones such as `.env` included: then it changes nothing and replies `dirty`, or with `"includeUntracked":true` replies `untracked` with up to 200 of those paths. Mode `ff-only` only fast-forwards and replies `diverged` otherwise. Mode `merge` also joins diverged histories with a merge commit. When both sides changed the same lines it stops, replies `conflicted` with the unmerged paths, and leaves HEAD unchanged. While it is stopped:

- `git.status` with `"includeOperation":true` names the operation and its target.
- `git.show` with `stage` 1, 2 or 3 reads the common ancestor, this branch's side or the incoming side of a conflicted text file.
- `checkout.read`, `checkout.write` and `checkout.delete` work on conflicted files. `git.stage` records a resolution: the file as it is, or its deletion.
- `git.continue` commits the merge from exactly the reviewed index. It takes the target and `indexFingerprint` from the latest status, and replies `conflicted` while any path is still unmerged.
- `git.abort` takes the same values and returns to the state before the merge. It also ends a cherry-pick or revert an agent left stopped.

A commit cannot conclude a merge and unstaging cannot drop a conflict. A fast-forward needs no Git author. A merge commit, from `git.merge` or `git.continue`, needs a name and email, from the repository's Git config or, on one's own computer, the account's: without them the host changes nothing and fails with `git-identity-missing`.

```jsonl
{"op":"operate","operation":"git.merge","destination":{"workspace":"<workspaceId>"},"params":{"mode":"merge","expectedHead":"<sha>","expectedTarget":"<sha from git.fetch>","includeUntracked":true}}
{"op":"read","operation":"git.status","destination":{"workspace":"<workspaceId>"},"params":{"includeOperation":true}}
{"op":"read","operation":"git.show","destination":{"workspace":"<workspaceId>"},"params":{"stage":3,"path":"README.md"}}
{"op":"operate","operation":"git.continue","destination":{"workspace":"<workspaceId>"},"params":{"kind":"merge","expectedTarget":"<target>","expectedIndexFingerprint":"<indexFingerprint>"}}
```

To close this session, send `{"op":"quit"}`. After a driver restart, read the transcript again with `messages.window` (same `chatId`): it comes from the host, since the driver keeps none.

To prove refusal without Edit:

1. Revoke the grant on the host: `node --import tsx apps/desktop/src/cli.ts host grants revoke <controller-id> --profile "$P/host"`.
2. Quit the driver (`{"op":"quit"}`), then `zr forget <host-id> --profile "$P/controller"`.
3. Pair again from the pairing command in section 6 (not `init`: the controller profile is still there, and `init` refuses it), granting `read create-workspace run-agent`.
4. Send ids 1 to 3 above and skip the answer (id 4): no `permission` event arrives, so there is nothing to answer. Expect exactly one event of kind `refused` with `"capability":"edit","reason":"capability-not-granted"` before `done`, no denial text, an empty `git.diff` (id 5), and the same `refused` entry in `messages.window` (id 6).

## 8. Exit checks

Run each check as its own case:

| Case | How | Expected |
|---|---|---|
| Controller disconnects | `disconnect` during a turn, then `reconnect` | The turn goes on; `connected` with `mode: replayed`; the missed events arrive |
| Host restarts | Ctrl-C the host, start it again, `reconnect` | `mode: resynced`, a fresh snapshot, any interruption recorded, nothing run twice |
| Grant revoked | `node --import tsx apps/desktop/src/cli.ts host grants revoke <controller-id> --profile "$P/host"` on the host | Access ends; the next `reconnect` fails |
| Controller forgets host | `zr forget <host-id> --profile "$P/controller"` | Its pin, key and record are gone from the driver profile |

After a driver restart, a send from before reads `may-have-run`. It can only be dismissed.

### If a Mac restarts

A restart ends the host, the `ssh-agent` key and the shell's variables. Start the host again on the same profile and `ssh-add` the key again. The approved repository and the driver profile stay valid, because on macOS both also record their volume's UUID and their folder's birth time.

A repository approved by an older host build has no volume UUID until the host uses it once. After a restart before that, `host repositories list` shows it as `needs reapproval`, and controllers can't use it. Retire it (`host repositories retire <repository-id>`), approve the folder again under a new id, and grant it to controllers again. A moved or replaced checkout shows as `unavailable`.

A driver profile made by an older driver is refused after a restart. Delete its Keychain item yourself with the command the refusal prints, then remove the folder and run `init` again.

A lost acknowledgement and a changed SSH host key are proven deterministically, not with Wi-Fi timing or a Mac's real host keys. On the controller Mac, run:

```sh
pnpm vitest run apps/desktop/electron/remote-hosts/__tests__/driver-relay.test.ts apps/desktop/electron/remote-hosts/__tests__/ssh-carrier.test.ts
```

The driver journey there loses a result after the host ran the send (status settles it, one workspace), loses a request before the host saw it (status says unconfirmed, Retry keeps its id, runs once), and checks a moved destination opens no SSH run. The carrier suite covers changed and unpinned host keys.

## 9. Cleanup and evidence

1. Controller: `zr cleanup --profile "$P/controller"` (it also removes the Keychain item), then `ssh-add -d "$P/zeros_driver_ed25519"`, then `rm -r "$P"`.
2. Host:
   - remove the added `authorized_keys` line (or restore `$P/authorized_keys.before`);
   - stop the host;
   - put Remote Login back as it was;
   - `rm -r "$P"`.

Share summaries only: commit, macOS version, architecture, the offline evidence verdict, and each case's result and exit code. Raw logs can hold pairing codes, repository details and transcript text.
