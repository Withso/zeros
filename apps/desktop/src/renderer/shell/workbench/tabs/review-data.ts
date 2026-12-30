// ──────────────────────────────────────────────────────────
// review-data — the Review tab's live snapshot store
// ──────────────────────────────────────────────────────────
//
// One module-level cache per (workspace, PR) holding the PR row + checks +
// commits + timeline as a single snapshot, so:
//
//   • Switching workspaces/tabs re-shows the last snapshot INSTANTLY and
//     revalidates underneath (no "Loading…" flash — stale-while-revalidate).
//   • Every consumer sees the same data; refreshes are deduped in-flight.
//   • Freshness is layered, cheapest-first:
//       1. Event bus — useGitRefreshKey bumps (agent turn-end, engine git/gh
//          writes, editor saves) trigger an immediate silent full refresh.
//       2. Fast lane — while CI is running, ONLY the checks resource re-polls
//          (CHECKS_POLL_ACTIVE_MS) so runs complete "live".
//       3. Slow lane — the full snapshot re-pulls every FULL_POLL_MS to catch
//          activity that happened on github.com directly (new comments,
//          reviews, force-pushes, an external merge).
//     Lanes 2–3 run only while the Review tab is ACTIVE and the document is
//     visible; a bump that arrives while hidden marks the snapshot stale and
//     the next activation refreshes once. Zero background API burn.
//     TERMINAL (merged/closed) PRs mute only refresh-bus churn from local Git
//     activity. The bounded slow/resume lanes stay live because their Review
//     resources remain mutable (comments/reviews and post-merge CI), and the
//     fast checks lane runs only until any pending checks settle.
//
// All GitHub access goes through the ReviewProvider seam (review-provider.ts)
// so GitLab/Bitbucket plug in underneath without touching this store or the UI.

import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";

import {
  isGitErrorShape,
  preservePrMergeCapabilities,
  type PR,
  type PrChecksResult,
  type PrCommitSummary,
  type PrTimelineItem,
} from "../../../platform/git";
import type {
  ReviewMergeMethod,
  ReviewProvider,
  ReviewTarget,
} from "../../pr/review-provider";
import {
  effectivePrPollState,
  shouldPollPrStatus,
} from "../../pr/pr-status-refresh";
import { registerPrWorkspaceCacheForget } from "../../pr/pr-cache-forget";
import { invalidateWorkspacePrRefs, workspacePrRefVersion } from "../../pr/pr-ref-version";
import { isCloudWorkspace, parseCloudScopedId } from "../../../platform/bridge/cloud-workspace-key";
import { cloudGithubPrScope, useCloudGithubPrScope } from "../../../platform/cloud-github-pr-scope";
import { cloudPrRefVersion } from "../../../platform/cloud-github-pr";
import { documentIsForeground, observeForeground, pollWhileForeground } from "../../../shared/lib/element-activity";
import {
  CHECKS_POLL_ACTIVE_MS,
  PARTIAL_CHECKS_POLL_MS,
  FULL_POLL_MS,
  hasPendingChecks,
} from "./review-model";
import {
  forgetSavedReviewSnapshots,
  readSavedReviewSnapshot,
  saveReviewSnapshot,
} from "./review-saved-snapshot";

export function humanGitError(e: unknown): string {
  if (isGitErrorShape(e))
    return e.remediation ? `${e.message} — ${e.remediation}` : e.message;
  return e instanceof Error ? e.message : String(e);
}

/** Keep a rejection as thrown for the tab's banner. A falsy reason is still a
 *  failure, never an empty result. */
export function reviewReadFailure(reason: unknown): unknown {
  return reason || new Error(String(reason));
}

/** A revoked/expired token surfaces as NOT_AUTHENTICATED from any read — flip
 *  the snapshot back to the sign-in gate instead of a generic error. */
function isAuthFailure(e: unknown): boolean {
  return isGitErrorShape(e) && e.code === "NOT_AUTHENTICATED";
}

/** Timeline entry + the client-only optimistic flag (a just-posted comment
 *  rendered before GitHub confirms it). */
export type ReviewTimelineEntry = PrTimelineItem & { optimistic?: boolean };

