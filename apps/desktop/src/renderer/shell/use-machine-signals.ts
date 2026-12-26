import { useCallback, useMemo, useSyncExternalStore } from "react";
import { remoteWorkspaceUnread, subscribeChatUnread } from "../features/agent/chat-unread";
import { activeRemoteHostBridge, watchRemoteActivity } from "../platform/bridge/remote-host-bridge";
import type { RemoteActivity } from "../platform/bridge/remote-host-stream";
import type { MachineWorkspace } from "./sidebar-machine-workspace";
import type { SidebarWorkspaceSignal } from "./sidebar-view-model";

const UNREAD = "unread";
const follow = (listener: () => void) => {
  const stops = [watchRemoteActivity(listener), subscribeChatUnread(listener)];
  return () => { for (const stop of stops) stop(); };
};
const nothing = () => () => {};

/** What each workspace on the person's other computers would say in its row, by its key: for the order, the groups and the
 *  counts, which read it while no row is drawn too. */
export function useMachineSignals(rows: readonly MachineWorkspace[]): ReadonlyMap<string, SidebarWorkspaceSignal> {
  // One comparable value, so a computer's stream of events only counts when a row's own words change.
  const read = useCallback(() => rows.map(({ key }) =>
    [activeRemoteHostBridge()?.activity(key) ?? "", remoteWorkspaceUnread(key) ? UNREAD : ""].join(" ")).join("\n"), [rows]);
  const state = useSyncExternalStore(rows.length ? follow : nothing, read, read);
  return useMemo(() => {
    const said = state.split("\n");
    return new Map(rows.map(({ key }, index) => {
      const [activity = "", unread] = (said[index] ?? "").split(" ") as [NonNullable<RemoteActivity> | "", string?];
      return [key, { awaiting: activity === "approval" || activity === "input" ? activity : null, working: activity === "working", unread: unread === UNREAD, draft: false }];
    }));
  }, [rows, state]);
}
