# Milestone D coverage

Agent 412. 23 December 2026. Source read at `00274aef2` (`main`). No product code yet.

**Status words**
- **used**: the installed app or an owner's command reaches it.
- **unused**: code and tests exist, nothing a person can press calls it.
- **absent**: no code.

**Paths:** `host/` is `apps/desktop/src/engine/host/`, `remote/` is `apps/desktop/electron/remote-hosts/`, `ui/` is `apps/desktop/src/renderer/`, `cp/` is `apps/control-plane/src/`, `protocol/` is `packages/protocol/src/`. `agents/` and `git/` are in `apps/desktop/src/engine/`, and `acp/`, `codex/`, `claude-sdk/` and `cursor-sdk/` in `engine/agents/adapters/`.

**Lines** are rough estimates of product code, without tests.

**Tests:** "today" means I ran it on 23 December on Linux. Anything else says so.

## 1. What matters most

| # | Finding | Evidence | Effect |
|---|---|---|---|
| F1 | **Nobody can sign an agent in from the app.** The host has both ways, a terminal and a link with a code, and the app's main process can send them. No button does. | Host: `host/adapter.ts:2215`, `host/agent-sign-in.ts:280`, `:336`. App: `AGENT_SIGN_IN` appears in no file under `ui/` | D1 is mostly wiring, plus F2 |
| F2 | **Sign-in needs a workspace.** Every operation but creating a workspace and preparing a repository goes to a workspace, so an empty computer can't be signed in from Machines. | `protocol/remote-host.ts:486`, `host/engine-port.ts:838` | Contract change: a sign-in on the computer itself. **Needs the lead** |
| F3 | **An agent and the computer's own Git settings.** On an organization's computer they must not meet. **Handled first, as P0** (`conductor/d0-host-logins`). | Details are with the lead and the advisor | D4 starts after it |
| F4 | **D4 can't be proven on any server we have.** The computer routes refuse to start outside Dev, and Dev previews never get the GitHub App's secret (409, 22 December). | `cp/config.ts:1408` | A Dev server with the App, or a decision, **before** D4 starts. I know of none; 409 would know |
| F5 | **An agent's push has nobody to sign it.** A push needs a signature from the person's device that is at most 5 minutes old, for one operation. An agent's turn can last an hour, with the device asleep. | `protocol/remote-github.ts:19`, `:36`, `remote/controller.ts:2854`, `host/github-access.ts:75` | New contract: what the person allows when they send the message. **Needs the lead and the advisor** |

Smaller, but each changes the plan:

| # | Finding | Evidence |
|---|---|---|
| F6 | Only OpenCode can be installed by Zeros, and only by a command typed on that computer. The installer takes one file from an archive. Claude is one file (324 MB). Codex needs several (314 MB for its program, plus its helper, `rg` and `bwrap`). | `host/agent-cli.ts:283`, `acp/runtime.ts:150` |
| F7 | A Zeros update with a new OpenCode version makes the installed one disappear: the folder carries the version, and only the current one is looked for. Someone has to install again. There is no going back to the previous one. | `host/agent-cli.ts:89`, `acp/runtime.ts:54` |
| F8 | An OpenCode the owner installed counts as "unverified" unless it is exactly 2.4.4, so it can't run. | `host/host-cli-login.ts:37` |
| F9 | Windows offers sign-in and always refuses it. | `host/engine-port.ts:987` says yes, `host/agent-sign-in.ts:102` returns nothing |
| F10 | The owner has no way to forbid an agent, or to accept that Cursor acts without asking. The check exists, but no caller supplies the choices, so Cursor is always "needs opt-in". | `host/agent-inventory.ts:428`, `:525` |
| F11 | A standard host package contains no agent. Claude, Codex and Cursor go in only with build variables that no build script or CI job sets. | `scripts/build-internal-host.mjs:38`, `:47`, `:53` |
| F12 | The host's sandbox code names Codex 0.175.0 and Claude Code 2.1.341. `main` ships 0.179.0 and 2.1.353. **Both still pass on today's versions** (section 9), but CI never runs those tests. | `codex/host-sandbox.ts`, `host/sandbox-paths.ts` |
| F13 | A turn records who paid, always as "the machine". The columns for a person or an organization exist and nothing writes them. | `host/transcript.ts:70`, `host/host-db.ts:940` |

