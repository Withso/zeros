// Conductor's model for a cloud workspace's PR status: this Mac reads it from GitHub itself (Electron main, with the
// GitHub App credential this Mac holds for the person), so polling it costs the control plane nothing. The details
// and checks views asking for the same PR share one read (one GitHub query returns both) until it settles.
//
// The renderer only names the workspace, repository folder and PR. Main decides from its own evidence (the workspace
// document and the cloud connection status it reads from the control plane) which repository, branch and GitHub
// account the read may use, and checks GitHub's reply against them. Main answers MAC_READ_UNAVAILABLE for anything
// it cannot show exactly as the cloud connection would; `readCloudPr` then reads through the control plane.

import { isElectron, nativeInvoke } from "./runtime";
import { cloudGithubPrRoute, cloudPrChangeMarkers, cloudPrDisplayStamp } from "./cloud-github-pr";
import { cloudGithubPrPin } from "./cloud-github-pr-capability";
import { cloudWorkspaceKey } from "./bridge/cloud-workspace-key";
import { documentIsForeground } from "../shared/lib/element-activity";
import type { PR, PrChecksResult } from "./git";

type Direct = { pr: PR; checks: PrChecksResult };
type Part = "pr" | "checks";
type Waiter = { part: Part; resolve(value: unknown): void; reject(error: unknown): void };
type Batch = { waiters: Waiter[]; settled: boolean };

/** After main declines a PR, read it through the control plane for this long before asking main again. */
const DECLINED_MS = 60_000;
const batches = new Map<string, Batch>();
const declined = new Map<string, number>();
const changed = () => new Error("Your GitHub connection or workspace changed. Refresh before continuing.");
const declinedByMain = (error: unknown) => (error as { code?: unknown } | null)?.code === "MAC_READ_UNAVAILABLE";
/** Everything a reply, refusal or fallback is bound to: the stamp (account, connection scope, catalog pin) and main's
 * change markers (confirmed connection generation, checkout and ref lifetime). */
const lifetimeOf = (workspaceId: string, prNumber: number) => {
  const stamp = cloudPrDisplayStamp(workspaceId, prNumber), markers = stamp ? cloudPrChangeMarkers(workspaceId, prNumber) : null;
  return stamp && markers ? { markers, key: JSON.stringify([stamp, markers]) } : null;
};

/** Sign-out or account switch: forget what main declined and the reads in flight. */
export function resetCloudPrDirect(): void {
  declined.clear(); batches.clear();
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
  return !!lifetime && (declined.get(JSON.stringify([lifetime.key, workspaceId, body])) ?? 0) <= Date.now();
}

/** Conductor's PR status cadence for a PR this Mac reads itself: 5 s while the window is visible and focused, 1 s
 * while GitHub is still computing mergeability. Null otherwise: a PR read through the control plane keeps its own
 * slower lanes, and an unfocused or hidden window does not poll (PR surfaces refresh when it returns). */
export const CLOUD_PR_LIVE_MS = 5_000, CLOUD_PR_UNKNOWN_MS = 1_000;
export function cloudPrLiveCadenceMs(workspaceId: string, prNumber: number | null | undefined, mergeableState?: string | null): number | null {
  if (prNumber == null || !documentIsForeground() || !canReadCloudPrDirect(workspaceId, prNumber)) return null;
  return mergeableState === "unknown" ? CLOUD_PR_UNKNOWN_MS : CLOUD_PR_LIVE_MS;
}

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
  const invoke = { ...body, hint: lifetime.markers };
  const key = JSON.stringify([lifetime.key, workspaceId, body]);
  const current = () => lifetimeOf(workspaceId, prNumber)?.key === lifetime.key;
  if ((declined.get(key) ?? 0) > Date.now()) return null;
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
      for (const waiter of batch.waiters) waiter.resolve(waiter.part === "pr" ? result.pr : result.checks);
    }, error => {
      settle();
      // A refusal under an earlier account, connection generation or pin neither starts a control-plane read now nor
      // is remembered for the current lifetime.
      if (!current()) { for (const waiter of batch.waiters) waiter.reject(changed()); return; }
      if (declinedByMain(error)) {
        declined.set(key, Date.now() + DECLINED_MS);
        while (declined.size > 256) declined.delete(declined.keys().next().value!);
      }
      for (const waiter of batch.waiters) waiter.reject(error);
    });
  });
}

/** Read on this Mac when it can; otherwise, or when main declines, through `server`. A declined read falls back only
 * under the account, connection generation and catalog pin lifetime it started in, checked as the fallback starts. */
export function readCloudPr<T>(workspaceId: string, part: "pr" | "checks", prNumber: number,
  server: () => Promise<T> | null): Promise<T> | null {
  const lifetime = lifetimeOf(workspaceId, prNumber)?.key ?? null;
  const direct = (part === "pr" ? readCloudPrDirect(workspaceId, "pr", prNumber)
    : readCloudPrDirect(workspaceId, "checks", prNumber)) as Promise<T> | null;
  if (!direct) return server();
  return direct.catch(error => {
    if (!declinedByMain(error)) throw error;
    if ((lifetimeOf(workspaceId, prNumber)?.key ?? null) !== lifetime) throw changed();
    return server() ?? Promise.reject(error);
  });
}
