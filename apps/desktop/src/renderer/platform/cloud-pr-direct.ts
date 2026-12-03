// Conductor's model for a cloud workspace's PR status: this Mac reads it from GitHub itself (Electron main, with the
// GitHub App credential this Mac holds for the person), so polling it costs the control plane nothing. The details
// and checks views asking for the same PR share one read (one GitHub query returns both) until it settles.
//
// The renderer only names the workspace, repository folder and PR. Main decides from its own evidence (the workspace
// document and the cloud connection status it reads from the control plane) which repository, branch and GitHub
// account the read may use, and checks GitHub's reply against them. Main answers MAC_READ_UNAVAILABLE for anything
// it cannot show exactly as the cloud connection would; `readCloudPr` then reads through the control plane.

import { isElectron, nativeInvoke } from "./runtime";
import { cloudGithubPrRoute, cloudPrBaseStamp, cloudPrChangeMarkers, cloudPrDisplayStamp, onCloudGithubPrWrite } from "./cloud-github-pr";
import { cloudGithubPrPin } from "./cloud-github-pr-capability";
import { cloudWorkspaceKey } from "./bridge/cloud-workspace-key";
import { documentIsForeground } from "../shared/lib/element-activity";
import type { PR, PrChecksResult } from "./git";

type Direct = { pr: PR; checks: PrChecksResult; rateLimit?: { remaining?: number | null; resetAt?: number | null } };
type Part = "pr" | "checks";
type Waiter = { part: Part; resolve(value: unknown): void; reject(error: unknown): void };
type Batch = { waiters: Waiter[]; settled: boolean };

/** After main declines a PR, read it through the control plane for this long before asking main again. */
const DECLINED_MS = 60_000;
const batches = new Map<string, Batch>();
/** The last state and mergeability a Mac read observed per PR, for its cadence. */
const shapes = new Map<string, { state?: string | null; mergeableState?: string | null }>();
const declined = new Map<string, number>();
/** A reply or refusal from before a change (account, connection, pin, refusal, write) is not used. */
const changed = () => Object.assign(new Error("Your GitHub connection or workspace changed. Refresh before continuing."),
  { code: "PR_READ_SUPERSEDED" });
const superseded = (error: unknown) => (error as { code?: unknown } | null)?.code === "PR_READ_SUPERSEDED";
const declinedByMain = (error: unknown) => (error as { code?: unknown } | null)?.code === "MAC_READ_UNAVAILABLE";
/** Everything a reply, refusal or fallback is bound to: the stamp (account, connection scope, catalog pin) and main's
 * change markers (confirmed connection generation, checkout and ref lifetime). */
const lifetimeOf = (workspaceId: string, prNumber: number) => {
  const stamp = cloudPrDisplayStamp(workspaceId, prNumber), markers = stamp ? cloudPrChangeMarkers(workspaceId, prNumber) : null;
  if (!stamp || !markers) return null;
  // `base`: the same without the refusal/write generation. A declined PR stays declined across refusals (so a
  // persistent denial does not re-ask main on every server refusal), and an automatic retry stays within it.
  const { presentation: _presentation, ...markersWithoutPresentation } = markers;
  return { markers, key: JSON.stringify([stamp, markers]),
    base: JSON.stringify([cloudPrBaseStamp(workspaceId, prNumber), markersWithoutPresentation]) };
};

/** Sign-out or account switch: forget what main declined and the reads in flight. */
export function resetCloudPrDirect(): void {
  declined.clear(); batches.clear(); shapes.clear(); quota = null;
}

function request(workspaceId: string, prNumber: number) {
  const scope = cloudGithubPrRoute(workspaceId, "gh.prGet", { prNumber });
  if (!scope) return null;
  const root = cloudWorkspaceKey(scope.target), key = scope.repository?.key ?? root;
  // Asked only where the admitted catalog pins the repository and branch; main checks against its own copy.
  const pin = cloudGithubPrPin(key);
  if (!pin) return null;
  const folder = scope.repository ? key.slice(root.length + 1) : undefined;
  // Exactly the declared fields: a parsed target can carry more (a relative path, an engine id).
  return { organizationId: scope.target.organizationId, workspaceId: scope.target.workspaceId, ...(folder ? { folder } : {}), prNumber,
    expected: { repositoryId: pin.repositoryId, branch: pin.branch } };
}

