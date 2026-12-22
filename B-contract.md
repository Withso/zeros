# Milestone B · proposed contract

**Updated 22 December** after the advisor's decisions. Section 13 says what is built, and wins over section 12, which wins over sections 1 to 11. The draft schemas are on `conductor/b-authority`: `packages/protocol/src/remote-directory.ts`, `remote-authority.ts` and `host.db` migration 21.

For the lead's decision. Sections 1 to 11 describe the first proposal. Read against `e92f7d6b6` (A's final code). C uses the same contract.
This file and `B-coverage.md` live on `conductor/b-coverage` only and are not meant to merge.

**The rule everything follows.** A stored grant says what the host's administrator gave a device. The directory says what that device's person may do now. The host acts only on what both allow, worked out each time it checks. The directory can only narrow a grant. A host nobody enrolled has no directory and behaves exactly as it does after A.

## 1. Identities

| Identity | Value | Who vouches for it | Never inferred from |
|---|---|---|---|
| Account | `users.id`, lowercase UUID | Control plane | Email, display name, device name |
| Organization | `organizations.id` | Control plane | A project or repository name |
| Project | `cloud_projects.id`, organization level only (question 1) | Control plane | Repository origin |
| Machine | `hostId` + `profileId` + the host's Ed25519 key | The key, pinned at pairing and enrollment | Host name. It is not a `cloud_v2_device_machines` row: that is a Connected Device, a separate intent |
| Device | `controllerId` + its device key, one key per pairing | The key. Its account comes from a signed device statement | `controllerName` |
| Workspace | `hostId` + `workspaceId` + binding `generation` | Host | Path, branch, native id |
| Creator | account + `controllerId`, set once | Host, from the device's account when it created the workspace | Current owner |
| Workspace owner | account + `ownerRevision` | Host. Starts as the creator, changes only by reassignment | Creator, payer |
| Sender | account + `controllerId` + `operationId`, on every message and turn | Host, from the authenticated session | Anything in the request |
| Payer | `{source: "machine" \| "personal" \| "organization", id, provider, revision}`, fixed when the turn starts | Host policy | Sender. Never replaced to make a turn succeed |
| Git actor | On an organization machine, the sender's `{accountId, githubUserId, name, email}`. On a personal machine, the checkout's own Git identity, as on a host nobody enrolled | Directory; on a personal machine, its owner's Git settings | The workspace owner, the payer. On an organization machine, also never the checkout's `user.name` |
| Publisher | the sender, checked at GitHub at the moment of the push | Control plane | The right to commit |

`WorkspaceScope` (`workspace-client.ts`) already has the fields C needs: `accountId`, `deviceId` (the controller), `owner`/`ownerId`, `projectId` and `accessRevision`. B fills them. `accessRevision` is `<directory revision>.<workspace access revision>`, opaque to a client.

## 2. The signed directory

Canonical JSON (`canonicalRemoteJson`), Ed25519, signed under the context `zeros.remote.directory.v1`. At most 512 KiB and 200 members.

```ts
RemoteDirectory = strict({
  v: 1, keyId,
  audience: { hostId, profileId, hostKey },          // another host's copy never verifies here
  machine: { machineId, kind: "personal" | "organization", ownerId, isolation: "required" | "trusted-people" },
  revision: int,                                     // per machine; a lower one is refused, across restarts too
  issuedAt, refreshAfter, expiresAt: time | null,    // null only for a personal machine
  nextKeys: [{ keyId, key }],                        // rotation: trusted only because a current key signed it
  projects: [{ projectId, name }],
  members: [{
    accountId, name, role: "owner" | "admin" | "member",
    trusted: boolean,                                // this person, on this machine
    git: { githubUserId, name, email } | null,       // noreply address
    devices: [deviceKey],
    projects: [{ projectId, capabilities: RemoteCapability[], otherWorkspaces: boolean, workspaceLimit: int | null }],
  }],
})
RemoteDeviceStatement = strict({ v: 1, keyId, accountId, deviceKey, hostId, profileId, issuedAt, expiresAt })
```

