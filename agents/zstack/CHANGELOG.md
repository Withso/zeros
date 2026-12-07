# zstack changelog

Each entry records the lesson behind the change as symptom → cause → rule →
where it is encoded.

## Unreleased

- One source-first router; opt-in delegation and host-default models.
- Verification receipts can carry source anchors alongside executed checks.
- Archived the corpus receipt integrity fragment in Git history; the corpus tests and eval skill retain its checks.
- **Cloud backend and database cost rules.**
  - Symptom: in a busy hour with five cloud agents, Alpha's database ran at
    51% CPU over a 13% idle floor, about 90 transactions a minute per agent.
  - Cause: per-request authority transactions, a recheck per stream notice,
    a GitHub proxy of 6–10 transactions per read, and idle polling.
  - Rule (owner direction): the database records durable changes only;
    authority, liveness and delivery come from tokens, revision caches and
    pushes; workspace reads go between Mac and VM; every busy agent and idle
    client has a transaction budget.
  - Encoded in `playbooks/cloud-cost.md`, principle 8 and `zstack-review`;
    the baseline is in `records/cloud-cost-measurements.md`. A per-user
    budget check is planned.
- **PR rules replace the merge wrapper.** Titles had no type, descriptions
  grew long, and agent trailers, footers and session links reached `main`
  through the squash message. RULES.md §9 now sets the title, sections and
  safe public text; the `pr rules` CI check (`scripts/ci/pr-rules.mjs`)
  enforces them, and agents merge with `gh pr merge --squash`. Encoded in
  `zstack`, `integrate-pr.md` and `zstack-review`.

## 0.3.5

- **gate0 could not run a turn on Alpha.** Alpha refused the probe's bridge
  `AGENT_PROMPT` with `client_update_required`: once execution contexts are
  active, only the HTTPS prompt outbox accepts sends, and the desktop already
  used it. gate0 now sends and stops over the outbox when a workspace
  advertises it, and `pnpm alpha:probe` measures deployed Alpha headlessly.
  Rule: probes send through the same path as the desktop. Encoded in
  `gate0.test.ts`; `zstack-verify` points at the probe.

## 0.3.4

- **A reviewer's armed merge landed a force-pushed head.** #953 was armed at
  its reviewed head, then rebased by its author after its base squash-merged.
  GitHub kept auto-merge enabled and merged the new head once green, because
  `--match-head-commit` is checked only when the merge is armed. The tree
  happened to match the review. Rule: disarm before asking for a rebase, and
  re-arm only the final, re-verified head. Encoded in `integrate-pr.md`.

## 0.3.3

- **A bench reported that the preparation pool gave no gain, but the pool was
  never on.** `scripts/electron-local.mjs` `localEnvironment()` deletes every
  inherited `ZEROS_*` variable outside its keep-list. The canvas bench builds
  the app's environment with it, so `ZEROS_DESIGN_PREPARATION_WORKERS` on the
  bench command line never reached the engine. Every app run before
  2026-11-09 measured one thread. Rule: pass each dial explicitly, and record
  in the receipt which dials the engine read. Encoded in the performance
  playbook.

## 0.3.2

- **Two PRs that each fit the performance playbook's budget broke it
  together.** #914 and #920 each passed CI. Once both were merged, main failed
  `zstack-pack.test.ts` (2,025 of 2,000 tokens), and so did every open PR's
  Vitest shard. Rule: fold or cut text, never raise a budget. Encoded in the
  trimmed playbook.
- **A Mac bench measured a watcher that packaged users never run.**
  `electron <dir>` sets `process.defaultApp`, so the engine is a dev runtime.
  It has no Node watch host, so Chokidar watches each directory inside Bun,
  which stalled Bun 1.4.4 on a 26,000-frame directory. Rule: say which runtime
  path a measurement exercises. Encoded in the performance playbook.

## 0.3.1

- **Zooming a 1,000-frame Design page dropped half its frames.** Traces showed
  whole-document style recalcs of about 11,500 elements, 90-100 ms each. They
  were scheduled by ordinary picture swaps through the global
  `body:has(<open overlay>) [data-tauri-drag-region]` rule, whose argument Blink
  cannot narrow. Rule: a global `:has()` styles its anchor (a custom property
  on `body`), never its descendants. Encoded in `native-window-chrome.test.ts`
  and the performance playbook.
