# H1 handover: opening this Mac's own workspaces from another computer

From Astra 2 (session 24929a52) to agent 410. 22 December 2026. H1 has never completed its first gate on a Mac.

## Branches, all pushed
| Branch | Commit | State |
|---|---|---|
| `conductor/c-own-workspaces` | `bc6443256` | H1's code and the one-Mac proof. App code is unchanged since `20e2144ab`, so the app built on Mac 1 is still valid |
| `conductor/c-mac-actions` | `89fccf396` | Answers and Stop (`952296ff3`), files and changes (`61f4452a9`, `0f134615f`), then C's `d997f6075` joined. The first three are approved by the reviewer. **The join is not reviewed** |
| `conductor/handover-h1-linux-rehearsal` | this branch | The signed-in Linux rehearsal. **Never merge it:** it opens macOS gates and stores the engine key in a plain file |

Tests: on `89fccf396`, 428 passed and 3 skipped in 30 files, all types, lint (0 errors), `check:ui`, `check:preload` and `check:secrets` pass. On `bc6443256`, 15 passed and 5 installed cases skipped, Electron types, lint and secrets pass. No full suite was run on either.
The two branches join without a conflict. The lead's rule: join `c-mac-actions` only after the one-send proof has passed.
The join put three things in one "This Mac" group: the listed devices, then Remote access, then "When you quit". Nobody has approved that order; ask the lead.

## The chat that is "never stored" (Mac 1, third try, at `b2b7cfe5f`)
**The cause is not known.** The step passed in both signed-in runs on Linux that reached it, with the same account and preview. In the second, the chat was in the database after 13 ms.

| Idea | Result |
|---|---|
| The workspace carries the account's organization | Ruled out for this account. `localWorkspaceOwner` always gives `organizationId: null`, and the row in the signed-in run had none. H1's scope uses the same rule |
| The Mac build recompiles `better-sqlite3`, so the test can't read the database | Ruled out. A read that throws ends as `Error`; the Mac said `AssertionError`, so the query ran and found no match |
| The chat id changes after creation | Not in the code: one id from the start |
| The repository or workspace path is written differently on macOS | Open. I found no difference in the code. The next run says |
| The window holds the save back (`chat-engine-mirror.ts`, `confirmedLocal`) | Open. After any Local chat change, saves wait for a fresh snapshot. I found no way for this account to get stuck. If the chat itself is missing, look here first |

**Next step:** run Mac 1 once at `bc6443256`, no rebuild. On failure, `storedChat` in the failure line gives `chat`, `workspace`, `repository`, `root`, `personal`, `local`, `active` and `visible`. `chat: false` points to the window's save, `root: false` or `workspace: false` to a path. If `chat` is false, it is a product fault: write the failing test first.

## Run the rehearsal
Needs Xvfb, dbus, gnome-keyring, lsof, Bun 1.4.5 on PATH, Playwright's browser, and a Dev preview with a test account that has the `developer` role. `account.json` is `{ "email", "password" }`, mode 0600.
```sh
TARGET=<slot>/<lease> RELAY=<staging Relay origin> node scripts/h1-rehearsal/build.mjs
H1_STOP=1 scripts/h1-rehearsal/run.sh <account.json> 170   # ends after chat-stored
scripts/h1-rehearsal/run.sh <account.json> 1200            # goes on to waiting
```
- Run one at a time. Of three at once, two hit my 200 s limit while loading models and one never finished signing in. That says nothing about the chat.
- The log has a `RAW` line with the unfiltered error. Keep it private.
- Different from the Mac: the test answers the macOS question itself, the login item is a stub, and the bundle isn't signed.
- A run that is cut off leaves its engine running. Stop it by its path.

## Between `waiting` and the end
**Not run in an installed app anywhere:** `pair`, `open`, `remote`, `local`, `kill`, `survival`. I reached `waiting` once, with a made-up Relay address.
- The app accepts only the staging Relay, and the preview issues its rooms, so a loopback Relay can't replace it. Build with the real address and ask the lead for a five-minute window.
- `script`, used for `zeros host invite`, has other arguments on Linux. That change is on this branch and has not been run.

## Not started
1. The Mac-to-Mac send. The lead runs it with two Macs.
2. A line such as "Waiting for an answer on the Mac" when an agent waits for a plan or a secret there. Arun must approve the words first.
3. Relay bytes for a growing 32 KB answer, which your format asked for.
4. A measured check that people who never turn it on notice nothing. The Mac speed command is ready but has never run on a Mac: `scripts/internal-release/mac-speed/README.md`, `5d713518f`. It is only on `c-own-workspaces` and what builds on it, not in `c-integration`.

## Elsewhere
- `machine-pairing.tsx` (red text to a toast) and the forgotten model (`3cb10e6b8`) are the partner's.
- The lead waits for the cause of the stored chat, and the reviewer for the join in `89fccf396`.
- The approved design is `DESIGN.md` beside this file.