## 2. D1 · Agents on each computer (group 21)

**Asked:** decision 18; group 21; "Agent setup on an empty machine" in the runtime checks.

| # | What the plan asks | On `main` | Missing | Lines | Test today |
|---|---|---|---|---|---|
| 1-a | Find the five agents, with version | **used.** `host/agent-inventory.ts:216`, `:324`. Looks at the owner's choice, the managed copy, the package, standard folders, then the login shell's PATH | Nothing for Claude and Codex. F8 for OpenCode | 40 | `agent-inventory` "reports each provider's runtime and sign-in, never a path, digest or account", passes |
| 1-b | Tell missing, too old, untrusted, signed out, blocked and ready apart | **used** on the host: nine reasons (`protocol/remote-agents.ts`, `RemoteAgentUnavailableSchema`). The app only says "No agent is ready on …" | Words for each reason. Cursor and Antigravity always also say "not allowed" (`host/operation-params.ts:35`) | 60 | `agent-inventory` "reports a CLI others could change as untrusted-location, never as missing", passes |
| 1-c | Each computer lists its agents in Machines | **absent.** A computer's row has Connect, Disconnect and Forget (`ui/features/settings/machines-panel.tsx:37`). `agents.list` is read for the message box and Create only (`ui/platform/bridge/remote-host-bridge.ts:402`) | The list, with loading, empty, offline and error states. Only administrators' computers open a page today | 300 | none |
| 1-d | Offer a trusted existing agent and its login | **used** | Nothing | 0 | `agent-inventory` "uses only the CLI the host owner chose, when it is trusted", passes |
| 1-e | Install a missing one after a check | OpenCode **used** by `zeros agents install opencode`: HTTPS, SHA-512 of the archive, SHA-256 of the program, private folder, version check, one install at a time. Others **absent**. From the app **absent** | An operation with progress, cancel and a receipt. Pins for Claude, Codex, Cursor and Antigravity on each system. Several files per agent (F6) | 650 | `agent-cli` "installs once on request…", `acp/runtime` "rejects corrupted bytes without publishing them and retries cleanly", pass |
| 1-f | Two first runs at once, no network, cancelled, low disk, bad signature, interrupted | Two at once, corrupt bytes and a wrong version are tested | Cancel (there is no way to stop a download), a full disk and a kill during the download | 60 | `acp/runtime` "serializes cold installation across two engine processes", passes. The rest none |
| 1-g | Sign in from the Mac | Host **used by tests only** (F1). Claude, Codex and OpenCode in a terminal, Codex and Cursor by link | Buttons, the link with its code and "Only continue if you started this sign-in on …", the terminal, cancel, and how it ended. F2, F9 | 450 | `agent-sign-in` and `agent-link-sign-in`, pass. By clicks none. With a real account none |
| 1-h | Only the right person may sign in | **used.** On an organization's computer its administrators, elsewhere the owner's device (`host/adapter.ts:2573`) | Nothing | 0 | `host-directory` "lets only an administrator change the agent sign-ins everyone here uses", passes |
| 1-i | The code never reaches a chat, a log or a receipt | **used** | Nothing | 0 | `host-adapter` "…keeping its code out of the ledger", passes |
| 1-j | Update an agent when idle, keep running sessions on theirs | **absent.** A session keeps the exact file it started with (`sameRuntime`, `host/agent-sessions.ts`), and the host can tell whether it is idle (`host/adapter.ts:1305`) | Download beside the old one, switch when no turn of that agent runs, health check | 250 | none |
| 1-k | Go back when an update fails | **absent** (F7) | Keep the last working version, and remember a refused one | 120 | none |
| 1-l | Never change an agent the person installed | **used.** The installer writes only its own folder | A warning when the owner's own copy is too old | 20 | `agent-cli` "leaves the Antigravity install unchanged on version check and login", passes |
| 1-m | The owner's policy | **unused** (F10) | A setting the owner can change, in a command and in Machines | 120 | `agent-inventory` "applies the host owner's choices", passes, with choices only the test supplies |

