import { createElement, useEffect, useSyncExternalStore } from "react";
import { parseRemoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { activeRemoteHostBridge, watchRemoteActivity } from "../../platform/bridge/remote-host-bridge";
import { isElectron, nativeInvoke } from "../../platform/runtime";
import { useShellTabs } from "../../shell/shell-tabs-store";
import { remoteProjectForFolder } from "../../state/remote-workspace-catalog";
import { subscribeChatsInView } from "../agent/chat-unread";
import { useInternalFeatureActive } from "../settings/internal-features";
import { visibleRemoteChats, type VisibleRemoteChat } from "./remote-chat-focus";
import { useComputersActive } from "./computers-gate";
import { useRemoteMachines } from "./remote-workspaces-sync";
import { RemoteUsage } from "./remote-usage";

const subscribeVisibility = (changed: () => void) => {
  document.addEventListener("visibilitychange", changed);
  return () => document.removeEventListener("visibilitychange", changed);
};
const documentVisible = () => document.visibilityState !== "hidden";
const watchHosts = async (hostIds: string[], focus?: VisibleRemoteChat[], hidden?: boolean) => {
  if (isElectron()) await nativeInvoke("remote_hosts_watch", { hostIds, ...(focus && { focus, hidden }) });
};

/** Tells main which computers matter now, connected or not: a visible window's, with a workspace open there or an agent at work. */
export function RemoteAttention({ watch = watchHosts }: { watch?: (hostIds: string[], focus?: VisibleRemoteChat[], hidden?: boolean) => Promise<unknown> }) {
  const active = useComputersActive(), machines = useRemoteMachines(), { tabs } = useShellTabs();
  const focus = useInternalFeatureActive("remoteChatFocus");
  const visible = useSyncExternalStore(subscribeVisibility, documentVisible);
  const busy = useSyncExternalStore(watchRemoteActivity, () => activeRemoteHostBridge()?.busyHosts().join(" ") ?? "");
  const open = new Set(busy.split(" "));
  for (const { destination } of tabs) if (destination.kind === "workspace") {
    const project = remoteProjectForFolder(destination.folder);
    if (project) open.add(parseRemoteWorkspaceKey(project.id)!.hostId);
  }
  const shown = visible ? machines.filter(({ hostId }) => open.has(hostId)) : [];
  const watched = shown.map(({ hostId }) => hostId).join(" "), online = shown.map(({ connected }) => connected).join(" ");
  const connections = focus ? machines.map(m => m.hostId + m.connected).join(" ") : online;
  useEffect(() => {
    if (!active) return;
    const hosts = watched ? watched.split(" ") : [];
    if (!focus) return void watch(hosts).catch(() => {});
    return subscribeChatsInView(() => {
      void watch(hosts, visibleRemoteChats(), !visible).catch(() => {});
    });
    // Said again with each connection: main may have started afresh.
  }, [active, watch, watched, connections, focus, visible]);
  return active && watched ? createElement(RemoteUsage, { hosts: watched, online }) : null;
}