export interface ReviewSnapshot {
  /** null until the first auth probe resolves. */
  authed: boolean | null;
  /** The signed-in login (labels optimistic comments). */
  login: string | null;
  /** That account's photo, beside the comment box and on a posting comment. */
  avatarUrl: string | null;
  pr: PR | null;
  checks: PrChecksResult | null;
  commits: PrCommitSummary[] | null;
  timeline: ReviewTimelineEntry[] | null;
  /** The PR row's latest refresh rejection, kept as thrown so its GitHub code
   *  can name the condition in the tab's banner. Per-resource hiccups don't
   *  set this. */
  error: unknown;
  /** Per-resource fetch failures (the PR row loaded but a sibling read
   *  didn't) — sections surface these instead of a misleading empty state. */
  resourceErrors: {
    checks: unknown;
    commits: unknown;
    timeline: unknown;
  };
  /** True while ANY fetch for this snapshot is in flight. */
  refreshing: boolean;
  /** Epoch ms of the last confirmed PR read (0 = never). */
  loadedAt: number;
  /** A refresh signal arrived while the tab was inactive/hidden. */
  stale: boolean;
  /** Cloud only: a read that started after a ref notice (the branch moved) is in flight, so a newer commit than the
   *  shown ones may be coming. Cleared when that read's commits answer or fail. */
  commitsIncoming: boolean;
  /** Epoch ms of a saved copy from an earlier launch that this snapshot still
   *  shows (0 = none). Cleared when this session's PR read confirms. */
  restoredAt: number;
}

const EMPTY_SNAPSHOT: ReviewSnapshot = {
  authed: null,
  login: null,
  avatarUrl: null,
  pr: null,
  checks: null,
  commits: null,
  timeline: null,
  error: null,
  resourceErrors: { checks: null, commits: null, timeline: null },
  refreshing: false,
  loadedAt: 0,
  stale: false,
  commitsIncoming: false,
  restoredAt: 0,
};

export function reviewStatusPending(
  snapshot: Pick<ReviewSnapshot, "checks" | "timeline" | "resourceErrors">,
): boolean {
  return (
    (snapshot.checks === null && !snapshot.resourceErrors.checks) ||
    (snapshot.timeline === null && !snapshot.resourceErrors.timeline)
  );
}

export function reviewStatusUnavailable(
  snapshot: Pick<ReviewSnapshot, "checks" | "timeline" | "resourceErrors">,
): boolean {
  return (
    !reviewStatusPending(snapshot) &&
    (snapshot.checks === null || snapshot.timeline === null)
  );
}

interface Entry {
  snap: ReviewSnapshot;
  listeners: Set<() => void>;
  inflightFull: Promise<void> | null;
  inflightChecks: Promise<void> | null;
  /** Invalidates reads that began before a newer refresh signal or mutation. */
  generation: number;
  refsVersion: number;
  /** The cloud ref version (workspace and repository notices) the last full read started under. */
  cloudRefsVersion: number;
}

const cache = new Map<string, Entry>();
const REVIEW_RESUME_MIN_AGE_MS = 2_000;
/** Local refresh generations arrive in bursts while an agent edits, builds and
 * tests (one per watcher poll). Only a push or a gh write among them can change
 * the PR, so a burst refreshes the snapshot's GitHub resources at most once per
 * window, with a trailing read so the last change still lands. */
export const REVIEW_REFRESH_KEY_MIN_INTERVAL_MS = 15_000;

// Deletion purge (pr-cache-forget): snapshot keys are
// `provider.cacheKey#workspaceId#reviewRef`, so the delimited infix match is exact.
// Disconnect also retires mounted content. Async tails check entry identity
// before publication, so they cannot recreate a retired snapshot.
registerPrWorkspaceCacheForget((workspaceId) => {
  // Before republishing: a listener's synchronous re-read must not restore it.
  forgetSavedReviewSnapshots(workspaceId);
  for (const [key, entry] of cache) {
    if (!key.includes(`#${workspaceId}#`)) continue;
    cache.delete(key);
    entry.generation++;
    entry.snap = EMPTY_SNAPSHOT;
    for (const listener of entry.listeners) listener();
  }
});

/** Refocusing the app is an explicit external-change boundary: the user may
 * have edited the PR on github.com while Zeros was behind another window. Keep
 * a tiny age floor for focus thrash, but do not wait for the one-minute poll. */
export function shouldRefreshReviewOnResume(
  snap: Pick<ReviewSnapshot, "loadedAt" | "stale">,
  now: number = Date.now(),
): boolean {
  return (
    snap.stale ||
    snap.loadedAt === 0 ||
    now - snap.loadedAt >= REVIEW_RESUME_MIN_AGE_MS
  );
}

/** Milliseconds to wait before a refresh-key bump may refresh the snapshot:
 * 0 when the last full load is older than the window (or never happened). */
export function refreshKeyRefreshDelay(
  loadedAt: number,
  now: number = Date.now(),
): number {
  if (loadedAt === 0) return 0;
  return Math.max(0, loadedAt + REVIEW_REFRESH_KEY_MIN_INTERVAL_MS - now);
}

export type ReviewSnapshotRefreshTrigger =
  | "refresh-key"
  | "interval"
  | "resume";

