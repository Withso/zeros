// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserSessionState } from "@zeros/protocol/browser-tools";

// One deck holds floats and every working agent's page (12A, N10, N14).

const native = vi.hoisted(() => ({
  invoke: vi.fn<(command: string, args?: unknown) => Promise<unknown>>(),
  frames: [] as FrameRequestCallback[],
  stopBrowserUse: vi.fn(async (..._args: unknown[]) => undefined as unknown),
}));

vi.mock("../../../platform/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/runtime")>()),
  nativeInvoke: native.invoke,
}));
vi.mock("../../agent/sessions-hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agent/sessions-hooks")>()),
  useAgentSessions: () => ({ stopBrowserUse: native.stopBrowserUse }),
}));

const FOLDER = "/Users/dev/zeros/deck";
let serial = 0;
const published: BrowserSessionState[] = [];

function agentPage(overrides: Partial<BrowserSessionState> = {}): BrowserSessionState {
  serial += 1;
  const suffix = String(serial).padStart(12, "0");
  const page: BrowserSessionState = {
    browserSessionId: `browser_deck_${suffix}`,
    workspaceId: "ws-local",
    conversationId: `33333333-3333-4333-8333-${suffix}`,
    url: "https://staging.example.dev/login",
    title: "Sign in",
    loading: false,
    status: "working",
    actor: "agent",
    agent: "claude",
    action: { sequence: 1, kind: "click", label: "Clicking Continue", startedAt: 1 },
    ...overrides,
  };
  published.push(page);
  return page;
}

let host: HTMLDivElement;
let root: Root;

async function renderDeck(workbenchCollapsed = true) {
  const { BrowserFloatStack } = await import("../browser-float-stack");
  const { TooltipProvider } = await import("../../../shared/ui/primitives");
  await act(async () => {
    root.render(
      createElement(
        TooltipProvider,
        null,
        createElement(BrowserFloatStack, {
          onRevealWorkbench: () => undefined,
          workbenchCollapsed,
        }),
      ),
    );
  });
}

async function runFrames() {
  for (let round = 0; round < 4; round += 1) {
    await act(async () => {
      const pending = native.frames.splice(0);
      for (const callback of pending) callback(0);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function attachCalls(browserSessionId: string) {
  return native.invoke.mock.calls.filter(
    ([command, args]) =>
      command === "browser_session_attach" &&
      (args as { browserSessionId?: string }).browserSessionId === browserSessionId,
  );
}

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    native.frames.push(callback);
    return native.frames.length;
  });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  // The page sits in the window; overlays elsewhere do not cover it.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    x: 400,
    y: 300,
    left: 400,
    top: 300,
    right: 780,
    bottom: 560,
    width: 380,
    height: 260,
    toJSON: () => ({}),
  } as DOMRect);
  native.invoke.mockReset();
  native.stopBrowserUse.mockClear();
  native.invoke.mockImplementation(async (command) =>
    command === "browser_session_capture" ? { dataUrl: null } : true,
  );
  const { useWorkspaceStore } = await import("../../../state/store");
  useWorkspaceStore.setState({
    activePage: "workspace",
    workbenchByScope: { [FOLDER]: { tabs: [], activeId: null } } as never,
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  const { resetBrowserFloatsForTesting } = await import("../browser-float-store");
  resetBrowserFloatsForTesting();
  const { publishBrowserSessionActivity } = await import(
    "../browser-session-activity-store"
  );
  for (const page of published.splice(0)) {
    publishBrowserSessionActivity({ ...page, status: "closed" });
  }
});

