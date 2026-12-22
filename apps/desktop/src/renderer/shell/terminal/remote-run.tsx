import { useEffect, useState, useSyncExternalStore } from "react";
import { toast } from "../../shared/ui/primitives/elements";
import type { RemoteRuns } from "../../platform/bridge/remote-panel-scripts";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { onRemoteRouterChange } from "../../platform/bridge/remote-router";
import { workspaceRunInfo, workspaceRunLog } from "../../platform/git";
import { runSessionId } from "../../platform/workspace-run-identity";
import { useGitRefreshKey } from "../use-git-refresh-key";
import { useInternalFeatureActive } from "../../features/settings/internal-features";

export function useRemoteRuns(key: string | null, selected?: string) {
  const enabled = useInternalFeatureActive("remoteWorkspaces");
  const bridge = useSyncExternalStore(onRemoteRouterChange, activeRemoteHostBridge, () => null);
  const connection = useSyncExternalStore(onRemoteRouterChange, () => key && bridge?.accessKey(key), () => undefined);
  const refresh = useGitRefreshKey(key ?? undefined, key ?? undefined, !!key && enabled);
  const [snapshot, set] = useState<{ key: string; connection: typeof connection; value?: RemoteRuns; error?: string }>();
  useEffect(() => {
    if (!enabled || !key || !bridge?.connected(key)) return;
    let cancelled = false, timer: ReturnType<typeof setTimeout>;
    async function read(workspaceId: string) {
      try {
        const result = await workspaceRunInfo({ workspaceId, sessionIds: [] });
        if (cancelled || !result.available) return;
        set({ key: workspaceId, connection, value: { available: result.available, blocked: result.blocked } });
        if (result.available.some(a => a.latest?.state === "running"))
          timer = setTimeout(() => void read(workspaceId), 1500);
      } catch (error) {
        if (!cancelled) set({ key: workspaceId, connection, error: String(error) });
      }
    }
    void read(key);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [key, enabled, connection, bridge, refresh, selected]);
  return enabled && key && snapshot?.key === key && connection === snapshot.connection ? snapshot : undefined;
}

export function RemoteRunLog({ workspaceId, actionId, operationId, running }: {
  workspaceId: string; actionId: string; operationId: string; running: boolean;
}) {
  const [text, set] = useState("");
  useEffect(() => {
    let cancelled = false, timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const reply = await workspaceRunLog({ workspaceId, sessionId: runSessionId(workspaceId, actionId), actionId, operationId });
        if (cancelled) return;
        set((reply.truncated ? "…\n" : "") + reply.log);
        if (running) timer = setTimeout(read, 1500);
      } catch (error) {
        if (cancelled) return;
        set("");
        toast.error(error instanceof Error ? error.message : String(error));
      }
    }
    void read();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [workspaceId, actionId, operationId, running]);
  return <pre className="pointer-events-auto absolute inset-0 overflow-auto p-3 font-mono text-xs whitespace-pre-wrap">{text}</pre>;
}
