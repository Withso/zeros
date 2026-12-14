# Gate 2 two-Mac test (development only)

This guide drives the real SSH path from Terminal on two Macs. It needs no app UI.
Everything here runs from a source checkout. None of it is in a shipped build.

- The **host Mac** serves a disposable fixture profile with a fixture provider.
- The **controller Mac** runs the test driver (`driver/entry.ts`) against its own driver profile. The driver's sealing key lives in the login Keychain.

Your own Zeros app, its profiles and its Keychain items are not touched.

## 0. Both Macs

- Use the same commit of this repository, with Node `>=22.18.0` and pnpm `10.28.0`. Run `pnpm install` in the checkout.
- Run every command from the checkout root.
- Keep proof folders outside any `Zeros`-named folder and outside the app's data folders. This guide uses `~/remote-proof`.

## 1. Host Mac: profile, host and repository

```sh
export ZEROS_REMOTE_DRIVER=1
# A disposable repository with a tracked README.md, outside both profiles.
mkdir -p ~/remote-proof/repo && cd ~/remote-proof/repo && git init -q -b main && echo x > README.md \
  && git add README.md && git commit -qm x && cd -
node --import tsx apps/desktop/src/engine/host/fixture-entry.ts init --profile ~/remote-proof/host
```

Start the host in its own Terminal tab and leave it running. A fresh profile can only approve a repository once the host has started.

```sh
ZEROS_HOST_DEVICE_ADMISSION=1 node --import tsx apps/desktop/src/cli.ts host start --profile ~/remote-proof/host
```

In another tab, approve the repository:

```sh
node --import tsx apps/desktop/src/cli.ts host repositories approve web ~/remote-proof/repo --profile ~/remote-proof/host
```

Turn on Remote Login for your user in System Settings → General → Sharing.

## 2. Controller Mac: a dedicated SSH key

```sh
ssh-keygen -t ed25519 -f ~/.ssh/zeros_driver_ed25519 -C zeros-driver
ssh-add --apple-use-keychain ~/.ssh/zeros_driver_ed25519
```

The driver reads only the `.pub` file. The private key stays in the agent. Copy `zeros_driver_ed25519.pub` to the host Mac.

## 3. Host Mac: enroll the key

```sh
node --import tsx apps/desktop/src/engine/host/fixture-entry.ts enroll --profile ~/remote-proof/host --key <path to zeros_driver_ed25519.pub>
```

This prints `{"type":"authorized-key","line":"restrict,command=…"}`.

1. Back up `~/.ssh/authorized_keys`.
2. Append the `line` value to it, unquoted, as one line.

The forced command runs only this checkout's attach helper for this profile. It ignores whatever the controller asks to run.

## 4. Controller Mac: driver profile, scan, pair

```sh
export ZEROS_REMOTE_DRIVER=1 ZEROS_REMOTE_LIVE_ADMISSION=1
D="node --import tsx apps/desktop/electron/remote-hosts/driver/entry.ts"
$D init --profile ~/remote-proof/controller
$D scan --profile ~/remote-proof/controller --host <host>.local
```

`init` stores a new key in the login Keychain and may ask for permission. A missing Keychain item blocks the profile. It is never silently replaced.

Before going further, compare the scanned `ssh-ed25519` fingerprint with the host's own key. On the host Mac, run `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`. Stop if the two differ.

Start the pairing:

```sh
$D pair --profile ~/remote-proof/controller --user <host user> --host <host>.local \
  --identity ~/.ssh/zeros_driver_ed25519.pub --host-key "ssh-ed25519 <key from scan>" --name "Controller Mac"
```

The driver prints `code` and asks you to confirm. Type `yes` to send the confirmation.

Then, on the host Mac:

1. Run `node --import tsx apps/desktop/src/cli.ts host pairing review --profile ~/remote-proof/host`.
2. Type the same code.
3. Grant `read create-workspace run-agent edit`.
4. Answer `yes`.

