# Zeros repository guide for coding agents

These instructions apply to the entire repository. Read and follow
[RULES.md](RULES.md) before changing code.

## Working method

- Verify behavior in current source, schemas, configuration and tests. Use the
  agent skills for workflow, not as a substitute for tracing the code.
  Comments are claims to verify against code, not evidence.
- Trace imports, call sites, persistence keys, IPC names, environment names,
  deep links, and packaging paths before moving or renaming anything.
- Preserve runtime behavior and serialized compatibility unless a migration is
  explicitly part of the request. Coordinate-era identifiers may remain when
  they are persisted or externally observable; document them as compatibility
  contracts instead of silently renaming them.
- Keep changes scoped. Do not reformat or rewrite unrelated user work.
- Every change must handle Local and cloud workspaces (owners and placements);
  follow RULES.md §8, mirrored in the generated `zeros-workspaces` skills.
- For a bug, add a failing regression test first, implement the fix, and retain
  the test.
- Run adjacent Vitest suites after each meaningful edit, not only at handoff.
- Start every task with the `zstack` skill (canonical pack in `agents/zstack/`):
  record the orchestration mode the user chose, follow its loop and playbooks,
  and write lessons back into the pack. Regenerate provider copies with
  `pnpm design:docs`.
- A Zeros `meta/design.toml` registers a Design directory; legacy root
  `design.toml` remains readable. Local Code and Design use the same normal
  provider Read/Write/Edit/patch/shell tools and permissions.
  Follow the user's request. Design work belongs in the active Design directory
  and page. Send attaches the current canvas selection only while that workspace's
  Design tab is active and visible. Attached frames default to Design source edits
  unless the user asks for application code. Read `rules.md`,
  preserve stable frame IDs, and re-read changed files before editing.
- Compatibility contracts retain `chats.composer_mode`,
  `chats.composer_mode_revision`, and `chats.setComposerMode` for older clients.
  Stored mode values are inert for prompt intent and tool access. Legacy draft
  frame pins remain readable. Every new send derives its context from the visible
  Local Design selection.
- Frames contain HTML, CSS, supported local assets and CSS keyframes/transitions.
  Authored JavaScript, event handlers, framework runtimes and TSX do not execute.
  Components may declare options and a declarative template layer that Zeros
  evaluates itself; still no authored JavaScript.
  Shell/Node/Python may generate supported source. App implementation from a
  frame follows that application's runtime conventions. Live Code layers are deferred.
- Native edits save directly into the checkout; no Design apply/import/publish
  is required. DesignDraftStore supplies checked transactions for the canvas and
  optional semantic tools; it is not another authored copy. Use the native
  verification command supplied in frame context to validate, capture a PNG or
  open the HTTP preview. Inspect PNGs with the ordinary image tool. Use only
  browsers the provider actually exposes, and preserve its URL/origin policy.
- Use Zeros Settings/lifecycle operations to create, migrate, rename or remove
  registration and generated rules. Existing manifest/canvas conflicts can be
  repaired in shared Files or normal source tools. Saving never stages or commits.
  Local managed Git integrates Code and Design together; conflicts pause the
  canvas until shared source resolution/continue or abort completes. Provider
  permissions and Plan remain unchanged. These Design features are available
  in Local workspaces. With `CLOUD_V2_DIRECT_DESIGN_ENABLED` on (off by
  default), a cloud workspace's Design tab runs the same editor against its
  VM's Design engine over the direct Design socket; its agents edit Design
  source with normal tools and have no native verification command or capture.
- Commit each Design folder with its `meta/design.toml`, `meta/canvas.json`,
  `rules.md`, page folders and referenced source. Authorized managed Git
  operations may include both Code and Design. Saving never implicitly stages
  or commits. `.zeros/` is private local state, ignored by default. Private
  `[design] directory_id` selects the active folder; legacy directory pointers,
  inline manifest documents,
  `.zeros/design-dir.toml`, `.zeros/design/` metadata and `.zeros-canvas.json`
  remain readable. Explicit Design authoring upgrades them recoverably.