/** Review owns mutable resources beyond the PR row. This policy is separate
 * from the compact island's status-only polling contract. */
export function shouldRefreshReviewSnapshot(
  effectiveState: string | null,
  trigger: ReviewSnapshotRefreshTrigger,
): boolean {
  // Local Git/agent refresh churn cannot mutate a terminal PR and was the
  // source of the observed several-second loop. External boundaries stay
  // bounded and must refresh the Review snapshot's still-mutable resources.
  return trigger === "refresh-key"
    ? shouldPollPrStatus(effectiveState, trigger)
    : true;
}

/** Whether the fast checks lane should be armed for this snapshot. */
export function shouldPollReviewChecks(args: {
  active: boolean;
  pending: boolean;
  effectiveState: string | null;
}): boolean {
  const { active, pending } = args;
  return active && pending;
}

function reviewCacheKey(
  provider: ReviewProvider,
  workspaceId: string,
  prNumber: number,
  scope = cloudGithubPrScope(workspaceId),
): string {
  return `${provider.cacheKey}#${workspaceId}#${prNumber}${isLocalReviewWorkspace(workspaceId) ? "" : `@${scope}`}`;
}

function currentReviewEntry(provider: ReviewProvider, target: ReviewTarget, key: string, entry: Entry): boolean {
  return cache.get(key) === entry && key === reviewCacheKey(provider, target.workspaceId, Number(target.reviewRef));
}

function targetForReview(
  provider: ReviewProvider,
  workspaceId: string,
  prNumber: number,
): ReviewTarget {
  return {
    workspaceId,
    hostOrigin: provider.hostOrigin,
    reviewRef: String(prNumber),
  };
}

function isLocalReviewWorkspace(workspaceId: string): boolean {
  return !isCloudWorkspace(workspaceId) && !parseCloudScopedId(workspaceId);
}

/** The saved copy is keyed without the cloud presentation scope, which is a
 * per-launch counter; a scope change forgets the workspace's copies first. */
function savedReviewKey(provider: ReviewProvider, workspaceId: string, prNumber: number): string {
  return `${provider.cacheKey}#${workspaceId}#${prNumber}`;
}

/** A new entry starts from the last confirmed snapshot saved on this Mac. */
function restoredSnapshot(provider: ReviewProvider, workspaceId: string, prNumber: number): ReviewSnapshot {
  const saved = readSavedReviewSnapshot(savedReviewKey(provider, workspaceId, prNumber), workspaceId, prNumber);
  return saved
    ? { ...EMPTY_SNAPSHOT, pr: saved.pr, checks: saved.checks, commits: saved.commits, timeline: saved.timeline, restoredAt: saved.at }
    : EMPTY_SNAPSHOT;
}

function reviewEntry(provider: ReviewProvider, workspaceId: string, prNumber: number, key: string): Entry {
  return cache.get(key) ?? entryFor(key, () => restoredSnapshot(provider, workspaceId, prNumber));
}

function entryFor(key: string, initial?: () => ReviewSnapshot): Entry {
  let e = cache.get(key);
  if (!e) {
    e = {
      snap: initial?.() ?? EMPTY_SNAPSHOT,
      listeners: new Set(),
      inflightFull: null,
      inflightChecks: null,
      generation: 0,
      refsVersion: 0,
      cloudRefsVersion: 0,
    };
    cache.set(key, e);
    // Bound the cache: PR review snapshots are small, but a long session
    // hopping across many workspaces shouldn't accumulate forever.
    if (cache.size > 32) {
      for (const [k, v] of cache) {
        if (v.listeners.size === 0) cache.delete(k);
        if (cache.size <= 32) break;
      }
    }
  }
  return e;
}

function patch(key: string, p: Partial<ReviewSnapshot>): void {
  const e = entryFor(key);
  e.snap = { ...e.snap, ...p };
  for (const l of e.listeners) l();
}

function invalidate(key: string): void {
  const e = entryFor(key);
  e.generation += 1;
  patch(key, { stale: true });
}

/** Publish a mutation result and prevent an older provider read from undoing
 * it. The invalidated full read automatically schedules one fresh successor. */
function patchAuthoritative(key: string, p: Partial<ReviewSnapshot>): void {
  const e = entryFor(key);
  e.generation += 1;
  patch(key, p);
}

/** A write's target carries the revision this Review shows, so it applies to exactly what was clicked. */
function shownTarget(target: ReviewTarget, pr: PR | null): ReviewTarget {
  return pr?.headSha ? { ...target, revision: { headSha: pr.headSha, ...(pr.baseSha ? { baseSha: pr.baseSha } : {}) } } : target;
}