The controller prints `paired` with the host id. `$D hosts --profile …` lists it.

## 5. Controller Mac: one long connection

Start the connection:

```sh
$D connect <host-id> --profile ~/remote-proof/controller
```

Wait for `connected`, then type one JSON command per line. Each reply is `{"type":"response","id":…}`. Events and syncs print as they arrive.

```json
{"id":1,"op":"operate","operation":"workspace.create","destination":{"repository":"web"},"params":{}}
{"id":2,"op":"operate","operation":"chats.upsert","destination":{"workspace":"<workspaceId>"},"params":{"chat":{"chatId":"<any new uuid>"}}}
{"id":3,"op":"operate","operation":"AGENT_PROMPT","destination":{"workspace":"<workspaceId>"},"params":{"chatId":"<chatId>","prompt":"fix it"}}
{"id":4,"op":"answer","requestId":"<requestId of the permission event>","decision":"allow"}
{"id":5,"op":"read","operation":"git.diff","destination":{"workspace":"<workspaceId>"}}
{"id":6,"op":"disconnect"}
{"id":7,"op":"reconnect"}
{"op":"quit"}
```

- The permission event's `requestId` goes in the `answer` command.
- A question takes `"text":"…"` in place of `"decision"`.
- An `AGENT_CANCEL` operation stops a turn.
- Other commands:
  - `{"op":"pending"}` lists waiting prompts.
  - `{"op":"uncertain"}`, `{"op":"status","operationId":…}`, `{"op":"retry","operationId":…}` and `{"op":"dismiss","operationId":…}` handle sends whose result never arrived.

The fixture provider edits `README.md` in the workspace's own worktree on the host, never in `~/remote-proof/repo`.

To prove refusal without Edit:

1. Revoke the grant on the host (`host grants revoke <controller-id>`).
2. Pair again, granting `read create-workspace run-agent`.
3. Repeat the steps above. The edit must be refused.

## 6. Exit checks

Run each check as its own case:

| Case | How | Expected |
|---|---|---|
| Controller disconnects | `disconnect` during a turn, then `reconnect` | The turn goes on; `connected` with `mode: replayed`; the missed events arrive |
| Host restarts | Ctrl-C the host, start it again, `reconnect` | `mode: resynced`, a fresh snapshot, any interruption recorded, nothing run twice |
| Acknowledgement lost | Turn Wi-Fi off right after an `operate`, back on, `reconnect` | `uncertain` lists it; `status` reconciles read-only |
| SSH key changes | Before Forget, with a throwaway sshd on another port whose key you then replace | Connect reads the changed key; nothing runs while the original pin exists |
| Grant revoked | `host grants revoke <controller-id>` on the host | Access ends; the next `reconnect` fails |
| Controller forgets host | `$D forget <host-id> --profile …` | Its pin, key and record are gone from the driver profile |

After a driver restart, a send from before reads `may-have-run`. It can only be dismissed.

## 7. Offline evidence (host Mac, SIP stays on)

While a turn runs:

1. Watch the host, attach helper and Git child processes with `sudo fs_usage -w -f network <pid>…`.
2. List their listeners with `lsof -nP -a -p <pids> -i` and `lsof -nP -a -p <pids> -U`. Expect only the host's private Unix sockets.

Positive controls, each from a child process under the same watch, must show up:

- an outbound TCP connect;
- a DNS/UDP lookup;
- a TCP listener.

Write down anything `fs_usage` can't see.

## 8. Cleanup and evidence

1. On the controller, run `$D cleanup --profile ~/remote-proof/controller`. It also removes the Keychain item.
2. Run `ssh-add -d ~/.ssh/zeros_driver_ed25519`.
3. On the host:
   - remove the added `authorized_keys` line;
   - stop the host;
   - delete `~/remote-proof`.

Share summaries only: commit, macOS version, architecture, and each case's result and exit code. Raw logs can hold pairing codes, repository details and transcript text.