- **A camera painter observed its own writes.** Each compact-controls toggle
  re-ran a full pass over every mounted frame. Rule: painters never observe
  attributes they write, and zoom-derived chrome holds during a gesture.
  Encoded in `design-canvas-camera.test.ts` and the performance playbook.
- **Remote Mac measurements ran on stale files.** The workspace sync skipped
  deleted-and-recreated paths and a case-only name collision. Rule: a fresh
  overlay directory per build, checksum-verified. Encoded in the performance
  playbook.
- **A seven-PR stack needed seven rebase-and-CI rounds after squash merges.**
  Rule: collapse it into its top PR, dropping only patch-id-identical commits.
  Encoded in `integrate-pr.md`.

## 0.3.0

- **A long session's lessons were lost to compaction.** The co-master session
  that delivered 0.2.0 compacted twice, so its end-of-loop retrospective saw
  only summaries. `zstack-reflect` runs only when the user asks. It digests the
  whole Claude Code or Codex transcript with `scripts/zstack/transcript.mjs`:
  bounded, with line numbers, and redacted before truncation so a cut never
  leaves part of a secret behind. Three independent lenses then look for
  corrections, friction and misses, and each verified lesson is routed in
  `zstack-learn`'s order.
- **A skill could not say that only the user may start it.** Canonical
  frontmatter gains `invocation: user`, and the renderer writes:
  - `disable-model-invocation` for Claude;
  - `agents/openai.yaml` with implicit invocation off for Codex (every skill now
    states its policy, so switching one leaves no stale file);
  - a manual Cursor rule.
  Unknown frontmatter fields now refuse instead of silently doing nothing.
- **Repeated mistakes needed a view across history.** `zstack-correct` runs
  only when asked. Its offline `scripts/zstack/history.mjs` ranks evals by area
  and principle, judgment-only rules, reverts and repeated file fixes at one
  commit. A correction needs an enforcer that passes on current source and a
  caught seeded replay restoring a real historical mistake.

## 0.2.0

- **Lessons were written but never read.** 427 fragments (about 165k tokens)
  waited for a fold that never came, and `bug-fix.md` grew from 17 to 285 lines
  of incident rules, many for retired v1 subsystems. Every fragment is folded:
  eighteen principles with their eval cases (`principles.md`), playbooks and
  `zstack-review` cut to procedure plus principle references, and environment
  facts moved from `zstack-verify` into `gotchas.md`, which is read when a check
  fails. The folded fragments are deleted; `git show 7b6eb9e6:agents/zstack/changes/<id>.md`
  still reads them. The Design measurement record moved to `records/`.
- **Nothing stopped the pile from returning.** `scripts/__tests__/zstack-pack.test.ts`
  caps waiting fragments at 40 and their length, budgets every skill, playbook
  and reference, and checks that each case a principle cites exists. The fragment
  proposal is adopted and its file removed (`zstack-learn`, `changes/README.md`).
- **Comments had no rule, and a purge would have broken releases.** Migrations
  are checksummed and generators read marker comments, yet narration and
  dividers piled up. `RULES.md` §7 now limits comments to a non-obvious why;
  `zstack-comments` adds a fresh-context pass over each diff and the keep-list;
  `scripts/zstack/comments.mjs verify` proves a cleanup changed only comments;
  divider comments may only shrink (`comment-debt.json`).
- **The router had no playbook for the most common tasks.** Features, refactors,
  investigations, prototypes and pack changes now have playbooks
  (`feature.md`, `refactor.md`, `investigation.md`, `prototype.md`,
  `skill-eval.md`), and the loop's review step runs the comment pass first.
- **Some ordinary-looking comments were load-bearing.** Removing a heading
  broke eight tests that slice `main.ts` by it, and emptied `catch` blocks
  failed `no-empty`. `zstack-comments` now names both consumers.
- **A merge was armed past a CodeQL alert.** The token cannot read code
  scanning, and one comments-only PR merged while its check said "1 new
  alert": a relocated, unchanged line. Merges now gate on the CodeQL
  check-run title. Recurring CI flakes and the slow UI-smoke shard are
  recorded too, as is the displaced-doc-block check (`gotchas.md`,
  `zstack-comments`).
- **Two masters shared one workspace.** The co-master mode splits file
  ownership and worktrees, has one master arm every merge after reviewing the
  other's diff, and changes shared contracts only through explicit deltas
  (`zstack`).

## 0.1.7