/** The PR's head moved and the shown commit list does not contain it: those commits are another revision's, so they
 * show as loading until this head's list arrives (a list that already has the new head stays). */
function commitsPredateHead(snap: ReviewSnapshot, next: PR): boolean {
  const previous = snap.pr?.headSha;
  return !!next.headSha && !!previous && previous !== next.headSha && !!snap.commits &&
    !snap.commits.some((commit) => commit.sha === next.headSha);
}

/** Defensive compatibility for an older engine that returned an empty PR
 * sentinel. Current read façades reject when transport is unavailable. */
function livePr(pr: PR | null): PR | null {
  return pr && pr.number > 0 ? pr : null;
}

async function refreshFull(
  provider: ReviewProvider,
  target: ReviewTarget,
  key: string,
): Promise<void> {
  if (key !== reviewCacheKey(provider, target.workspaceId, Number(target.reviewRef))) return;
  const e = entryFor(key);
  if (e.inflightFull) return e.inflightFull;
  const generation = e.generation;
  e.refsVersion = workspacePrRefVersion(target.workspaceId);
  // Cloud: a ref notice since the last read means the branch moved, and GitHub's answer may hold a newer commit than
  // the shown list. Local reads its engine's own refs and keeps its list as is.
  const cloud = !isLocalReviewWorkspace(target.workspaceId);
  const cloudRefs = cloud ? cloudPrRefVersion(target.workspaceId) : 0;
  const incoming = cloud && cloudRefs !== e.cloudRefsVersion && e.snap.commits !== null;
  e.cloudRefsVersion = cloudRefs;
  e.inflightFull = (async () => {
    let superseded = false;
    let stopAfterAuth = false;
    let prConfirmed = false;
    patch(key, { refreshing: true, stale: false, ...(incoming ? { commitsIncoming: true } : {}) });
    try {
      // Probe auth until it confirms a signed-in user, then trust the cached
      // verdict (authed === true). While still unauthenticated we re-probe on
      // every refresh, so signing in flips the gate open on the next poll; a
      // NOT_AUTHENTICATED read below re-arms this by flipping authed to false.
      if (isLocalReviewWorkspace(target.workspaceId) && e.snap.authed !== true) {
        const status = await provider.authStatus(target.workspaceId);
        if (!currentReviewEntry(provider, target, key, e)) return;
        if (e.generation !== generation) {
          superseded = true;
        } else {
          patch(key, {
            authed: status.authenticated,
            login: status.login ?? null,
            avatarUrl: status.avatarUrl ?? null,
          });
          stopAfterAuth = !status.authenticated;
        }
      }
      if (!superseded && !stopAfterAuth) {
        let authFailed = false;
        const publish = (update: Partial<ReviewSnapshot>) => {
          if (!currentReviewEntry(provider, target, key, e)) return;
          if (e.generation !== generation) { superseded = true; return; }
          patch(key, update);
        };
        const read = async <K extends "pr" | "checks" | "commits" | "timeline">(
          resource: K, load: () => Promise<ReviewSnapshot[K]>,
        ) => {
          try {
            const value = await load();
            if (authFailed) return;
            if (resource === "pr") {
              const next = livePr(value as PR | null) ? value as PR : null;
              prConfirmed = !!next;
              publish({ ...(next ? { pr: next, restoredAt: 0 } : {}), ...(next && commitsPredateHead(e.snap, next) ? { commits: null } : {}),
                authed: true, error: null, loadedAt: Date.now() });
            } else {
              publish({ [resource]: value, resourceErrors: { ...e.snap.resourceErrors, [resource]: null },
                ...(resource === "commits" ? { commitsIncoming: false } : {}) });
            }
          } catch (error) {
            if (isAuthFailure(error)) {
              authFailed = true;
              publish({ authed: false });
            } else if (!authFailed) {
              publish(resource === "pr" ? { error: reviewReadFailure(error) }
                : { resourceErrors: { ...e.snap.resourceErrors, [resource]: reviewReadFailure(error) },
                  ...(resource === "commits" ? { commitsIncoming: false } : {}) });
            }
          }
        };
        // Each read authorizes itself in cloud. Publish confirmed resources as
        // they arrive; a slow checks/timeline read cannot hold the PR header.
        const prRead = read("pr", () => provider.getPr(target));
        await Promise.all([
          prRead,
          read("checks", async () => {
            const checks = await provider.getChecks(target);
            if (!checks.partial) return checks;
            // A partial list is read against GitHub's verdict, so an older verdict must not meet it.
            await prRead;
            return prConfirmed ? checks : e.snap.checks ?? checks;
          }),
          read("commits", () => provider.getCommits(target)),
          read("timeline", () => provider.getTimeline(target)),
        ]);
        if (prConfirmed && !superseded && !authFailed && currentReviewEntry(provider, target, key, e) &&
            e.generation === generation && e.snap.pr) {
          const { pr, checks, commits, timeline } = e.snap;
          saveReviewSnapshot(savedReviewKey(provider, target.workspaceId, Number(target.reviewRef)), target.workspaceId,
            { pr, checks, commits, timeline });
        }
      }
    } catch (err) {
      // authStatus threw (network / engine down): retain prior exact-key data
      // and expose the persistent failure to the tab's banner.
      if (!currentReviewEntry(provider, target, key, e)) return;
      if (e.generation !== generation) superseded = true;
      else patch(key, { error: reviewReadFailure(err) });
    } finally {
      e.inflightFull = null;
      // A superseded read leaves the incoming commit to the successor it starts below; any other ending clears it.
      if (currentReviewEntry(provider, target, key, e))
        patch(key, { refreshing: false, ...(superseded && documentIsForeground() ? {} : { commitsIncoming: false }) });
    }
    // An event or mutation that landed during this request invalidated its
    // response. Run exactly one successor after releasing the in-flight slot.
    if (superseded && currentReviewEntry(provider, target, key, e)) {
      // A hidden refresh signal must not turn the completed request
      // into another native read. Keep the confirmed snapshot and let the
      // next foreground observer (or explicit request) settle its staleness.
      if (!documentIsForeground()) patch(key, { stale: true });
      else await refreshFull(provider, target, key);
    }
  })();
  return e.inflightFull;
}

