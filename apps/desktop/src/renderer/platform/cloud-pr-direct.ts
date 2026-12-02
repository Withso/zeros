// Conductor's model for a cloud workspace's PR status: this Mac reads it from GitHub itself (Electron main, with the
// GitHub App credential this Mac holds for the person), so polling it costs the control plane nothing. The details
// and checks views asking for the same PR share one read (one GitHub query returns both) until it settles.
//
// Main is asked only for a PR the admitted catalog pins (repository ID and branch) while the cloud connection's
// confirmed status selects a connected GitHub App, and checks GitHub's reply against that pin and the connection's
// GitHub account ID. Anything else answers null or MAC_READ_UNAVAILABLE, and the caller reads through the control
// plane as before.

import { isElectron, nativeInvoke } from "./runtime";
import { cloudGithubPrRoute, cloudPrDisplayStamp, noteCloudPrDisplayed } from "./cloud-github-pr";
import { cloudGithubPrPin } from "./cloud-github-pr-capability";
import { cloudWorkspaceKey } from "./bridge/cloud-workspace-key";
import { getTeamStoreState } from "../features/team/team-store";
import type { PR, PrChecksResult } from "./git";

type Direct = { pr: PR; checks: PrChecksResult };
type Part = "pr" | "checks";
type Waiter = { part: Part; resolve(value: unknown): void; reject(error: unknown): void };
type Batch = { waiters: Waiter[]; settled: boolean };

/** After main declines a PR, read it through the control plane for this long before asking main again. */
const DECLINED_MS = 5 * 60_000;
/** Revalidate the connection status this often while PRs are read on this Mac (another Mac may change it). */
const CONNECTION_MAX_AGE_MS = 5 * 60_000;
/** Retry a failed connection status read no sooner than this. */
const CONNECTION_RETRY_MS = 30_000;
const batches = new Map<string, Batch>();
const declined = new Map<string, number>();
/** Per connection key: the cache invalidation version this module last saw confirmed, and when it last asked. */
const confirmed = new Map<string, number>();
const asked = new Map<string, number>();
// Loaded lazily to avoid an import cycle through the cloud transport.
let connections: typeof import("./cloud-github-connection") | undefined;
let loadingConnections: Promise<unknown> | undefined;
const changed = () => new Error("Your GitHub connection or workspace changed. Refresh before continuing.");

/** Sign-out or account switch: forget what this module confirmed, declined or is reading. */
export function resetCloudPrDirect(): void {
  confirmed.clear(); asked.clear(); declined.clear(); batches.clear();
}

/** The cloud connection's GitHub App account ID from a confirmed status, or null. Starts one shared status read when
 * none is confirmed (a cold Mac, or after the connection changed here) and revalidates a confirmed one periodically. */
function appAccount(organizationId: string): string | null {
  const userId = getTeamStoreState().me?.user.id;
  if (!userId) return null;
  if (!connections) {
    loadingConnections ??= import("./cloud-github-connection").then(module => { connections = module; }, () => { loadingConnections = undefined; });
    return null;
  }
  const { cloudGithubConnectionCache: cache, cloudGithubConnectionKey, readCloudGithubConnection } = connections;
  const key = cloudGithubConnectionKey(userId, organizationId);
  const snapshot = cache.peekSnapshot(key);
  // An invalidation (a change made here) retires the last status until a replacement is confirmed.
  const current = snapshot.data !== undefined && confirmed.get(key) === snapshot.invalidationVersion;
  const now = Date.now();
  if ((!current || now - snapshot.updatedAt > CONNECTION_MAX_AGE_MS) && now - (asked.get(key) ?? 0) >= CONNECTION_RETRY_MS) {
    asked.set(key, now);
    while (asked.size > 64) asked.delete(asked.keys().next().value!);
    void cache.load(key, () => readCloudGithubConnection(userId, organizationId)).then(() => {
      const settled = cache.peekSnapshot(key);
      if (settled.data !== undefined) confirmed.set(key, settled.invalidationVersion);
      while (confirmed.size > 64) confirmed.delete(confirmed.keys().next().value!);
    }, () => {});
  }
  if (!current) return null;
  const status = snapshot.data!, app = status.methods["github-app"];
  return status.selectedMethod === "github-app" && app.health === "connected" && app.githubUserId ? app.githubUserId : null;
}

function request(workspaceId: string, prNumber: number) {
  const scope = cloudGithubPrRoute(workspaceId, "gh.prGet", { prNumber });
  if (!scope) return null;
  const pin = cloudGithubPrPin(scope.repository?.key ?? cloudWorkspaceKey(scope.target));
  const githubUserId = pin && appAccount(scope.target.organizationId);
  return pin && githubUserId ? { organizationId: scope.target.organizationId,
    body: { repository: pin.repository, repositoryId: pin.repositoryId, branch: pin.branch, prNumber, githubUserId } } : null;
}

/** A cloud workspace's PR details or checks read on this Mac, or null to use the control-plane path. */
export function readCloudPrDirect(workspaceId: string, part: "pr", prNumber: number): Promise<PR> | null;
export function readCloudPrDirect(workspaceId: string, part: "checks", prNumber: number): Promise<PrChecksResult> | null;
export function readCloudPrDirect(workspaceId: string, part: Part, prNumber: number): Promise<unknown> | null {
  // Only the Mac app's main process holds the credential; anywhere else the control-plane path applies.
  if (!isElectron()) return null;
  let target: ReturnType<typeof request>;
  try { target = request(workspaceId, prNumber); } catch { return null; }
  if (!target) return null;
  // The account, connection generation and catalog pin lifetime this read starts in; its reply or refusal is used
  // only under the same one.
  const stamp = cloudPrDisplayStamp(workspaceId, prNumber);
  if (stamp === null) return null;
  const key = JSON.stringify([stamp, workspaceId, target.body]);
  if ((declined.get(key) ?? 0) > Date.now()) return null;
  return new Promise((resolve, reject) => {
    const joined = batches.get(key);
    if (joined && !joined.settled) { joined.waiters.push({ part, resolve, reject }); return; }
    const batch: Batch = { waiters: [{ part, resolve, reject }], settled: false };
    batches.set(key, batch);
    const settle = () => { batch.settled = true; if (batches.get(key) === batch) batches.delete(key); };
    nativeInvoke<Direct>("cloud_pr_status", target.body).then(result => {
      settle();
      if (cloudPrDisplayStamp(workspaceId, prNumber) !== stamp) { for (const waiter of batch.waiters) waiter.reject(changed()); return; }
      // A write to this PR is checked against the revision its details view shows; a checks-only read shows none.
      if (batch.waiters.some(waiter => waiter.part === "pr"))
        noteCloudPrDisplayed(workspaceId, prNumber, result.pr.headSha, result.pr.baseSha, stamp);
      for (const waiter of batch.waiters) waiter.resolve(waiter.part === "pr" ? result.pr : result.checks);
    }, error => {
      settle();
      // A refusal under an earlier account or pin must not start a control-plane read for it now.
      if (cloudPrDisplayStamp(workspaceId, prNumber) !== stamp) { for (const waiter of batch.waiters) waiter.reject(changed()); return; }
      if ((error as { code?: unknown } | null)?.code === "MAC_READ_UNAVAILABLE") {
        declined.set(key, Date.now() + DECLINED_MS);
        while (declined.size > 256) declined.delete(declined.keys().next().value!);
      }
      for (const waiter of batch.waiters) waiter.reject(error);
    });
  });
}