**Total: about 2,000 lines. That is over the limit of 1,500, so I suggest two pull requests:** D1.1, the list, sign-in and policy (about 1,000), then D1.2, install, update and going back (about 1,050).

**Switch:** the staff switch `remoteWorkspaces`, checked in the window and again in main (`remote/entitlement.ts`).

**Every caller**
- `agents.list`: `ui/platform/bridge/remote-host-bridge.ts:402`, `:1024`, `remote/service.ts:1681` (notifications), `host/adapter.ts:1676`.
- The inventory: `host/installed-relay.ts:148` and `host/internal-launch.ts:277` build it. `host/engine-port.ts:715`, `:746`, `:808` and `host/agent-sign-in.ts` read it.
- The installer: `host/agent-cli.ts:146` and Local's OpenCode and Antigravity adapters. **A change to it changes Local too.**
- `readyAgents`: Create, the message box and the Git button.

**Questions**
1. May I send the sign-in and install to the computer itself, as `repository.prepare` is? It touches `remote-host.ts` and `adapter.ts`.
2. May Zeros download Claude Code, Codex and the Cursor SDK from npm on the person's computer? They would come unchanged from each maker's own package. The plan asks us to check the distribution rights first, and that is not my call.

## 3. D1b · Updates of Zeros on a computer

**Asked:** decision 16.

| # | What the plan asks | On `main` | Missing | Lines | Test today |
|---|---|---|---|---|---|
| 1b-a | Checked download | **used by command, from a local address only.** Signature, sizes and digests are checked (`remote/internal-installer.ts:415`), but it fetches from `127.0.0.1` (`:391`) | HTTPS, an address per channel, a release feed. **Nothing publishes one, and that waits for Arun** | 200 | `internal-installer`, `internal-service-update` and `host-install`: 104 pass |
| 1b-b | Only when idle | **used.** Turns, terminals, sign-ins, scripts and edits defer it (`host/adapter.ts:1305`, `host/admin-channel.ts:446`) | A host started by hand in a terminal can't be stopped by an update. Its owner has to do it | 40 | `internal-service-update` "defers the update when the host has active work or cannot check for it", passes |
| 1b-c | Back if it fails, no data lost | **used** (`remote/internal-service-update.ts:477`). If the new version changed the database, the host stays stopped and names the copy to restore | "Restores automatically" is not true after a database change. The plan asks for it | 150, or accept it | "removes a version that does not serve and starts the services again on the previous one", "leaves a service stopped… when the new version migrated its profile", pass |
| 1b-d | Automatic download | **used by command, off by default** (`zeros update --automatic`). It refuses every release that changes a database (`remote/internal-installer.ts:409`), and most of ours do | A rule for those, and something that runs the check | 80 | `internal-installer`, passes |
| 1b-e | The version of each computer, and "Update" in the app | **absent.** `zeros build-version` prints it on the computer. No answer to the app carries it | The version in an answer to the app, an update operation, the row in Machines | 300 | none |
| 1b-f | An administrator can postpone | A file on the computer can (`deferUntil`, `hourUTC` in `remote/internal-installer.ts:373`). In the organization's settings **absent** | A setting in the control plane, in the signed directory, and followed by the host | 200 | the file only, passes |
| 1b-g | Older apps keep working during a rollout | **used.** Each release must keep every remote version the last one had | Nothing | 0 | as 1b-d |
| 1b-h | The Mac app updates its own engine | Part of the app's own update | Nothing in D1b | 0 | – |

**Total: about 970 lines.** **Switch:** `remoteWorkspaces` in the app. The host's update policy file is off unless someone writes it. **Callers:** the installed `zeros update` only.

**Question:** a release that changes the database can't go back by itself. Do we accept "stopped, with the copy named" in D, or must it restore the copy?

## 4. D4 · Agents push and open pull requests

**Asked:** decisions 5 and 10; the plan's line "the agent never gets the GitHub access, the host pushes".