- Folds cloud lifecycle lessons on bounded SQL claims, timestamp precision,
  durable provider intent, additive migration ladder checks and opt-in provider
  recovery, plus root protocol invocation, isolated frozen-patch verification
  and the node-pty rebuild after `--ignore-scripts` (`changes/`, `zstack-verify`).
- Adds lock-holding concurrency sized to the role's pool, one test database
  per concurrent run, and the advisory-lock purpose registry check
  (`changes/`, `zstack-verify`).
- Adds the checkpoint round's lessons:
  - capping slow step classes in a shared slot pool;
  - missing-object Git fixtures;
  - comparing the staged diff with a frozen patch before committing;
  - one admission fence for background checkout moves;
  - aborting deferred work before Stop cancels its dependency;
  - injecting fixture PATH through the runtime channel;
  - running VM scripts once on the real image;
  - testing a case that only a script's primary path passes;
  - fencing operations by their own generation rather than by state;
  - passing shell path lists NUL-terminated, keeping trailing newlines, and
    checking the lister's status;
  - guarding every name on a pointer's route, not only where it resolves;
  - running `test:git` under umask 022
  (`changes/`, `zstack-verify`, `integrate-pr`).

## 0.1.6

Folds the lessons from #482 and #484, pins merged eval cases to their merge commits, and adds the
lessons from the first fixture lifecycle run.

- **Qualification hid its first failure.** Pending cleanup replaced the closed smoke diagnostic, and
  reconciliation then replaced that with a timeout. Persist the first failure before cleanup and keep it
  through retries, including a transient diagnostic-write outage (`playbooks/bug-fix.md`, case
  `qualification-first-failure-survives-cleanup`).
- **Checkout imports hid a missing runtime dependency.** The engine's channel-policy imports lay outside
  the staged source slices. Probe the staged import and the complete source engine in the archive,
  separately from bundled CLI help (`playbooks/bug-fix.md`, case `runtime-source-import-closure`).
- **A hidden or stable catalog still woke every two seconds.** The fetch guard suppressed requests but left
  the interval running. Use one visible next-due timeout and count callbacks as well as requests in
  fake-clock tests. Release the network flight before the slower cache restore, and recheck workspace
  eligibility after it (`docs/ui-interaction-performance.md`, case `cloud-catalog-next-due-timer`).
- **The owner was asked to rebuild before the runtime qualified.** A build pins the newest qualified
  runtime, which was still the broken one. Confirm qualification first, then compare the build's persisted
  `runtime_id` (`playbooks/alpha-operator.md`).
- **The integrate steps asked for the PR number before the PR existed.** Open the PR first, then pin
  pending cases and force-push with lease. Check all four PR sections before arming (`integrate-pr.md`).
- **A scripted lifecycle run chained cleanup after a failed resume.** It would have deleted the evidence.
  Stop at the first failed stage and capture database rows and control-plane logs first; a lifecycle run
  counts only once stop and resume pass (`zstack-verify`).
- **A plan recorded estimated times.** Every recorded time comes from a clock read (`zstack-verify`).
- **A subagent sat idle for 50 minutes** while its feed was quiet. Masters check session status when a feed
  goes quiet and send the next step (`zstack`).

## 0.1.5

- **Every PR appended to the same eval file and changelog,** so parallel PRs always conflicted. New eval
  cases now live in `evals/cases/<id>.json` and lessons in `changes/<id>.md`. The legacy `cases.json` stays
  readable (`zstack-eval`, `zstack-learn`, README).

## 0.1.4

- **A large database fixture hit the 5 s test timeout.** The retention pagination test runs 53 journals and
  153 deletion attempts and never starts the listener the PR changed. 2 ms of database delay reproduced it.
  Trace reachability first and separate test budgets from production deadlines (`playbooks/ci-red.md`,
  case `retention-pagination-test-budget`).

## 0.1.3

- **A concurrent last-slot test expected only a capacity refusal.** Bounded SERIALIZABLE retries can run
  out before the winner commits, which correctly returns transient contention. Control both commit
  schedules and assert each exact error and the capacity bound (`playbooks/ci-red.md`, case
  `warm-context-capacity-commit-order`).

## 0.1.2

- **An empty log queue still woke every second.** Its early return suppressed IPC but left the interval
  running. The flusher now wakes from enqueue and parks at the circuit deadline. Scheduler tests must
  count scheduled work after the queue drains and cover pending flights and backoff
  (`playbooks/bug-fix.md`, case `empty-renderer-log-poll`).

## 0.1.1

