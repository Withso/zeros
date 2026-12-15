// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserSessionState } from "@zeros/protocol/browser-tools";

import { createBrowserTab, type WorkbenchTab } from "../tab-model";
import type { ChatThread } from "../../../state/store";
import type { Workspace } from "../../../platform/git";

// A conversation's Browser tab outlives the native page: tabs persist, while a
// window close, renderer reload or relaunch destroys the page. The user must
// be able to take the tab over from its last address without the agent.

const native = vi.hoisted(() => ({
  invoke: vi.fn<(command: string, args?: unknown) => Promise<unknown>>(),
  workspaces: [] as Workspace[],
  frames: new Map<number, FrameRequestCallback>(),
  nextFrame: 0,
}));

vi.mock("../../../platform/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/runtime")>()),
  nativeInvoke: native.invoke,
  useNativeRuntime: () => ({ ready: true }),
}));
vi.mock("../../../state/use-projects", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../state/use-projects")>()),
  peekLiveWorkspaceUnion: () => native.workspaces,
}));
vi.mock("../../../features/team/cloud-workspace-account-access", () => ({
  useCloudWorkspaceAccountAccess: () => true,
  hasCloudWorkspaceAccountAccess: () => true,
}));
vi.mock("../../../features/agent/sessions-hooks", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../features/agent/sessions-hooks")
  >()),
  useAgentSessions: () => ({}),
}));

const FOLDER = "/Users/dev/zeros/worktree";
let conversationSerial = 0;

function conversationId(): string {
  conversationSerial += 1;
  return `33333333-3333-4333-8333-${String(conversationSerial).padStart(12, "0")}`;
}

function liveState(
  conversation: string,
  overrides: Partial<BrowserSessionState> = {},
): BrowserSessionState {
  return {
    browserSessionId: `browser_restored_${conversation.slice(-4)}`,
    workspaceId: "ws-local",
    conversationId: conversation,
    url: "https://cursor.com/",
    title: "AI Coding Agent for Builders",
    loading: true,
    status: "ready",
    actor: "user",
    tool: "open",
    ...overrides,
  };
}

function agentTab(conversation: string): WorkbenchTab {
  return createBrowserTab({
    url: "https://cursor.com/",
    title: "AI Coding Agent for Builders",
    browserConversationId: conversation,
  });
}

let host: HTMLDivElement;
let root: Root;

async function render(tab: WorkbenchTab, active: boolean) {
  const { BrowserTab } = await import("../tabs/browser-tab");
  const { TooltipProvider } = await import("../../../shared/ui/primitives");
  await act(async () => {
    root.render(
      createElement(
        TooltipProvider,
        null,
        createElement(BrowserTab, { tab, active, scope: FOLDER }),
      ),
    );
  });
}

/** Renders `content` the way the tab frame does: with its notice host and
 * the one card stack, including an agent tab's conversation cards. */
async function renderInFrame(tab: WorkbenchTab, content: ReturnType<typeof createElement>) {
  const { TooltipProvider } = await import("../../../shared/ui/primitives");
  const { BrowserNoticeHostContext } = await import(
    "../../../features/browser/browser-frame-notices"
  );
  const { BrowserNoticeStack } = await import(
    "../../../features/browser/browser-notice-stack"
  );
  const { browserNoticeConversationHost, browserNoticeTabHost } = await import(
    "../../../features/browser/browser-notice-store"
  );
  await act(async () => {
    root.render(
      createElement(
        TooltipProvider,
        null,
        createElement(
          BrowserNoticeHostContext.Provider,
          { value: { scope: FOLDER, tabId: tab.id } },
          content,
          createElement(BrowserNoticeStack, {
            host: browserNoticeTabHost(FOLDER, tab.id),
            conversationHost: tab.browserConversationId
              ? browserNoticeConversationHost(tab.browserConversationId)
              : null,
          }),
        ),
      ),
    );
  });
}

/** Run the animation frames attach waits for, letting each frame's IPC settle,
 * until `done` holds. Frames are held, never timed. */