| # | What the plan asks | On `main` | Missing | Lines | Test today |
|---|---|---|---|---|---|
| 4-a | The host pushes as the person who asked | **used, for a person's press.** One repository, one use, ten minutes, `zeros/<workspace>` branch only (`host/publish-branch.ts:60`, `host/github-access.ts:75`) | Nothing for a press | 0 | `github-access` on the host and in the control plane pass. On GitHub: the token only, 22 December |
| 4-b | The same when an agent asks | **absent.** A host session gets no Zeros tools at all (`agents/gateway.ts:4427`) | A tool only the host answers, tied to the turn's sender | 250 | none |
| 4-c | Whose word it is, an hour later and with the device asleep | **absent** (F5) | What the device signs with the message: repository, branch, push and pull request, until the turn ends | 250 | none |
| 4-d | The agent never gets the GitHub access | **P0** (F3), on every system | OpenCode's commands in a closed space, with D3a | 200 | P0's own tests; `host-codex-sandbox` 11 pass, `host-claude-sandbox` 11 pass (section 9) |
| 4-e | Open a pull request | Local **used** (`git/github.ts:1509`), Cloud **used**. On another computer **absent**. The token allows contents only (`cp/remote-hosts/github-access.ts:185`) | `pull_requests: write` for this one use, create and read in the control plane, so that the host never sees more | 350 | none |
| 4-f | "Create PR" and "Change target branch" work | Grey with a reason (`ui/shell/pr/remote-git-actions.tsx:152`). `ui/shell/pr/target-branch-select.tsx:260` is Local and Cloud only | Both, plus the pull request's state on the row | 250 | the grey button only |
| 4-g | Commits keep their author | **used.** From the directory on an organization's computer, from the checkout on a personal one | Nothing | 0 | `host-adapter` "keeps checkout authorship for an enrolled personal computer's commits…", passes |
| 4-h | A real push through our own server | **not possible today** (F4) | A server | – | none |

**Total: about 1,300 lines.** **Switch:** `remoteWorkspaces`, and `REMOTE_MACHINES_ENABLED` on the server, which refuses to start outside Dev. **Callers of a push today:** the Git button and the hover card (`remote-git-actions.tsx`), through `remote-panel-actions.ts`, `controller.ts` and `adapter.ts`.

**Order:** 4-d first, as P0.

## 5. D3a · The closed space (rest of 10, and 23)

**Where someone who isn't trusted is refused today.** One function decides (`host/launch-decision.ts:56`). These ask it:

| Place | What it stops | Source |
|---|---|---|
| Every operation that needs Run agent or Terminal | Prompt, Steer, compact, mode, model, open a terminal | `host/workspace-access.ts:47` |
| A waiting message, checked again before it starts | Agent | `host/adapter.ts:638`, `:647` |
| A running turn, when trust goes | Agent | `host/adapter.ts:1445` |
| Start setup or a run | Setup, run | `host/adapter.ts:878`, `:2023` |
| A running script, once a second | Setup, run | `host/scripts.ts:56` |
| A terminal's shell, full or separated | Terminal | `host/adapter.ts:2261` |
| Reading a script's output, and the MCP list | Output, MCP | `host/adapter.ts:1703` |
| The separated terminal itself: for trusted people only, on every system | Terminal | `host/engine-port.ts:172` |
| What the app is told, so it can grey things out | All | `host/host-directory.ts:180`, `:185` |
| The app: scripts and Commit | Setup, run, agent | `ui/platform/bridge/remote-panel-scripts.ts:88`, `ui/shell/pr/remote-git-actions.tsx:61` |
| A full terminal for someone not trusted can't even be saved | Terminal | `protocol/remote-directory.ts:87`, `protocol/remote-machines.ts:68` |
| Agent sign-ins: administrators only, trusted or not | Sign-in | `host/adapter.ts:2573` |

**A second rule in the same function:** where someone untrusted can edit a workspace, nobody gets a full terminal, a script or an MCP server there. An agent still starts for a trusted person. So a planted file waits only for that person's approval.

