import { useEffect } from "react";

import type { Workspace } from "../platform/git";
import { isElectron, nativeInvoke } from "../platform/runtime";
import type { SidebarWorkspaceSignal } from "./sidebar-view-model";
import { sidebarRowStatus } from "./sidebar-workspace-row-meta";

/** Workspaces whose row reads Done, Failed or waits on you (Needs input, Needs
 * approval, Plan ready): one each, however many of its chats do. */
export function dockBadgeCount(
  workspaces: readonly Workspace[],
  signalOf: (workspace: Workspace) => SidebarWorkspaceSignal,
): number {
  let count = 0;
  for (const workspace of workspaces) {
    const signal = signalOf(workspace);
    const tone = sidebarRowStatus({
      archiving: false,
      setupFailed: !!signal.setupFailed,
      cloudStatus: signal.cloudError ? "error" : null,
      awaiting: signal.awaiting,
      working: signal.working,
      unread: signal.unread,
      note: signal.note,
    })?.tone;
    if (tone === "attention" || tone === "done" ||
        (signal.unread === "failed" && !signal.setupFailed && !signal.cloudError && tone === "failed")) count += 1;
  }
  return count;
}

/** A workspace's row would read Needs input, Needs approval or Plan ready:
 * the rail's Workspaces badge while the list is not on screen. */
export function anyWorkspaceNeedsYou(
  workspaces: readonly Workspace[],
  signalOf: (workspace: Workspace) => SidebarWorkspaceSignal,
): boolean {
  return workspaces.some((workspace) => {
    const signal = signalOf(workspace);
    return sidebarRowStatus({
      archiving: false,
      setupFailed: !!signal.setupFailed,
      cloudStatus: signal.cloudError ? "error" : null,
      awaiting: signal.awaiting,
      working: signal.working,
      unread: signal.unread,
      note: signal.note,
    })?.tone === "attention";
  });
}

let sent: number | null = null;

/** Main shows the count on the Dock icon while agent notifications are on. */
export function useDockBadge(count: number): void {
  useEffect(() => {
    if (!isElectron() || count === sent) return;
    sent = count;
    void nativeInvoke("notify_user_badge", { count }).catch(() => {
      sent = null;
    });
  }, [count]);
}

export function resetDockBadgeForTests(): void {
  sent = null;
}
