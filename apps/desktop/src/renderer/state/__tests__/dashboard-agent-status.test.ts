// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../shared/ui/primitives/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
}));

import { forgetChatUnread, noteChatsFinished } from "../../features/agent/chat-unread";
import { BLANK, useSessionsStore } from "../../features/agent/sessions-store";
import type { Workspace } from "../../platform/git";
import { NO_SIGNAL } from "../../shell/sidebar-view-model";
import {
  DashboardAgentStatusMark,
  dashboardAgentStatus,
  useDashboardAgentStatus,
} from "../../features/dashboard/dashboard-agent-status";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => useSessionsStore.setState(useSessionsStore.getInitialState()));

describe("Home agent status", () => {
  it("uses the sidebar row's words and ranks, and only those that draw a mark", () => {
    expect(dashboardAgentStatus({ ...NO_SIGNAL, unread: "failed" })).toEqual({ label: "Failed", tone: "failed" });
    expect(dashboardAgentStatus(NO_SIGNAL)).toBeNull();
    expect(dashboardAgentStatus({ ...NO_SIGNAL, working: true })).toEqual({ label: "Working", tone: "working" });
    expect(dashboardAgentStatus({ ...NO_SIGNAL, working: true, awaiting: "input" })).toEqual({ label: "Needs input", tone: "attention" });
    expect(dashboardAgentStatus({ ...NO_SIGNAL, awaiting: "approval" })?.label).toBe("Needs approval");
    expect(dashboardAgentStatus({ ...NO_SIGNAL, awaiting: "plan" })?.label).toBe("Plan ready");
    expect(dashboardAgentStatus({ ...NO_SIGNAL, unread: true })).toEqual({ label: "Done", tone: "done" });
    expect(dashboardAgentStatus({ ...NO_SIGNAL, setupFailed: true })).toEqual({ label: "Setup failed", tone: "failed" });
    expect(dashboardAgentStatus({ ...NO_SIGNAL, cloudError: true, working: true })).toEqual({ label: "Cloud error", tone: "failed" });
  });

  it("draws the sidebar's dot or loader, labelled with the status", () => {
    const dot = renderToStaticMarkup(createElement(DashboardAgentStatusMark, { status: { label: "Needs input", tone: "attention" } }));
    expect(dot).toContain('aria-label="Needs input"');
    expect(dot).toContain("bg-orange-text");
    const done = renderToStaticMarkup(createElement(DashboardAgentStatusMark, { status: { label: "Done", tone: "done" } }));
    expect(done).toContain("bg-violet-text");
    const working = renderToStaticMarkup(createElement(DashboardAgentStatusMark, { status: { label: "Working", tone: "working" } }));
    expect(working).toContain('aria-label="Working"');
    expect(working).not.toContain("rounded-full");
    expect(renderToStaticMarkup(createElement(DashboardAgentStatusMark, { status: null }))).toBe("");
  });

  it.each([
    ["Local", "/studio/feature"],
    ["cloud", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"],
  ])("reads a %s workspace's chats while Home is shown, and nothing while it is hidden", async (_placement, path) => {
    const workspace = { id: "work", path, setupState: null } as unknown as Workspace;
    const chats = [{ id: "chat", folder: path, archived: false, kind: "chat" as const, title: "Fix" }];
    const workspaces = [workspace];
    const seen: (string | null)[] = [];
    function Probe({ active }: { active: boolean }) {
      seen.push(useDashboardAgentStatus(workspaces, chats, active)(workspace)?.label ?? null);
      return null;
    }
    useSessionsStore.getState().setSession("chat", { ...BLANK, status: "streaming", agentId: "claude" });
    const root = createRoot(document.createElement("div"));
    try {
      await act(async () => root.render(createElement(Probe, { active: true })));
      expect(seen.at(-1)).toBe("Working");
      await act(async () => root.render(createElement(Probe, { active: false })));
      expect(seen.at(-1)).toBeNull();
      const renders = seen.length;
      await act(async () => useSessionsStore.getState().setSession("chat", { ...BLANK, status: "idle", agentId: "claude" }));
      expect(seen.length).toBe(renders);
      await act(async () => noteChatsFinished(["chat"]));
      expect(seen.length).toBe(renders);
      await act(async () => root.render(createElement(Probe, { active: true })));
      expect(seen.at(-1)).toBe("Done");
      await act(async () => noteChatsFinished(["chat"], new Set(["chat"])));
      expect(seen.at(-1)).toBe("Failed");
    } finally {
      await act(async () => root.unmount());
      forgetChatUnread(["chat"]);
    }
  });
});