/** Whether a read of this PR would be asked of this Mac now (rather than the control plane). */
export function canReadCloudPrDirect(workspaceId: string, prNumber: number): boolean {
  if (!isElectron()) return false;
  let body: ReturnType<typeof request>;
  try { body = request(workspaceId, prNumber); } catch { return false; }
  const lifetime = body && lifetimeOf(workspaceId, prNumber);
  return !!lifetime && (declined.get(JSON.stringify([lifetime.base, workspaceId, body])) ?? 0) <= Date.now();
}

/** Conductor's PR status cadence for a PR this Mac reads itself (Conductor 0.102.2's scheduler and quota gate):
 * - 5 s while the window is visible and focused;
 * - 1 s while GitHub is still computing mergeability, for an open PR only;
 * - once a minute while GitHub reports fewer than 1,000 points left (main stops reads below 500);
 * - none for a merged or closed PR (its surfaces refresh on activation and return), or while unfocused or hidden.
 * Null also for a PR read through the control plane, which keeps its own slower lanes. */
export const CLOUD_PR_LIVE_MS = 5_000, CLOUD_PR_UNKNOWN_MS = 1_000, CLOUD_PR_LOW_QUOTA_MS = 60_000;
const LOW_QUOTA_POINTS = 1_000;
/** GitHub's last reported GraphQL budget for this Mac's reads, and its reset time. */
let quota: { remaining: number; resetAt: number | null } | null = null;
export function cloudPrLiveCadenceMs(workspaceId: string, prNumber: number | null | undefined,
  pr?: { state?: string | null; mergeableState?: string | null } | null): number | null {
  if (prNumber == null || !documentIsForeground() || !canReadCloudPrDirect(workspaceId, prNumber)) return null;
  if (pr?.state === "merged" || pr?.state === "closed") return null;
  if (quota && quota.remaining < LOW_QUOTA_POINTS && (quota.resetAt === null || quota.resetAt > Date.now())) return CLOUD_PR_LOW_QUOTA_MS;
  return pr?.mergeableState === "unknown" ? CLOUD_PR_UNKNOWN_MS : CLOUD_PR_LIVE_MS;
}

/** How long a settled Mac read answers the island's later reads: until just before the next cadence boundary, so
 * ordinary file changes never add GitHub queries between the scheduler's ticks. */
export function cloudPrReadWindowMs(cadenceMs: number, at = Date.now()): number {
  const next = Math.ceil((at + 1) / cadenceMs) * cadenceMs;
  // A read settling just before a tick (within a second, or half the cadence) also answers that tick.
  return next - at < Math.min(1_000, cadenceMs / 2) ? next + cadenceMs - at - 100 : next - at - 100;
}

// No settled answer is reused: like Conductor's fresh command per poll, every read reaches main, which applies the
// current credential and access. Surfaces share only reads still in flight; a write starts new ones.
let writesWatched = false;
const watchWrites = () => { if (!writesWatched) { writesWatched = true; onCloudGithubPrWrite(() => batches.clear()); } };

