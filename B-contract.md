# Milestone B · proposed contract

For the lead's decision. Nothing here is built. Read against `e92f7d6b6` (A's final code). C uses the same contract.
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
| Git actor | the sender's `{accountId, githubUserId, name, email}` | Directory | The checkout's `user.name`, the workspace owner, the payer |
| Publisher | the Git actor, checked at GitHub at the moment of the push | Control plane | The right to commit |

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
- **Commits** on an enrolled host take the sender's identity from the directory, in handlers and in agent shells, set again for every turn because a provider session outlives a turn. With none: `git-actor-missing`. It never falls back to the checkout's configured name.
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
| Terminal | Yes | Only where the platform's isolated shell passes its escape tests on that machine. Linux first. Mac and Windows stay off until their native runs pass |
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
