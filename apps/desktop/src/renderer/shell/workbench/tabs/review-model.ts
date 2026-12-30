// ──────────────────────────────────────────────────────────
// review-model — pure helpers behind the Review tab
// ──────────────────────────────────────────────────────────
//
// Everything here is renderer-free and unit-tested (review-model.test.ts):
// the merged activity timeline (opened → commits → reviews/comments → merged),
// the Commits tab's day grouping, the Checks tab's status buckets + summary,
// and the small time/duration formatters the surfaces share.

import type {
  PR,
  PrCheck,
  PrChecksPartial,
  PrChecksResult,
  PrCommitSummary,
  PrDeployment,
  PrTimelineItem,
} from "../../../platform/git";
import {
  buildFixCheckPrompt,
  buildReviewCommentContext,
} from "../../pr/pr-action-prompts";
import { githubPullRequestRepository } from "../../../features/code-review/review-comment-reference";
import type { PrReviewThread } from "@zeros/protocol/github-review";

// ── time formatting ──────────────────────────────────────────

/** "just now" / "4m ago" / "3h ago" / "2d ago" / "5w ago". Clock skew (a
 *  GitHub timestamp slightly ahead of the local clock) clamps to "just now". */
export function relTime(ms: number, now = Date.now()): string {
  if (!ms) return "";
  const d = now - ms;
  if (d < 60_000) return "just now";
  if (d < 3_600_000) return `${Math.floor(d / 60_000)}m ago`;
  if (d < 86_400_000) return `${Math.floor(d / 3_600_000)}h ago`;
  if (d < 7 * 86_400_000) return `${Math.floor(d / 86_400_000)}d ago`;
  return `${Math.floor(d / (7 * 86_400_000))}w ago`;
}

