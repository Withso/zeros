# Engine edits need the whole typecheck

**Symptom.** Retiring `git.resolveConflict` removed `GIT_REVIEW_MUTATIONS`,
but `engine/change-events.ts` still read it. `pnpm typecheck:app` passed;
37 tests failed later in the run.

**Cause.** Engine sources compile under `typecheck:electron`, not the app
project, so an app-only typecheck never saw the dangling import.

**Rule.** After editing anything under `apps/desktop/src/engine/` (or a
protocol export the engine imports), run the full `pnpm typecheck`, not a
single project, before the adjacent suites.

For shared protocol changes, also run `pnpm --dir apps/cloud-worker typecheck`
and `pnpm --dir apps/control-plane typecheck`. The worker compiles protocol
source with its own TypeScript configuration. A reducer can pass the desktop
compiler and fail the worker build on a union-returning `flatMap`.

**Control-plane database suites run alone.** Two `pnpm test:control-plane`
runs on one Postgres cluster, on separate databases, broke each other's
migration-ladder tests (both reset `public` and create the cluster-wide
`zeros_app` role), and a run started before later edits mixed revisions.
Run one suite per cluster at a time on a checkout nobody edits; for a base
comparison, run a `git worktree` at the base after the head run.

**Encoded in.** The root `typecheck` script, which runs both projects, and the
serial-file comment in `apps/control-plane/vitest.config.ts`.
Target: `agents/zstack/skills/zstack-verify/SKILL.md`.