| # | What the plan asks | On `main` | Missing | Lines | Test today |
|---|---|---|---|---|---|
| 3a-a | A terminal that sees only its checkout | Linux **used, trusted people only**: own namespaces, no network, no capabilities, system folders read-only, `.git` hidden (`host/linux-workspace-shell.ts:39`). Mac (`sandbox-exec`) and Windows (AppContainer) have one too | Enough to work in: see "What a Linux computer needs" | 150 | `terminal`, `linux-terminal-readiness`, `linux-userns-filter` with Bubblewrap 0.8.0 and 0.6.1: 23 pass. Mac and Windows not run by me |
| 3a-b | Limits on processes, memory and disk | **absent on Linux and Mac.** Windows stops at 32 processes (`host/windows-terminal.cs:263`), with no memory or disk limit | All three, per workspace and per person | 250 | none. The fork bomb and the full disk have never been run |
| 3a-c | Setup and run inside it | **absent.** Scripts run as the owner's account (`host/scripts.ts`) | A start inside the closed space. Setup needs the network to fetch packages, which the space blocks | 250 | none |
| 3a-d | Agents inside it | **absent.** An agent runs as the owner's account with the computer's sign-in | The agent's program inside, the sign-in outside: the hardest part | 500 | none |
| 3a-e | Credentials never reach a command, a chat or another person | Trusted people: hidden paths for Codex and Claude, and a check of everything an agent publishes | The same proof for an untrusted person, with planted credentials. OpenCode | 100 | sections 4 and 9 |
| 3a-f | Git hooks and settings can't be planted for the owner | The shell can't see `.git`. The host's own Git ignores the owner's settings (`git/host-git-environment.ts`) | Files the owner runs later: package scripts, setup, run, agent instructions | in the design | `host-claude-sandbox` "keeps every repository's Git data unchanged…", passes |
| 3a-g | Mac and Windows pass the same tests or stay refused | Refused | Nothing, until their tests pass. A sandboxed Mac command can still read some Keychain items (`host/cli.md`) | 0 | – |

**Total: about 1,250 lines in two pull requests:** terminal, setup and run (650), then agents (600).

**What a Linux computer needs for a closed space** (my reading, nothing tried yet)
1. **Bubblewrap and user namespaces.** Ubuntu 22.04's own package works. Newer Ubuntu can block user namespaces by AppArmor.
2. **Processes and memory:** a group with limits. The host already runs as a systemd user service, so `systemd-run --user --scope` could hold them without root. A host started by hand, or a system without systemd, has none and must stay refused.
3. **Disk:** no ordinary account can set a total for a folder. Choices: count and stop, a file system of fixed size (needs root once), or a limit per file. **The hardest of the three.**
4. **Tools:** the space shows `/usr/bin` and `/usr/lib` only. Node, pnpm, Python or Rust in the owner's home are missing.
5. **Network:** none today. Packages need a list of addresses, an agent needs its provider.

**Switch:** none yet. It needs its own flag, off by default. **For the one-day proof:** the fork bomb, the full disk and a filled memory, on Ubuntu 22.04 and 24.04.

## 6. D3b · Whose agent sign-in (decision 3)

| # | What the plan asks | On `main` | Missing | Lines | Test today |
|---|---|---|---|---|---|
| 3b-a | The computer's own sign-in | **used**, the only kind | Nothing | 0 | `host-adapter`, passes |
| 3b-b | The administrator sets the default and whether an owner may use their own | **absent** | A setting in the control plane and the signed directory, on the computer's page | 250 | none |
| 3b-c | A workspace owner's own sign-in | **absent.** There is one home folder for sign-ins (`host/provider-homes.ts`), and the inventory, sessions, sign-in and credential check all use it | A separate private home per person, in all four | 500 | none |
| 3b-d | Consent before teammates use it | **absent** | A question, its record, taking it back, and the check before each turn | 200 | none |
| 3b-e | Handing a workspace over never passes a sign-in on | True today, because there is only the computer's | A test once 3b-c exists | 30 | none |
| 3b-f | The payer never changes by itself | Recorded per turn, always "machine" (F13). `payer-unavailable` exists | Write the real one, refuse when it is gone | 100 | `host-adapter`, for "machine" only |
| 3b-g | An organization's sign-in on its computers | **absent** | D5, after F | 0 | – |

**Total: about 1,080 lines.** **Switch:** none yet. **Depends on 3a-d:** a person's own sign-in on a shared computer is safe only if other people's agents can't read that folder. Today they all run as one account.

## 7. D2 · All five agents work there (group 22)

