# Playbook: integrate and merge a patch

This is for the integrator, the master in multi-agent mode or the single
session itself.

1. **Verify the handoff.** Match the patch SHA256 to the READY post, check
   whether it touches CI-definition paths, and confirm it applies cleanly to
   current `main`.
   Authors emit frozen patches with `git diff --binary` from an index (use
   `git add -N` for new files). An isolated scratch index can preserve the
   workspace index. Before READY, run `git apply --check --whitespace=error`
   against the frozen base, then apply in scratch and verify every source hash;
   include new-file cases. GNU patch alone does not check Git patch metadata.
2. **Integrate in a separate worktree,** never the checkout that live operator
   runs use. Apply with `git apply --index --whitespace=error`. When a patch
   changes `pnpm-lock.yaml`, run `pnpm install --frozen-lockfile` in the
   integration checkout before verifying: its packages (for example
   `apps/cloud-worker/node_modules`) otherwise keep the previous versions.
3. **Review the full diff yourself** (`zstack-review`). For a revised patch you
   already reviewed, review the interdiff (`git range-diff`).
4. **Commit** with the workspace's own identity. The message gives the why and
   then the what, and ends with the agent's `Co-Authored-By` trailer. For a
   frozen patch, first check that `git diff --cached | sha256sum` equals its
   hash; an earlier `git mv` or `git checkout <rev> -- <path>` leaves other
   work staged.
5. **Open the PR** with Why, What changes, Tests, Rollout, Local workspace
   impact and Cloud workspace impact sections, ending with the repository's PR
   footer. Add lane labels the paths need, for example `ci:ui-smoke`. Check
   that all six sections are present before arming (`enforcement.md`). Mark
   a draft ready before waiting on CI: a draft runs only the merge gate.
   When you rewrite the body of a runtime-radar PR
   (`automation/agent-runtime/<provider>/…`), keep its first line, the
   `zeros-agent-runtime-proposal:v1` marker: the radar uses it to recognise
   the PR as its own.
6. **Pin pending eval cases.** The PR number exists only once the PR is open.
   Replace any `"fixedBy": "pending"` in `agents/zstack/evals/cases/*.json` (or
   the legacy `cases.json`) with `pr:<n>`, validate, amend and push with
   `--force-with-lease`. CI restarts on the new head.
   A hosted `gh` wrapper can replace `GH_TOKEN` with an app token; confirm
   the acting identity (`gh api user`) before owner-only operations. If
   `gh pr edit` is refused for review-request access, update the body with
   `gh api -X PATCH repos/<owner>/<repo>/pulls/<n> -F body=@<file>`. Confirm
   a push with `git ls-remote`, not with a pipeline's exit status.
7. **Merge** with `pnpm agent:merge <n>`, which arms auto-merge; several PRs
   may be armed at once. Run it plain first: on an all-green PR GitHub may
   merge at once, or refuse to arm (`viewerCanEnableAutoMerge` is false)
   with only a generic refusal from the wrapper; use `--immediate` then.
   `--immediate` itself refuses while any other open PR is auto-armed.
   `main` has no merge queue, so PRs that pass alone can break `main`
   together: watch the "main is red at <sha>" issue after your
   merge and fix forward if it names your change.
   Apply `ci:*` labels when you open the PR (`gh pr create --label`) or before
   the final push. Label events start no CI run; a label added after CI started
   needs `gh run rerun <run-id>` (whole run) or a push.
   CI-definition PRs merge through the same wrapper. Auto-merge stays on
   across a later push, so disarm before pushing a change you have not
   verified (GraphQL `disablePullRequestAutoMerge`) and confirm
   `autoMergeRequest` is null.
   Before arming, wait for the PR's `CodeQL` alert check (separate from the
   `codeql` job). It is not required, so auto-merge won't wait for it; a new
   high alert, even in a test, is fixed before merge.
   - **Collapsing a stack.** To land a long stack as its top PR, rebuild that
     branch on `main` by cherry-picking each PR's own commits. Drop a commit
     only when `git diff <a>^ <b> | git patch-id --stable` matches the merged
     squash. Then run the full suite, retarget the PR and close the others as
     landed in it.
   - **Stacked PRs.** After the base PR squash-merges, the next PR in the stack
     conflicts (add/add) on files the base created and the stack later changed.
     Replay only that PR's own commits onto `main`
     (`git cherry-pick <base-tip>..<stack-tip>`), re-run its checks and
     force-push with `--force-with-lease`. Keep a stacked branch's copies of
     the base's eval files byte-identical (same `pr:<n>` pins). An armed
     auto-merge survives that force-push (`--match-head-commit` is checked
     only when arming): disarm before asking for a rebase, re-arm the final head.
   - **Before READY, run the repository-wide invariant suites** the change can
     reach; targeted adjacent runs miss them:
     - control-plane SQL, locks or imports: `src/database-lock-tags.test.ts`,
       `scripts/__tests__/control-plane-scope.test.ts` and the previous-schema
       seed tests such as `data-purge-migration.integration.test.ts`;
     - a cloud worker change, or a Local Claude, Codex or Cursor translator
       change: the `apps/cloud-worker` suites, whose driver parity tests read
       the desktop adapters;
     - or the full control-plane database shards.
8. **Don't wait for an Alpha release after every merge.** Releases are
   cumulative. Make sure a successful one exists only when live Alpha behavior
   is needed: the cloud gate0 probe, owner testing or a live qualification.
   - **Space merges that release.** Overlapping releases can fail forward-only
     admission while another release holds the API in maintenance; the last
     release still ships everything, so read the newest run, not the first
     failure.
   - A change to the cloud worker or the protocol it bundles changes its
     runtime SHA-256. Publish the runtime
     (`pnpm --dir apps/control-plane cloud-v2:publish-runtime --local`) and
     start this branch with `pnpm electron:cloud` before running
     `pnpm --dir apps/control-plane cloud-v2:gate0 --local`. The launcher reads
     `ZEROS_CLOUD_V2_RUNTIME_SHA256` (or `--runtime`) and sets the control
     plane's `CLOUD_V2_RUNTIME_SHA256`; gate0's `--runtime` must match it.
9. **Before a release during a freeze,** list which deployables each pending
   PR changes (control plane, cloud runtime, desktop), so the release's effect
   is known before it ships. Hold releases while a confirmed data-loss path is
   unfixed, even when other fixes are ready.
