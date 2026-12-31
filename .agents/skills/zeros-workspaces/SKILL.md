---
name: zeros-workspaces
description: "Zeros Local and cloud workspaces: use for any change touching workspaces, the engine, bridge, Git/GitHub, agents, Design, terminals, previews, files, settings or their UI — every change must handle Local and organization owners, local and cloud placements, and switching between them."
---

<!-- GENERATED from agents/skills/zeros-workspaces.md by scripts/design-system/build-design-docs.mjs. Edit the workspace brief there, then run `pnpm design:docs`. -->

## Agent brief: local and cloud workspaces in Zeros

Zeros runs the same product against two runtimes. Handle both on every change.

**The model**

- **Owners.** The **Local** organization is the device Personal owner
  (`isPersonal`, shown as "Local"; `organization_id` is null). Collaborative
  **organizations** (Pro, Business, Team) are tenant roots with their own
  members and roles.
- **Placement.** A workspace row has `placement` `local` or `cloud`. Local workspaces
  run on the Mac's local engine and live in a Mac checkout or worktree. New
  Local workspaces can be created only for the Personal owner (or with no
  organization owner). Cloud workspaces require an organization; new
  organization workspaces use Cloud, each running a standalone worker in its
  own Boat VM, reached through the control-plane relay, with files in the VM
  checkout. The worker never imports the Local engine runtime. Historical
  serialized organization-owned Local rows remain readable and manageable for
  compatibility and retain their organization ownership.
- **Identity.** A cloud workspace is addressed by its `cloud://` key
  (`cloudWorkspaceKey`, `parseCloudWorkspaceKey`, `isCloudWorkspace`); a local
  workspace by its folder path. A VM-native path is never a renderer identity:
  map typed fields at the cloud wire (`cloud-runtime-wire.ts`) and fail closed
  on a foreign root.

**Rules**

1. **Cover every case.** Before writing code, state the behavior for: a
   Personal Local workspace, a historical organization-owned Local workspace,
   an organization's Cloud workspace, and switching between owners and
   placements. Every PR body has
   "Local workspace impact" and "Cloud workspace impact" sections.
2. **Gate at the owning boundary.** Cloud-only behavior is selected by the
   cloud target (`connectionTarget.kind === "cloud"`, a `cloud://` key), the
   standalone cloud worker, or the control plane — never by a heuristic.
   A shared path must not change local behavior as a side effect; an
   intentional change for both placements is named and tested for both.
3. **Test both.** Each modified shared path carries a regression test for the
   local and the cloud case, or a test proving the local path is untouched.
   When a live check is impossible for one placement, list the exact manual
   check instead of claiming it.
4. **Cloud realities.**
   - A cloud workspace can be creating, starting, running, stopping, stopped,
     failed, deleting or deleted. Render states through the workbench status
     components. Archive is a separate `archivedAt` flag:
     stopped or failed workspaces with it display as archived. Restore starts
     the VM and clears the flag; idle stop never sets it.
   - Passive history reads use the control-plane mirror and never wake a VM.
     Explicit work wakes it. Cloud machines sleep after 5 minutes without activity, once the worker of this boot
     (`quiet-report-v1`) has said that nothing is going on; an older worker, lost reports or a first clone keep 15.
     Agent turns, agent background tasks, and Zeros setup or first-commit setup keep them awake.
     Person input resets the idle timer. Passive connections leave it unchanged.
     A program at work (3 CPU seconds a minute or new output) keeps a machine awake for at most 24 hours
     after its start or the last person or agent; a waiting server or prompt does not.
     Otherwise machines stop after 12 hours without person input, unless an agent's turn still makes progress.
   - Infrastructure credentials and the agent login vault stay in the control
     plane. Claude and Cursor credentials are delivered to the VM; Codex uses
     a workspace proxy token, with ChatGPT renewal in the control plane.
     GitHub tokens come from an on-demand broker.
   - The VM is the isolation boundary, with one trust domain per workspace.
     The worker, agents, tools and terminals run as Boat's stock non-root user
     `user`, with full permissions in the VM checkout under `/home/user`.
     Session directories and child environment allowlists are not security
     boundaries; agents can access other conversations and delivered credentials
     on their VM.
   - Access is creator-only and requires current organization membership and
     the creator's own GitHub access to the workspace's recorded source scope;
     enforce it on the server. Each organization has one Cloud Computer;
     organization admins manage its recipe, builds and active snapshot.
   - With `CLOUD_V2_READY_COPIES_ENABLED` on, the Cloud Computer holds tools
     only and work is organized in projects: a project's build is a stopped
     machine its workspaces fork, and a workspace may hold several
     repositories. Then the agent's folder is the project folder, not a
     checkout: each repository has its own `cloud://<org>/<ws>/<folder>` key,
     token, pull request, setup and turn snapshots, and every request names
     the repository it is for (the renderer's routing point and the worker
     both refuse one they cannot honor). Off (the default), a workspace holds
     one repository, as before.
     Several devices belonging to the creator may attach and must converge.
   - Create and wake install the control plane's SHA-pinned runtime under
     `/opt/zeros/runtime/<sha256>`, reached through `/opt/zeros/worker`.
     A wake keeps the release's previous pin when the VM already holds it
     and stages the current pin in the background.
     Cloud Computer builds start from Boat's stock image and capture a clean
     runtime snapshot before credentials, source or setup reach the builder.
     Each workspace then hydrates its authorized repositories (or forks its
     project's build) and runs setup inside its own VM. Existing source scopes survive checkpoint restores.
   - Cloud advertises no Browser or simulator capability. Do not route an
     unavailable cloud feature to Local. Chat, files, Git and terminals use the
     shared UI and existing bridge messages. Design (behind
     `CLOUD_V2_DIRECT_DESIGN_ENABLED`) uses the shared Design tab: its `design.*`
     requests go to the VM's Design engine on the direct Design socket, never
     the relay or the control plane.
   - The control plane type-checks and deploys standalone: its source never
     imports `@zeros/protocol`; mirror the contract and add a parity test.
     Trace the control-plane wire contract and the shared bridge tests.
5. **Local realities.**
   - Local workspaces work without the control plane, network access, or a
     signed-in account where the feature allows it.
   - They survive engine restarts and respawns, use worktrees, and keep local
     credentials on the Mac.
   - New Local creation is Personal-only: the engine rejects organization-owned
     Local create, `createFromBranch`, and external-worktree adoption before
     filesystem work. New organization workspaces use Cloud instead.
   - Historical serialized organization-owned Local rows remain readable and
     manageable for compatibility and retain their stored ownership. Shared
     paths and tests cover legacy organization-Local, Personal Local,
     organization Cloud, and switching between them.
6. **Owner switching.** Views filter by the selected owner. Reads are keyed by
   exact owner, placement, and workspace; a late response for another key can
   neither render nor clear the current view.
