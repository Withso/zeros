import { useEffect, useSyncExternalStore } from "react";
import { parseRemoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { activeRemoteHostBridge, watchRemoteActivity } from "../../platform/bridge/remote-host-bridge";
import { isElectron, nativeInvoke } from "../../platform/runtime";
import { useShellTabs } from "../../shell/shell-tabs-store";
import { remoteProjectForFolder } from "../../state/remote-workspace-catalog";
import { useInternalFeatureActive } from "../settings/internal-features";
import { useRemoteMachines } from "./remote-workspaces-sync";

const subscribeVisibility = (changed: () => void) => {
  document.addEventListener("visibilitychange", changed);
  return () => document.removeEventListener("visibilitychange", changed);
};
const documentVisible = () => document.visibilityState !== "hidden";
const watchHosts = async (hostIds: string[]) => { if (isElectron()) await nativeInvoke("remote_hosts_watch", { hostIds }); };

/** Tells main which computers matter now, connected or not: a visible window's, with a workspace open there or an agent at work. */
export function RemoteAttention({ watch = watchHosts }: { watch?: (hostIds: string[]) => Promise<unknown> }) {
  const active = useInternalFeatureActive("remoteWorkspaces"), machines = useRemoteMachines(), { tabs } = useShellTabs();
  const visible = useSyncExternalStore(subscribeVisibility, documentVisible);
  const busy = useSyncExternalStore(watchRemoteActivity, () => activeRemoteHostBridge()?.busyHosts().join(" ") ?? "");
  const open = new Set(busy.split(" "));
  for (const { destination } of tabs) if (destination.kind === "workspace") {
    const project = remoteProjectForFolder(destination.folder);
    if (project) open.add(parseRemoteWorkspaceKey(project.id)!.hostId);
  }
  const shown = visible ? machines.filter(({ hostId }) => open.has(hostId)) : [];
  const watched = shown.map(({ hostId }) => hostId).join(" "), online = shown.map(({ connected }) => connected).join(" ");
  useEffect(() => {
    if (active) void watch(watched ? watched.split(" ") : []).catch(() => {});
    // Said again with each connection: main may have started afresh.
  }, [active, watch, watched, online]);
  return null;
}