async function runFrames(done: () => boolean) {
  for (let round = 0; round < 10 && !done(); round += 1) {
    await act(async () => {
      const pending = [...native.frames.values()];
      native.frames.clear();
      for (const callback of pending) callback(0);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function attachCalls(browserSessionId: string) {
  return native.invoke.mock.calls.filter(
    ([command, args]) =>
      command === "browser_session_attach" &&
      (args as { browserSessionId?: string }).browserSessionId ===
        browserSessionId,
  ).length;
}

function restoreCalls() {
  return native.invoke.mock.calls.filter(
    ([command]) => command === "browser_session_restore",
  );
}

function addressInput(): HTMLInputElement {
  const input = host.querySelector<HTMLInputElement>(
    'input[aria-label="Browser URL"]',
  );
  if (!input) throw new Error("The agent Browser tab rendered no address bar.");
  return input;
}

/** After a relaunch the tab asks before it reopens its page (10A). */
async function reopenFromPrompt() {
  expect(host.textContent).toContain("Reopen cursor.com?");
  expect(host.textContent).toContain("The page closed when Zeros quit.");
  const button = [...host.querySelectorAll<HTMLButtonElement>("button")].find(
    (candidate) => candidate.textContent === "Reopen page",
  );
  if (!button) throw new Error("The tab offered no Reopen page action.");
  await act(async () => {
    button.click();
  });
}

async function seedConversation(conversation: string, tab: WorkbenchTab) {
  const { useWorkspaceStore } = await import("../../../state/store");
  useWorkspaceStore.setState({
    chats: [
      {
        id: conversation,
        folder: FOLDER,
        title: "Browse cursor.com",
      } as ChatThread,
    ],
    workbenchByScope: {
      [FOLDER]: { tabs: [tab], activeId: tab.id },
    } as never,
  });
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  native.frames.clear();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    native.nextFrame += 1;
    native.frames.set(native.nextFrame, callback);
    return native.nextFrame;
  });
  vi.stubGlobal("cancelAnimationFrame", (frame: number) => {
    native.frames.delete(frame);
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: 800,
    bottom: 600,
    width: 800,
    height: 600,
    toJSON: () => ({}),
  } as DOMRect);
  native.workspaces = [
    {
      id: "ws-local",
      path: FOLDER,
      repoRoot: "/Users/dev/zeros",
      placement: "local",
      archivedAt: null,
    } as Workspace,
  ];
  native.invoke.mockReset();
  native.invoke.mockImplementation(async (command) => {
    if (command === "browser_session_capture") return { dataUrl: null };
    return null;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("taking over a conversation's Browser tab without a live page", () => {
  it("asks before it reopens the tab's last page after a relaunch (10A)", async () => {
    const conversation = conversationId();
    const tab = agentTab(conversation);
    await seedConversation(conversation, tab);
    const restored = liveState(conversation);
    native.invoke.mockImplementation(async (command) => {
      if (command === "browser_session_restore") return restored;
      if (command === "browser_session_attach") return restored;
      if (command === "browser_session_capture") return { dataUrl: null };
      return null;
    });

    await render(tab, true);
    await runFrames(() => false);
    // Showing the tab requests nothing on its own.
    expect(restoreCalls()).toEqual([]);
    await reopenFromPrompt();
    await runFrames(() => attachCalls(restored.browserSessionId) > 0);

    expect(restoreCalls()).toEqual([
      [
        "browser_session_restore",
        {
          conversationId: conversation,
          url: "https://cursor.com/",
          owner: { workspaceId: "ws-local", workspaceRoot: FOLDER },
        },
      ],
    ]);
    // The restored page is the conversation's own native page: the tab binds
    // to it and moves it into its rectangle.
    expect(attachCalls(restored.browserSessionId)).toBe(1);
    expect(host.textContent).not.toContain(
      "The agent’s browser will appear here",
    );
  });

  it("lets the user open an address of their own without the agent", async () => {
    const conversation = conversationId();
    const tab = agentTab(conversation);
    await seedConversation(conversation, tab);
    let failFirst = true;
    native.invoke.mockImplementation(async (command, args) => {
      if (command === "browser_session_restore") {
        if (failFirst) {
          failFirst = false;
          throw new Error("Browser use is disabled in Settings.");
        }
        return liveState(conversation, {
          url: (args as { url: string }).url,
        });
      }
      if (command === "browser_session_capture") return { dataUrl: null };
      return null;
    });

    await render(tab, true);
    await reopenFromPrompt();
    expect(host.textContent).toContain("Browser use is disabled in Settings.");
    const input = addressInput();
    expect(input.disabled).toBe(false);

    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!;
      setValue.call(input, "https://docs.cursor.com/");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      input.form!.requestSubmit();
    });

    expect(restoreCalls().at(-1)).toEqual([
      "browser_session_restore",
      {
        conversationId: conversation,
        url: "https://docs.cursor.com/",
        owner: { workspaceId: "ws-local", workspaceRoot: FOLDER },
      },
    ]);
  });

  it("reopens a published page that attach finds gone, then attaches it", async () => {
    const conversation = conversationId();
    const tab = agentTab(conversation);
    await seedConversation(conversation, tab);
    const stale = liveState(conversation, { loading: false, title: "Cursor" });
    const { publishBrowserSessionActivity } = await import(
      "../../../features/browser/browser-session-activity-store"
    );
    publishBrowserSessionActivity(stale);
    let pageExists = false;
    native.invoke.mockImplementation(async (command) => {
      if (command === "browser_session_attach") return pageExists ? stale : null;
      if (command === "browser_session_restore") {
        pageExists = true;
        return stale;
      }
      if (command === "browser_session_capture") return { dataUrl: null };
      return null;
    });

    await render(tab, true);
    await runFrames(() => attachCalls(stale.browserSessionId) >= 2);

    expect(restoreCalls()).toHaveLength(1);
    expect(attachCalls(stale.browserSessionId)).toBe(2);
    expect(host.textContent).not.toContain("no longer available");
  });

  it("reopens the page from Reload after a refused attempt", async () => {
    const conversation = conversationId();
    const tab = agentTab(conversation);
    await seedConversation(conversation, tab);
    const restored = liveState(conversation);
    let refuse = true;
    native.invoke.mockImplementation(async (command) => {
      if (command === "browser_session_restore") {
        if (refuse) throw new Error("Every isolated browser session is currently busy or visible.");
        return restored;
      }
      if (command === "browser_session_attach") return restored;
      if (command === "browser_session_capture") return { dataUrl: null };
      return null;
    });

    await render(tab, true);
    await reopenFromPrompt();
    expect(restoreCalls()).toHaveLength(1);
    const reload = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Reload"]',
    )!;
    expect(reload.disabled).toBe(false);
    refuse = false;
    await act(async () => {
      reload.click();
    });
    await runFrames(() => attachCalls(restored.browserSessionId) > 0);

    expect(restoreCalls()).toHaveLength(2);
    expect(restoreCalls()[1]![1]).toMatchObject({ url: "https://cursor.com/" });
    expect(attachCalls(restored.browserSessionId)).toBe(1);
    expect(host.textContent).not.toContain("busy or visible");
  });

  it("shows a failed load as the page's state and reloads it", async () => {
    const conversation = conversationId();
    const tab = agentTab(conversation);
    await seedConversation(conversation, tab);
    const failed = liveState(conversation, {
      loading: false,
      loadError: "ERR_NAME_NOT_RESOLVED",
    });
    const { publishBrowserSessionActivity } = await import(
      "../../../features/browser/browser-session-activity-store"
    );
    publishBrowserSessionActivity(failed);
    native.invoke.mockImplementation(async (command) => {
      if (command === "browser_session_attach") return failed;
      if (command === "browser_session_control") return { success: true };
      if (command === "browser_session_capture") return { dataUrl: null };
      return null;
    });

    await render(tab, true);
    await runFrames(() => false);
    // Electron paints nothing for a failed load: the tab shows its own state
    // and keeps the blank page parked under it.
    const state = host.querySelector('[data-browser-load-failure="not-found"]');
    expect(state?.textContent).toContain("cursor.com can’t be found");
    expect(host.textContent).not.toContain("ERR_NAME_NOT_RESOLVED");
    expect(attachCalls(failed.browserSessionId)).toBe(0);
    await act(async () => {
      [...state!.querySelectorAll("button")]
        .find((button) => button.textContent === "Try again")!
        .click();
    });

    expect(restoreCalls()).toEqual([]);
    expect(native.invoke).toHaveBeenCalledWith("browser_session_control", {
      browserSessionId: failed.browserSessionId,
      tool: "reload",
      arguments: {},
    });
  });

  it("reopens again when a page it reopened closes under the visible tab", async () => {
    const conversation = conversationId();
    const tab = agentTab(conversation);
    await seedConversation(conversation, tab);
    const lost = liveState(conversation, {
      browserSessionId: `browser_lost_${conversation.slice(-4)}`,
      loading: false,
    });
    const reopened = liveState(conversation);
    const { publishBrowserSessionActivity } = await import(
      "../../../features/browser/browser-session-activity-store"
    );
    publishBrowserSessionActivity(lost);
    native.invoke.mockImplementation(async (command, args) => {
      const id = (args as { browserSessionId?: string } | undefined)
        ?.browserSessionId;
      if (command === "browser_session_attach") {
        return id === reopened.browserSessionId ? reopened : null;
      }
      if (command === "browser_session_restore") return reopened;
      if (command === "browser_session_capture") return { dataUrl: null };
      return null;
    });

    await render(tab, true);
    await runFrames(() => attachCalls(reopened.browserSessionId) > 0);
    expect(restoreCalls()).toHaveLength(1);
    await act(async () => {
      publishBrowserSessionActivity({ ...reopened, status: "closed" });
    });

    expect(restoreCalls()).toHaveLength(2);
  });

  it("waits for Reopen when main closed the page in the background, and says why", async () => {
    const conversation = conversationId();
    const tab = agentTab(conversation);
    await seedConversation(conversation, tab);
    const { useWorkspaceStore } = await import("../../../state/store");
    useWorkspaceStore.setState({
      chats: [{ id: conversation, folder: FOLDER, title: "Browse", agentName: "Claude Code" } as ChatThread],
    });
    const reopened = liveState(conversation, { loading: false });
    const { publishBrowserSessionActivity } = await import(
      "../../../features/browser/browser-session-activity-store"
    );
    native.invoke.mockImplementation(async (command) => {
      if (command === "browser_session_attach") return reopened;
      if (command === "browser_session_restore") return reopened;
      if (command === "browser_session_capture") return { dataUrl: null };
      if (command === "browser:list-local-servers") return { root: FOLDER, servers: [] };
      return null;
    });
    // The tab's frame gives it a card stack.
    const { BrowserTab } = await import("../tabs/browser-tab");
    const { TooltipProvider } = await import("../../../shared/ui/primitives");
    const { BrowserNoticeHostContext } = await import(
      "../../../features/browser/browser-frame-notices"
    );
    const { BrowserNoticeStack } = await import(
      "../../../features/browser/browser-notice-stack"
    );
    const { browserNoticeTabHost } = await import(
      "../../../features/browser/browser-notice-store"
    );
    await act(async () => {
      root.render(
        createElement(
          TooltipProvider,
          null,
          createElement(
            BrowserNoticeHostContext.Provider,
            { value: { scope: FOLDER, tabId: tab.id } },
            createElement(BrowserTab, { tab, active: true, scope: FOLDER }),
            createElement(BrowserNoticeStack, { host: browserNoticeTabHost(FOLDER, tab.id) }),
          ),
        ),
      );
    });
    // No page since launch: the tab asks first (10A).
    expect(restoreCalls()).toEqual([]);
    await reopenFromPrompt();
    await runFrames(() => attachCalls(reopened.browserSessionId) > 0);
    expect(restoreCalls()).toHaveLength(1);

    await act(async () => {
      publishBrowserSessionActivity({ ...reopened, status: "closed", closeReason: "idle" });
    });
    await runFrames(() => false);
    // No reopen on its own: the card says why and offers it.
    expect(restoreCalls()).toHaveLength(1);
    const card = host.querySelector('[data-browser-notice^="closed-in-background:"]');
    expect(card?.textContent).toContain("Closed after 20 minutes in the background");
    expect(card?.textContent).toContain("Reopen to pick up where Claude Code left off.");
    expect(host.textContent).toContain("Local servers");
    expect(host.querySelector("[data-workbench-banner]")).toBeNull();

    await act(async () => {
      [...card!.querySelectorAll("button")]
        .find((button) => button.textContent === "Reopen")!
        .click();
    });
    expect(restoreCalls()).toHaveLength(2);
    expect(restoreCalls()[1]![1]).toMatchObject({ url: "https://cursor.com/" });
  });

  it("leaves a reopen that lands after the tab was hidden detached", async () => {
    const conversation = conversationId();
    const tab = agentTab(conversation);
    await seedConversation(conversation, tab);
    const restored = liveState(conversation);
    let finishRestore!: (state: BrowserSessionState) => void;
    native.invoke.mockImplementation(async (command) => {
      if (command === "browser_session_restore") {
        return new Promise((resolve) => {
          finishRestore = resolve;
        });
      }
      if (command === "browser_session_attach") return restored;
      if (command === "browser_session_capture") return { dataUrl: null };
      return null;
    });

    await render(tab, true);
    await reopenFromPrompt();
    expect(restoreCalls()).toHaveLength(1);
    await render(tab, false);
    await act(async () => {
      finishRestore(restored);
    });
    await runFrames(() => false);

    expect(restoreCalls()).toHaveLength(1);
    expect(attachCalls(restored.browserSessionId)).toBe(0);

    // Shown again, it binds to the page the reopen produced.
    await render(tab, true);
    await runFrames(() => attachCalls(restored.browserSessionId) > 0);
    expect(restoreCalls()).toHaveLength(1);
    expect(attachCalls(restored.browserSessionId)).toBe(1);
  });

  it("never opens a page for a hidden tab", async () => {
    const conversation = conversationId();
    const tab = agentTab(conversation);
    await seedConversation(conversation, tab);

    await render(tab, false);

    expect(restoreCalls()).toEqual([]);
  });

  it("closes a page restored for a tab the user closed meanwhile", async () => {
    const conversation = conversationId();
    const tab = agentTab(conversation);
    await seedConversation(conversation, tab);
    const restored = liveState(conversation);
    let finishRestore!: (state: BrowserSessionState) => void;
    native.invoke.mockImplementation(async (command) => {
      if (command === "browser_session_restore") {
        return new Promise((resolve) => {
          finishRestore = resolve;
        });
      }
      if (command === "browser_session_capture") return { dataUrl: null };
      return null;
    });

    await render(tab, true);
    await reopenFromPrompt();
    expect(restoreCalls()).toHaveLength(1);
    const { useWorkspaceStore } = await import("../../../state/store");
    await act(async () => {
      useWorkspaceStore.setState({
        workbenchByScope: {
          [FOLDER]: { tabs: [], activeId: null },
        } as never,
      });
      root.render(createElement("div"));
    });
    await act(async () => {
      finishRestore(restored);
      await Promise.resolve();
    });

    expect(native.invoke).toHaveBeenCalledWith("browser_session_close", {
      browserSessionId: restored.browserSessionId,
    });
    const { currentBrowserSessionActivity } = await import(
      "../../../features/browser/browser-session-activity-store"
    );
    expect(currentBrowserSessionActivity(restored.browserSessionId)).toBeNull();
  });

  it("stops the person's own load in Reload's place, but not the agent's", async () => {
    const conversation = conversationId();
    const tab = agentTab(conversation);
    await seedConversation(conversation, tab);
    const loading = liveState(conversation, { loading: true, actor: "user" });
    const { publishBrowserSessionActivity } = await import(
      "../../../features/browser/browser-session-activity-store"
    );
    publishBrowserSessionActivity(loading);
    native.invoke.mockImplementation(async (command) => {
      if (command === "browser_session_attach") return loading;
      if (command === "browser_session_capture") return { dataUrl: null };
      return true;
    });

    await render(tab, true);
    await runFrames(() => attachCalls(loading.browserSessionId) > 0);
    expect(host.querySelector('button[aria-label="Reload"]')).toBeNull();
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="Stop"]')!.click();
    });
    expect(native.invoke).toHaveBeenCalledWith("browser_session_stop", {
      browserSessionId: loading.browserSessionId,
    });

    await act(async () => {
      publishBrowserSessionActivity({ ...loading, actor: "agent", status: "working" });
    });
    expect(host.querySelector('button[aria-label="Stop"]')).toBeNull();
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="Reload"]')?.disabled).toBe(true);
  });
});

