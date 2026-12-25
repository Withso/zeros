# Zeros

Zeros is an open-source, local-first macOS app for running coding agents against
real repositories. Each workspace is an isolated Git worktree with its own
conversation, terminal, preview, and review surface.

Zeros is licensed under MIT. The public source is suitable for review, learning,
and forks; the maintainer does not currently review external pull requests. See
[CONTRIBUTING.md](CONTRIBUTING.md) for the project policy.

## Capabilities

- **Parallel workspaces:** run independent agent tasks in separate worktrees
  without switching or stashing the primary checkout.
- **Local agent runtimes:** use Claude Code, Codex, or Cursor. Credentials are
  stored locally, and each agent talks directly to the provider selected by the
  user rather than through Zeros.
- **Integrated review:** inspect all, staged, unstaged, and uncommitted changes,
  repository files, and pull-request metadata in the workbench.
- **Browser and design workflows:** preview a local app, select page context for
  an agent, and compare visual variants.
- **Workspace automation:** keep setup and run commands, terminal sessions, and
  agent conversations attached to each workspace.
- **Durable local state:** store workspaces, conversations and settings in the
  local engine database (settings files from earlier versions are imported once).

## Platform status

The shipping desktop target is macOS on Apple silicon (`dmg` and `zip`). Native
iPhone and Android apps for cloud workspaces are in development in
[`apps/ios`](apps/ios/README.md) and [`apps/android`](apps/android/README.md).
Windows and Linux applications are not present in this repository yet; their app
directories will be added when implementation begins.

Zeros Local (`pnpm electron:local`) is account-free and Local-only.
On a disposable Mac development checkout with Bun, use
`pnpm electron:local --independent-engine` to try an engine that survives
desktop quit. To start from the terminal first, run
`pnpm electron:local --engine-start` in the foreground. The desktop uses the
same checkout identity and accepts one controller at a time. Check it with
`pnpm electron:local --engine-status`. Native tools need a connected desktop.
Use `pnpm electron:local --engine-stop` to shut down the writer before
reopening with the default launcher. If a secure save is outstanding,
reattach the desktop and retry. This preview does not install a login service.

On a disposable Mac or Linux desktop with Bun, run
`pnpm electron:dev:prep` in a dedicated checkout, then
`node scripts/electron-local-history.mjs`. The check starts the Local app
with its usual sidecar and a temporary profile. It verifies two chat
histories after reload and relaunch. On Mac it also closes and reopens the
window while the writer stays active. It uses a test Keychain on Mac.

Zeros Dev (`pnpm electron:dev`) runs this branch's headless control plane and
database for cloud workspace development. It requires a private Dev profile
and never silently connects a new clone to Alpha.

## Requirements

