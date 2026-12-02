// Conductor's model for a cloud workspace's PR status: this Mac reads it from GitHub itself (Electron main, with the
// person's own GitHub App token), so polling it costs the control plane nothing. The details and checks a view asks
// for in the same moment share one read (one GitHub query returns both); nothing is kept after a read settles.
// A connection the Mac cannot read with (a personal access token, a Dev fixture) or a build without the command
// answers null, and the caller uses the control-plane path as before.

import { isElectron, nativeInvoke } from "./runtime";
import { cloudGithubPrRoute, noteCloudPrDisplayed } from "./cloud-github-pr";
import type { PR, PrChecksResult } from "./git";

type Direct = { pr: PR; checks: PrChecksResult };
type Part = "pr" | "checks";
type Waiter = { part: Part; resolve(value: unknown): void; reject(error: unknown): void };

/** Organizations whose connection reads through Zeros (a PAT or Dev fixture), for this session. */
const unsupported = new Set<string>();
const batches = new Map<string, Waiter[]>();
let documentRepository: ((target: { organizationId: string; workspaceId: string }) => string | null) | undefined;

/** The catalog supplies a workspace's own repository (`owner/name`); registered to avoid an import cycle. */
export function setCloudPrDirectRepository(read: typeof documentRepository): void { documentRepository = read; }

/** Sign-out or account change: try the Mac path again for every organization. */
export function resetCloudPrDirect(): void { unsupported.clear(); }

function route(workspaceId: string, prNumber: number) {
  const scope = cloudGithubPrRoute(workspaceId, "gh.prGet", { prNumber });
  if (!scope || unsupported.has(scope.target.organizationId)) return null;
  const repository = scope.repository?.repository ?? documentRepository?.(scope.target) ?? null;
  return repository ? { organizationId: scope.target.organizationId, repository } : null;
}

/** A cloud workspace's PR details or checks read on this Mac, or null to use the control-plane path. */
export function readCloudPrDirect(workspaceId: string, part: "pr", prNumber: number): Promise<PR> | null;
export function readCloudPrDirect(workspaceId: string, part: "checks", prNumber: number): Promise<PrChecksResult> | null;
export function readCloudPrDirect(workspaceId: string, part: Part, prNumber: number): Promise<unknown> | null {
  // Only the Mac app's main process holds the token; anywhere else the control-plane path applies.
  if (!isElectron()) return null;
  let target: ReturnType<typeof route>;
  try { target = route(workspaceId, prNumber); } catch { return null; }
  if (!target) return null;
  const request = { ...target, prNumber }, key = JSON.stringify(request);
  return new Promise((resolve, reject) => {
    const waiting = batches.get(key);
    if (waiting) { waiting.push({ part, resolve, reject }); return; }
    const batch: Waiter[] = [{ part, resolve, reject }];
    batches.set(key, batch);
    queueMicrotask(() => {
      if (batches.get(key) === batch) batches.delete(key);
      nativeInvoke<Direct>("cloud_pr_status", request).then(result => {
        // A write is applied only against a server read that matches the revision shown here.
        noteCloudPrDisplayed(workspaceId, prNumber, result.pr.headSha, result.pr.baseSha);
        for (const waiter of batch) waiter.resolve(waiter.part === "pr" ? result.pr : result.checks);
      }, error => {
        if ((error as { code?: unknown } | null)?.code === "GITHUB_UNSUPPORTED") unsupported.add(target.organizationId);
        for (const waiter of batch) waiter.reject(error);
      });
    });
  });
}