describe("an agent's Browser tab while the agent works", () => {
  it("points an approval to the chat on the card stack, below the live page (3A)", async () => {
    const conversation = conversationId();
    const tab = agentTab(conversation);
    await seedConversation(conversation, tab);
    const waiting = liveState(conversation, {
      loading: false,
      actor: "agent",
      status: "awaiting-confirmation",
      agent: "claude",
    });
    const { publishBrowserSessionActivity } = await import(
      "../../../features/browser/browser-session-activity-store"
    );
    const { publishBrowserConfirmation, removeBrowserConfirmation } =
      await import("../../../features/browser/browser-confirmation-store");
    publishBrowserSessionActivity(waiting);
    const request = {
      id: "44444444-4444-4444-8444-444444444444",
      browserSessionId: waiting.browserSessionId,
      workspaceId: "ws-local",
      conversationId: conversation,
      category: "external-submit" as const,
      origin: "https://cursor.com",
      url: "https://cursor.com/",
      label: "Click “Continue”",
      createdAt: 1,
    };
    native.invoke.mockImplementation(async (command) => {
      if (command === "browser_session_attach") return waiting;
      if (command === "browser_session_capture") return { dataUrl: null };
      return null;
    });
    publishBrowserConfirmation(request as never);
    try {
      const { BrowserTab } = await import("../tabs/browser-tab");
      await renderInFrame(
        tab,
        createElement(BrowserTab, { tab, active: true, scope: FOLDER }),
      );
      await runFrames(() => attachCalls(waiting.browserSessionId) > 0);
      const card = host.querySelector('[data-browser-notice="approval"]');
      expect(card?.textContent).toContain("Claude Code wants to click “Continue”");
      expect(card?.textContent).toContain(
        "Submitting information to an external service · cursor.com",
      );
      expect(card?.textContent).toContain("Open chat");
      // The person can't dismiss it; answering in the chat ends it.
      expect(card?.querySelector('button[aria-label="Dismiss"]')).toBeNull();
      // The card has a band of its own below the page, so the page stays
      // attached and keeps its native pill.
      expect(attachCalls(waiting.browserSessionId)).toBe(1);
      expect(host.querySelector("[data-browser-card-band]")).not.toBeNull();
      expect(host.textContent).not.toContain("Waiting for approval");

      await act(async () => {
        removeBrowserConfirmation(request.id);
        publishBrowserSessionActivity({ ...waiting, status: "working" });
      });
      await runFrames(() => false);
      expect(host.querySelector('[data-browser-notice="approval"]')).toBeNull();
      expect(attachCalls(waiting.browserSessionId)).toBe(1);
    } finally {
      removeBrowserConfirmation(request.id);
    }
  });

  it("keeps the parked page's pill at the bottom edge, with the cards above it", async () => {
    const conversation = conversationId();
    const tab = agentTab(conversation);
    const working = liveState(conversation, {
      loading: false,
      actor: "agent",
      status: "working",
      agent: "claude",
    });
    const { AgentBrowserTabCards } = await import(
      "../../../features/browser/agent-browser-tab-chrome"
    );
    const { showBrowserNotice, browserNoticeTabHost } = await import(
      "../../../features/browser/browser-notice-store"
    );
    showBrowserNotice(browserNoticeTabHost(FOLDER, tab.id), {
      id: "probe",
      tone: "neutral",
      title: "A card",
    });
    await renderInFrame(
      tab,
      createElement(AgentBrowserTabCards, {
        conversationId: conversation,
        activity: working,
        parked: true,
      }),
    );
    expect(host.textContent).toContain("Take over");
    const stack = host.querySelector<HTMLElement>(
      '[data-slot="browser-bottom-cards"]:has([data-browser-notice])',
    );
    // 12px margin, the pill (600px in this layout) and the 8px gap.
    expect(stack?.style.bottom).toBe("620px");

    await renderInFrame(
      tab,
      createElement(AgentBrowserTabCards, {
        conversationId: conversation,
        activity: working,
        parked: false,
      }),
    );
    expect(host.textContent).not.toContain("Take over");
    expect(
      host.querySelector<HTMLElement>(
        '[data-slot="browser-bottom-cards"]:has([data-browser-notice])',
      )?.style.bottom,
    ).toBe("");
  });

  it("keeps an archived chat's browser: it offers to reopen the page (D11 A)", async () => {
    const conversation = conversationId();
    const tab = agentTab(conversation);
    await seedConversation(conversation, tab);
    const { useWorkspaceStore } = await import("../../../state/store");
    useWorkspaceStore.setState({
      chats: [
        {
          id: conversation,
          folder: FOLDER,
          title: "Browse cursor.com",
          archived: true,
        } as ChatThread,
      ],
    });

    await render(tab, true);
    expect(host.textContent).toContain("Reopen cursor.com?");
    expect(host.textContent).not.toContain("This chat isn’t available");
  });

  it("offers Close tab when the chat can't be found (D11 A)", async () => {
    const conversation = conversationId();
    const tab = agentTab(conversation);
    await seedConversation(conversation, tab);
    const { useWorkspaceStore } = await import("../../../state/store");
    useWorkspaceStore.setState({ chats: [] });

    await render(tab, true);
    expect(host.textContent).toContain("This chat isn’t available");
    expect(host.textContent).not.toContain("Reopen cursor.com?");
    expect(restoreCalls()).toEqual([]);
    const close = [...host.querySelectorAll<HTMLButtonElement>("button")].find(
      (candidate) => candidate.textContent === "Close tab",
    )!;
    await act(async () => {
      close.click();
    });
    expect(
      useWorkspaceStore.getState().workbenchByScope[FOLDER]?.tabs ?? [],
    ).not.toContainEqual(expect.objectContaining({ id: tab.id }));
  });
});