Each cloud workspace has one Boat VM. Its standalone worker, agents, tools and
terminals run as the stock non-root user `user`, in `/home/user/<owner>/<name>`
(a workspace of several repositories: the project folder,
`/home/user/<project>/<repository>` for each), with full permissions inside the VM. The control plane connects in to the
worker through Boat's protected port route; the worker listens on loopback
only, checks a short-lived grant the control plane signs, keeps outbound HTTPS
for history, activity and credentials, and never imports the Local engine
runtime. The VM is the isolation
boundary; session directories and child environment allowlists do not isolate
agents from other sessions or credentials delivered to that VM. Claude and
Cursor receive their selected credentials; Codex uses the control-plane proxy.
Access is limited to the creator while they remain an organization member.
Each organization has one Cloud Computer recipe and active snapshot. With
`CLOUD_V2_READY_COPIES_ENABLED` off (the default), its builds install every
repository and a workspace holds one repository. With it on, the Cloud
Computer holds tools only (runtime, Git LFS, install script); cloud work is
organized in projects, each project's build is a stopped machine its
workspaces fork, and a workspace may hold several repositories, each with its
own checkout, token, pull request and setup. Agents then start in the project
folder, so a repository's own agent settings (hooks, permissions, rules, its
own MCP file) are not loaded; instructions files are. On
create and wake, the runtime is fetched at boot and verified against its
SHA-256 pin before the worker starts. A wake may instead start the release's
previous pin when that VM already holds it, verified at its own install, and
stages the current pin in the background for the next wake.
Cloud supports chat, files, Git and terminals, and Design behind
`CLOUD_V2_DIRECT_DESIGN_ENABLED`; Browser and simulators are unavailable. Local Personal and organization-local provider tools,
permissions and Host lifecycle stay unchanged. Trace runtime delivery, history
and lifecycle in `apps/control-plane/src/cloud/` and `apps/cloud-worker/src/`.

## Renderer invariants

- Treat native, bridge, Git, database, and remote reads as keyed server state.
  Share requests and retain the last confirmed exact-key snapshot during
  revalidation.
- For a cold content read without a usable same-key snapshot, a quiet,
  token-based skeleton may reserve final geometry. Expose the busy region
  accessibly and keep decorative placeholders out of the accessibility tree.
  Revalidation retains confirmed data; actionable errors and sign-in steps
  remain explicit. Keep routine copy concise, and never use a loader, fade, or
  timeout to hide a data waterfall. Avoid repeating the same transient status
  or empty-state message in adjacent panes; show it once at the owning surface.
- Give intentional actions immediate, restrained feedback through their
  existing state. Keep motion brief, purposeful, and reduced-motion-aware; use
  named durations, avoid layout animation, and never delay an action for effect.
- Compute All, Uncommitted, Staged, and Unstaged Git views from their own
  comparisons; porcelain status only enriches them. The Changes badge is the
  All Changes total. An `AD` path contributes `0/0/1/1` respectively.
- A target-branch picker changes metadata only. Rebase, merge, and autostash are
  separate explicit actions.
- Publish route and destination identity atomically. Restore durable selections
  synchronously by semantic owner, then validate, bound, and prune them.
- Back and Cancel return to the invoking surface, preserving its owner and
  destination context.
- Deleting an owner prunes normalized descendant cwd keys without crossing a
  separately registered, more-specific nested owner.
- Warm likely destinations on pointer or focus intent; click handlers do not
  await data.
- Retained hidden surfaces must be bounded and inert, with active-only effects,
  shortcuts, focus, measurement, and polling gated off.
- Keep hot selector and collection references stable. Do not hide a data
  waterfall behind a fade, skeleton, spinner, or timeout.
- Internal-only runtime surfaces must use `useInternalFeatureActive(...)`, not a
  raw flag, and may attach hotkeys only while that gate is active.

