import { useEffect, useState } from "react";
import { getActiveBridge } from "../platform/bridge/active-bridge";
import type { CloudWorkspaceTarget } from "../platform/bridge/cloud-workspace-key";
import { WorkspaceRuntimeClient } from "../platform/bridge/workspace-runtime-client";
import { watchCloudWorkspaceEvents, type CloudWorkspaceChangePart } from "../platform/cloud-workspace-events";
import { cloudWorkspaceDocument, refreshCloudWorkspace, subscribeCloudWorkspaces } from "./cloud-workspace-catalog";
import { reportIfCloudWorkspaceAccessEnded } from "../platform/cloud-access-confirm";

export interface CloudWorkspacePresence { userIds: readonly string[]; total: number }
const COALESCE_MS = 300;

/** The reads a workspace's events stream asks for. Without parts (ready, or an older server's changed), one read of
 * both per burst. With parts (CLOUD_V2_TEAM_CHANGE_PARTS), only the named reads: history still once per burst, since
 * its keyed cache would otherwise reread back to back while an agent writes, and detail at once, single-flight with one
 * trailing read. */
export function cloudWorkspaceEventReads(scope: CloudWorkspaceTarget, read: { detail(scope: CloudWorkspaceTarget): Promise<unknown>; history(scope: CloudWorkspaceTarget): void }) {
  let timer: ReturnType<typeof setTimeout> | undefined, burst = { detail: false, history: false };
  let stopped = false, reading = false, again = false;
  const detail = () => {
    if (stopped) return;
    if (reading) { again = true; return; }
    reading = true;
    void read.detail(scope).catch(() => {}).finally(() => {
      reading = false;
      if (again) { again = false; detail(); }
    });
  };
  return {
    invalidate(parts?: readonly CloudWorkspaceChangePart[]) {
      if (stopped) return;
      if (parts?.includes("detail")) detail();
      if (parts && !parts.includes("history")) return;
      burst = { detail: burst.detail || !parts, history: true };
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        const due = burst; burst = { detail: false, history: false };
        if (due.detail) void read.detail(scope).catch(() => {});
        read.history(scope);
      }, COALESCE_MS);
    },
    stop() { stopped = true; clearTimeout(timer); timer = undefined; },
  };
}
const liveReads = {
  detail: (scope: CloudWorkspaceTarget) => refreshCloudWorkspace(scope, "events"),
  history: (scope: CloudWorkspaceTarget) => {
    const bridge = getActiveBridge();
    if (bridge instanceof WorkspaceRuntimeClient) bridge.refreshHistoryWorkspace(scope);
  },
};

/** Team sharing: while a shared workspace is the active, visible surface, hold
 * its events stream. ready/changed re-read the document and history (one read
 * per burst); presence feeds the header's avatars. Closed when inactive. */
export function useCloudWorkspaceEvents(target: CloudWorkspaceTarget | null, enabled: boolean, reads = true): CloudWorkspacePresence | null {
  const [presence, setPresence] = useState<{ key: string; value: CloudWorkspacePresence } | null>(null);
  const organizationId = target?.organizationId, workspaceId = target?.workspaceId;
  const key = organizationId && workspaceId ? `${organizationId}/${workspaceId}` : null;
  useEffect(() => {
    if (!enabled || !organizationId || !workspaceId || !key) return;
    const scope = { organizationId, workspaceId };
    const eventReads = cloudWorkspaceEventReads(scope, liveReads);
    const invalidate = (parts?: readonly CloudWorkspaceChangePart[]) => { if (reads) eventReads.invalidate(parts); };
    const ready = () => { const doc = cloudWorkspaceDocument(scope); return !doc || ["ready", "busy"].includes(doc.status); };
    const stop = watchCloudWorkspaceEvents(scope, {
      invalidate,
      presence: (userIds, total) => setPresence({ key, value: { userIds, total } }),
      // Access changed: read the document once; the catalog drops or downgrades it. Dropped: this person lost access.
      ended: () => {
        setPresence(null);
        // D2: only a confirmed 404 / 403 member_access_revoked ends access; a failed or unavailable read reports nothing.
        void refreshCloudWorkspace(scope, "access_ended").catch(() => {});
        void reportIfCloudWorkspaceAccessEnded(scope);
      },
    }, { ready, onReadiness: subscribeCloudWorkspaces });
    return () => { stop(); eventReads.stop(); };
  }, [enabled, key, organizationId, reads, workspaceId]);
  return presence && presence.key === key ? presence.value : null;
}