describe("browser deck", () => {
  it("shows a working agent's page with its status bar and no accent ring", async () => {
    const { publishBrowserSessionActivity } = await import(
      "../browser-session-activity-store"
    );
    const page = agentPage();
    publishBrowserSessionActivity(page);
    await renderDeck();
    await runFrames();

    const card = host.querySelector<HTMLElement>(
      '[data-testid="browser-deck-agent-card"]',
    );
    expect(card).not.toBeNull();
    expect(card!.dataset.state).toBe("working");
    expect(card!.className).toContain("ring-border2");
    expect(card!.className).not.toMatch(/accent/);
    const status = host.querySelector('[data-testid="browser-deck-agent-status"]')!;
    expect(status.textContent).toContain("Clicking Continue");
    // In front, only the status bar (frame 6, Q1): no title bar above the page.
    expect(card!.querySelector("header")).toBeNull();
    expect(card!.getAttribute("aria-label")).toContain("staging.example.dev");
    expect(status.querySelector('button[aria-label="Hide browser picture in picture"]')).not.toBeNull();
    // The front card attaches the live page under its own surface.
    expect(attachCalls(page.browserSessionId).at(-1)?.[1]).toMatchObject({
      surfaceId: `browser-agent-pip:${page.browserSessionId}`,
    });
  });

  it("places the live page again once its card stops sliding", async () => {
    const { publishBrowserSessionActivity } = await import(
      "../browser-session-activity-store"
    );
    const page = agentPage();
    publishBrowserSessionActivity(page);
    await renderDeck();
    await runFrames();
    const before = attachCalls(page.browserSessionId).length;
    expect(before).toBeGreaterThan(0);

    // Brought to the front, the card slides into place without resizing.
    const card = host.querySelector<HTMLElement>(
      '[data-testid="browser-deck-agent-card"]',
    )!;
    await act(async () => {
      card.dispatchEvent(new Event("transitionend", { bubbles: true }));
    });
    await runFrames();
    expect(attachCalls(page.browserSessionId).length).toBe(before + 1);
  });

  it("attaches no agent page while Home covers the retained chat column", async () => {
    const { publishBrowserSessionActivity } = await import(
      "../browser-session-activity-store"
    );
    const { useWorkspaceStore } = await import("../../../state/store");
    useWorkspaceStore.setState({ activePage: "dashboard" });
    const page = agentPage();
    publishBrowserSessionActivity(page);
    await renderDeck();
    await runFrames();

    expect(host.querySelector('[data-testid="browser-deck-agent-card"]')).toBeNull();
    expect(attachCalls(page.browserSessionId)).toHaveLength(0);

    await act(async () => {
      useWorkspaceStore.setState({ activePage: "workspace" });
    });
    await runFrames();
    expect(attachCalls(page.browserSessionId).length).toBeGreaterThan(0);
  });

  it("rings a waiting agent in yellow and points to the chat", async () => {
    const { publishBrowserSessionActivity } = await import(
      "../browser-session-activity-store"
    );
    publishBrowserSessionActivity(
      agentPage({ status: "awaiting-confirmation", action: undefined }),
    );
    await renderDeck();

    const card = host.querySelector<HTMLElement>(
      '[data-testid="browser-deck-agent-card"]',
    )!;
    expect(card.dataset.state).toBe("waiting");
    expect(card.className).toContain("ring-yellow-text");
    expect(host.textContent).toContain("Open chat");
  });

  it("gives cards tucked behind a title bar, and only them", async () => {
    const { publishBrowserSessionActivity } = await import(
      "../browser-session-activity-store"
    );
    publishBrowserSessionActivity(agentPage({ status: "awaiting-confirmation", action: undefined }));
    publishBrowserSessionActivity(agentPage());
    await renderDeck();

    const cards = [
      ...host.querySelectorAll<HTMLElement>('[data-testid="browser-deck-agent-card"]'),
    ].sort((a, b) => Number(b.style.zIndex) - Number(a.style.zIndex));
    expect(cards).toHaveLength(2);
    expect(cards[0]!.querySelector("header")).toBeNull();
    const behind = cards[1]!.querySelector("header");
    expect(behind?.textContent).toContain("staging.example.dev");
    expect(behind?.textContent).toContain("Needs approval");
  });

  it("says in the status bar when Stop fails, with Try again", async () => {
    const { publishBrowserSessionActivity } = await import(
      "../browser-session-activity-store"
    );
    publishBrowserSessionActivity(agentPage());
    await renderDeck();
    native.stopBrowserUse.mockRejectedValueOnce(new Error("engine gone"));
    const status = () => host.querySelector('[data-testid="browser-deck-agent-status"]')!;
    const stop = status().querySelector<HTMLButtonElement>('button[aria-label^="Stop"]')!;
    await act(async () => stop.click());
    expect(status().textContent).toContain("Couldn’t stop");
    const retry = [...status().querySelectorAll("button")].find(
      (button) => button.textContent === "Try again",
    )!;
    await act(async () => retry.click());
    expect(native.stopBrowserUse).toHaveBeenCalledTimes(2);
    expect(status().textContent).not.toContain("Couldn’t stop");
  });

  it("offers Resume for a page the person took over", async () => {
    const { publishBrowserSessionActivity } = await import(
      "../browser-session-activity-store"
    );
    const page = agentPage({ actor: "user", status: "ready", paused: true });
    publishBrowserSessionActivity(page);
    await renderDeck();

    expect(host.textContent).toContain("Paused");
    const resume = [...host.querySelectorAll("button")].find(
      (button) => button.textContent === "Resume",
    )!;
    await act(async () => {
      resume.click();
    });
    expect(native.invoke).toHaveBeenCalledWith("browser_session_resume", {
      browserSessionId: page.browserSessionId,
    });
  });

  it("stacks several cards in one deck and counts those it cannot draw", async () => {
    const { publishBrowserSessionActivity } = await import(
      "../browser-session-activity-store"
    );
    const pages = Array.from({ length: 5 }, () => agentPage());
    for (const page of pages) publishBrowserSessionActivity(page);
    await renderDeck();
    await runFrames();

    expect(host.querySelectorAll('[data-testid="browser-deck"]')).toHaveLength(1);
    expect(
      host.querySelectorAll('[data-testid="browser-deck-agent-card"]'),
    ).toHaveLength(3);
    expect(host.textContent).toContain("+2");
    // Only the front card holds a live page.
    const attached = new Set(
      native.invoke.mock.calls
        .filter(([command]) => command === "browser_session_attach")
        .map(([, args]) => (args as { browserSessionId: string }).browserSessionId),
    );
    expect(attached.size).toBe(1);
  });

  it("puts floats and agent pages in the same deck, newest float in front (12A)", async () => {
    const { publishBrowserSessionActivity } = await import(
      "../browser-session-activity-store"
    );
    const { floatBrowserTab } = await import("../browser-float-store");
    const { useWorkspaceStore } = await import("../../../state/store");
    const { workbenchScopeKey } = await import("../../../state/workspace-store");
    publishBrowserSessionActivity(agentPage());
    const scope = workbenchScopeKey(useWorkspaceStore.getState());
    for (const tabId of ["a", "b", "c", "d"]) floatBrowserTab({ scope, tabId });
    await renderDeck();
    await runFrames();

    expect(host.querySelectorAll('[data-testid="browser-deck"]')).toHaveLength(1);
    const cards = [
      ...host.querySelectorAll<HTMLElement>(
        '[data-testid="browser-tab-float"], [data-testid="browser-deck-agent-card"]',
      ),
    ];
    // Four floats stay floating (no docking to make room); three draw.
    expect(cards).toHaveLength(3);
    expect(host.textContent).toContain("+2");
    const front = cards.reduce((top, card) =>
      Number(card.style.zIndex) > Number(top.style.zIndex) ? card : top,
    );
    expect(front.dataset.testid).toBe("browser-tab-float");
    expect(front.className).not.toMatch(/accent/);
  });

  it("leaves out an agent whose tab is on screen", async () => {
    const { publishBrowserSessionActivity } = await import(
      "../browser-session-activity-store"
    );
    const { createBrowserTab } = await import("../../../shell/workbench/tab-model");
    const { useWorkspaceStore } = await import("../../../state/store");
    const page = agentPage();
    const tab = createBrowserTab({
      url: page.url,
      browserConversationId: page.conversationId,
    });
    useWorkspaceStore.setState({
      chats: [{ id: page.conversationId, folder: FOLDER, title: "Fix" }] as never,
      activeChatId: page.conversationId,
      workbenchByScope: { [FOLDER]: { tabs: [tab], activeId: tab.id } } as never,
    });
    publishBrowserSessionActivity(page);
    await renderDeck(false);

    const shown = [
      ...host.querySelectorAll<HTMLElement>('[data-testid="browser-deck-agent-card"]'),
    ].map((card) => card.getAttribute("aria-label"));
    expect(shown.join(" ")).not.toContain(page.title);
  });
});
