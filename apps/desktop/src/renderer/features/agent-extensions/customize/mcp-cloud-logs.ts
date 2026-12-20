// U11: a Myself or organization server's output in cloud workspaces (Cust-MCP-Accounts #3 "Open logs").
// Each cloud worker keeps the output of the servers it runs, per person; the drawer reads it from a cloud
// workspace of the organization that is connected now, so reading logs never wakes a machine.

import { useCallback, useMemo, useSyncExternalStore } from "react";
import { MCP_SERVER_OUTPUT_CAPABILITY, type McpServerOutput } from "@zeros/protocol/agent-extensions";

import { bridgeMcpServerOutput } from "../../../platform/bridge/workspace-bridge";
import { useBridge } from "../../../platform/bridge/use-bridge";
import { WorkspaceRuntimeClient } from "../../../platform/bridge/workspace-runtime-client";
import type { Workspace } from "../../../platform/git";
import { getCloudWorkspaceRows, subscribeCloudWorkspaces } from "../../../state/cloud-workspace-catalog";

/** A cloud workspace a server's output can be read from: its key and its name. */
export interface McpLogPlace { key: string; label: string }

/** What the drawer's log view needs for one server. */
export interface McpCloudLogs {
  places: readonly McpLogPlace[];
  read: (workspaceKey: string) => Promise<McpServerOutput>;
}

type CatalogRow = Pick<Workspace, "path" | "placement" | "organizationId" | "archivedAt" | "title" | "branch">;
const organizationCloudRows = (rows: readonly CatalogRow[], organizationId: string) =>
  rows.filter((row) => row.placement === "cloud" && row.organizationId === organizationId && !row.archivedAt);

/** The organization's cloud workspaces whose worker keeps server output and is connected now. */
export function cloudLogPlaces(rows: readonly CatalogRow[], organizationId: string | null, readable: (key: string) => boolean): McpLogPlace[] {
  if (!organizationId) return [];
  return organizationCloudRows(rows, organizationId).filter((row) => readable(row.path))
    .map((row) => ({ key: row.path, label: row.title?.trim() || row.branch }));
}

/** Follows the catalog and each of the organization's cloud connections while `active`. */
export function useCloudMcpLogPlaces(organizationId: string | null, active: boolean): readonly McpLogPlace[] {
  const bridge = useBridge();
  const runtime = active && organizationId && bridge instanceof WorkspaceRuntimeClient ? bridge : null;
  const subscribe = useCallback((changed: () => void) => {
    if (!runtime || !organizationId) return () => {};
    let connections: Array<() => void> = [];
    const follow = () => {
      for (const stop of connections) stop();
      connections = organizationCloudRows(getCloudWorkspaceRows(), organizationId).map((row) => runtime.onWorkspaceStatusChange(row.path, changed));
    };
    follow();
    const stopCatalog = subscribeCloudWorkspaces(() => { follow(); changed(); });
    return () => { stopCatalog(); for (const stop of connections) stop(); };
  }, [runtime, organizationId]);
  const snapshot = useCallback(() => runtime
    ? JSON.stringify(cloudLogPlaces(getCloudWorkspaceRows(), organizationId, (key) => runtime.supportsEngineCapability(MCP_SERVER_OUTPUT_CAPABILITY, key)))
    : "[]", [runtime, organizationId]);
  const text = useSyncExternalStore(subscribe, snapshot, snapshot);
  return useMemo(() => JSON.parse(text) as McpLogPlace[], [text]);
}

/** The drawer's log reader for one server, or null where none can be read. */
export function useCloudMcpLogs(serverId: string | null, places: readonly McpLogPlace[]): McpCloudLogs | null {
  const bridge = useBridge();
  return useMemo(() => bridge && serverId
    ? { places, read: (workspaceKey: string) => bridgeMcpServerOutput(bridge, { workspaceId: workspaceKey, serverId }) }
    : null, [bridge, serverId, places]);
}