async function refreshChecksOnly(
  provider: ReviewProvider,
  target: ReviewTarget,
  key: string,
): Promise<void> {
  if (key !== reviewCacheKey(provider, target.workspaceId, Number(target.reviewRef))) return;
  const e = entryFor(key);
  if (e.inflightChecks || e.inflightFull) return;
  const generation = e.generation;
  e.inflightChecks = (async () => {
    let settled = false;
    try {
      const checks = await provider.getChecks(target);
      if (currentReviewEntry(provider, target, key, e) && e.generation === generation) {
        // Only GitHub's verdict says how a partial list ended, so the two are read again together.
        settled = !!checks.partial && hasPendingChecks(e.snap.checks) && !hasPendingChecks(checks);
        if (!settled) patch(key, { checks });
      }
    } catch {
      // Fast-lane miss — the slow lane / event bus will repair.
    } finally {
      e.inflightChecks = null;
    }
    if (!settled) return;
    if (documentIsForeground()) void refreshFull(provider, target, key);
    else patch(key, { stale: true });
  })();
  return e.inflightChecks;
}

/** Re-pull ONLY the timeline (post-comment reconcile). When GitHub's list
 *  read lags behind the write (eventual consistency), the confirmed comment
 *  is re-appended with its real id so it never blinks out of the stream. */
async function refreshTimelineOnly(
  provider: ReviewProvider,
  target: ReviewTarget,
  key: string,
  confirmed?: { id: number; entry: ReviewTimelineEntry },
): Promise<void> {
  const entry = entryFor(key), generation = entry.generation;
  if (!currentReviewEntry(provider, target, key, entry)) return;
  try {
    const fetched: ReviewTimelineEntry[] = await provider.getTimeline(target);
    const timeline =
      confirmed && !fetched.some((t) => t.id === confirmed.id)
        ? [
            ...fetched,
            { ...confirmed.entry, id: confirmed.id, optimistic: false },
          ]
        : fetched;
    if (currentReviewEntry(provider, target, key, entry) && entry.generation === generation) {
      patchAuthoritative(key, { timeline });
    }
  } catch {
    // Keep the optimistic entry; the next full refresh reconciles.
  }
}

export interface ReviewLiveData {
  snap: ReviewSnapshot;
  /** Silent full refresh (deduped). */
  refresh: () => Promise<void>;
  /** Post a conversation comment with an optimistic timeline entry. Throws on
   *  failure (after rolling the optimistic entry back). `as` names the
   *  posting account when this snapshot hasn't (cloud skips the account check). */
  postComment: (body: string, as?: { login: string; avatarUrl: string | null } | null) => Promise<void>;
  merge: (method: ReviewMergeMethod) => Promise<void>;
  cancelAutoMerge: (() => Promise<void>) | null;
  markReady: () => Promise<void>;
  /** Absent when the provider can't write the description. */
  updateBody: ((body: string) => Promise<void>) | null;
  /** Absent when the provider can't rename the pull request. */
  updateTitle: ((title: string) => Promise<void>) | null;
  /** Start the head commit's failed runs again and reread the checks; resolves
   *  to how many runs restarted. Absent when the provider can't. */
  rerunFailedChecks: (() => Promise<number>) | null;
  /** Approve the shown revision. Absent when the provider can't. */
  approve: (() => Promise<void>) | null;
}