describe("an agent's Browser tab before its first page", () => {
  function blankAgentTab(conversation: string): WorkbenchTab {
    return createBrowserTab({ browserConversationId: conversation });
  }

  function serveLocalServers() {
    // Server checks poll only for a focused, visible window.
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    native.invoke.mockImplementation(async (command) => {
      if (command === "browser_session_capture") return { dataUrl: null };
      if (command === "browser:list-local-servers") {
        return {
          root: FOLDER,
          servers: [{ port: 5173, url: "http://localhost:5173", title: "Vite App", cwd: FOLDER }],
        };
      }
      return null;
    });
  }

  it("lists the workspace's servers and opens one in a new preview tab", async () => {
    const conversation = conversationId();
    const tab = blankAgentTab(conversation);
    await seedConversation(conversation, tab);
    serveLocalServers();
    const { useWorkspaceStore } = await import("../../../state/store");
    const { defaultScopeFor } = await import("../tab-model");
    useWorkspaceStore.setState({
      chats: [{ id: conversation, folder: FOLDER, title: "Browse", agentName: "Claude Code" } as ChatThread],
      workbenchByScope: { [FOLDER]: { ...defaultScopeFor(FOLDER), tabs: [tab], activeId: tab.id } },
    });

    await render(tab, true);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(host.textContent).toContain("Claude Code’s browser opens here when it visits a page.");
    expect(host.textContent).not.toContain("will appear here");
    const row = host.querySelector<HTMLButtonElement>('[aria-label="Open Vite App in a new tab, Running"]');
    expect(row).not.toBeNull();

    act(() => row!.click());

    const slice = useWorkspaceStore.getState().workbenchByScope[FOLDER]!;
    const opened = slice.tabs.find((candidate) => candidate.id !== tab.id)!;
    expect(opened).toMatchObject({ type: "browser", url: "http://localhost:5173/" });
    expect(opened.browserConversationId).toBeUndefined();
    expect(slice.activeId).toBe(opened.id);
    // The agent's own page is never opened as the user from the list.
    expect(restoreCalls()).toEqual([]);
  });

  it("gives way to the agent's page once it opens one", async () => {
    const conversation = conversationId();
    const tab = blankAgentTab(conversation);
    await seedConversation(conversation, tab);
    serveLocalServers();

    await render(tab, true);
    expect(host.textContent).toContain("Local servers");

    const { publishBrowserSessionActivity } = await import(
      "../../../features/browser/browser-session-activity-store"
    );
    await act(async () => {
      publishBrowserSessionActivity(liveState(conversation, { actor: "agent", loading: false }));
    });

    expect(host.textContent).not.toContain("Local servers");
  });
});
