---
name: zstack-review
description: "Independently review a Zeros diff against the repository's invariants: Local and cloud placements, owner switching, stale responses, exact-key state, security boundaries, locks and time windows, compatibility and test determinism. Verify every finding before reporting it."
disable-model-invocation: true
---

<!-- GENERATED from agents/zstack/skills/zstack-review/SKILL.md by scripts/design-system/build-design-docs.mjs. Edit it there, then run `pnpm design:docs`. -->

# zstack-review

Review the complete diff, then each test against the behavior it claims to
cover. A finding needs evidence: a file and line plus a concrete failing input,
or a reproduction. Drop anything you can't substantiate. Numbers refer to
`agents/zstack/principles.md`.

Name the exact revision you reviewed: its commit, or `git stash create` for
uncommitted work. Before reporting a blocker, confirm it still exists at the
branch head. A fresh-context pass finds what the author's own suites miss:
reproduce each candidate against the base.

## Checklist

**Placements and state** (`RULES.md` §8, `zeros-workspaces`, principles 1–3)
- Local Personal, organization-local and cloud owners all behave correctly.
  Switching A → B → A never shows another owner's data; late and failed
  replies are fenced at completion as well as admission.
- Keyed server state keeps the last confirmed exact-key snapshot while
  revalidating, and unknown never renders as empty, deleted or healthy.
- Retained hidden surfaces stay inert: no polling, shortcuts or measurement (9).
- A metadata-only write (archive, close) still advances the revision that
  readers order by.

**Security** (17)
- No credential appears in logs, arguments, test output, receipts or shown URLs.
- File checks open once without following links and read through the validated
  descriptor; CodeQL flags stat-then-read even in tests. A native library that
  opens independently is bound to the held original, and on Linux closing an
  independent FD can release a peer SQLite connection's locks: verify kernel
  locks and second-process exclusion, not `inTransaction`.
- Authentication changes don't relax a check ordinary users rely on. A
  test-only path stays gated, pinned, audited and absent on other channels.
- SQL is parameterized and RLS context is transaction-local.
- Hosts are compared parsed, never by substring; regular expressions over
  untrusted input stay linear (CodeQL flags quadratic backtracking in moved code
  too). Secret checks cover encoded forms as well as the literal value.
- Diagnostics carry closed metadata and executable names, never full command
  lines (host-injected authentication arguments) or raw provider text. A
  self-recovering condition logs once, without a stack; a failure that repeats
  at every launch names its remediation.
- A destructive tool guarded by a connection URL validates the effective target:
  refuse query parameters (pg applies `?host=` over the URL host), accept only
  loopback IP literals, resolve `localhost`, and allow-list the database name.

**Concurrency and time** (4–8)
- Read paths take no mutation locks; real mutations keep their locks, CAS
  checks and revocation publication.
- Deadlines anchor at the start of the observation. An open push connection or
  cached pong does not prove its backing pool is healthy.
- Intent is durable before provider I/O; a lost reply reuses the original key
  and bytes, and Stop aborts deferred work before cancelling what it waits for.
- Retries are typed and bounded, with a minimum delay. A cancelled waiter
  releases its callbacks, so cancellation churn cannot grow retained work.
- A lock is recovered only with process-identity proof; age does not show that
  its holder died.

**Database cost** (8)
- Price every recurring query against the database's CPU budget (vCPU share
  times 1000 ms/s): on a 1/16-vCPU database (62.5 ms/s), a 25 ms query once a
  second uses 40% of it. The worker role's pool has two connections.
- Background loops are state-aware: archived and stopped resources are not
  polled at running cadence.
- Cloud paths meet `agents/zstack/playbooks/cloud-cost.md`: no transaction per
  request, notice, event or poll for authority, liveness or delivery; workspace
  reads go between Mac and VM; a new recurring transaction names its budget.
- A pipeline that publishes an artifact on every change ships its retention in
  the same change, keeping what a live deployment may still fetch.

**Compatibility** (10–12)
- New wire fields are optional and N/N−1 tested in both directions. Persisted
  keys and externally observable identifiers are preserved or migrated
  explicitly; retired request fields are not sent.
- When absence permits a legacy path, look up immutable evidence first: a
  recorded rejection must not become absence. A recovery change to a shared
  provider method is opt-in for the callers that have durable retry identity.
- Every consumer of a changed contract moved in the same change, in both
  placements, including CI scope lists and bundle entries.

**Tests** (13–15)
- Bug fixes include a regression that fails without the fix, through the real
  boundary, with Local and cloud cases for shared paths.
- No fixed sleeps or absolute timing floors; the race window is asserted open.
- Provider-shaped fixtures match the real wire shape and the provider's
  documented error envelope.
- Performance changes keep the ordering, freshness and liveness contracts of
  the work they remove: a read that guards a destructive operation never joins
  an observation started before the caller asked.

**Comments** (`zstack-comments`)
- Judge the code itself. A comment that contradicts the code is a finding. Fix or delete the comment.
- Each added or changed explanation fits one of the five reasons in §7 and
  appears once where the decision is made. Check stale or narrative comments
  attached to edited code. Preserve the keep-list. For comment-only cleanups,
  require `node scripts/zstack/comments.mjs verify` to pass.

## Output

List findings most severe first. Each one gets a one-line claim, the evidence
and a concrete failure scenario. Then list what was verified as correct, so the
integrator knows the review's scope.

## Public output

Findings posted to a PR, issue or commit are public and permanent, and GitHub
keeps edit history. Before posting, check the text against RULES.md §9:
- Report security findings privately to the owner or in a draft advisory. On
  the PR, say at most that a security finding was reported privately.
- Quote only the lines a finding needs. For a credential in a diff, give the
  line and say to rotate it; never repeat the value.
- No exploit steps, payloads, personal or organization data, agent session
  links, attribution footers, or products and brands Zeros does not use.