| # | What the plan asks | On `main` | Missing | Lines | Test today |
|---|---|---|---|---|---|
| 2-a | Claude, Codex and OpenCode checked again after new versions | **used.** The fixed versions moved on (F12) | CI, or a check at each version change | 40 | section 9. OpenCode's adapter with 2.4.4: my probe only |
| 2-b | Cursor | **absent as a session** (`host/operation-params.ts:35`). Its files, sandbox helper and sign-in exist. Its adapter never uses the hidden list, and would load the checkout's own settings (`cursor-sdk/adapter.ts:1127`) | Host rules in the adapter, asking before it acts, modes, the opt-in (F10) | 300 | `agent-link-sign-in` for Cursor's sign-in, passes |
| 2-c | Antigravity | **absent as a session.** A one-turn check with an API key exists for tests | Host rules, sign-in from the Mac, permissions. Not on Windows (`host/agent-inventory.ts:395`) | 300 | `installed-antigravity` with a stand-in, passes |
| 2-d | Both pass D3's tests from the start | – | After 3a-d | – | none |
| 2-e | The same agent list as on this Mac | Create and the message box list ready agents only | Nothing once 2-b and 2-c exist, if D1's words are used | 40 | – |
| 2-f | Code shared by Local and Cloud | Local's adapters are about 29,000 lines, the Cloud worker has its own. They share `@zeros/protocol` | The plan doesn't say which parts. **I would drop it from D unless you name them** | ? | – |

**Total: about 680 lines without 2-f.** **Switch:** the list `HOST_SESSION_PROVIDERS`. It is read in `host/agent-inventory.ts`, `host/agent-sessions.ts`, `host/engine-port.ts`, `host/adapter.ts` and `host/mac-engine-port.ts`, so **adding an agent also offers it on the person's own Mac.**

## 8. What every group must also show

| Case | D1 | D1b | D4 | D3a | D3b | D2 |
|---|---|---|---|---|---|---|
| Access lost while it runs | Sign-in ends. Install stops | Not started | Push stops before GitHub | Space ends | Turn ends | as today |
| Two people or devices at once | One sign-in or install per agent | One update | One push per turn | Two spaces don't meet | Two owners, two payers | as today |
| Reply lost | One install | One update | One push, one pull request | One start | One consent | – |
| Killed in the middle | Nothing half installed | Recovers or names the step | Unknown stays unknown | Nothing left running | – | – |
| Older app or host | Says it can't, offers nothing | Keeps working | Grey, as today | Refused, as today | Computer's sign-in | Not listed |
| Local, Cloud, iOS and Bots unchanged | **Installer is shared with Local** | – | Token route is new only | – | – | **Adapters are shared with Local** |

## 9. What I ran for this list

| Check | Result |
|---|---|
| All host and transport suites | 1,941 pass, 71 skipped because they need another system, a tool or a variable |
| Agent installer shared with Local, and the host rules of the gateway | 81 pass, 2 skipped |
| Control plane: computers and GitHub access, on PostgreSQL | 35 pass |
| Installer, update, host install (3 files) | 104 pass |
| Real Codex 0.179.0 in the host's sandbox, scripted model | 11 pass, 3 for Mac and Windows skipped |
| Real Claude Code 2.1.353 in the host's sandbox, scripted model | 11 pass, 2 skipped, in the weaker mode for nested containers. **Full mode can't start on this machine** |
| Separated terminal with Bubblewrap 0.8.0 and 0.6.1 | 23 pass |
| OpenCode 2.4.4 on the host's gateway | See P0 |

**Not run:** macOS, Windows, a real agent account, a real GitHub push, any limit test. I installed `socat` from Amazon's packages on this machine for the Claude check.

## 10. Before code

| Needed | From | Blocks |
|---|---|---|
| Sign-in and install on the computer itself | Lead (contract) | D1 |
| Download of Claude Code, Codex and Cursor's SDK allowed | Lead, Arun | D1.2 |
| D1 as two pull requests | Advisor | D1 |
| After a database change: stopped with the copy named, or restored | Advisor | D1b |
| A server with the GitHub App for D4 | Lead, 409 | D4's exit |
| What a message lets its agent do on GitHub, and for how long | Lead, advisor | D4 |
| P0 | Done first | D4 |
| What "shared by Local and Cloud" means | Advisor | D2 |