/** "2s" / "1m 35s" / "1h 4m" — the Checks tab's duration column. */
export function formatDuration(ms: number): string {
  if (ms < 0) return "";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 === 0 ? `${m}m` : `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return m % 60 === 0 ? `${h}h` : `${h}h ${m % 60}m`;
}

/** Recency bucket label for the Commits tab groups: "Today" / "Yesterday" /
 *  "Last 7 days" / "Last 30 days", then the month — "March" within the
 *  current year, "June 2025" beyond it. Clock skew clamps to "Today". */
export function recencyLabel(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const n = new Date(now);
  const startOf = (x: Date) =>
    new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const dayDiff = Math.round((startOf(n) - startOf(d)) / 86_400_000);
  if (dayDiff <= 0) return "Today";
  if (dayDiff === 1) return "Yesterday";
  if (dayDiff < 7) return "Last 7 days";
  if (dayDiff < 30) return "Last 30 days";
  const month = d.toLocaleDateString("en-US", { month: "long" });
  return d.getFullYear() === n.getFullYear()
    ? month
    : `${month} ${d.getFullYear()}`;
}

// ── commits: recency grouping ────────────────────────────────

export interface CommitGroup {
  label: string;
  commits: PrCommitSummary[];
}

/** Recency groups, newest bucket first (Today at the top) with commits
 *  newest-first inside. Buckets are monotonic in time, so grouping the
 *  sorted list sequentially keeps equal labels contiguous. */
export function groupCommitsByRecency(
  commits: PrCommitSummary[],
  now = Date.now(),
): CommitGroup[] {
  const sorted = [...commits].sort((a, b) => b.date - a.date);
  const groups: CommitGroup[] = [];
  for (const c of sorted) {
    const label = recencyLabel(c.date, now);
    const last = groups[groups.length - 1];
    if (last && last.label === label) last.commits.push(c);
    else groups.push({ label, commits: [c] });
  }
  return groups;
}

/** "Cursor Agent and Jordan Lee" — primary author + co-authors. */
export function commitAuthorsLabel(c: PrCommitSummary): string {
  const names = [c.authorName, ...c.coAuthors.map((a) => a.name)].filter(
    Boolean,
  );
  if (names.length <= 1) return names[0] ?? "";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

// ── checks: buckets + summary ────────────────────────────────

export type CheckOutcome = "passed" | "failed" | "pending" | "waiting";

/** One check's terminal bucket. Mirrors the engine's counting rules
 *  (success/neutral/skipped pass; failure/cancelled/timed_out/error fail;
 *  everything still running is pending), except that a run waiting for
 *  someone's approval — GitHub's `waiting` status (an environment's required
 *  reviewers) or `action_required` conclusion (an outside contributor's
 *  workflow) — is `waiting`, neither running nor failed. */
export function checkOutcome(c: Pick<PrCheck, "conclusion" | "status">): CheckOutcome {
  if (
    c.conclusion === "success" ||
    c.conclusion === "neutral" ||
    c.conclusion === "skipped"
  )
    return "passed";
  if (c.conclusion === "action_required" || (c.conclusion == null && c.status === "waiting"))
    return "waiting";
  if (
    c.conclusion === "failure" ||
    c.conclusion === "cancelled" ||
    c.conclusion === "timed_out" ||
    c.conclusion === "startup_failure" ||
    c.conclusion === "stale" ||
    c.conclusion === "error" ||
    c.status === "failure"
  )
    return "failed";
  return "pending";
}

export interface CheckBuckets {
  failed: PrCheck[];
  waiting: PrCheck[];
  pending: PrCheck[];
  passed: PrCheck[];
}

export function bucketChecks(checks: PrCheck[]): CheckBuckets {
  const buckets: CheckBuckets = { failed: [], waiting: [], pending: [], passed: [] };
  for (const c of checks) buckets[checkOutcome(c)].push(c);
  return buckets;
}

export interface CheckCounts {
  failed: number;
  waiting: number;
  pending: number;
}

/** Counts per outcome. Engines and control planes count a run waiting for
 *  approval as running or failed, so the rows decide whenever the reply holds
 *  all of them; otherwise its own counts stand. */
export function checkCounts(data: {
  total: number;
  failed: number;
  pending: number;
  checks?: readonly Pick<PrCheck, "status" | "conclusion">[];
}): CheckCounts {
  const rows = data.checks;
  if (!rows || rows.length !== data.total)
    return { failed: data.failed, waiting: 0, pending: data.pending };
  const counts: CheckCounts = { failed: 0, waiting: 0, pending: 0 };
  for (const row of rows) {
    const outcome = checkOutcome(row);
    if (outcome !== "passed") counts[outcome] += 1;
  }
  return counts;
}

/** A partial check list shows nothing wrong, but GitHub says a check hasn't passed. */
export function hasUnseenCheckTrouble(
  data: (Parameters<typeof checkCounts>[0] & { partial?: unknown }) | null,
  mergeableState: string | null | undefined,
): boolean {
  if (!data?.partial || mergeableState?.toLowerCase() !== "unstable") return false;
  const { failed, pending, waiting } = checkCounts(data);
  return failed + pending + waiting === 0;
}

/** GitHub reports these states only when every check passed, whether or not this list shows it. */
export function gitHubSaysChecksPassed(mergeableState: string | null | undefined): boolean {
  return ["clean", "has_hooks"].includes(mergeableState?.toLowerCase() ?? "");
}

const PERMISSION_LABEL = { actions: "Actions", statuses: "Commit statuses" } as const;

function namedList(names: readonly string[]): string {
  return joinPhrases(names.length > 3 ? [...names.slice(0, 2), `${names.length - 2} more`] : [...names]);
}

export function partialChecksNote(partial: PrChecksPartial, unseenTrouble: boolean): string {
  return [
    `${unseenTrouble ? "A check hasn’t passed." : "Some checks may be missing."} This GitHub token can’t read every check.`,
    partial.refused.length > 0
      ? `Give it read access to ${joinPhrases(partial.refused.map((read) => PERMISSION_LABEL[read]))} to show more.`
      : null,
    partial.unseen.length > 0 ? `Required but not shown: ${namedList(partial.unseen)}.` : null,
  ].filter(Boolean).join(" ");
}

export type ChecksTone = "success" | "failure" | "pending" | "waiting" | "none";

export interface ChecksSummary {
  tone: ChecksTone;
  /** Sub-nav + header label: "All checks passed", "2 checks failing", … */
  label: string;
  /** "5/5" style progress fraction (passed/total); "" when no checks. */
  fraction: string;
}

/** `mergeableState` decides a partial list, which alone cannot say that every check passed. */
export function summarizeChecks(data: PrChecksResult | null, mergeableState?: string): ChecksSummary {
  if (!data || data.total === 0)
    return { tone: "none", label: "No checks", fraction: "" };
  const fraction = `${data.passed}/${data.total}`;
  const counts = checkCounts(data);
  if (counts.failed > 0)
    return {
      tone: "failure",
      label: `${counts.failed} ${counts.failed === 1 ? "check" : "checks"} failing`,
      fraction,
    };
  if (counts.pending > 0)
    return { tone: "pending", label: "Checks running", fraction };
  if (counts.waiting > 0)
    return { tone: "waiting", label: "Waiting for approval", fraction };
  if (data.partial && !gitHubSaysChecksPassed(mergeableState))
    return { tone: "none", label: "Some checks may be missing", fraction };
  return { tone: "success", label: "All checks passed", fraction };
}

const DEPLOYMENT_STATE: Record<string, { label: string; variant: "success" | "failure" | "neutral" }> = {
  success: { label: "Ready", variant: "success" },
  failure: { label: "Failed", variant: "failure" },
  error: { label: "Failed", variant: "failure" },
  inactive: { label: "Inactive", variant: "neutral" },
  waiting: { label: "Waiting", variant: "neutral" },
};

/** A deployment's state as its card and the header's menu name it. */
export function deploymentState(d: PrDeployment): { label: string; variant: "success" | "failure" | "neutral" } {
  return DEPLOYMENT_STATE[d.state] ?? { label: "Deploying", variant: "neutral" };
}

/** The deployments View deployment opens: one per web address, in the Checks tab's order. */
export function viewableDeployments(deployments: readonly PrDeployment[] | undefined): PrDeployment[] {
  const seen = new Set<string>();
  return (deployments ?? []).filter((d) => {
    if (!d.url || !/^https?:\/\//i.test(d.url) || seen.has(d.url)) return false;
    seen.add(d.url);
    return true;
  });
}

// ── shared PR action gates ──────────────────────────────────

/**
 * Review repeats two actions that also appear in the shared PR status island.
 * Their enabled state must come from that island's single derived state, not
 * from Review's narrower `isMergeable` field: local commits, divergence,
 * pending checks, and branch-protection requirements all outrank it.
 */
export function reviewActionBlockReason(
  islandKind: string | null,
  action: "merge" | "ready",
): string | null {
  if (
    (action === "merge" && islandKind === "ready-to-merge") ||
    (action === "ready" && islandKind === "draft")
  ) {
    return null;
  }

  switch (islandKind) {
    case null:
      return "Pull request status is loading.";
    case "merge-conflicts":
      return "This branch has conflicts with the base branch — resolve them first.";
    case "uncommitted":
      return "Commit and push the local changes first.";
    case "diverged":
      return "Pull the remote branch and resolve the divergence first.";
    case "ahead":
      return "Push the local commits first.";
    case "behind":
      return "Pull the remote commits first.";
    case "draft":
      return action === "merge"
        ? "Mark this pull request ready for review first."
        : null;
    case "checks-pending":
      return "Wait for the required checks to finish.";
    case "checks-waiting":
      return "Checks are waiting for approval on GitHub.";
    case "checks-unseen":
      return "A check hasn’t passed on GitHub.";
    case "review-required":
      return "Wait for an approving review.";
    case "merge-queue":
      return "This pull request is already in the merge queue.";
    case "unable-to-merge":
      return "Fix the failing checks before merging.";
    case "behind-base":
      return "Update the branch from the target branch first.";
    case "blocked":
      return "Complete the repository's merge requirements first.";
    case "checking":
      return "GitHub is still checking mergeability.";
    case "pr-open":
      return "Mergeability is unavailable; refresh the pull request status.";
    case "merged":
      return "This pull request is already merged.";
    case "closed":
      return "This pull request is closed.";
    default:
      return action === "ready"
        ? "Resolve the current pull request status before marking it ready."
        : "Resolve the current pull request status before merging.";
  }
}

// ── activity timeline ────────────────────────────────────────

/** The Reviews tab's merged event stream. Compositional (not an API shape):
 *  built from the PR row + commits + reviews/comments, oldest-first. */
export type ReviewTimelineEvent =
  | { kind: "opened"; at: number; author: string }
  | { kind: "commit"; at: number; commit: PrCommitSummary }
  /** A check that failed on the head commit, at the time it finished. */
  | { kind: "check"; at: number; check: PrCheck; sha: string }
  | { kind: "review"; at: number; item: PrTimelineItem }
  | { kind: "comment"; at: number; item: PrTimelineItem }
  /** A line comment and its replies, at the time it was started. */
  | { kind: "thread"; at: number; thread: PrReviewThread }
  | { kind: "merged"; at: number }
  | { kind: "closed"; at: number };

export function composeTimeline(args: {
  pr: PR | null;
  commits: PrCommitSummary[];
  items: PrTimelineItem[];
  /** The head commit's checks; their failures join the stream. */
  checks?: PrChecksResult | null;
  /** Line comments from the inline review read. Null while it is unread. */
  threads?: readonly PrReviewThread[] | null;
  /** The read listed every thread and every comment in them. */
  threadsComplete?: boolean;
}): ReviewTimelineEvent[] {
  const events: ReviewTimelineEvent[] = [];
  const { pr, commits, items, checks, threads } = args;
  const lineCommenters = lineCommentAuthors(threads, args.threadsComplete);
  if (pr && pr.createdAt > 0) {
    events.push({ kind: "opened", at: pr.createdAt, author: pr.authorLogin });
  }
  for (const c of commits) {
    if (c.date > 0) events.push({ kind: "commit", at: c.date, commit: c });
  }
  // Only the head's checks are known by name; a failure without a finish
  // time has no place in the order and stays on the Checks tab.
  if (pr?.headSha && checks) {
    for (const check of checks.checks) {
      if (checkOutcome(check) === "failed" && check.completedAt && check.completedAt > 0)
        events.push({ kind: "check", at: check.completedAt, check, sha: pr.headSha });
    }
  }
  for (const thread of threads ?? []) {
    const first = thread.comments[0];
    if (first) events.push({ kind: "thread", at: first.createdAt, thread });
  }
  for (const it of items) {
    // GitHub records each line comment as a review without a body. Once the
    // line comments themselves are known, that empty review says nothing more.
    if (isEmptyCommentReview(it) && lineCommenters?.has(authorKey(it.author))) continue;
    events.push({
      kind: it.kind === "review" ? "review" : "comment",
      at: it.createdAt,
      item: it,
    });
  }
  if (pr?.state === "merged" && pr.mergedAt) {
    events.push({ kind: "merged", at: pr.mergedAt });
  } else if (pr?.state === "closed") {
    // The REST PR row carries no closed_at through our shape; anchor the
    // event at updatedAt (the close is what last touched a closed PR).
    events.push({ kind: "closed", at: pr.updatedAt });
  }
  // Stable chronological order; ties keep insertion order (opened → commits →
  // reviews/comments → merged), which reads correctly for same-second events.
  return events
    .map((e, i) => [e, i] as const)
    .sort((a, b) => a[0].at - b[0].at || a[1] - b[1])
    .map(([e]) => e);
}

function authorKey(login: string): string {
  return login.replace(/\[bot\]$/i, "").toLowerCase();
}

/** Who wrote a line comment, but only from a complete read: a partial one
 *  can't vouch that an empty review's comments are shown. */
function lineCommentAuthors(
  threads: readonly PrReviewThread[] | null | undefined,
  complete: boolean | undefined,
): ReadonlySet<string> | null {
  if (!threads || !complete) return null;
  return new Set(
    threads.flatMap((thread) => thread.comments.map((comment) => authorKey(comment.author.login))),
  );
}

/** Reviews, comments and line comments as Activity lists them. */
export function activityCount(
  items: readonly PrTimelineItem[] | null,
  threads: readonly PrReviewThread[] | null | undefined,
  threadsComplete?: boolean,
): number | null {
  if (!items && !threads) return null;
  const lineCommenters = lineCommentAuthors(threads, threadsComplete);
  const listed = (items ?? []).filter(
    (item) => !(isEmptyCommentReview(item) && lineCommenters?.has(authorKey(item.author))),
  );
  return listed.length + (threads?.filter((thread) => thread.comments.length > 0).length ?? 0);
}

function isEmptyCommentReview(item: PrTimelineItem): boolean {
  return (
    item.kind === "review" &&
    item.state.toUpperCase() === "COMMENTED" &&
    !item.body.trim()
  );
}

// ── live-refresh pacing ──────────────────────────────────────

/** Polling cadence for the live store (review-data.ts). Values balance
 *  "instant" against GitHub's 5k/hr budget: while CI is in flight the CHECKS
 *  resource alone refreshes on the fast lane; the full snapshot rides the slow
 *  lane. Both lanes run ONLY while the Review tab is active and the document
 *  is visible — a hidden/pinned-away tab costs zero API calls. */
export const CHECKS_POLL_ACTIVE_MS = 12_000;
/** A partial list costs one more request for each running workflow, so it refreshes less often. */
export const PARTIAL_CHECKS_POLL_MS = 30_000;
export const FULL_POLL_MS = 60_000;

/** True while any check is still running — the fast checks lane's gate. A run
 *  waiting for approval can wait for hours, so it rides the slow lane. */
export function hasPendingChecks(data: PrChecksResult | null): boolean {
  return !!data && checkCounts(data).pending > 0;
}

// ── Overview · PR status ─────────────────────────────────────

const VERDICT_STATES = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);

/** Each reviewer's standing review, newest first: their latest verdict
 * (approved, changes requested, dismissed), else their latest comment-only
 * review. A comment after a verdict leaves the verdict standing, as on GitHub. */
export function latestReviewsByAuthor(items: readonly PrTimelineItem[]): PrTimelineItem[] {
  const byAuthor = new Map<string, PrTimelineItem>();
  const sorted = items
    .filter((item) => item.kind === "review")
    .sort((a, b) => b.createdAt - a.createdAt);
  for (const item of sorted) {
    const held = byAuthor.get(item.author);
    if (!held) byAuthor.set(item.author, item);
    else if (!VERDICT_STATES.has(held.state) && VERDICT_STATES.has(item.state)) byAuthor.set(item.author, item);
  }
  return [...byAuthor.values()].sort((a, b) => b.createdAt - a.createdAt);
}

/** The login Approve acts as, or null: only an open, ready PR someone else opened, that this viewer has not approved. */
export function approvingViewer(
  pr: Pick<PR, "state" | "authorLogin"> | null,
  viewerLogin: string | null,
  timeline: readonly PrTimelineItem[] | null,
): string | null {
  if (!pr || !viewerLogin || pr.state !== "ready") return null;
  const viewer = viewerLogin.toLowerCase();
  if (pr.authorLogin.toLowerCase() === viewer) return null;
  const own = latestReviewsByAuthor(timeline ?? []).find((item) => item.author.toLowerCase() === viewer);
  return own?.state === "APPROVED" ? null : viewerLogin;
}

export interface PrStatusBlocker {
  id: string;
  kind: "check" | "review" | "awaiting-review" | "conflicts" | "behind" | "requirements";
  title: string;
  /** What Add to chat drops in the composer; absent when the row has none. */
  chatText?: string;
}

export interface PrStatusView {
  title: string;
  mergeabilityChecking?: true;
  autoMerge?: true;
  detail: string | null;
  tone: "success" | "danger" | "neutral" | "merged" | "closed";
  action: "merge" | "ready" | "cancel-auto-merge" | null;
  blockers: PrStatusBlocker[];
  /** What is already done, in one quiet line. */
  done: string | null;
}

export function isPrStatusViewChecking(view: PrStatusView): boolean {
  return view.mergeabilityChecking === true;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function autoMergeNote(failed: number, pending: number, decision: PR["reviewDecision"]): string | undefined {
  if (failed) return `${plural(failed, "check")} failed`;
  if (pending) return `waiting for ${plural(pending, "check")}`;
  if (decision === "review_required") return "waiting for review";
}

function joinPhrases(parts: string[]): string {
  if (parts.length <= 1) return parts[0] ?? "";
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/** The pull request on GitHub: its verdict, the one action, only what blocks
 * it (failing checks and requested changes carry Add to chat), and what is
 * done. Local Git state belongs to Git status and is never repeated here. */
export function derivePrStatusView(args: {
  pr: PR;
  branch: string;
  checks: PrChecksResult | null;
  timeline: readonly PrTimelineItem[] | null;
  /** The repository's Fix errors prompt, appended to each failing check's brief. */
  fixInstructions?: string;
  /** Settings › Git & PR › Wait for every check: optional checks hold Merge too. */
  waitForAllChecks?: boolean;
  now?: number;
}): PrStatusView {
  const { pr, branch, checks, timeline } = args;
  if (pr.state === "merged" || pr.mergedAt != null) {
    return {
      title: "Merged",
      detail: pr.mergedAt ? `Merged ${relTime(pr.mergedAt, args.now)}` : null,
      tone: "merged",
      action: null,
      blockers: [],
      done: null,
    };
  }
  if (pr.state === "closed") {
    return { title: "Closed", detail: "Closed without merging", tone: "closed", action: null, blockers: [], done: null };
  }
  const buckets = bucketChecks(checks?.checks ?? []);
  const mergeable = pr.mergeableState.toLowerCase();
  const allowsOptionalFailures = pr.isMergeable === true &&
    ["clean", "has_hooks", "unstable"].includes(mergeable);
  const blockingChecks = !pr.autoMerge && allowsOptionalFailures && !args.waitForAllChecks
    ? buckets.failed.filter((check) =>
        check.required === true || (mergeable !== "unstable" && check.required !== false))
    : buckets.failed;
  const reviews = latestReviewsByAuthor(timeline ?? []);
  const blockers: PrStatusBlocker[] = blockingChecks.map((c) => ({
    id: `check:${c.name}`,
    kind: "check",
    title: `${c.name} failed`,
    chatText: buildFixCheckPrompt({ checkName: c.name, prNumber: pr.number, branch: branch || pr.headBranch, detailsUrl: c.detailsUrl, instructions: args.fixInstructions }),
  }));
  const changesRequested = reviews.filter((r) => r.state === "CHANGES_REQUESTED");
  for (const r of changesRequested) {
    blockers.push({
      id: `review:${r.author}`,
      kind: "review",
      title: `${r.author} requested changes`,
      chatText: buildReviewCommentContext({ prNumber: pr.number, repository: githubPullRequestRepository(pr.url), author: r.author, state: r.state, body: r.body }),
    });
  }
  if (pr.autoMerge && pr.reviewDecision === "changes_requested" && !changesRequested.length) {
    blockers.push({ id: "requested-changes", kind: "review", title: "Changes requested" });
  }
  if (mergeable === "dirty") blockers.push({ id: "conflicts", kind: "conflicts", title: `Conflicts with ${pr.baseBranch}` });
  if (mergeable === "behind") blockers.push({ id: "behind", kind: "behind", title: `Behind ${pr.baseBranch}` });
  const awaitingReview = !pr.autoMerge && mergeable === "blocked" && blockers.length === 0 && pr.reviewDecision === "review_required";
  if (awaitingReview) {
    const reviewers = (pr.requestedReviewers ?? []).map((person) => person.login);
    blockers.push({
      id: "awaiting-review",
      kind: "awaiting-review",
      title: reviewers.length > 0 ? `Review requested from ${joinPhrases(reviewers)}` : "An approving review is required",
    });
  } else if (!pr.autoMerge && mergeable === "blocked" && blockers.length === 0 && buckets.waiting.length === 0) {
    // A run waiting for approval is what blocks it; the verdict below says so.
    const unseen = checks?.partial?.unseen ?? [];
    blockers.push({
      id: "requirements",
      kind: "requirements",
      title: `Repository merge requirements aren’t met${unseen.length > 0 ? ` (not shown: ${namedList(unseen)})` : ""}`,
    });
  }

  const unseenTrouble = hasUnseenCheckTrouble(checks, mergeable);
  const passed = buckets.passed.length;
  const pending = buckets.pending.length;
  const waiting = buckets.waiting.length;
  const approvedBy = reviews.filter((r) => r.state === "APPROVED").map((r) => r.author);
  const doneParts = [
    passed > 0 ? plural(passed, "check") + " passed" : null,
    !pr.autoMerge && pending > 0 && blockers.length > 0 ? `${pending} running` : null,
    !pr.autoMerge && waiting > 0 && blockers.length > 0 ? `${waiting} waiting for approval` : null,
    approvedBy.length > 0 ? `Approved by ${joinPhrases(approvedBy)}` : null,
    checks?.partial && !unseenTrouble && !gitHubSaysChecksPassed(mergeable) ? "Some checks may be missing" : null,
  ].filter((part): part is string => part !== null);
  const done = doneParts.length > 0 ? doneParts.join(" · ") : null;

  if (pr.state === "draft" || mergeable === "draft") {
    return { title: "Draft", detail: "Mark it ready for review to merge", tone: "neutral", action: "ready", blockers, done };
  }
  // GitHub merges a queued pull request itself, so Merge has nothing to do.
  if (pr.mergeQueue) {
    const position = pr.mergeQueue.position;
    return {
      title: "In merge queue",
      detail: position != null && position > 0 ? `Position ${position}` : null,
      tone: "neutral",
      action: null,
      blockers: [],
      done,
    };
  }
  if (pr.autoMerge) {
    const outstanding = pending + waiting + (checks?.expected?.length ?? 0);
    return {
      title: "Auto-merge on",
      autoMerge: true,
      detail: autoMergeNote(blockingChecks.length, outstanding, pr.reviewDecision) ?? null,
      tone: blockers.length ? "danger" : "neutral",
      action: pr.canDisableAutoMerge === false ? null : "cancel-auto-merge",
      blockers,
      done,
    };
  }
  if (awaitingReview) {
    return { title: "Waiting for review", detail: null, tone: "neutral", action: "merge", blockers, done };
  }
  if (blockers.length > 0) {
    const reasons = [
      blockingChecks.length > 0 ? plural(blockingChecks.length, "failing check") : null,
      changesRequested.length > 0 ? "requested changes" : null,
      mergeable === "dirty" ? `conflicts with ${pr.baseBranch}` : null,
      mergeable === "behind" ? `an out-of-date branch` : null,
      blockers.some((b) => b.kind === "requirements") ? "unmet merge requirements" : null,
    ].filter((part): part is string => part !== null);
    return { title: "Merge blocked", detail: joinPhrases(reasons), tone: "danger", action: "merge", blockers, done };
  }
  const requiredWaiting = buckets.waiting.some((check) => check.required === true);
  const requiredPending = buckets.pending.some((check) => check.required === true) ||
    (checks?.expected?.length ?? 0) > 0;
  const gitHubAllowsMerge = mergeable === "unstable" && pr.isMergeable === true ||
    (mergeable === "clean" || mergeable === "has_hooks") && pr.isMergeable !== false &&
    (pending + waiting === 0 || buckets.failed.length > 0 && allowsOptionalFailures);
  if (unseenTrouble && args.waitForAllChecks) {
    return { title: "A check hasn’t passed", detail: "This GitHub token can’t show which", tone: "neutral", action: "merge", blockers, done };
  }
  const optionalRunning = args.waitForAllChecks === true && pending + waiting > 0;
  if (gitHubAllowsMerge && !requiredPending && !requiredWaiting && !optionalRunning) {
    return { title: "Ready to merge", detail: unseenTrouble ? "A check hasn’t passed" : null, tone: "success", action: "merge", blockers, done };
  }
  if (waiting > 0) {
    const total = checks?.checks.length ?? waiting;
    return {
      title: "Waiting for approval",
      detail: `${waiting} of ${total} ${total === 1 ? "check" : "checks"} waiting for approval`,
      tone: "neutral",
      action: "merge",
      blockers,
      done,
    };
  }
  if (pending > 0 || requiredPending) {
    const total = checks?.checks.length ?? pending;
    return { title: "Checks running", detail: `${pending} of ${total} checks running`, tone: "neutral", action: "merge", blockers, done };
  }
  return {
    title: "Checking mergeability…",
    mergeabilityChecking: true,
    detail: null,
    tone: "neutral",
    action: "merge",
    blockers,
    done,
  };
}

/** The chat whose composer takes Add to chat: the active one, unless it is
 *  a terminal tab, which mounts no composer and would swallow the handoff. */
export function composerChatFor(
  chats: readonly { id: string; kind?: "chat" | "terminal" | "side" }[],
  activeChatId: string | null | undefined,
): string | null {
  const chat = activeChatId ? chats.find((item) => item.id === activeChatId) : undefined;
  return chat && chat.kind !== "terminal" ? chat.id : null;
}

// ── Activity · people and bots ───────────────────────────────

/** A GitHub App acts as `name[bot]`. */
export function isBotLogin(login: string): boolean {
  return /\[bot\]$/i.test(login);
}

/** An App's name without its `[bot]` suffix; a Bot badge says the rest. */
export function appDisplayName(login: string): string {
  return login.replace(/\[bot\]$/i, "");
}

export type TimelineFilter = "all" | "people" | "bots";

function eventActor(event: ReviewTimelineEvent): string | null {
  switch (event.kind) {
    case "opened":
      return event.author;
    case "commit":
      return event.commit.authorLogin ?? event.commit.authorName;
    case "review":
    case "comment":
      return event.item.author;
    case "thread":
      return event.thread.comments[0]?.author.login ?? null;
    default:
      return null;
  }
}

/** GraphQL names an App by its bare login and marks it a Bot; REST appends
 *  `[bot]`. Either way it is an App. */
export function isBotEvent(event: ReviewTimelineEvent): boolean {
  if (event.kind === "thread")
    return (
      event.thread.comments[0]?.author.kind === "bot" ||
      isBotLogin(event.thread.comments[0]?.author.login ?? "")
    );
  const actor = eventActor(event);
  return actor != null && isBotLogin(actor);
}

/** People keeps every event no App took, including the authorless merged and
 * closed lines; Bots keeps an App's own reviews, comments and commits. */
export function filterTimelineEvents(
  events: readonly ReviewTimelineEvent[],
  filter: TimelineFilter,
): ReviewTimelineEvent[] {
  if (filter === "all") return [...events];
  return events.filter((event) => {
    // A check result is neither a person's nor an App's comment.
    if (event.kind === "check") return false;
    const bot = isBotEvent(event);
    return filter === "bots" ? bot : !bot;
  });
}

// ── Overview · merge methods ─────────────────────────────────

/** The merge menu's second line: what a method does to this PR's commits. */
export function mergeMethodDetail(
  method: string,
  commits: number | null,
  base: string,
): string | null {
  const count = commits && commits > 0 ? commits : null;
  if (count === 1) {
    if (method === "squash") return `The commit lands on ${base}`;
    if (method === "merge") return `The commit joins ${base} with a merge commit`;
    if (method === "rebase") return `The commit replays onto ${base}`;
    return null;
  }
  const these = count == null ? "The commits" : `The ${count} commits`;
  if (method === "squash") return `${these} land on ${base} as one`;
  if (method === "merge")
    return `${count == null ? "The commits" : `All ${count} commits`} join ${base} with a merge commit`;
  if (method === "rebase") return `${these} replay onto ${base}`;
  return null;
}

// ── comment author ───────────────────────────────────────────

export interface ReviewCommentViewer {
  login: string;
  avatarUrl: string | null;
}

/** The GitHub account a conversation comment posts as. Local learns it from
 *  the pull request read's account check; cloud reads authorize themselves and
 *  skip that check, so the inline review read's viewer names it there. */
export function reviewCommentViewer(
  snapshot: { login: string | null; avatarUrl: string | null },
  inlineViewer: ReviewCommentViewer | null | undefined,
): ReviewCommentViewer | null {
  if (snapshot.login) return { login: snapshot.login, avatarUrl: snapshot.avatarUrl };
  return inlineViewer ? { login: inlineViewer.login, avatarUrl: inlineViewer.avatarUrl } : null;
}
