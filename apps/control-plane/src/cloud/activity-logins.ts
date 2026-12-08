import type { CloudExecutionLogins } from "./execution/logins.js";
import type { CloudV2WorkerSession } from "./store.js";
import { cachedWorkerSession, type WorkerSessionCache } from "./worker-session-cache.js";

/**
 * worker.activity's availability refresh for an active workspace. Without the worker session cache, or with it
 * bypassed, every report runs the serializable refresh as before.
 *
 * With the cache `on`, a refresh that confirmed the map (wrote or not) is remembered for the workspace, and a later
 * report skips the refresh while all of these hold:
 * - the activity transaction, which committed before this check, read the same `login_revision`. Every input of the
 *   map's rows bumps it in the changing transaction: connections and credentials (0187), Creator changes (0246),
 *   and the refresh's own write;
 * - no `w:`, `o:` or `u:` notice for the workspace, its organization or its creator arrived since the refresh began
 *   (0300: membership, Hold periods, the creator's account, entitlements and Pro benefit);
 * - the creator's next Hold or entitlement boundary, read in the refresh, has not passed;
 * - this process still has LISTEN delivery proof: losing it flushes and bypasses, as for session verdicts.
 * A change committed after the activity read, whose notice is still in flight, is seen by the next report.
 * `shadow` always refreshes and counts a remembered value the refresh contradicts.
 */
export function activityLoginRefresh(logins: Pick<CloudExecutionLogins, "refreshAvailability" | "confirmAvailability">, cache?: WorkerSessionCache) {
  return async (workspace: CloudV2WorkerSession): Promise<string | null> => {
    if (!cache) return logins.refreshAvailability(workspace.id);
    const key = `availability:${workspace.id}`;
    const entry = cache.peek(key, "*");
    const remembered = entry?.session.loginRevision === workspace.loginRevision ? entry : undefined;
    if (remembered && cache.mode === "on") return remembered.session.loginRevision;
    const started = cache.begin();
    const confirmed = await logins.confirmAvailability(workspace.id);
    if (remembered && (!confirmed || confirmed.changed || confirmed.loginRevision !== remembered.session.loginRevision))
      cache.mismatch(workspace.id, confirmed ? "availability" : "refused");
    if (!confirmed) return null;
    cache.store(key, started, {
      session: { ...cachedWorkerSession(workspace), loginRevision: confirmed.loginRevision }, known: "*",
      scopes: { workspaceId: workspace.id, organizationId: confirmed.organizationId, userIds: confirmed.creatorUserId ? [confirmed.creatorUserId] : [] },
      remainingMs: confirmed.remainingMs,
    });
    return confirmed.loginRevision;
  };
}
