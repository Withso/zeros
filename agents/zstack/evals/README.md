# Eval ownership

`area` is a closed vocabulary exported as `EVAL_AREAS` by
`scripts/zstack/evals.mjs`. These names follow RULES.md §2's boundaries and the
subsystems exercised by the corpus. Choose the owner of the behavior under
test, including for a cross-boundary regression. New incident descriptions do
not create areas. An actual new subsystem updates this table and the validator
together.

| Area | Owner |
|---|---|
| `desktop-native` | `apps/desktop/electron/`: IPC, preload, OS integration, updater |
| `desktop-engine` | `apps/desktop/src/engine/`: workspace and headless services |
| `desktop-agents` | Engine `agents/`: provider adapters, orchestration, transcripts |
| `desktop-git` | Engine `git/`: local Git and GitHub boundaries |
| `desktop-design` | Engine/renderer Design and shared `packages/design-*` contracts |
| `renderer-state` | Renderer state, platform, shell and feature navigation/lifecycles |
| `renderer-ui` | Renderer shared UI and interaction primitives |
| `renderer-agents` | Renderer agent/conversation features |
| `renderer-settings` | Renderer settings and connection configuration |
| `control-plane` | `apps/control-plane/`: API, authorization and cloud contracts |
| `control-plane-data` | Control-plane database, migrations and transaction semantics |
| `control-plane-workers` | Control-plane queues, reconciliation and background workers |
| `cloud-worker` | `apps/cloud-worker/`: standalone VM worker |
| `web` | `apps/web/`: hub, auth handoff and edge functions |
| `marketing` | `apps/marketing/`: public site |
| `protocol` | `packages/protocol/`: shared transport and validation |
| `logo-particles` | `packages/zeros-logo-particles/`: shared canvas field |
| `catalogs` | `catalogs/`: versioned provider/model data |
| `scripts` | Repository scripts without a narrower owner below |
| `scripts-ci` | CI selection, dependency checks, merge safety and test harnesses |
| `scripts-release` | Release, packaging and runtime publication/qualification |
| `scripts-dev` | Development-environment setup, launch and cleanup |
| `styles` | `styles/`: design tokens, policy and shared CSS |
| `third-party` | `third_party/` and third-party provenance/license contracts |
| `docs` | repository documentation policy (including historical cases) |
| `zstack` | `agents/zstack/`, `scripts/zstack/`: engineering pack and evidence tools |

Historical cases can exercise retired code at their pinned fix. Their area
describes the owning boundary; it does not claim that the retired runtime is
still used. Cases formerly using free-form cloud labels are assigned to the
actual desktop, control-plane, worker or script boundary exercised by the check.

## Plant a bug

Keep a regression test for every fix. Add a planted bug only for lost work,
security or money. Renew moved targets and tests. Keep cases whose code and
test still exist. If both are gone for good, remove both files and stale citations.

For example, `seeded-read-safety-during-retry` restores a read that could
enable writes before recovery. Copy its two files under a new kebab-case ID.

1. In `cases/<id>.json` set `id`, `kind` (`seeded`), `area`, `fixedBy` (fix SHA
   or `pr:<number>`), `symptom` (what a person sees), `rule` and `check`.
   Use one supported Vitest command with exact test paths. An optional
   `-t 'keeps a failed read unsafe'` selects a title fragment.
2. In `seeds/<id>.json` name the source file and one exact replacement.
   Include enough context for `before` to occur once. Restore the actual bug.

```json
{
  "file": "apps/desktop/src/renderer/state/use-recovering-read.ts",
  "before": "readError: recovery.readError,",
  "after": "readError: read.error,"
}
```

3. Install both frozen dependency graphs and commit the source and test.
   Run the example below with your ID. Allow about 15 seconds for a small
   unit case and a minute for a database case. Use a new receipt path each time.

```sh
node scripts/zstack/check-seeds.mjs
mkdir -p .context
node scripts/zstack/eval-replay.mjs --case seeded-read-safety-during-retry \
  --revision "$(git rev-parse HEAD)" --execute --receipt .context/read-retry.json
```

Require `caught`. The runner changes a disposable copy. The same assertion
must pass first and fail after planting. A skip or broken import proves nothing.

## Nightly run

Install Chromium with `pnpm exec playwright install chromium`. Use a disposable
local PostgreSQL 18 database. The tests reset its schema. Only integration
cases receive `TEST_DATABASE_URL`. Use a loopback address, database `postgres`
or `zeros_test`, and no query parameters. Cases run sequentially.

```sh
TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres \
  node scripts/zstack/eval-corpus.mjs --execute --output .context/night-01
```

The job reports caught, not caught and needs renewing. A miss, a runner
failure, more than three stale cases or no answers fails the night. The
pre-merge check catches missing tests and moved or ambiguous replacements.

Historical replays compare a fixed commit with its parent. Use the single
case command above or add `--replays` to the corpus command for all fixes.
Scenarios remain written records because they have no executable comparison.
Neither contributes to the nightly result. See `../tools.md` for runner limits.