/** Warm or revalidate one exact PR snapshot from pointer/focus intent. Calls
 * made during an older request invalidate it and share its single successor. */
export function prefetchReviewLiveData(
  provider: ReviewProvider,
  workspaceId: string,
  prNumber: number,
  options: { force?: boolean } = {},
): Promise<void> {
  const key = reviewCacheKey(provider, workspaceId, prNumber);
  const entry = reviewEntry(provider, workspaceId, prNumber, key);
  if (!options.force) {
    if (entry.inflightFull) return entry.inflightFull;
    if (
      entry.snap.loadedAt > 0 &&
      entry.refsVersion === workspacePrRefVersion(workspaceId) &&
      !entry.snap.stale &&
      Date.now() - entry.snap.loadedAt <= FULL_POLL_MS
    ) {
      return Promise.resolve();
    }
  }
  invalidate(key);
  return refreshFull(
    provider,
    targetForReview(provider, workspaceId, prNumber),
    key,
  );
}

/** Non-fetching snapshot read used by navigation/tests and future status
 * islands. The returned object is immutable-by-convention until publication. */
export function peekReviewLiveData(
  provider: ReviewProvider,
  workspaceId: string,
  prNumber: number,
): ReviewSnapshot {
  const key = reviewCacheKey(provider, workspaceId, prNumber);
  return reviewEntry(provider, workspaceId, prNumber, key).snap;
}

const RERUN_REREAD_MS = 4_000;

