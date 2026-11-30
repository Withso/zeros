import { afterEach, expect, it } from "vitest";
import { BLANK, useSessionsStore } from "../../features/agent/sessions-store";
import type { Workspace } from "../../platform/git";
import { readSidebarWorkspaceSignals, sidebarChatIdsByWorkspace } from "../use-sidebar-workspace-signals";

afterEach(() => useSessionsStore.setState(useSessionsStore.getInitialState()));

it("includes a closed side chat in workspace activity without widening unread", () => {
  const workspace = { id: "work", path: "/repo/current" } as Workspace;
  const chats = [
    { id: "open", folder: workspace.path },
    { id: "closed-side", folder: workspace.path, kind: "side", archived: true },
    { id: "closed-session", folder: workspace.path, kind: "chat", archived: true },
  ];
  const activity = sidebarChatIdsByWorkspace(chats, [workspace], { includeClosedSideChats: true });
  const unread = sidebarChatIdsByWorkspace(chats, [workspace]);
  useSessionsStore.getState().setSession("closed-side", { ...BLANK, status: "streaming", agentId: "claude" });
  expect(activity.get(workspace.id)).toEqual(["open", "closed-side"]);
  expect(unread.get(workspace.id)).toEqual(["open"]);
  const signal = readSidebarWorkspaceSignals(activity, unread, new Map())(workspace.id);
  expect(signal).toMatchObject({ working: true, unread: false });
});