- **Subagents can't know their PR number** when they add an eval case. Use `fixedBy: "pending"` locally
  (`--allow-pending`); the integrator replaces it. CI stays strict (`zstack-eval`, `integrate-pr.md`).
- **Path-selected PR CI missed a concurrency race** that turned `main` red after #467. Label control-plane
  concurrency changes `ci:control-plane-db` (`zstack-verify`).
- **A new identifier form broke a downstream parser.** Named Computer references were rejected by the VM
  helper. Update every consumer in the same change (case `new-image-ref-form-unhandled-by-vm-helper`).

## 0.1.0 (Z0)

The pack is introduced: the router, verify, review, eval and learn skills,
five playbooks, and eleven seed eval cases from real Alpha incidents.

Lessons already encoded:
- **Result ownership must precede activity publication.** An unrelated Claude
  result kept a user promise pending but briefly published idle to attached
  clients. Classify ownership before translation; test every emitted activity
  snapshot across Personal Local, organization-local and cloud paths
  (`claude-sdk/__tests__/adapter.test.ts`).
- **Tool outcomes are not recovery evidence.** A late result without its
  invocation hid the failed-turn card and Retry. Require invocation evidence
  before treating a tool as resumed model work, and replay through the shared
  history reducer (`turn-failure-presentation.test.ts`).
- **An omitted activity flag is not an explicit false.** Monitor watchers can
  arrive as ordinary shell tasks on older Claude streams. Join native tool and
  task IDs as a fallback, retain explicit membership flags, and keep process
  ownership separate from the visible 2 → 1 → 0 task count. Native, adapter and
  browser regressions cover late joins, cancellation and an idle parent with
  only a watcher remaining (case `claude-monitor-visible-activity`).
- **Claude init does not confirm a resumable conversation.** Failed sign-in
  published an ID before Claude saved the conversation, so the next send resumed
  a missing session. Confirm root model work or success before persisting a new
  binding, retain existing confirmed bindings, and resolve historical sign-in
  UI only from real conversation progress (case `claude-provisional-auth-session`).
- **Feedback must survive its consumer.** Usage dedupe reset at intermediate
  results, while reusing an immutable notice ID dropped later status changes.
  Keep per-turn budget state, issue new receipts for changed states and project
  one tail notice across background replies and steering. Test the shared reducer,
  saved native message IDs and copied transcripts (`zstack-review`, Claude
  feedback and renderer regressions; case `claude-usage-status-through-history`).
- **Deduplication does not choose a visual surface.** Informational usage status
  is plain inbetween transcript text; authentication and blocked-turn failures
  use action notices. Browser checks now verify the usage row has no banner
  background, inset, border or action (`ui-smoke-claude-runtime-ui.mjs`).
- **Agent lifecycle records need one presentation owner.** A native child can
  emit both an Agent group and task lifecycle records. Join by exact child identity
  before hiding a duplicate; preserve unmatched records and unrepresented failures
  (`docs/agent-tool-presentation.md`, case `claude-agent-lifecycle-duplicate`).
  Failed status can precede its explanation: compare displayed detail, not just
  terminal status, and retain saved-history regressions in
  `agent-background-presentation.test.ts`.
- **Provider fixtures can lie.** A synthetic Boat tree passed while the real
  one failed. The rule is to qualify against a real response
  (`zstack-review`, case `boat-saved-tree-real-shape`).
- **Unlink does not persist on Boat's incremental save.** Sanitize by
  truncating in place and prove the saved artifact (case
  `sanitize-by-emptying-not-deleting`).
- **Read paths took mutation locks.** That caused 80% of DB time and
  reconnect loops. Reads take no mutation lock, and deadlines anchor at the
  start of the observation (case `read-path-took-owner-lock`).
- **Fixed sleeps make flakes.** Hold the condition instead (cases
  `fixed-sleep-lock-contention` and `interactive-shell-ignores-term`).
- **Exact time bounds break on clock skew.** Compare against documented bounds
  (case `authorization-window-clock-skew`).
- **Release workflows must not be partially rerun.** Carried jobs break
  signed-build provenance (`playbooks/ci-red.md`).
- **Shell pipes buffer output.** Use `sed -u` or `--line-buffered` when a later
  step needs the line right away (`zstack-verify`).
- **Environment changes masquerade as failures.** Check PATH tools, database
  encoding and disk preconditions first (`zstack-verify`,
  `playbooks/alpha-operator.md`).