export function useReviewLiveData(args: {
  provider: ReviewProvider;
  workspaceId: string;
  prNumber: number;
  /** Shared git refresh bus (useGitRefreshKey). */
  refreshKey: number;
  /** Is the Review tab the visible workbench tab? Gates all polling. */
  active: boolean;
}): ReviewLiveData {
  const { provider, workspaceId, prNumber, refreshKey, active } = args;
  const initialActive = active;
  const scope = useCloudGithubPrScope(workspaceId);
  const key = reviewCacheKey(provider, workspaceId, prNumber, scope);
  const target = targetForReview(provider, workspaceId, prNumber);
  const refsVersion = workspacePrRefVersion(workspaceId);

  const read = () => reviewEntry(provider, workspaceId, prNumber, key).snap;
  const snap = useSyncExternalStore(
    useCallback(
      (cb: () => void) => {
        const e = reviewEntry(provider, workspaceId, prNumber, key);
        e.listeners.add(cb);
        return () => {
          e.listeners.delete(cb);
        };
      },
      // eslint-disable-next-line react-hooks/exhaustive-deps -- provider, workspace and PR are derived into key
      [key],
    ),
    read,
    read,
  );

  const refresh = useCallback(
    () =>
      prefetchReviewLiveData(provider, workspaceId, prNumber, { force: true }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- target is derived from key
    [provider, key],
  );

  // Initial load — once per (workspace, PR) unless nothing arrived yet.
  useEffect(() => {
    if (!initialActive || !documentIsForeground()) return;
    const e = entryFor(key);
    if (e.snap.loadedAt === 0 && !e.inflightFull) void refresh();
  }, [key, refresh, initialActive]);

  // Event bus: engine git/gh writes + agent turn-end. Active → refresh, at
  // most once per REVIEW_REFRESH_KEY_MIN_INTERVAL_MS with a trailing read;
  // hidden → mark stale, the activation effect below settles it. Terminal
  // (merged/closed) PRs skip the lane entirely — local git activity cannot
  // change them, and every agent turn-end was re-pulling a merged PR's four
  // GitHub resources forever. The seen refreshKey is still recorded so a
  // later reopen doesn't replay stale generations.
  const lastRefreshKey = useRef(refreshKey);
  const trailingRefresh = useRef<number | null>(null);
  useEffect(() => {
    const refsChanged = entryFor(key).refsVersion !== refsVersion;
    if (refreshKey === lastRefreshKey.current && !refsChanged) return;
    lastRefreshKey.current = refreshKey;
    if (
      !refsChanged && !shouldRefreshReviewSnapshot(
        effectivePrPollState(entryFor(key).snap.pr),
        "refresh-key",
      )
    ) {
      return;
    }
    if (!active || !documentIsForeground()) {
      invalidate(key);
      return;
    }
    const delay = refsChanged ? 0 : refreshKeyRefreshDelay(entryFor(key).snap.loadedAt);
    if (delay === 0) {
      if (trailingRefresh.current != null) window.clearTimeout(trailingRefresh.current);
      trailingRefresh.current = null;
      void refresh();
      return;
    }
    if (trailingRefresh.current != null) return;
    trailingRefresh.current = window.setTimeout(() => {
      trailingRefresh.current = null;
      if (!documentIsForeground()) invalidate(key);
      else void refresh();
    }, delay);
  }, [refreshKey, refsVersion, active, key, refresh]);
  // A pending trailing read belongs to this key's visible surface. Leaving
  // keeps its signal as staleness for the activation effect instead.
  useEffect(() => {
    const cancel = () => {
      if (trailingRefresh.current == null) return;
      window.clearTimeout(trailingRefresh.current);
      trailingRefresh.current = null;
      invalidate(key);
    };
    const unwatch = active ? observeForeground(() => {
      if (!documentIsForeground()) cancel();
    }) : undefined;
    return () => { unwatch?.(); cancel(); };
  }, [active, key]);

  // Activation: settle staleness (bus bump while hidden, or simply old data).
  // Deliberately NOT terminal-gated: this bounded once-per-activation read is
  // the cheap re-check that lets a PR reopened on github.com recover after
  // the recurring lanes below muted themselves.
  useEffect(() => {
    if (!active || !documentIsForeground()) return;
    const e = entryFor(key);
    const old = Date.now() - e.snap.loadedAt > FULL_POLL_MS;
    if (e.snap.loadedAt > 0 && (e.snap.stale || old)) void refresh();
  }, [active, key, refresh]);

  // Slow lane: the full snapshot, catching github.com-side activity. Terminal
  // PR rows are stable, but their timeline and post-merge checks are not, so
  // this bounded active-only lane remains live for every state.
  useEffect(() => {
    if (!active) return;
    return pollWhileForeground(() => {
      const entry = entryFor(key);
      // A visibility/focus pair observes the same boundary. It must not
      // invalidate the first read and force an unnecessary successor.
      if (entry.inflightFull) return;
      const snapshot = entry.snap;
      if (shouldRefreshReviewSnapshot(effectivePrPollState(snapshot.pr), "resume") &&
          shouldRefreshReviewOnResume(snapshot)) void refresh();
    }, FULL_POLL_MS);
  }, [active, key, refresh]);

  // Fast lane: checks only, while CI is in flight. A merge can land before the
  // head's checks/deployments settle; `pending` naturally disarms the lane as
  // soon as the completion is observed, regardless of the PR row's state.
  const pending = hasPendingChecks(snap.checks);
  const checksPollMs = snap.checks?.partial ? PARTIAL_CHECKS_POLL_MS : CHECKS_POLL_ACTIVE_MS;
  const effectiveState = effectivePrPollState(snap.pr);
  const pollChecks = shouldPollReviewChecks({
    active,
    pending,
    effectiveState,
  });
  useEffect(() => {
    if (!pollChecks) return;
    return pollWhileForeground(() => {
      // A fresh full read already contains checks. Return events share the
      // full lane above, so they cannot start a redundant checks request.
      if (Date.now() - entryFor(key).snap.loadedAt >= checksPollMs)
        void refreshChecksOnly(provider, target, key);
    }, checksPollMs);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- target is derived from key
  }, [pollChecks, checksPollMs, provider, key]);

  // Writes apply to the revision this render shows: the controls a person clicks were drawn from it, even when a
  // background refresh has already published a newer snapshot to the store.
  const shownPr = snap.pr;

  const postComment = useCallback(
    async (body: string, as?: { login: string; avatarUrl: string | null } | null) => {
      const e = entryFor(key);
      if (!currentReviewEntry(provider, target, key, e)) throw new Error("Your GitHub connection changed. Refresh before posting.");
      const optimistic: ReviewTimelineEntry = {
        kind: "comment",
        id: -Date.now(),
        author: e.snap.login ?? as?.login ?? "you",
        authorAvatarUrl: e.snap.login ? e.snap.avatarUrl : (as?.avatarUrl ?? null),
        state: "",
        body,
        url: null,
        createdAt: Date.now(),
        optimistic: true,
      };
      patchAuthoritative(key, {
        timeline: [...(e.snap.timeline ?? []), optimistic],
      });
      try {
        const posted = await provider.addComment(shownTarget(target, shownPr), body);
        if (!currentReviewEntry(provider, target, key, e)) return;
        await refreshTimelineOnly(provider, target, key, {
          id: posted.id,
          entry: optimistic,
        });
      } catch (err) {
        // Roll back the optimistic entry so a failed post never lingers.
        if (currentReviewEntry(provider, target, key, e)) patchAuthoritative(key, {
          timeline: (entryFor(key).snap.timeline ?? []).filter(
            (t) => t.id !== optimistic.id,
          ),
        });
        throw err;
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- target is derived from key
    [provider, key, shownPr],
  );

  const merge = useCallback(
    async (method: ReviewMergeMethod) => {
      const entry = entryFor(key);
      if (!currentReviewEntry(provider, target, key, entry)) throw new Error("Your GitHub connection changed. Refresh before merging.");
      await provider.merge(shownTarget(target, shownPr), method);
      if (currentReviewEntry(provider, target, key, entry)) await refresh();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- target is derived from key
    [provider, key, refresh, shownPr],
  );

  const cancelAutoMerge = useCallback(async () => {
    const entry = entryFor(key);
    if (!provider.cancelAutoMerge || !shownPr?.autoMerge || shownPr.canDisableAutoMerge === false) return;
    if (!currentReviewEntry(provider, target, key, entry)) throw new Error("Your GitHub connection changed. Refresh before continuing.");
    try {
      await provider.cancelAutoMerge(shownTarget(target, shownPr));
    } catch (error) {
      // A push can invalidate the displayed revision. A retry must use the newly displayed head.
      if (currentReviewEntry(provider, target, key, entry)) await refresh();
      throw error;
    }
    if (!currentReviewEntry(provider, target, key, entry)) return;
    invalidateWorkspacePrRefs([target.workspaceId]);
    if (entry.snap.pr === shownPr) patchAuthoritative(key, { pr: { ...shownPr, autoMerge: null } });
    await refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- target is derived from key
  }, [provider, key, refresh, shownPr]);

  const approve = useCallback(
    async () => {
      const entry = entryFor(key);
      if (!provider.approve) return;
      if (!currentReviewEntry(provider, target, key, entry)) throw new Error("Your GitHub connection changed. Refresh before approving.");
      await provider.approve(shownTarget(target, shownPr));
      if (currentReviewEntry(provider, target, key, entry)) await refresh();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- target is derived from key
    [provider, key, refresh, shownPr],
  );

  const markReady = useCallback(
    async () => {
      const entry = entryFor(key);
      if (!currentReviewEntry(provider, target, key, entry)) throw new Error("Your GitHub connection changed. Refresh before continuing.");
      const pr = await provider.markReady(shownTarget(target, shownPr));
      if (!currentReviewEntry(provider, target, key, entry)) return;
      if (livePr(pr)) patchAuthoritative(key, {
        pr: preservePrMergeCapabilities(pr, entry.snap.pr),
      });
      void refresh();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- target is derived from key
    [provider, key, refresh, shownPr],
  );

  const writePr = useCallback(
    async (patch: { body: string } | { title: string }) => {
      const entry = entryFor(key);
      if (!currentReviewEntry(provider, target, key, entry)) throw new Error("Your GitHub connection changed. Refresh before continuing.");
      const shown = shownTarget(target, shownPr);
      const pr = "title" in patch ? await provider.updateTitle!(shown, patch.title) : await provider.updateBody!(shown, patch.body);
      if (!currentReviewEntry(provider, target, key, entry)) return;
      if (livePr(pr)) patchAuthoritative(key, { pr });
      void refresh();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- target is derived from key
    [provider, key, refresh, shownPr],
  );
  const writeBody = useCallback((body: string) => writePr({ body }), [writePr]);
  const writeTitle = useCallback((title: string) => writePr({ title }), [writePr]);

  const rerunFailed = useCallback(
    async () => {
      const entry = entryFor(key);
      if (!currentReviewEntry(provider, target, key, entry)) throw new Error("Your GitHub connection changed. Refresh before continuing.");
      // The head the reader saw: a push since then refuses rather than
      // restarting runs of commits the checks list no longer shows.
      const headSha = shownPr?.headSha;
      if (!headSha) throw new Error("Refresh the pull request before re-running its checks.");
      const { rerun } = await provider.rerunFailedChecks!(shownTarget(target, shownPr), headSha);
      if (currentReviewEntry(provider, target, key, entry)) {
        void refreshChecksOnly(provider, target, key);
        // GitHub queues the restarted runs a moment after it accepts them; a
        // second read finds them running, which arms the fast checks lane.
        setTimeout(() => {
          if (currentReviewEntry(provider, target, key, entry)) void refreshChecksOnly(provider, target, key);
        }, RERUN_REREAD_MS);
      }
      return rerun;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- target is derived from key
    [provider, key, shownPr],
  );

  return {
    snap,
    refresh,
    postComment,
    merge,
    cancelAutoMerge: provider.cancelAutoMerge ? cancelAutoMerge : null,
    markReady,
    updateBody: provider.updateBody ? writeBody : null,
    updateTitle: provider.updateTitle ? writeTitle : null,
    rerunFailedChecks: provider.rerunFailedChecks ? rerunFailed : null,
    approve: provider.approve ? approve : null,
  };
}