- **What Zeros servers store:** accounts, device keys, machine, projects and permissions. Never a repository name, workspace, chat, file or path.
- **Placing repositories in projects** happens on the host: `zeros host repositories place <id> --project <projectId>`. An unplaced repository is visible to no member.
- **Trust starts at enrollment.** `zeros host enroll --organization <id> | --personal` signs in, proves the host key and pins the issuer's keys. A host with only A's `enrolled-account` file is not enrolled by an update.
- **Fetching.** The host signs a request with its own key, so no person's login is needed while it runs. The request waits up to 25 seconds for a newer revision. Every reply is a freshly signed directory, so freshness is proven even when nothing changed.
- **Account changes reach it** from membership, role, hold, suspension, session end, device removal and project changes, through the existing Postgres notifications. Target: applied on a connected host within 2 seconds.

### Age and working offline

| Machine | While offline |
|---|---|
| Not enrolled | Unchanged from A |
| Personal, enrolled | Works with no time limit for its owner's devices. Removals apply once it hears of them |
| Organization | Works until `expiresAt`, then refuses everyone and ends running turns, as lost access does. Default 24 hours, admin may choose 15 minutes to 7 days |

Age is accumulated, not read off the clock: it uses this run's monotonic time plus what was saved, so setting the clock back never makes a directory younger.

### When it changes

The same step A uses for `accessChanged`: no new epoch. In order: new checks use the new directory, connected sessions are told, turns whose sender lost access end, their terminals and sign-ins close, and their queued messages are dropped. `member.epoch` in today's `HostAccessDirectory` goes away: it would cut a device off from its own running work on every edit.

## 3. Workspace visibility, kept on the host

`{ projectId, creator, owner, ownerRevision, visibility: "private" | "shared" | "project", accounts, revision }`

- A person sees a workspace when their project permission allows it, and they own it, or it is `project`, or it is `shared` with them.
- With `otherWorkspaces` off, a device sees only what that device created for its own account.
- **Administrators** get no exception remotely. On the machine itself they can list, assign and remove a private workspace, as `zeros host workspaces` does now, without its content.
- New workspaces start `private` (question 2).

## 4. Protocol changes, all behind one session capability: `authority`

The schemas are strict, so a session that did not negotiate `authority` is never sent a new field.

| Name | Kind | Shape |
|---|---|---|
| `workspace.access` | read | the record above, with names, only for a visible workspace |
| `workspace.share` | operation | `{ visibility, accounts, expectedRevision }` |
| `workspace.reassign` | operation | `{ toAccountId, expectedOwnerAccountId, expectedOwnerRevision }` |
| `AGENT_UNQUEUE` | operation | `{ chatId, operationId }`, the queued prompt's own id |
| `AGENT_PROMPT` result | addition | `{ state: "started", turnId }` or `{ state: "queued", ahead }`, answered as soon as it is saved |
| `AGENT_STEER` result | addition | `{ state: "steered" }` or `{ state: "queued", ahead }`. 410 owns the handler, B the rule |
| `message` | event | `{ workspaceId, chatId, operationId, turnId \| null, sender, text, state: "queued" \| "running" \| "dropped" }` |
| `access` | frame | `{ account, machine, directory: { revision, expiresAt }, removed: [workspaceId] }` |
| list and transcript rows | addition | `access` on a workspace; `sender` on a `user` entry, `null` for older entries |

- `access.removed` names only workspaces this session was shown. C purges its caches from it. After access is gained, the client asks for a snapshot: events from before are not replayed.
- `workspace.share` and `workspace.reassign` need ownership, not a repository capability, so they get their own authority kind, `own-workspace`, beside `prepare-repository`.
- **An older app on an enrolled host** has no account statement. It is refused with `update-required`, never shown an empty list. Refusal reasons are already free text to older apps, so this parses.

## 5. Who may do what in a chat

