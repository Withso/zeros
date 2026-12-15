// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserSessionState } from "../../../features/browser/browser-session-activity-store";
import {
  browserTabLoading,
  publishBrowserTabLoading,
  useBrowserTabLoading,
} from "../../../features/browser/browser-tab-loading-store";
import {
  BROWSER_AGENT_DONE_MS,
  browserAgentFinished,
  browserSessionAwaitingApproval,
  browserTabPillMark,
  useBrowserAgentDone,
} from "../browser-tab-pill";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const session = (patch: Partial<BrowserSessionState> = {}): BrowserSessionState => ({
  browserSessionId: "s1",
  workspaceId: "w" as BrowserSessionState["workspaceId"],
  conversationId: "c" as BrowserSessionState["conversationId"],
  url: "http://localhost:3000/",
  title: "App",
  loading: false,
  status: "working",
  actor: "agent",
  ...patch,
});

afterEach(() => {
  vi.useRealTimers();
  publishBrowserTabLoading("frame-a", false);
  document.body.innerHTML = "";
});

describe("browserTabPillMark", () => {
  it("prefers the agent, then loading, then the finished check", () => {
    expect(browserTabPillMark({ agentWorking: true, loading: true, agentDone: true })).toBe("agent");
    expect(browserTabPillMark({ agentWorking: false, loading: true, agentDone: true })).toBe("loading");
    expect(browserTabPillMark({ agentWorking: false, loading: false, agentDone: true })).toBe("done");
    expect(browserTabPillMark({ agentWorking: false, loading: false, agentDone: false })).toBe("page");
  });

  it("shows the waiting dot only while the agent's browser waits on an approval", () => {
    expect(browserTabPillMark({ agentWorking: true, agentWaiting: true, loading: true, agentDone: false })).toBe("waiting");
    expect(browserTabPillMark({ agentWorking: false, agentWaiting: true, loading: false, agentDone: false })).toBe("page");
  });
});

describe("browserSessionAwaitingApproval", () => {
  it("is true only for an agent session held on a confirmation", () => {
    expect(browserSessionAwaitingApproval(session({ status: "awaiting-confirmation" }))).toBe(true);
    expect(browserSessionAwaitingApproval(session())).toBe(false);
    expect(browserSessionAwaitingApproval(session({ status: "awaiting-confirmation", actor: "user" }))).toBe(false);
    expect(browserSessionAwaitingApproval(session({ status: "closed" }))).toBe(false);
    expect(browserSessionAwaitingApproval(null)).toBe(false);
  });
});

describe("browserAgentFinished", () => {
  it("is true only when the agent's session ends with close", () => {
    const working = session();
    expect(browserAgentFinished(working, session({ actor: "user", status: "ready", tool: "close" }))).toBe(true);
    // The person took over or pressed Stop: no check.
    expect(browserAgentFinished(working, session({ actor: "user", status: "ready", tool: "click" }))).toBe(false);
    // The page closed.
    expect(browserAgentFinished(working, session({ status: "closed", tool: "close" }))).toBe(false);
    // A different session.
    expect(browserAgentFinished(working, session({ browserSessionId: "s2", actor: "user", tool: "close" }))).toBe(false);
    // Still working, or never the agent's.
    expect(browserAgentFinished(working, session({ tool: "close" }))).toBe(false);
    expect(browserAgentFinished(session({ actor: "user" }), session({ actor: "user", tool: "close" }))).toBe(false);
    expect(browserAgentFinished(null, session({ actor: "user", tool: "close" }))).toBe(false);
  });
});

function mount<T>(hook: () => T) {
  const seen: { value?: T } = {};
  function Probe() {
    seen.value = hook();
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(createElement(Probe)));
  return { seen, root, rerender: (next: () => T) => { hook = next; act(() => root.render(createElement(Probe))); } };
}

describe("useBrowserAgentDone", () => {
  it("shows the check for two seconds after the agent finishes", () => {
    vi.useFakeTimers();
    let activity: BrowserSessionState | null = session();
    const view = mount(() => useBrowserAgentDone(activity));
    expect(view.seen.value).toBe(false);
    activity = session({ actor: "user", status: "ready", tool: "close" });
    view.rerender(() => useBrowserAgentDone(activity));
    expect(view.seen.value).toBe(true);
    act(() => vi.advanceTimersByTime(BROWSER_AGENT_DONE_MS - 1));
    expect(view.seen.value).toBe(true);
    act(() => vi.advanceTimersByTime(1));
    expect(view.seen.value).toBe(false);
    act(() => view.root.unmount());
  });

  it("drops the check when the agent starts again", () => {
    vi.useFakeTimers();
    let activity: BrowserSessionState | null = session();
    const view = mount(() => useBrowserAgentDone(activity));
    activity = session({ actor: "user", status: "ready", tool: "close" });
    view.rerender(() => useBrowserAgentDone(activity));
    expect(view.seen.value).toBe(true);
    activity = session({ tool: "open" });
    view.rerender(() => useBrowserAgentDone(activity));
    expect(view.seen.value).toBe(false);
    act(() => view.root.unmount());
  });
});

describe("browser tab loading store", () => {
  it("tracks loading per frame and notifies only that frame", () => {
    const view = mount(() => useBrowserTabLoading("frame-a"));
    const other = mount(() => useBrowserTabLoading("frame-b"));
    expect(view.seen.value).toBe(false);
    act(() => publishBrowserTabLoading("frame-a", true));
    expect(view.seen.value).toBe(true);
    expect(other.seen.value).toBe(false);
    expect(browserTabLoading("frame-a")).toBe(true);
    expect(browserTabLoading(undefined)).toBe(false);
    act(() => publishBrowserTabLoading("frame-a", false));
    expect(view.seen.value).toBe(false);
    act(() => { view.root.unmount(); other.root.unmount(); });
  });
});