- macOS on Apple silicon
- Node.js 22.18 or newer
- pnpm 10.28
- [Bun](https://bun.sh) for the packaged engine sidecar
- Xcode Command Line Tools for Electron native-module rebuilds
- For Zeros Dev: PostgreSQL 18, `cloudflared`, and Docker (Docker Desktop or
  OrbStack) to build worker runtimes

## Getting started

```bash
# On a new Mac, transfer your private zeros-dev-env.json, then run from the clone:
bash scripts/setup-zeros-dev.sh --profile "$HOME/Downloads/zeros-dev-env.json"
# Open a new terminal to load the installed tools, then in each workspace:
pnpm electron:dev
```

Setup installs Node 22, the repository's pinned pnpm, Bun, native build tools,
and locked dependencies. macOS may require completing the Xcode Command Line
Tools dialog or authenticating the Homebrew installer. The command can be rerun.
It imports the profile with private permissions into `~/.zeros-dev/zeros-dev-env.json`
and the main checkout. Linked worktrees can resolve the machine profile from
home. Development agents use the [Zeros Internal MCP](apps/control-plane/INTERNAL-OPS.md)
for infrastructure checks. Setup also configures native
Zeros repository scripts with required, retryable Archive cleanup, preserving
existing Setup/Run commands and reporting Archive conflicts. Start with
[zeros-dev-env-example.json](zeros-dev-env-example.json) when configuring the
profile for the first time; transfer the filled private file between your own
devices.

For a headless automation account, set `fixture.staffAccess` to `false` in
its private Dev profile. Seeding verifies that the account has no staff role.
Profiles that omit the field keep their existing developer seed behavior.
To switch fixture roles, create a new worktree with its own workspace identity,
select the matching private profile with `ZEROS_DEV_PROFILE_PATH`, and run
`pnpm electron:cloud` there. Resetting the old checkout archives its generation.

`pnpm dev:setup --check` checks local prerequisites and profile format.
`pnpm electron:dev --reset` deletes this checkout's Zeros Dev VMs and data; the
next generation uses a fresh worktree. Zeros Dev is headless on macOS and Linux; use
`pnpm electron:alpha` for the Mac app against Alpha, `pnpm alpha:probe` to
measure Alpha, and `pnpm electron:local` for an account-free app without a
backend. `pnpm electron:dev --env <slot>/<lease> [--instances N]` instead opens
1–4 isolated Dev desktops against one hosted Zeros Dev preview, using only the
public sign-in values that preview publishes; no local stack starts. Add
`--fixture a[,b...]` (one fixture per copy, on-demand `zd-<id>` previews only) to
open each copy already signed in: the launcher prints SHA-256 challenges to
register with the Zeros Internal `workos_dev_desktop_session_prepare` tool, and
each copy then exchanges its private proof once for that fixture's session. `pnpm storage:inventory` lists, read-only, the folders left by retired
and development identities and what each holds.

Useful checks:

```bash
pnpm typecheck       # desktop, Electron, and workspace packages
pnpm lint            # desktop renderer, engine, and Electron main
pnpm test:git        # local engine and renderer test suite
pnpm check:ui        # design-system and UI consistency rules
pnpm electron:build  # signed/notarized only when release credentials exist
```

Copy `.env.example` to `.env` only when a development integration needs an
override. `.env` is ignored. Never place server secrets in a `VITE_*` variable;
Vite values are shipped in the renderer bundle.

## Repository map

| Path                    | Purpose                                                 | Deployment/runtime             |
| ----------------------- | ------------------------------------------------------- | ------------------------------ |
| `apps/desktop/`         | Electron main/preload, local engine, and React renderer | macOS desktop app              |
| `apps/control-plane/`   | Authenticated API, feedback, and database migrations     | Railway                        |
| `apps/web/`             | Auth handoff, web hub, and edge functions               | Cloudflare Pages               |
| `apps/marketing/`       | Public website source assembled by `apps/web`           | Cloudflare Pages               |
| `packages/protocol/`    | Shared messages, schemas, validation, and redaction     | Internal workspace package     |
| `catalogs/`             | Versioned provider and model metadata                   | Bundled data                   |
| `scripts/`              | Build, audit, release, and maintenance tooling          | Repository automation          |
| `styles/`               | Design tokens and cross-boundary style entrypoints      | Desktop renderer               |
| `third_party/`          | License texts for copied and adapted source             | Source-distribution compliance |

The root package owns desktop build orchestration and the root lockfile.
`apps/web` intentionally uses npm and an independent lockfile for its Cloudflare
build boundary; `apps/marketing` remains a pnpm workspace package and also keeps
the lockfile consumed by that deployment.

## Desktop architecture

The desktop product has three privilege-separated processes. The renderer owns
presentation, Electron owns native capabilities and the allowlisted preload
bridge, and the local engine owns Git, worktrees, agents, SQLite, and PTY
sessions.

```mermaid
flowchart LR
  R["React renderer\napps/desktop/src/renderer"]
  M["Electron main + preload\napps/desktop/electron"]
  E["Local engine sidecar\napps/desktop/src/engine"]

  R <-->|"allowlisted IPC"| M
  R <-->|"authenticated loopback WebSocket"| E
  M -->|"spawn and supervise"| E
```

Tests and configuration live beside their source. Release and cutover entry
points live in [GitHub Actions](.github/workflows).

## Data, telemetry, and security

The engine database is stored below the macOS application-support directory;
release channels use isolated data. Agent credentials for local work use their
native provider storage or the macOS credential store and are not hosted by
Zeros. Agent inputs and outputs are still processed under the selected
provider's terms and privacy policy.

With a signed-in account, the beginning of a new chat is sent to the Zeros
server, which has it named and doesn't keep it. Cloud workspaces, connected
computers and GitHub also use that server. The
[privacy page](https://zeros.build/privacy) says what it keeps and for how long.

Metadata-only product analytics can be disabled in Settings → General → Share
anonymous usage data. The analytics contract excludes code, prompts, file paths,
credentials, and account identifiers. Please report vulnerabilities privately
through [SECURITY.md](SECURITY.md).

## License and third-party software

Zeros is available under the [MIT License](LICENSE). Bundled, generated, and
vendored dependencies retain their own licenses; material notices and provenance
are recorded in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md), with the full
locked inventory and texts in
[THIRD-PARTY-LICENSES.txt](THIRD-PARTY-LICENSES.txt).