| Action | Allowed |
|---|---|
| Send | Anyone with Run agent there. Queues behind whatever is running or waiting |
| Steer | The running turn's own sender, from any of their devices, on that exact turn. Anyone else's joins the queue |
| Answer a permission or question | The turn's sender, from any of their devices. Never another person. Cloud has the same rule |
| Stop | Anyone with Run agent there, for the exact turn named (Cloud's rule). A turn that already ended: nothing happens |
| Remove a queued message | Its sender or the workspace owner |
| Take over | Stop, then Send. The new turn is the new sender's |

**The queue is durable on the host**, in order, at most 32 a chat. Each message is checked again when its turn comes. After a restart, messages that never started still run if their sender may still send them. The turn that was running is reported as interrupted and never rerun.

## 6. Payer, Git and publishing

- **Payer in B:** the machine's own provider login, recorded on each turn. `personal` and `organization` are in the contract and refused with `payer-unavailable` until D. A's development-only Cloud text consent stays off on enrolled hosts.
- **Provider sign-in** on an organization machine is for its administrators. Today anyone with Run agent, Edit and Terminal can replace the login everyone uses.
- **Commits on an organization machine** take the sender's identity from the directory, in handlers and in agent shells, set again for every turn because a provider session outlives a turn. With none: `git-actor-missing`. It never falls back to the checkout's configured name.
- **Commits on a personal machine** keep the checkout's own Git identity, in handlers and in agent shells. Only its owner uses it, so there is nobody to mistake them for, and they can commit without a GitHub connection, for example with GitLab. `git-actor-missing` never happens there.
- **Push needs the device's own signature.** The device signs the push, or the prompt whose turn may push. The host sends that to the control plane, which checks the signature, membership, permission and the person's GitHub access now, and returns a token for that one repository, sealed to the host, for at most 10 minutes. A host therefore cannot push as someone who did not ask. The token goes only to the existing bare-repository transport.
- **Limit:** opening a pull request stays with the person's own app and GitHub connection in B. An agent opening one is D's.
- **Cloud:** `CLOUD_V2_ACTOR_COMMITS_ENABLED`, off by default. The worker already understands `gitIdentitySource: "actor"`, so I expect a control-plane change only. I will prove that first.

## 7. Refusals

| Reason | When | What an older app sees |
|---|---|---|
| `unknown-workspace` | Not visible, or does not exist. The two are identical, including which checks run | same |
| `update-required` | The device never proved an account | its text |
| `not-a-member` | The account lost its place on this machine. Also ends the session | `access-revoked` state |
| `directory-required`, `directory-expired` | Enrolled with none yet, or too old | text |
| `isolation-unavailable` | The person is not trusted here and this machine cannot isolate that action | text |
| `owner-required` | Sharing or reassigning a visible workspace someone else owns | text |
| `access-changed` | `expectedRevision` or the owner moved | text |
| `workspace-limit`, `queue-full` | The limit is reached | text |
| `payer-unavailable`, `git-actor-missing`, `publish-refused` | Stored as the operation's failure, with a sentence for the person | text |

No reason names a person, project or workspace the caller could not already see.

## 8. Isolation

| On an organization machine | Trusted person | Everyone else |
|---|---|---|
| Files, Git status, diff, commit in their own workspaces | Yes | Yes |
| Terminal | Yes | Off in B, on every system. The isolated shell has no limit on processes, memory or disk yet. D adds them, then runs the escape tests |
| Agents | Yes, as today | Off in B, `isolation-unavailable` |

**Why agents stay off:** they run as the machine's own user. The provider sandbox hides Zeros data and logins, but a person can approve a command outside it, and that command can read every other checkout. A whole-session container is a separate piece of work (question 3).

An administrator names each trusted person. It is off for everyone at enrollment, membership never turns it on, and the host's own terminal shows who has it.

## 9. Schema changes I need numbers for

**Host database, one migration (21):**
- `host_directory`: the document, signature, revision and accumulated age. `host_directory_keys`: pinned issuer keys.
- `remote_workspace_access` and `remote_workspace_shares`: section 3. Workspaces made before enrollment get no row, and nobody sees them remotely until the administrator gives each an owner on the machine.
- `host_repository_projects`: which project each repository is in.
- `host_prompt_queue`: message, chat, sender, order, state.
- `host_transcript` gains nullable sender columns.
- `host_workspace_refs`: branches and tags each workspace made, so others' names stay hidden.

**Control plane, one expand migration (0347):** `remote_machines`, `remote_machine_projects`, `remote_machine_members`, `remote_machine_devices`, all system-only like the other Cloud tables. Commit attribution needs none.

**Rollback.** An older engine already refuses a newer host database. Restoring the backup from before enrollment would bring back repository-wide access, so rollback across 21 requires `zeros host unenroll`, which ends every paired device's access first.

## 10. What I need from you

1. **Protocol and `serve.ts`:** the schemas above in `packages/protocol/src/remote-*`, and `hostServeSteps` passing `access`. I can draft both as a patch for you to take.
2. **Numbers:** host 21 and Cloud 0347.
3. **Agreement with 410:** the `access` frame, the `message` event and `accessRevision`, because C's cache and offline queue depend on them.

## 11. Questions

1. **Projects.** May B use `cloud_projects` for organization machines? I recommend yes: D needs one project identity across Cloud and machines. Creating one is behind Ready Copies today, so it would need its own switch. The alternative is a separate table and later a merge.
2. **Default visibility.** Private for new workspaces? I recommend yes. Cloud shows them to the whole organization today, so the two would differ.
3. **Agents for people who are not trusted.** Is refusing them enough for B's exit? I recommend yes. Building the container on three systems would be the largest item in B.
4. **Stop and other people's queued messages.** Cloud's Stop drops everything waiting in the chat. I recommend that a host's Stop ends only the named turn and keeps teammates' messages. Or should it match Cloud?
5. **Push through a signed request to the control plane.** Is that acceptable? It means no push while the control plane is unreachable. The alternative is the device handing the host a token directly, which leaves the host able to use it for anything until it ends.
6. **Pairing code on organization machines.** Keep the typed code for every device, although the directory already names the person? I recommend keeping it in B.

## 12. After the decisions

### What changed while drafting

| First proposal | Now | Why |
|---|---|---|
| `expiresAt` in the directory | `maxAgeMs`, and the host's own `nonce` in every answer | The host counts from its own question, so no clock on either side decides |
| `nextKeys` in the directory | Separate signed links, one key to the next | A host that was away for several key changes can still follow them |
| A signed device statement at pairing | None. The app registers its device key, and the host's next directory names it | One source of truth instead of two |
| `own-workspace` as a new authority kind | `workspace.share` and `workspace.reassign` need Read, and the host checks ownership | Older code needs no new kind |
| Visibility record holds a project | The project comes from where the repository is placed | A moved repository can't leave its workspaces behind |
| `accessRevision` from the directory's revision | From this person's project `revision`, their share's `since`, ownership and visibility | Inviting someone else moves nobody's |

**Agents, terminals, setup, run and MCP** go through one decision function on the host, which answers `full`, `isolated` or a refusal. It is not built yet. A full terminal needs a trusted person (`fullTerminal` in the directory) or, on a personal machine, the owner's acceptance for that device. It is refused in any workspace that someone not trusted can edit.

### Which directory a host can read

- A format is strict, so any new field is a new format. This code reads format 1 only.
- The host sends the oldest and newest format it reads. The control plane signs the newest both know.
- **What an older format cannot say becomes less access.** If a later format adds a limit, a host that can't read it is sent that person without the permission the limit belongs to. It is never sent the permission alone.
- A host sent something newer than it reads refuses it, keeps what it has, tells its owner to update, and stops at its age limit like any host that hears nothing.
- The control plane signs a format for at least 90 days after the last host reading it was seen. After that, such a host must update first.

### Saved history on a device

`machine.offlineHistory` is `allowed` or `prohibited`. Organization machines start as `prohibited`; personal machines are `allowed`, and each device still has to turn it on.

| Situation | The device |
|---|---|
| `prohibited` arrives | Purges that machine's saved chats at once, and keeps none until it is `allowed` again |
| Device is offline | Opens saved chats only until the `access` frame's `expiresAt`. On a personal machine there is no limit |
| Past `expiresAt` | Hides them, keeps the encrypted file, and asks again on reconnect |
| `removed` names a workspace, or `workspace.list` no longer has it | Purges it. The list decides; `workspace.get` only when the list was cut short |
| `not-a-member`, or the pairing ended | Purges everything from that machine |
| `changed` names a workspace | Drops what it kept under the earlier revision and asks for a snapshot |

A device that never comes back online can't be told. It loses the history at `expiresAt`, never sooner. The clock there is the device's own, so this protects against forgetting, not against someone who controls the device.

### A machine that slept, or was off, past its limit

- The host judges age before it answers anything after waking, so nothing runs in between.
- Everyone is refused with `directory-expired`. Running turns end as when access is lost, with `interrupted` in the chat.
- **Waiting messages stay.** Nobody lost access; the host just can't tell. When it is answered again it checks each one, starts those still allowed, in order, and drops the rest.
- Files, branches and chats are untouched. The machine's own administrator can still use it locally.
- The first answer ends it. Nobody has to pair again.
- If the clock went back while it was off, the host can't tell how long that was, so it waits for an answer too. A correction under two minutes is ignored.
- A personal machine has no limit, so this never happens to it.

### What Zeros servers keep about machines

Proposed periods. Nothing else about a self-hosted machine is kept, and no content passes through except where marked.

| Record | Holds | Kept |
|---|---|---|
| Machine | Its id, host and profile id, public key, a name its owner gives, owner, who enrolled it, settings, last answered at (to five minutes) | Until it is released, then 30 days so the host can still be told, without the name |
| People on it | Account, trusted, full terminal, projects, limits, when added | Until removed or they leave the organization. Deleted with the account and at release |
| Devices | Account and public key, when added | Until removed. Deleted with the person, the account and at release |
| Removed device keys | The public key and when it was removed, not whose it was. Without it, a stolen device that is still signed in could list itself again | Until the machine's own record goes, 30 days after it is released |
| Directory | Only its number and a fingerprint of its content. The text is made from the rows above for each request | With the machine |
| Changes by administrators | Who changed what for whom | As the organization's audit log |
| Push permission | Person, machine, GitHub repository id, time, result | 30 days. The repository's name is used once and not kept. The branch is never sent |
| Push token | The token itself, encrypted | Until it is revoked, at most 10 minutes after it was made, and retried until GitHub confirms |
| Relay room | Room id, keys, byte counts | 30 days after it was last used, as today |

- **Never kept:** repository names, workspace or chat names and ids, files, diffs, prompts, answers, terminal output, IP addresses beyond the platform's ordinary request logs.
- **What a host learns** about its people: account id, display name, role, noreply GitHub address and device keys. It keeps only the latest directory and deletes it when released.
- **The push permission is the one place a repository is named to us.** GitHub has to be asked about it.

### The two claims

1. **A project row alone starts no Cloud build: false, now fixed.** With Ready Copies on, one row without a repository made the background sweep prepare a base machine for its organization, and it appeared in Cloud's project lists. A project without a repository is now ignored in both places. Copies already ignored it. Rows for machines must not be written until every control-plane replica runs this.
2. **Revoking a push token after ten minutes: possible by GitHub's documentation, not yet proven live.** The person's own token can't be used: their Mac and Cloud share it, and revoking it would sign both out. GitHub can instead make a second token limited to one repository, which the existing revoke call accepts. `scripts/check-github-scoped-token.mjs` checks this with a Dev App: that the token is separate, reaches one repository, stops working once revoked, and that making a dozen doesn't push out the shared one. A person connected with a personal access token has no such token, so their push is refused with `publish-refused` until they connect the App.

## 13. What is built

On `conductor/b-authority`. The commands and the app are there, but the control plane's switch is off, so nobody can enroll a computer yet.

### Who may start a program

`launch-decision.ts` decides for agents, MCP servers, terminals, setup and run. Agents and terminals ask it now. Setup, run and MCP servers don't exist on a host yet, and must ask it when they do.

| | Agent | MCP server | Terminal | Setup, run |
|---|---|---|---|---|
| Host nobody enrolled, or a personal machine | Yes | Yes | Full if its owner accepted that for the device, else separated | Only with a full terminal |
| Organization, trusted | Yes | Yes | Full if an administrator allowed it **and** the host accepted it for the device, else separated | Only with a full terminal |
| The same, where someone not trusted can edit | Yes | No | Separated | No |
| Organization, not trusted | No | No | No, until D limits its processes, memory and disk | No |

- **Why a trusted person's agent stays allowed beside someone not trusted:** it loads no settings, hooks or MCP servers from the checkout, and asks before it runs a command. What the other person wrote can still mislead it, as any repository can.
- **A full terminal needs both sides.** The directory alone would let the control plane give more than the host's owner did.
- **"Can edit" is about now.** Files someone left before losing access stay.

### Names in a shared repository

A repository's worktrees share one set of branches, tags and stashes. On an organization's computer (`checkout.ts`, `workspace-refs.ts`):

- **Branches a person is told of:** those made in workspaces they can see, those on the repository's remote, and the one open in its main folder. Tags and stashes only when made in a workspace they can see. The rest are left out before the list is cut to its limit.
- **Whose a branch is comes from Git's own logs** (`branch-origins.ts`), not from its name. A name can be deleted with Git and used again by someone else, so what the host recorded is good only for the branch it was made for.
  - A branch an agent made and opened, with `git switch -c`, `git checkout -b` or a rename, belongs to its workspace.
  - One made with `git branch x` and opened a second or more later is listed only while it is open.
  - Once Git has dropped the start of a branch's log, after about 90 days, its name is shown only while one of that person's checkouts has it open.
- **What a new workspace may start from:** the same branches, by plain name. A branch known only from the remote gives what was pushed, never newer commits on this computer. A tag, a commit id or a full ref is answered like a branch that doesn't exist.
- **Any operation that starts from, renames or deletes a branch** asks the same rule.
- **Only requests about branches read the logs.** Each is kept until it changes.

### Enrolling and people: routes

Under `/v1/remote-hosts/machines`, signed in: list, enroll, read, change settings, release, set or remove a person, add or remove a device. `POST /v1/remote-hosts/directory` is the host's own, signed with its key.

- **Limits:** a host that proved its key may ask 120 times a minute, whatever address it shares. An address may be refused 240 times a minute.
- **A device's key** is only ever in a request's body, so request logs don't keep it.
- **`410` from a Dev preview** whose lease is being renewed is a refusal like any other: the host asks again within five minutes.

- **Proof:** a host and a device sign for one account and one purpose (`remote-machines.ts`). A proof is good for ten minutes.
- **Leaving the organization** removes the person from its machines. Coming back gives nothing back.
- **Releasing** ends everyone's access: for 30 days the host is still answered, with a directory that names no device.
- **Revisions** follow the clock. A control plane restored from a backup never reuses one, and passes what a host already holds.

### From the command line

On the host itself: `zeros host enroll`, `release`, `enrollment`, `people list|set|remove|trust`, `projects create`, `repositories place`, and `workspaces owners|assign`.

- **A host is enrolled and released while it is stopped.** The rest work while it runs, and reach it in seconds.
- **Enrolling is safe to repeat.** If the answer is lost, asking again names the same machine.
- **Releasing** first ends every device's access, then forgets whose each workspace was, who it was shared with, its projects and the devices it listed. If Zeros can't be reached, `--this-computer-only` does the host's part.
- **A workspace whose owner left, or made before the host was enrolled,** gets an owner with `workspaces assign`, only at the machine. `workspaces owners` lists each one's id, repository and owner, never its title, branch or files. Who else sees it stays, and the new owner's own limit doesn't stop it.
- **Removing someone who wasn't trusted, or trusting them,** prints which workspaces they could change files in until then.
- **Letting someone in who has no device** adds that a device removed here before must be paired again.

### What a device is told

- **`accessRevision`** is made from what this person may read and since when: the workspace, how they see it (as owner, by share, by project) and their project's own revision, which moves only when Read or "other people's workspaces" changes. For someone who sees it by project, it counts from when the workspace opened to the project, so a new owner is nothing new to them. Allowing more, or changing someone else's access, never moves it.
- **`changed` and `removed`** name only workspaces that connection was shown. While the host just can't tell who has access (`directory-expired`), both stay empty, so nothing is deleted.
- **`not-a-member`** is only for a device that was listed here and no longer is. Any other device hears `device-not-listed`, and keeps what it saved.
- **`expiresInMs`** is sent again each time the host proves its list, at least hourly.
- **Someone who loses a project** loses what was shared with them in it, also when they get the project back.

### A device and Zeros

- **The app registers its key** when it pairs, and when an enrolled host says it doesn't list this device, which covers pairings made before enrollment. That same Connect goes on once the host hears it.
- **Pairing never waits for it.** If Zeros can't be reached, the person sees `device-not-listed`, nothing saved is deleted, and the app tries again after 5 seconds, 30 seconds, 2 minutes, then every 5 minutes for about an hour. The next Connect starts it again.
- **What Zeros learns:** only about enrolled computers. The app asks which ones this person may use, compares them on the device, by the key the person checked when pairing, and says nothing about any other paired computer.
- **Signed out, or another account:** nothing is registered.
- **Forgetting a computer** in the app takes its key off the list, if Zeros can be reached.

### Not built

- The full terminal's question in the pairing step, waiting for the shell and its wording.
- Real isolation for agents (milestone D).