For renderer UI or styling, use the zeros-ui skill and inspect the owning
primitive and nearby tests. For Design, start with the active directory's
`rules.md`, its manifest, and the shipped Design skill. For provider events or
transcripts, trace the provider adapter through `packages/protocol/src/agent-events.ts`
to the renderer. For `zeros local`, start with its shipped skill and CLI help.

## Agent credentials

- Agents reach Alpha providers through the Zeros Internal MCP
  (`https://internal.zeros.build/mcp`), never through copied provider keys.
  Call `whoami` first, then the `check_*` and other tools the task needs.
  Clients connect by signing in as a Zeros Internal person (Cloudflare Access
  OAuth): Conductor Settings → MCP for workspaces, the client's own MCP
  settings elsewhere ([connect a client](apps/control-plane/INTERNAL-OPS.md)).
  No tracked `.mcp.json`; new worktrees receive no `.env.agent`.
- Operator fixtures (gate0, rehearsal) may use a private `.env.agent` in a
  trusted checkout, imported explicitly; Alpha and test credentials only,
  never Production keys. `pnpm agent:check` verifies it read-only; without
  one it points to the MCP. Never print, log, commit or echo a credential
  value, including in command arguments and test output.
- Commits and pull requests use the workspace's own Git and GitHub identity,
  so authorship stays with whoever is working. Never author a commit as
  `zeros-agent[bot]`. Titles, descriptions, commit messages and comments
  follow [RULES.md §9](RULES.md#9-pull-requests): no `Co-Authored-By`
  trailer or agent session link.
- Any agent may merge a PR that follows RULES.md §9 with
  `gh pr merge <n> --squash` (add `--auto` to wait for checks), using the
  workspace's own `gh` login, never the bot. GitHub is the only gate: merge
  access is limited to maintainers, `main` accepts squash merges built from
  the PR title and description, and required checks must pass. `main` has no
  merge queue: every PR runs full CI and several PRs may be armed at once, so
  `main` can occasionally go red; the "main is red at <sha>" issue tracks it
  until a fix lands.
- Use the bot only for automation that is not a person's work: cutting a release
  branch
  (`pnpm agent:git push origin <sha>:refs/heads/release/X.Y.Z`), and
  dispatching or rerunning release workflows (`pnpm agent:gh …`).
  `pnpm agent:github:check` verifies access without printing a token. The App
  reaches this repository only; its key stays outside the repository
  (`ZEROS_AGENT_GITHUB_APP_B64` from Conductor in cloud workspaces,
  `~/.zeros-dev/agent-github-app.json` on the Mac). Without it, use the
  workspace's own identity for those steps too.

## Verification

Before handoff, run `pnpm typecheck`, `pnpm lint`, `pnpm check:ui`,
`pnpm test:git`, `pnpm check:secrets`, and every applicable `check:*` command.
Additional requirements:

- UI or styling: `pnpm check:ui` fails on classes that compile to nothing, new
  design-system policy findings, and stale generated design docs. After a token
  or contrast-contract change run `pnpm design:docs`; never raise
  `styles/policy/ui-debt.json` to pass.
- Performance-sensitive UI: exact-key/race tests and `pnpm build:ui`.
- Composer, overlay, focus, or popover: `pnpm test:ui-smoke`.
- Electron IPC/preload: `pnpm check:preload` and relevant Electron tests.
- Engine lifecycle: `pnpm smoke:engine` on macOS.
- `apps/control-plane/`: `pnpm test:control-plane` and
  `pnpm --dir apps/control-plane typecheck`.
- `.github/workflows/`: `pnpm check:actions`.
- Database migrations, packaging, protocols, or deploy paths: run the matching
  migration, packaging, protocol, or web-deploy checks from `package.json`.
- Runtime dependencies, generated code, or packaged assets:
  `pnpm check:licenses`.

Never claim a platform-only check passed when it was not run on that platform.

### CI selection

Run `pnpm ci:plan` to preview the path-selected lanes, and add any extra `ci:*`
labels before the final push. Labels only add checks; they cannot remove path
floors. Labels and fallback rules live in `scripts/ci/scope-rules.json`.
