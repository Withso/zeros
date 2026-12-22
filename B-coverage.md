# Milestone B · coverage

First read against `e92f7d6b6`. Evidence is from `conductor/b-authority` at `c094b63ef`, which contains `b-integration` at `aa479eea2`. A row is **open** until it names a commit and a test. Nothing leaves this file without the lead. The contract is in `B-contract.md`.

**How to read it**
- **Closed** means shown on Linux with the host's real stores, transport and, where named, the installed host. Zeros and the sign-in service were imitated on loopback, except in the PostgreSQL suites.
- **Partial** names what is still missing. **Astra 2** marks rows that agent fills in.
- Host tests are in `apps/desktop/src/engine/host/__tests__/`, app tests in `apps/desktop/electron/remote-hosts/__tests__/`, server tests in `apps/control-plane/src/remote-hosts/`.

**Caller, for every row:** the installed app's window command (`remote_hosts_operate`, `remote_hosts_read`, `remote_hosts_answer`), then the service, the paired controller, the host's transport and `HostAdapter`. A row says so when its caller is different. Tests that build a `HostAdapter` with a hand-made directory do not close a row.

## 1. What is wrong or missing today

| # | Finding | How I know | Now | Test |
|---|---|---|---|---|
| F1 | No installed path passes `access`. A paired device with Read sees every workspace, chat and diff in the repository, including ones other people make later | `serve.ts:274`, `hostServeSteps`; the pairing notice says it | **Closed** `6def8ce8e`, `9fbc6283d` | `host-visibility` "answers every read and operation as one that never existed"; `installed-enrollment` |
| F2 | The host never learns which account a device belongs to. The app sends a name | `pairing.ts`, `RemotePairRequestSchema` | **Closed** `22c4297b6`, `5e2bba8bf` | `machines.integration` "takes a device only from the person whose device proves its key"; `device-registration` "lets a newly paired device in with one Connect" |
| F3 | `permitsHostAccess` needs `member.epoch` to equal the grant's epoch, so each directory edit would cut devices off from their running work | `workspace-access.ts` | **Closed** `6def8ce8e` | `host-directory` "moves no grant epoch, so a changed role leaves a running turn alone" |
| F4 | `git.branches` and `git.listAllBranches` list every workspace's branch, whoever owns it. New ones are only numbered (`zeros/w-310`), but a branch a person or agent created or renamed says what the work is | `checkout.ts` `refs()`; reproduced with real Git across two worktrees | **Closed** `a8ad82c72`, `0265d6d34` | `host-names` "are absent for someone who can't see that work, not refused and not counted", "never change what a full list says" |
| F5 | `git.stashList` shows stashes made in any worktree, with their messages | Reproduced the same way | **Closed** `a8ad82c72` | The same test, for stashes and tags |
| F6 | `git.checkoutBranch` can open another person's branch once their worktree is gone, then `checkout.read` returns their files. While the worktree exists, only Git's own refusal prevents it | `engine-port.ts:838`; Git behavior reproduced | **Closed** `a8ad82c72`, `0265d6d34` | `host-names` "can't be opened by guessing", "is never someone else's private work, however it is named", "is only what was pushed", "is the branch that was named, not a hidden tag" |
| F7 | Without a directory, a second prompt to a busy chat fails as "could not complete". With one, the request is held open until the running turn ends, so the app reports a send that is safely waiting as unknown | `agent-sessions.ts:362`, `adapter.ts` `takeSlot` | Astra 2 | [Evidence](#9-evidence-for-shared-turns-and-git) |
| F8 | The queue is only in memory. A restart loses it and leaves its receipts `unknown` | `adapter.ts` `waiting` | Astra 2 | [Evidence](#9-evidence-for-shared-turns-and-git) |
| F9 | Transcripts keep no sender, and a prompt is recorded but not published, so a teammate's open chat does not show it live | `transcript.ts`, `recordTranscript` | Astra 2 | [Evidence](#9-evidence-for-shared-turns-and-git) |
| F10 | Only the exact device that started a turn can stop it or answer it. The person's other device cannot, and no teammate can take over | `adapter.ts` `AGENT_CANCEL`, `authorizeRemoteAnswer` | Astra 2 | [Evidence](#9-evidence-for-shared-turns-and-git) |
| F11 | Commits use the checkout's configured name, so everyone commits as the same person | `CHECKOUT_REFUSALS`, `engine-port.ts:869` | Astra 2 | [Evidence](#9-evidence-for-shared-turns-and-git) |
| F12 | Anyone with Run agent, Edit and Terminal in one repository can change the provider login the whole machine uses | `adapter.ts` `AGENT_SIGN_IN` | **Closed** `8764df4dd`, `bf502a6cd`; Astra 2 `e072fbbf0` ends one already open | `host-directory` "lets only an administrator change the agent sign-ins", "tells only an administrator when someone last signed an agent in" · [Evidence](#9-evidence-for-shared-turns-and-git) |
| F13 | Agents run as the machine's own user. A command a person approves outside the provider sandbox can read other checkouts | `agent-sessions.ts`, `sandbox-paths.ts` | **Partial**: refused, not isolated (group 10) | `host-launches`; `launch-decision` "never gives a full shell to someone not trusted, or where someone not trusted can edit" |
| F14 | Pushing works only when a development launch supplies one token for one workspace | `publish-branch.ts` | Astra 2 | [Evidence](#9-evidence-for-shared-turns-and-git) |
| F15 | A provider session stays open between turns, so an identity set for one sender would still be there for the next | `agent-sessions.ts` `openSession` | Astra 2 | [Evidence](#9-evidence-for-shared-turns-and-git) |

## 2. Exits

| Exit | Closed by | Refusal that must be shown |
|---|---|---|
| **09-a** The directory reaches an installed host | `zeros host enroll`, then a signed-in app pairs and lists only its own work | A directory for another host, with a bad signature, an older revision or an unknown key changes nothing |
| **09-b** Every read, list and guess is checked | Section 4, each row, by a second person's installed app | A guessed id answers exactly as one that never existed. Git never runs and nothing in the workspace is read |
| **09-c** Losing access works while connected | Membership, hold, project, device and visibility removals, each during an open chat, a running turn, a terminal, an upload and a snapshot | Content stops within 2 seconds online; nothing already queued starts |
| **09-d** Offline only as far as policy allows | Control plane cut off, clock moved both ways, restart in between | `directory-expired` for the organization; the personal owner still works |
| **09-e** Sharing and reassigning | `workspace.share`, `workspace.reassign` through the app's command; `zeros host workspaces` on the machine | `owner-required`; a stale `expectedRevision` changes nothing |
| **Group 10 stays partial in B.** Real isolation is a named exit of D | | |
| **10-a** Off unless isolated | An untrusted member starts an agent on Linux, Mac and Windows | `isolation-unavailable`, no provider process started, nothing charged |
| **10-b** Trust is an explicit choice for named people | An admin names one person; the other member is still refused | A new member, a role change or a second organization never becomes trusted |
| **10-c** Isolated terminals | The escape tests in section 6, per platform | The platform stays off if any fails or cannot run |
| **10-e** One decision for everything that runs | Agent, terminal, setup, run and MCP launches each ask the same function; a test fails if a launch path does not | A colleague runs a script that an untrusted person planted: refused the full shell there |
| **10-d** Shared Git data | F4 to F6 closed for people without access | Hidden names are absent, not refused by name |
| **11-a** Every message keeps its sender | Two people in one chat; history, live view, search and snapshot agree | A sender named in the request is an invalid request · [Evidence](#9-evidence-for-shared-turns-and-git) |
| **11-b** Another person queues | The second message waits, starts after the first ends, once | Lost access while waiting: dropped, never sent to the provider · [Evidence](#9-evidence-for-shared-turns-and-git) |
| **11-c** Stop then Send | A teammate stops and takes over under their own name | A Stop or Steer for a turn that ended changes nothing now running · [Evidence](#9-evidence-for-shared-turns-and-git) |
| **11-d** Payer, author and publisher stay apart | The computer's sign-in pays, one person sends and commits, and another pushes. Each is recorded as itself. | A missing identity cannot fall back to another person's · [Evidence](#9-evidence-for-shared-turns-and-git) |
| **11-e** Cloud attribution, switch off by default | Two GitHub users through a real Cloud worker | Off: commits are byte for byte what they are today · [Evidence](#9-evidence-for-shared-turns-and-git) |
| **23 (B)** Consent, authority, credentials | F12, F13, and secrets never in shells, transcripts, logs or directories | A teammate cannot use or replace a login that is not theirs · [Evidence](#9-evidence-for-shared-turns-and-git) |
| **26 (B)** Two people, one workspace | Same-file edits, simultaneous sends, permission answers | An edit over a newer version is refused, both versions kept |

### Evidence for the exits

| Exit | State | Commit | Test | Counterexample shown |
|---|---|---|---|---|
| **09-a** | Closed on Linux. A real preview is open | `f5310094c`, `9fbc6283d`, `5e2bba8bf`, `c93e5d69b` | `installed-enrollment` (installed host: sign in, enroll, get its list, release, enroll again); `device-registration` "lets a newly paired device in with one Connect" | `directory` "is refused when anything in it, its key or its signature changed", "is refused for another host, profile or host key", "never goes back" |
| **09-b** | Closed | `6def8ce8e`, `bf502a6cd` | `host-visibility`, all four: 25 reads and 33 operations sent to a hidden workspace and to one that never existed | The answers are equal, Git never runs, no receipt is kept. A hidden workspace's chat id or commit in one's own workspace answers as an unknown one |
| **09-c** | Closed on Linux | `6def8ce8e`, `bf502a6cd` | `host-removal` (5 ways: organization, device, project, only own work, no longer shared; during a chunked read and an upload); `host-directory` "is heard live no longer by someone %s" (same 5 ways, live events, old cursor, snapshot), "takes a removal while connected", "opens the separated terminal…" | Each within 2 seconds. Half an upload leaves no file. An earlier receipt is no way back. The owner's turn goes on |
| **09-d** | Closed with simulated clocks. Real sleep is open | `f5310094c`, `c3b634938` | `directory-age` (all); `host-directory` "is over its limit at its first check after sleeping", "was off past its limit, or can't tell how long", "never runs out" (personal) | A clock set back never makes a list younger |
| **09-e** | Closed on Linux | `8764df4dd`, `2abb46158`, `0265d6d34` | `host-directory` "goes to someone else only by its owner's word, once", "given away while its whole project sees it", "shared or given away with the reply lost"; `enrollment-cli` "a workspace whose owner is gone" | `owner-required`; a stale revision changes nothing |
| **10-a** | Closed on Linux for the refusal. Mac and Windows native runs are open | `fe099a395`, `3b0e140d1` | `host-directory` "starts no agent or terminal for someone not trusted, and leaves them their files"; `launch-decision` table | `isolation-unavailable`; no provider start, no payer recorded |
| **10-b** | Closed | `22c4297b6`, `d39dd18cd` | `machines.integration` "names people and what they may do, and nothing by itself", "ends every trust when the machine stops allowing it"; `enrollment-cli` "people are let in while it runs" | Someone who leaves and comes back is not trusted again |
| **10-c** | **Off everywhere in B,** for anyone the administrator doesn't trust. Trusted people keep the separated terminal | `19f82e0be` | `host-launches` "gives the separated terminal, which nothing limits yet, only to someone trusted", on the host's real engine; the installed check `native-shared.mjs`, all 27 on Linux with Bubblewrap ready | `isolation-unavailable`. It reaches one checkout only, but has no limit on processes, memory or disk, and runs as the host's own account. **D** adds those limits, then runs the fork bomb and full disk tests |
| **10-d** | Closed | `a8ad82c72`, `0265d6d34`, `ebcbe9df9`, `c67f7db17`, `308b2f1b7` | `host-names`; `host-agent-branches`, all ten: a name used again, with Git's logs whole, expired, cut or deleted; `host-branch-reads`: no log is read for files, status, tags or stashes | Hidden names are left out. See "What the owner should know" |
| **10-e** | Closed for what exists | `3b0e140d1`, `bf502a6cd` | `host-launches` "asks the one decision, and starts nothing it refuses": every operation, with the decision forced to no. A new operation does not compile until it is named there | A planted script: `launch-decision` refuses setup, run and MCP where someone not trusted can edit. **Hosts have no setup, run or MCP launch yet**, so that is the table only |
| **23 (B)** | My share closed | `8764df4dd`, `bf502a6cd`, `3859d4c60` | F12; `host-outbound`; `github-access.integration` "keeps a repository's name in no table and no log" | A teammate can't start, read or replace a login |
| **26 (B)** | Closed on Linux | `bf502a6cd` | `host-together`, both: two saves of one file at once, a commit after the other person staged. Astra 2: simultaneous sends and answers (`host-adapter` "shared host turns"); `shared-host-journey`, installed | The later save is refused, and the first version stays on disk |

**09-b, agreed with the lead:** a hidden workspace costs a few more database lookups by id than one that never existed, because the host has to find whose it is.

## 3. Decisions

| Decision | What B proves | Left for later, by name |
|---|---|---|
| 2 Machines and access | Personal and organization machines, projects, visibility, limits, narrowing only, creator and starting device recorded | Settings screens. Parent workspace and creating agent: D |
| 3 Credentials | Machine login only. Owner or admin controls it. Reassigning moves nobody's login | Personal and organization logins on hosts: D |
| 5 Multiplayer | Sender, ownership, reassignment, authority removed from pending work | Delegated work: D and F |
| 6 Isolation | Off, trusted by name, or proven per platform | Running agents for untrusted people (question 3) |
| 7 Controls | Send, Queue, Steer, Stop, order, no silent overwrite | Coordinator redirects: D |
| 9 Cloud login | Unchanged: the workspace owner pays, a teammate's message included | |
| 10 Git attribution | Sender on commit and push, takeover, earlier commits untouched | Agent-opened pull requests, delegated chains: D |

## 4. Operations and reads

Each row is tested with: the owner, a teammate with access, a member without, a removed member, and a device from before `authority`. `H` is a host suite, `J` the two-person journey.

| Operation or read | Rule on an enrolled host | Counterexample | Test |
|---|---|---|---|
| `workspace.list`, `workspace.get` | Visible only | Count, order or "truncated" hints at hidden ones | H, J |
| `chats.list`, `chats.titleSeeds`, `chats.summariesForFolder`, `messages.window` | Visible workspace | A chat id from another workspace; access lost between page 1 and 2 | H, J |
| `messages.search` | Same | Ranking or `incomplete` changed by a hidden chat | H |
| `checkout.list`, `checkout.read` | Same | A chunked read that continues after removal | H, J |
| `git.status`, `git.hasChanges`, `git.changeCounts`, `git.changeLineCounts`, `git.diff` | Same | Removal while Git runs | H |
| `git.show`, `git.blame`, `git.log` | Same, and only this checkout's own history | A commit id copied from a private workspace | H |
| `git.branches`, `git.remoteBranches`, `git.listAllBranches`, `git.tagList` | Repository base branches and names this workspace made | A private branch name in a list, or in its truncated count | H, J |
| `git.stashList` | Only this workspace's own | A teammate's stash message | H |
| `PTY_LIST`, `PTY_WRITE`, `PTY_RESIZE`, `PTY_KILL` | The device that opened it, still allowed | A guessed terminal id; output after removal | H, J |
| `PTY_CREATE` | Visible, Terminal, and trusted or isolated | Read, edit or list another checkout from the shell | H, native |
| `agents.list` | Run agent in a project here. `lastSignIn` for administrators only | Learning who signed in, and when | H · [Evidence](#9-evidence-for-shared-turns-and-git) |
| `AGENT_SIGN_IN`, `AGENT_SIGN_IN_LINK`, `AGENT_SIGN_IN_CANCEL`, `agents.signIn` | Machine administrators | A trusted member swaps the login | H · [Evidence](#9-evidence-for-shared-turns-and-git) |
| `workspace.create` | Create in that project, within the limit. Creator and owner recorded in the same transaction | Two creates at the limit at once; a crash between creating and recording | H, J |
| `workspace.access`, `workspace.share`, `workspace.reassign` (new) | Owner only for changes | Reassigned to someone outside the project; owner changed meanwhile | H, J |
| `chats.upsert`, `AGENT_SET_MODE`, `AGENT_SET_MODEL` | Run agent there. A queued message keeps the mode and model it was sent with | A teammate changes the mode under a waiting message | H · [Evidence](#9-evidence-for-shared-turns-and-git) |
| `AGENT_PROMPT` | Run agent, trusted, queued in order, one receipt | Both send at once; reply lost; restart while waiting | H, J · [Evidence](#9-evidence-for-shared-turns-and-git) |
| `chats.queue`, `queue` event | Read that chat, including the pause reason and named senders | Another workspace's chat id, missed events, restart during a pause | H, J · [Evidence](#9-evidence-for-shared-turns-and-git) |
| `AGENT_RESUME_QUEUE` | Run agent there | A replay after another Stop must leave the later pause alone | H, J · [Evidence](#9-evidence-for-shared-turns-and-git) |
| `AGENT_UNQUEUE` (new) | Sender or workspace owner | It starts at the same moment | H · [Evidence](#9-evidence-for-shared-turns-and-git) |
| `AGENT_STEER` | The running turn's sender | It ends as the steer arrives | H, J · [Evidence](#9-evidence-for-shared-turns-and-git) |
| `AGENT_CANCEL` | Run agent, exact turn | A late Stop after the next turn began | H, J · [Evidence](#9-evidence-for-shared-turns-and-git) |
| `checkout.create`, `write`, `rename`, `delete`, `upload` | Edit there, against the version read | Two people save at once; access lost mid-upload | H, J |
| `git.stage`, `git.unstage` | Edit there | The index moved | H |
| `git.commit` | Commit there, as the sender | No Git identity; a configured name in the checkout | H, J · [Evidence](#9-evidence-for-shared-turns-and-git) |
| `git.createBranch`, `git.tagCreate` | Commit there, recorded as this workspace's | A name that exists privately must not say whose it is | H |
| `git.checkoutBranch` | Only names this person may see | F6 | H |
| `git.merge`, `git.continue`, `git.abort` | Commit and Edit, exact target | A teammate's merge in progress | H |
| `git.fetch`, `git.push` | Publish, checked at GitHub now, as the sender | GitHub access gone; host replays an old signature; reply lost | H, J · [Evidence](#9-evidence-for-shared-turns-and-git) |
| `repository.prepare`, `repository.cancelPrepare` | Organization machine: reuse only, in a project the person has | "Choose" naming a repository in another project | H |

**Evidence.** Rows marked Astra 2 are that agent's, or shared; I only show who may ask.

| Rows | State | Test and counterexample |
|---|---|---|
| Every row, for "a member without" | Closed `bf502a6cd` | `host-visibility` "answers every read and operation as one that never existed" |
| Every read, for the owner and a teammate with access | Closed `bf502a6cd` | `host-visibility` "answers its owner and a teammate alike, and nobody once they are off the list". Not `PTY_LIST` and `agents.signIn`, which are only for the device that opened them |
| Every row, for "a removed member" | Closed `bf502a6cd` | The same test: `not-a-member` for all 25 reads and 33 operations |
| Every row, for a device from before `authority` | Closed `bf502a6cd`, `3859d4c60` | `host-directory` "answers a device that doesn't speak of people only that it must update"; `older-versions` with A's real app |
| `workspace.list`, `workspace.get` | Closed | `host-visibility` "is no part of what the rest of the host says" |
| `chats.*`, `messages.*` | Closed | `host-visibility` "gives nothing to its ids asked for in someone's own"; `host-adapter` "searches only current chats in this binding", "checks Read again after reading the transcript window" |
| `checkout.list`, `checkout.read`, `checkout.upload` | Closed | `host-removal`, during a chunked read and an upload |
| `git.status`, `git.diff`, counts | Closed | `host-adapter` "returns no stale result when the grant is revoked while a read waits on the engine" |
| `git.show`, `git.blame`, `git.log` | Closed | `host-visibility`: a commit copied from a private workspace answers as an unknown one |
| `git.branches`, `git.remoteBranches`, `git.listAllBranches`, `git.tagList`, `git.stashList`, `git.checkoutBranch` | Closed | `host-names` |
| `git.createBranch`, `git.tagCreate` | Closed | `host-names`: a taken hidden name fails like any other failure. That it failed can still be guessed at |
| `PTY_*` | Closed on Linux | `terminal` "isolates output and control by controller, grant and binding and stops on lost authority"; `host-directory` "opens the separated terminal…" |
| `agents.list` | Closed `bf502a6cd` | `host-directory` "tells only an administrator when someone last signed an agent in". **It was open until now:** any member could see it |
| `AGENT_SIGN_IN*`, `agents.signIn` | Closed | F12 |
| `workspace.create` | Closed `0265d6d34` | `host-directory` "is not made or received past the number its owner may have" (two at once), "made just before the host died belongs to who asked for it"; `host-names` "a new workspace's base" |
| `workspace.access`, `share`, `reassign` | Closed | `host-directory` "offers exactly what the host would then do"; 09-e |
| `checkout.create`, `write`, `rename`, `delete`; `git.stage`, `unstage` | Closed | `host-together` |
| `chats.upsert`, `AGENT_SET_*`, `AGENT_PROMPT`, `AGENT_UNQUEUE`, `AGENT_STEER`, `AGENT_CANCEL`, `git.commit`, `merge`, `continue`, `abort`, `fetch`, `push` | Astra 2 | Who may ask: the first four rows here |
| `repository.prepare`, `cancelPrepare` | Closed | `host-repository-prepare` "clones nothing on a %s machine with an account directory", "asks once when several of the controller's checkouts match, naming no other" |

**Not operations, checked the same way:**

| Path | Rule | Counterexample | Evidence |
|---|---|---|---|
| Live events, replay, `resume` | Checked at publish and again at each delivery | An old cursor after removal; events from before access was given | Closed `6def8ce8e`, `bf502a6cd`. `host-directory` "is heard live no longer by someone %s"; `remote-host` "never buffers hidden events or replays a shared workspace after its owner makes it private" |
| `snapshot` | Checked at capture, after collection | Removal between the two | Closed. `host-adapter` "rechecks snapshots, receipt replay and pending questions after owner and list changes" |
| `pending`, `answer` | The turn's sender, any of their devices | A teammate answers; the same person's two devices answer at once | Astra 2. `host-adapter` "accepts one %s answer across devices", "rejects an answer from the original controller after an account change" · [Evidence](#9-evidence-for-shared-turns-and-git) |
| `status`, receipt replay | Visible now, own operation | Reading an old result after removal | Closed `bf502a6cd`. `host-removal`: an earlier receipt and its status are refused after each kind of removal · [Evidence](#9-evidence-for-shared-turns-and-git) |
| `session.capabilities`, `relay.recoveryPass`, re-entry invitation | No effect on access | A removed person's saved pass reconnects | Closed for the answer: whoever connects again hears `not-a-member` (`host-directory` "asks for a device it was not told of yet"). A Relay recovery pass of a removed person: **not tested by itself**, it opens the same session |
| Attached desktop app | On an enrolled host, its account's rights only, not every repository | Another account signs in on that computer | Closed `bf502a6cd`. `host-directory` "gives the app on the computer itself only what its person may see" |
| Direct, SSH and Relay | The same answers on all three | One route skips the directory | Direct and Relay: `shared-host-journey`, and Astra 2 `e9035002a`, `421322784`. The rules sit behind one transport class. SSH: **not tested** with a directory |

**Control plane, called by the host or the signed-in app:**

| Route | Counterexample | Evidence |
|---|---|---|
| Enroll, unenroll | A member who is not an admin; a host already enrolled elsewhere | Closed `22c4297b6`, `9fbc6283d`. `machines.integration` "enrolls an organization's machine for its administrators only, once, by the host's own key", "tells a released machine that nobody may use it" |
| Register a device, device statement | Someone else's key; a statement used on another host | Closed `22c4297b6`, `64a768850`. "takes a device only from the person whose device proves its key", "never takes back a device that was removed". There is no separate device statement |
| Fetch the directory | Another machine's key; a replayed request; a change during the wait | Closed `22c4297b6`, `1228022a9`. "answers only the host that was enrolled, and only for its own question", "wakes a waiting host for a removal", "lets any number of computers behind one address ask". A replayed question gets an answer only its own host accepts (`directory`) |
| What servers keep | A planted repository, workspace and chat name, searched for in every table and log after the journey | Closed `3859d4c60`. `host-outbound`: every request a host sends, searched for planted chat, branch, file and folder names. `github-access.integration` "keeps a repository's name in no table and no log": all tables and all output. **Railway, router and Cloudflare logs: not possible here** |
| Manage members, projects, trust | A member raises their own access; a deleted organization | Closed `22c4297b6`, `d39dd18cd`. "names people and what they may do, and nothing by itself", "refuses an edit that would make the list too large to read". A deleted organization, run by the reviewer on PostgreSQL: a waiting computer hears that nobody may use it after 25 seconds, and its next question gets the same answer |
| Push token | A signature for another repository, workspace, person or operation; used twice | Astra 2. `github-access.integration` · [Evidence](#9-evidence-for-shared-turns-and-git) |

## 5. What each exit must also survive

| Case | State | Evidence |
|---|---|---|
| Lost access while connected | Closed on Linux | 09-c. Nothing in the product can suspend an account, so that is not tested |
| Two people or devices at once | Closed on Linux | `host-together`; `host-directory` two creates at the limit; `shared-host-journey`: one installed host, two accounts, three devices |
| Lost reply | Closed | `host-recovery`: 19 cases, direct and Relay. `host-directory` "shared or given away with the reply lost". `enrollment-cli` "also when the answer was lost". **Limit:** when giving a workspace away also ends the giver's own sight of it and that reply is lost, the app can't learn that it worked. It hears `unknown-workspace` |
| Asleep or off past its limit | Simulated clocks only | 09-d. Real sleep and wake: native |
| Crash and restart | Closed for workspaces and messages | `host-crash-recovery`; `host-directory` "made just before the host died"; `prompt-store` "survives SIGKILL on both sides of every row write and commit". A list is saved in one transaction. A kill between receiving and saving it: **not tested** |
| Older client | Closed `3859d4c60` | `older-versions`, with A's app built from `65352d182`. **Host not enrolled:** pairs, creates, chats, prompts, stops as before. **Host enrolled:** it can't connect, changes nothing and keeps its pairing. It says the computer is unreachable, with the cause `update-required`, and does **not** say "Update Zeros" |
| Older host | Closed `3859d4c60` | `older-versions`: this app against A's host works as before and sends it nothing new |
| Rollback, agreed with the lead | Closed `3859d4c60` | `older-versions`: A's engine refuses the database at schema 21, enrolled or released, and leaves it unchanged. It opens the copy kept before the upgrade. **So releasing does not make the profile readable for A.** Going back means that copy, with the devices it had then |
| Local, Cloud, iOS Cloud and Bots unchanged | Closed, commands below | B changes no file of the renderer, Cloud worker, iOS, web or Relay |
| Cloud attribution | Astra 2 | Its switch stays off after B |

Run the older release with `git worktree add --detach /tmp/a-src 65352d182` and `ZEROS_TEST_OLDER_CHECKOUT=/tmp/a-src`.

### Unchanged products: what to run on the final commit

```sh
# Local, organization-local, Bots screens, client contract, iOS layout
npx vitest run apps/desktop/src/engine/local-orchestration apps/desktop/src/engine/git apps/desktop/src/engine/workspace \
  apps/desktop/src/renderer/features/bots apps/desktop/src/renderer/platform/__tests__/cloud-bots.test.ts \
  apps/desktop/src/renderer/platform/__tests__/control-plane-contract.test.ts \
  apps/desktop/src/renderer/shell/__tests__/bots-destination.test.ts \
  scripts/__tests__/ios-repository-layout.test.ts scripts/__tests__/ios-design-foundations.test.ts

# Cloud worker
pnpm --filter @zeros/cloud-worker test

# Cloud, iOS Cloud and Bots on PostgreSQL (TEST_DATABASE_URL set), from apps/control-plane
node node_modules/vitest/vitest.mjs run src/cloud/bot src/ios-push
node node_modules/vitest/vitest.mjs run src/cloud/team-sharing src/cloud/projects src/cloud/project-routes \
  src/cloud/base-preparation.integration src/cloud/sweep-probe src/cloud/worker-config
node node_modules/vitest/vitest.mjs run src/cloud/api src/cloud/execution

# iOS app, macOS only
swift test --package-path apps/ios
```

Run here at `901d055ed`: Bots and iOS push 108 passed, sharing and projects 423, Cloud API and creator identity 149, desktop 525 without `engine/git` and `engine/workspace`, worker contract and Bots 13. **Not run here:** `engine/git`, `engine/workspace`, the rest of `cloud/execution`, the whole worker suite, the iOS app.

### What the owner should know

- **Branches on an organization's computer:** people see branches from work they can see, branches their own agents made and opened, branches on the remote, and the one open in the main folder. A tag an agent made itself is left out. After about 90 days, when Git drops its logs, a person's own branch is listed only while they have it open.
- **A new workspace** can start only from those. A branch known only from the remote starts from what was pushed.

## 6. Native checks, for the lead to run

| Platform | Check | Rehearsed first |
|---|---|---|
| Ubuntu | Enroll an installed host, two people, removal during a turn, control plane cut off, restart | Linux here, installed release, loopback control plane and Relay |
| Ubuntu, isolated terminal | From the shell: read another checkout, the host profile, `/proc` of other processes, the network, shared Git data; fork bomb and full disk | Here with Bubblewrap |
| macOS | The same shell tests, plus the login Keychain, which a sandboxed command can still read today | Not possible here |
| Windows | The same in the AppContainer, plus path case, junctions and access lists | Path rules only |
| Dev preview | Two synthetic accounts, two GitHub users, one host, one Cloud workspace | Loopback with PostgreSQL |

I need from 409, before step 5: two staff accounts in one organization, one of them not an admin, two GitHub test users with one shared repository, and one more repository only the first can push to.

## 7. Order

1. Contract agreed. No product code before the merge is confirmed.
2. Directory, enrollment, device accounts, F1 to F3. Then visibility and F4 to F6. Then live removal and age.
3. Sender, durable queue, Stop and answers, F7 to F10. Then commits and push, F11, F14, F15. Then the Cloud switch.
4. Trust and refusal, F12 and F13, then the terminal tests per platform.
5. The two-person journey, rehearsed on Linux with everything real except the accounts and GitHub.

## 8. Not tested or not claimed

- **macOS and Windows:** nothing of B has run there. Terminals for people who aren't trusted, and agents' refusal, need the native runs.
- **A real Dev preview,** real accounts, real sleep and wake, and Railway, router and Cloudflare logs.
- **GitHub access on a preview:** previews never get the App's secret. It stays with the fake-GitHub tests and the live token check.
- A machine's own administrator can read everything on it. The design protects members from each other, not from the person who runs the machine.
- An agent can still write another name into a commit it makes itself. The push is what is checked.

## 9. Evidence for shared turns and Git

Linux, 22 December 2026. The original code review covered `d2c1d4204`. The later runs below also cover the waiting sender, new GitHub tokens and Cloud commit bytes. The names below are Vitest test names, with parameter placeholders retained. The commit column identifies the test or the version exercised. The counterexamples describe what the assertion catches.

- `node scripts/internal-release/native-shared.mjs` ran `checks two people on one signed, installed host` at `d60afb643`. All 27 checks and cleanup passed on Linux with and without terminal isolation. Three paired controllers called the desktop service over local Relay. The installed Linux host ran OpenCode with a scripted model. The signed directory and GitHub refusals came from a loopback test server. The run with isolation unavailable used the Windows peer storage fixture. The lead reported that macOS, Windows and Ubuntu each passed the earlier 22 checks at `60957535a`. A missing OpenCode archive produced a single failed JSON result and successful cleanup.
- `shared-host-journey.test.ts` ran `shares one installed host between two accounts and three paired devices` over the direct local carrier. The window tests below exercised the renderer parser and bridge on real service output. These tests did not launch a packaged desktop window. The full installed window, two separate apps, the remaining role and carrier combinations, and final native reruns with all 27 checks remain open.
- The desktop tests ran with `pnpm test:git`. Three remote-host shards passed 682 tests with 19 skips. The later window and consent regressions passed separately. The targeted host run passed 319 tests. The GitHub and Cloud run passed 59 tests with Vitest and a disposable PostgreSQL database. No production accounts were used.

### Exits and findings

| Exit or finding | Commit and test | Counterexample and result |
|---|---|---|
| 11-a, F9 | `799b8dc1b` · `checks two people on one signed, installed host` · `history` and `sender` | A forged sender was rejected. The second device saw both senders, with matching names, operation ids and text in live messages, the window of history, search and the new snapshot after restart. |
| 11-a, F9, window | `e14b0dd5f` · `applies every shared stream frame and reconnects with a permission open (%s)` | A rejected message used to make later events look lost. Both kinds of host applied every frame, including queue events and the reconnect snapshot. The permission survived. Workspace list, detail, messages and search parsed. |
| 11-b, F7 | `799b8dc1b` · `checks two people on one signed, installed host` · `concurrentSend`, `resumed` · `fc6569720` · `enables the durable queue for unenrolled devices only on sessions speaking authority` | Simultaneous sends gave one start and one immediate queue receipt. The waiting message ran once. Without enrollment the sender was a device and the earlier app kept its original reply shape. |
| 11-b, removal | `624219fb7` · `drops only the removed member's message and starts the next eligible one` · `d60afb643` · `checks two people on one signed, installed host` · `removal` · `waitingRemoval` | The host suite never dispatched the revoked message. The installed run removed a member with a permission open, saw cancellation and refused the stale answer. The same member’s waiting message went from queued to dropped without a user transcript row. Only the eligible message behind it reached the model, exactly once. |
| 11-b, F8 | `b185cb60f` · `survives SIGKILL on both sides of every row write and commit` · `loads all chats before recovering either and retries each independently after disk full` | After each kill, SQLite matched the last committed queue, sender, transcript and payer state. A recovery failure in one chat could not discard either backlog. |
| 11-c, F10 | `624219fb7` · `allows a teammate with Run agent to stop exactly the named turn and take over` · `799b8dc1b` · `checks two people on one signed, installed host` · `stop` · `takeover` · `permission` · `lateActions` | Stop kept the backlog, the stopper went first and their second device answered. A teammate could not answer. A late Stop and Steer missed the next turn. |
| 11-d, F11 | `aa8f55504` · `commits as each initiator without changing the checkout or earlier commits` · `799b8dc1b` · `checks two people on one signed, installed host` · `author` · `payer` · `approvedRepository` | A missing organization identity refused the commit. Priya committed, the host recorded the machine payer and Arun requested publication. **Open** for a successful live push. The loopback server deliberately refused publication. With 409's two GitHub test users, check a normal push, a workflow file push and a refusal for the user without push access. Personal and organization sign-ins belong to D. |
| 11-d, F15 | `aa8f55504` · `reopens the provider under the next sender's Git identity, including an unlinked sender` | Reusing a chat could leave the previous person's identity in an agent shell. The provider reopened for each identity transition. |
| 11-e | `ce61989f4` · `uses the sender for Cloud commits only on explicit opt-in` · `switches commit attribution to the sender and back while preserving the turn's acting person` | The control plane kept creator attribution by default, opted into actor attribution and switched back. **Open** for two GitHub users on a real Cloud worker, subject to Arun’s approval. |
| 11-e, switch off | `c3625900f` · `preserves the exact pre-switch Git commit bytes by default and after switching actor commits off` | A sender different from the creator would change the bytes. With a fixed tree, timestamps and message, raw Git commit bytes matched the creator baseline by default and after rollback. They differed with actor commits enabled. This ran locally with PostgreSQL and the worker identity helpers. |
| 23 B, payer | `b6eee23e5` · `records one machine payer per started turn before launch, never for a waiting prompt or steer` · `799b8dc1b` · `checks two people on one signed, installed host` · `payer` | Duplicate sends, steering and the retained waiting message created no extra payer. Each dispatched turn had exactly one machine row. Personal and organization payment remain deferred. |
| 23 B, F12 | `41d371b4d` · `lets only an administrator change the agent sign-ins everyone here uses` · `e072fbbf0` · `withdraws both machine sign-ins, their links and last outcome on demotion` | A member could neither replace the login nor inspect the last sign-in. Demotion withdrew authorization from the open terminal and link. F13 and the other credential surfaces need separate evidence. |
| 23 B, F14 | `9f5a90e75` · `keeps transfer credentials and delivery signatures out of receipts, diagnostics and transcripts, including on retry` · `0dd3526c2` · `checks again after the answer and wipes the token even if Git fails` | The host refused after authority changed. Planted credential material stayed out of the recorded outputs and the token buffer was cleared. |

### Operation, read and route evidence

| Operation or read | Commit and test | Counterexample and result |
|---|---|---|
| `chats.upsert`, `AGENT_SET_MODE`, `AGENT_SET_MODEL` | `4e2d6429a` · `allows agent choices and the login's own terminal without shell access (%s)` · `0e1441f1c` · `keeps mode and model fixed while waiting and ignores a caller-supplied identity` | A chat could start yet reject the next choice without interactive isolation. Both enrolled machine kinds allowed agent choices. Queued choices survived promotion. |
| `AGENT_PROMPT` | `b185cb60f` · `queues the third chat at the device limit and retries when either other agent ends` · `keeps a promotion queued until dispatch, across host shutdown during the checkout check` | Neither an occupied slot nor shutdown before dispatch lost the message. |
| `AGENT_UNQUEUE` | `624219fb7` · `lets only the sender or owner remove work before dispatch (%s)` · `799b8dc1b` · `checks two people on one signed, installed host` · `lateActions` | An unrelated teammate could not remove a message. The second device removed its own waiting operation and could not remove a running one. |
| `AGENT_STEER` | `624219fb7` · `lets the sender steer from a different grant without starting a second turn` · `queues a teammate's steer as their own message` · `does not apply a late steer to the sender's next turn` | Steering followed the sender across devices. Another person's text queued under their name. A stale turn id sent nothing. |
| `AGENT_CANCEL`, `chats.queue`, `queue` | `b6eee23e5` · `returns the named Stop and bounded queue in order and announces pause and resume` · `pauses old messages on %s even if completion arrives before the timer` | Stop and a day away both paused dispatch, including a wake before the next timer tick. The view and events reported the pause. |
| `AGENT_RESUME_QUEUE` | `e242c3bdb` · `receipts a resume from a teammate and never resumes a later pause on replay` | A repeated operation could not release a newer Stop. |
| `pending`, `answer`, `snapshot` | `624219fb7` · `offers pending requests and snapshots to the sender's other device only` · `accepts one %s answer across devices and excludes the workspace owner` | Both permission and question answers settled once. Ownership of the workspace gave no right to answer. |
| `status`, replay and restart | `5ad8bbc8c` · `keeps dispatched prompts delivered and other writes unknown after the host is killed once it %s` · `settles a lost prompt once as %s and keeps dropped text recoverable` | Direct and Relay returned the interrupted turn id. The delivered card went away without a retry. Dropped text stayed recoverable. Other writes retained their original expectations. |
| `messages.window`, `messages.search`, `message` | `b13a5f25e` · `sends search hit senders only to sessions speaking authority` · `e14b0dd5f` · `applies every shared stream frame and reconnects with a permission open (%s)` | Sessions without authority received no new sender field. The current window accepted sender metadata and the workspace access summary. |
| `agents.list`, `agents.signIn`, `AGENT_SIGN_IN`, `AGENT_SIGN_IN_LINK`, `AGENT_SIGN_IN_CANCEL` | `e072fbbf0` · `withdraws both machine sign-ins, their links and last outcome on demotion` · `4e2d6429a` · `allows agent choices and the login's own terminal without shell access (%s)` | A current administrator could use the issued login terminal. A guessed id and ordinary terminal creation stayed refused. Demotion removed login access. |
| `git.commit`, `git.merge` | `a168b03a0` · `keeps checkout authorship for an enrolled personal computer's commits, merges and agents without GitHub` · `joins only the enrolled workspace's own fetched ref without a launch publisher` | A personal checkout kept its own identity. The enrolled workspace could merge its own fetched ref without a development publisher. |
| `git.push`, `git.fetch` | `f53484118` · `asks once for simultaneous window pushes, remembers only Allow and never delivers a declined transfer` · `d2c1d4204` · `reports a connection ending during GitHub consent without blaming the person or sending a push` | Concurrent requests shared one question. A renamed project asked again. Cancel or a lost connection left no transfer and no card. The native macOS sheet still needs an operator check. |
| New GitHub token | `bf46e59db` · `retries a new token's refused ls-remote for ten seconds and never replays a push` · `424638661` · `gives a newly issued token time to become readable without minting twice` | Both reads survived three seconds of 401s and stopped after ten seconds of continuous refusal. A lost push reply left one receive-pack request and the correct branch tip. |
| Host GitHub request | `0dd3526c2` · `binds the device to this host, profile, operation, use and approved GitHub origin before asking` · `799b8dc1b` · `checks two people on one signed, installed host` · `approvedRepository` | Reused signatures and a changed checkout origin could not redirect the request. A lost fetch response surfaced as unavailable. |
| Push token, `/v1/remote-hosts/github-access` | `e78ce6d8c` · `two replicas answer once, persist only ciphertext and retry revocation after restart` · `only a clear refusal loses repository access, and a lost reply never allows another mint` · `54a321704` · `a 401 from the scoped-token endpoint is a service failure` | Concurrent requests and a lost answer could not mint twice. Restart retained encrypted revocation work. App credential failure did not tell the person to reconnect. Live workflow-file pushes remain open. |