/** A cloud workspace's PR details or checks read on this Mac, or null to use the control-plane path. */
export function readCloudPrDirect(workspaceId: string, part: "pr", prNumber: number): Promise<PR> | null;
export function readCloudPrDirect(workspaceId: string, part: "checks", prNumber: number): Promise<PrChecksResult> | null;
export function readCloudPrDirect(workspaceId: string, part: Part, prNumber: number): Promise<unknown> | null {
  // Only the Mac app's main process holds the credential; anywhere else the control-plane path applies.
  if (!isElectron()) return null;
  let body: ReturnType<typeof request>;
  try { body = request(workspaceId, prNumber); } catch { return null; }
  // The account, connection generation and catalog pin lifetime this read starts in; its reply or refusal is used
  // only under the same one.
  const stamp = body && cloudPrDisplayStamp(workspaceId, prNumber);
  if (!body || !stamp) return null;
  // Main's change markers, as Conductor's result handler checks the workspace's current branch and PR: a new
  // account or connection generation re-reads the organization's connection, a new checkout lifetime (branch, head
  // or acknowledged ref) re-reads that workspace and never joins a read from before it.
  const lifetime = lifetimeOf(workspaceId, prNumber);
  if (!lifetime) return null;
  // The cadence this PR's surfaces read at: main answers reads within it from the query it last completed.
  const pace = cloudPrLiveCadenceMs(workspaceId, prNumber, shapes.get(`${workspaceId}#${prNumber}`));
  const invoke = { ...body, hint: lifetime.markers, ...(pace !== null ? { pace } : {}) };
  const key = JSON.stringify([lifetime.key, workspaceId, body]), declineKey = JSON.stringify([lifetime.base, workspaceId, body]);
  const current = () => lifetimeOf(workspaceId, prNumber)?.key === lifetime.key;
  if ((declined.get(declineKey) ?? 0) > Date.now()) return null;
  watchWrites();
  return new Promise((resolve, reject) => {
    const joined = batches.get(key);
    if (joined && !joined.settled) { joined.waiters.push({ part, resolve, reject }); return; }
    const batch: Batch = { waiters: [{ part, resolve, reject }], settled: false };
    batches.set(key, batch);
    const settle = () => { batch.settled = true; if (batches.get(key) === batch) batches.delete(key); };
    nativeInvoke<Direct>("cloud_pr_status", invoke).then(result => {
      settle();
      if (!current()) { for (const waiter of batch.waiters) waiter.reject(changed()); return; }
      // A reply without both parts (an older or test bridge) is main declining: the control plane reads it.
      if (!result || typeof result !== "object" || !result.pr || !result.checks) {
        const declinedReply = Object.assign(new Error("This pull request is read through Zeros."), { code: "MAC_READ_UNAVAILABLE" });
        for (const waiter of batch.waiters) waiter.reject(declinedReply);
        return;
      }
      const remaining = result.rateLimit?.remaining;
      if (typeof remaining === "number") quota = { remaining, resetAt: typeof result.rateLimit?.resetAt === "number" ? result.rateLimit.resetAt : null };
      shapes.delete(`${workspaceId}#${prNumber}`);
      shapes.set(`${workspaceId}#${prNumber}`, { state: result.pr.state, mergeableState: result.pr.mergeableState });
      while (shapes.size > 64) shapes.delete(shapes.keys().next().value!);
      for (const waiter of batch.waiters) waiter.resolve(waiter.part === "pr" ? result.pr : result.checks);
    }, error => {
      settle();
      // A refusal under an earlier account, connection generation or pin neither starts a control-plane read now nor
      // is remembered for the current lifetime.
      if (!current()) { for (const waiter of batch.waiters) waiter.reject(changed()); return; }
      if (declinedByMain(error)) {
        declined.set(declineKey, Date.now() + DECLINED_MS);
        while (declined.size > 256) declined.delete(declined.keys().next().value!);
      }
      for (const waiter of batch.waiters) waiter.reject(error);
    });
  });
}

/** Read on this Mac when it can; otherwise, or when main declines, through `server`. A declined read falls back only
 * under the account, connection generation and catalog pin lifetime it started in, checked as the fallback starts. */
export function readCloudPr<T>(workspaceId: string, part: "pr" | "checks", prNumber: number,
  server: () => Promise<T> | null, retried = false): Promise<T> | null {
  const started = lifetimeOf(workspaceId, prNumber), lifetime = started?.key ?? null;
  const direct = (part === "pr" ? readCloudPrDirect(workspaceId, "pr", prNumber)
    : readCloudPrDirect(workspaceId, "checks", prNumber)) as Promise<T> | null;
  if (!direct) return server();
  return direct.catch(error => {
    // Superseded by a change made while it was in flight: read once more under the new lifetime.
    // Only a refusal or write within the same account, connection and checkout: anything else is the caller's change.
    if (superseded(error) && !retried && started && lifetimeOf(workspaceId, prNumber)?.base === started.base)
      return readCloudPr(workspaceId, part, prNumber, server, true) ?? Promise.reject(error);
    if (!declinedByMain(error)) throw error;
    if ((lifetimeOf(workspaceId, prNumber)?.key ?? null) !== lifetime) throw changed();
    return server() ?? Promise.reject(error);
  });
}
