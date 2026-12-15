// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  invoke: vi.fn(),
  ready: true,
  dispatch: vi.fn(),
  state: {
    chats: [] as Array<{ id: string; agentName?: string | null; folder?: string }>,
    workbenchByScope: {} as Record<string, { tabs: unknown[]; activeId: string | null }>,
    activeScope: "/work/web",
  },
}));

vi.mock("../../../../platform/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../platform/runtime")>()),
  nativeInvoke: fixture.invoke,
  useNativeRuntime: () => ({ ready: fixture.ready }),
}));
vi.mock("../../../../features/browser/local-workspace-folders", () => ({
  registeredLocalWorkspaceFolders: () => ["/work/web", "/work/web/.claude/worktrees/x", "/work/api"],
}));
vi.mock("../../../../state/store", () => {
  const getState = () => ({ ...fixture.state, dispatch: fixture.dispatch });
  const useWorkspaceStore = (selector: (state: ReturnType<typeof getState>) => unknown) => selector(getState());
  useWorkspaceStore.getState = getState;
  return { useWorkspaceStore };
});
vi.mock("../../../../state/workspace-store", () => ({
  workbenchScopeKey: (state: { activeScope: string }) => state.activeScope,
}));
vi.mock("../../../../features/browser/local-dev-servers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../features/browser/local-dev-servers")>();
  return { ...actual, useLocalDevServers: vi.fn(actual.useLocalDevServers) };
});

import { localDevServers, useLocalDevServers } from "../../../../features/browser/local-dev-servers";
import {
  publishBrowserTabFavicon,
  beginBrowserTabFaviconNavigation,
  resetBrowserTabFaviconsForTests,
} from "../../../../features/browser/browser-tab-favicon-store";
import {
  AgentBrowserStartPage,
  BrowserStartPage,
  localRowFolder,
  planServerPreviewOpen,
  type BrowserStartPageNav,
} from "../browser-start-page";
import type { WorkbenchTab } from "../../tab-model";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CLOUD = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.hasPointerCapture ??= () => false;
});

let root: Root | null = null;
let host: HTMLDivElement | null = null;
const mount = (element: React.ReactElement) => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(element));
  return host;
};
const flush = () => act(async () => {});

let scopeCounter = 0;
/** Each test probes its own workspace so the shared store never leaks. */
const freshScope = () => `/work/case-${++scopeCounter}`;
const server = (scope: string, port: number, extra: Record<string, string> = {}) => ({
  port,
  url: `http://localhost:${port}`,
  cwd: scope,
  ...extra,
});

beforeEach(() => {
  fixture.invoke.mockReset();
  fixture.dispatch.mockReset();
  fixture.ready = true;
  fixture.state.chats = [];
  fixture.state.workbenchByScope = {};
  vi.mocked(useLocalDevServers).mockClear();
  resetBrowserTabFaviconsForTests();
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  localDevServers.setFilter("all");
});

const page = (scope: string, props: Partial<React.ComponentProps<typeof BrowserStartPage>> = {}) =>
  React.createElement(BrowserStartPage, { scope, active: true, onOpen: () => {}, ...props });

describe("BrowserStartPage", () => {
  it("lists only this workspace's running servers in one card, with a one-line intro", async () => {
    const scope = freshScope();
    fixture.invoke.mockResolvedValue({
      root: scope,
      servers: [
        server(scope, 5173, { title: "Acme Console", cwd: `${scope}/apps/web` }),
        server(scope, 8080, { processName: "node" }),
      ],
    });
    await localDevServers.refresh(scope, { force: true });
    const html = renderToStaticMarkup(page(scope));
    expect(html).toContain("Open a site, or pick a server running in this workspace.");
    expect(html).toContain("Local servers");
    expect(html).toContain("Acme Console");
    expect(html).toContain("apps/web");
    expect(html).toContain('aria-label="Open Acme Console, Running"');
    expect(html).toContain('aria-label="Open localhost:8080, Running"');
    // An untitled server is named by its host once, not twice.
    expect(html.match(/>localhost:8080</g)).toHaveLength(1);
    expect(html).toContain('aria-label="Server options"');
    expect(html).toContain('aria-label="Check again"');
    expect(html).not.toContain("Stopped");
    expect(html).not.toContain("Couldn’t check");
    expect(vi.mocked(useLocalDevServers)).toHaveBeenCalledWith({ scope, active: true });
  });

  it("never reads another workspace's servers", async () => {
    fixture.invoke.mockResolvedValue({ root: "/work/api", servers: [server("/work/api", 4000, { title: "API docs" })] });
    await localDevServers.refresh("/work/api", { force: true });
    expect(renderToStaticMarkup(page("/work/api"))).toContain("API docs");
    expect(renderToStaticMarkup(page(freshScope()))).not.toContain("API docs");
  });

  it("shows two quiet skeleton rows while the first check runs or the app bridge loads", () => {
    const html = renderToStaticMarkup(page(freshScope()));
    expect(html).toContain('aria-busy="true"');
    expect(html.match(/data-slot="skeleton"/g)?.length).toBeGreaterThanOrEqual(4);
    expect(html).not.toContain("No servers running");
    fixture.ready = false;
    const bridge = renderToStaticMarkup(page(freshScope()));
    expect(bridge).toContain('aria-busy="true"');
    expect(bridge).not.toContain("Server options");
    expect(bridge).not.toContain("Mac app only");
  });

  it("says what to do next when nothing is running", async () => {
    const scope = freshScope();
    fixture.invoke.mockResolvedValue({ root: scope, servers: [] });
    await localDevServers.refresh(scope, { force: true });
    const html = renderToStaticMarkup(page(scope));
    expect(html).toContain("No servers running in this workspace");
    expect(html).toContain("Start your dev server and it shows up here on its own.");
    expect(html).not.toContain('aria-busy="true"');
  });

  it("splits stopped servers into their own dim group, and hides them on request", async () => {
    const scope = freshScope();
    fixture.invoke.mockResolvedValueOnce({ root: scope, servers: [server(scope, 3001, { title: "Docs" }), server(scope, 5173)] });
    await localDevServers.refresh(scope, { force: true });
    fixture.invoke.mockResolvedValueOnce({ root: scope, servers: [server(scope, 5173)] });
    await localDevServers.refresh(scope, { force: true });
    const html = renderToStaticMarkup(page(scope));
    expect(html).toContain(">Stopped</h2>");
    expect(html).toContain('aria-label="Open Docs, Stopped"');
    expect(html.indexOf("localhost:5173")).toBeLessThan(html.indexOf("Docs"));
    localDevServers.setFilter("online");
    expect(renderToStaticMarkup(page(scope))).not.toContain("Docs");
  });

  it("keeps the last known rows as Unknown and raises one bottom card when a check fails", async () => {
    const scope = freshScope();
    fixture.invoke.mockResolvedValueOnce({ root: scope, servers: [server(scope, 5173, { title: "Acme Console" })] });
    await localDevServers.refresh(scope, { force: true });
    fixture.invoke.mockRejectedValue(new Error("probe failed"));
    await localDevServers.refresh(scope, { force: true });
    const view = mount(page(scope));
    expect(view.textContent).toContain("Acme Console");
    expect(view.querySelector('[aria-label="Open Acme Console, Unknown"]')).not.toBeNull();
    const card = view.querySelector('[data-slot="browser-bottom-card"]');
    expect(card?.getAttribute("role")).toBe("alert");
    expect(card?.textContent).toContain("Couldn’t check for local servers");
    expect(card?.textContent).toContain("Zeros will keep checking every few seconds.");
    // The count of running servers is not claimed while unconfirmed.
    expect(view.querySelector("h2")?.nextElementSibling?.textContent).not.toBe("1");

    // Try again forces a check past the polling gap; success removes the card.
    fixture.invoke.mockResolvedValue({ root: scope, servers: [server(scope, 5173, { title: "Acme Console" })] });
    const tryAgain = [...card!.querySelectorAll("button")].find((button) => button.textContent === "Try again")!;
    await act(async () => tryAgain.click());
    await flush();
    expect(view.querySelector('[data-slot="browser-bottom-card"]')).toBeNull();
    expect(view.querySelector('[aria-label="Open Acme Console, Running"]')).not.toBeNull();
  });

  it("lets the person dismiss the failure card until a different failure", async () => {
    const scope = freshScope();
    fixture.invoke.mockRejectedValue(new Error("probe failed"));
    await localDevServers.refresh(scope, { force: true });
    const view = mount(page(scope));
    expect(view.querySelector('[data-slot="browser-bottom-card"]')).not.toBeNull();
    act(() => (view.querySelector('[aria-label="Dismiss"]') as HTMLButtonElement).click());
    expect(view.querySelector('[data-slot="browser-bottom-card"]')).toBeNull();
    // Rows stay out of the empty state: nothing claims "no servers".
    expect(view.textContent).not.toContain("No servers running");
    // The same failure repeating keeps it dismissed; a new one shows again.
    await act(() => localDevServers.refresh(scope, { force: true }));
    expect(view.querySelector('[data-slot="browser-bottom-card"]')).toBeNull();
    fixture.invoke.mockRejectedValue(new Error("another failure"));
    await act(() => localDevServers.refresh(scope, { force: true }));
    expect(view.querySelector('[data-slot="browser-bottom-card"]')).not.toBeNull();
  });

  it("opens a row in place and moves between rows with the arrow keys", async () => {
    const scope = freshScope();
    fixture.invoke.mockResolvedValueOnce({ root: scope, servers: [server(scope, 3001, { title: "Docs" }), server(scope, 5173)] });
    await localDevServers.refresh(scope, { force: true });
    fixture.invoke.mockResolvedValue({ root: scope, servers: [server(scope, 5173), server(scope, 6006)] });
    await localDevServers.refresh(scope, { force: true });
    const onOpen = vi.fn();
    const view = mount(page(scope, { onOpen }));
    const rows = [...view.querySelectorAll<HTMLButtonElement>("[data-server-row]")];
    expect(rows.map((row) => row.getAttribute("aria-label"))).toEqual([
      "Open localhost:5173, Running",
      "Open localhost:6006, Running",
      "Open Docs, Stopped",
    ]);
    rows[0].focus();
    const key = (target: Element, name: string) =>
      act(() => target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true })));
    key(rows[0], "ArrowDown");
    expect(document.activeElement).toBe(rows[1]);
    key(rows[1], "ArrowDown");
    expect(document.activeElement).toBe(rows[2]);
    key(rows[2], "ArrowDown");
    expect(document.activeElement).toBe(rows[2]);
    key(rows[2], "Home");
    expect(document.activeElement).toBe(rows[0]);
    key(rows[0], "End");
    expect(document.activeElement).toBe(rows[2]);
    act(() => rows[1].click());
    expect(onOpen).toHaveBeenCalledWith("http://localhost:6006");
  });

  it("highlights the first row at rest, and the address field moves and opens it", async () => {
    const scope = freshScope();
    fixture.invoke.mockResolvedValue({ root: scope, servers: [server(scope, 5173), server(scope, 6006)] });
    await localDevServers.refresh(scope, { force: true });
    const onOpen = vi.fn();
    const navRef: { current: BrowserStartPageNav | null } = { current: null };
    const view = mount(page(scope, { onOpen, navRef }));
    const highlighted = () =>
      [...view.querySelectorAll<HTMLElement>("[data-server-row][data-highlighted]")].map(
        (row) => row.dataset.serverUrl,
      );
    expect(highlighted()).toEqual(["http://localhost:5173"]);
    act(() => void navRef.current!.move(1));
    expect(highlighted()).toEqual(["http://localhost:6006"]);
    act(() => void navRef.current!.move(1));
    expect(highlighted()).toEqual(["http://localhost:6006"]);
    act(() => void navRef.current!.move(-1));
    expect(navRef.current!.openHighlighted()).toBe(true);
    expect(onOpen).toHaveBeenCalledWith("http://localhost:5173");
    // Keyboard focus carries the highlight.
    act(() => view.querySelectorAll<HTMLButtonElement>("[data-server-row]")[1]!.focus());
    expect(highlighted()).toEqual(["http://localhost:6006"]);
  });

  it("shows no highlight where no address field drives the list", async () => {
    const scope = freshScope();
    fixture.invoke.mockResolvedValue({ root: scope, servers: [server(scope, 5173)] });
    await localDevServers.refresh(scope, { force: true });
    const view = mount(page(scope));
    expect(view.querySelector("[data-highlighted]")).toBeNull();
  });

  it("keeps keyboard focus on a row when the focused server leaves or changes group", async () => {
    const scope = freshScope();
    fixture.invoke.mockResolvedValue({ root: scope, servers: [server(scope, 3000), server(scope, 5173), server(scope, 6006)] });
    await localDevServers.refresh(scope, { force: true });
    const view = mount(page(scope));
    const rowLabels = () =>
      [...view.querySelectorAll<HTMLButtonElement>("[data-server-row]")].map((row) => row.getAttribute("aria-label"));
    view.querySelector<HTMLButtonElement>('[aria-label="Open localhost:5173, Running"]')!.focus();

    // It stops: focus follows it into the Stopped group.
    fixture.invoke.mockResolvedValue({ root: scope, servers: [server(scope, 3000), server(scope, 6006)] });
    await act(() => localDevServers.refresh(scope, { force: true }));
    expect(rowLabels()).toContain("Open localhost:5173, Stopped");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Open localhost:5173, Stopped");

    // Hidden stopped rows: focus moves to the row that took its place.
    view.querySelector<HTMLButtonElement>('[aria-label="Open localhost:3000, Running"]')!.focus();
    localDevServers.setFilter("online");
    fixture.invoke.mockResolvedValue({ root: scope, servers: [server(scope, 6006)] });
    await act(() => localDevServers.refresh(scope, { force: true }));
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Open localhost:6006, Running");

    // Nothing left to focus: the list keeps focus, and ↓ reaches the next row.
    fixture.invoke.mockResolvedValue({ root: scope, servers: [] });
    await act(() => localDevServers.refresh(scope, { force: true }));
    expect(view.textContent).toContain("No servers running");
    const list = document.activeElement as HTMLElement;
    expect(list).not.toBe(document.body);
    expect(view.contains(list)).toBe(true);
    fixture.invoke.mockResolvedValue({ root: scope, servers: [server(scope, 8080)] });
    await act(() => localDevServers.refresh(scope, { force: true }));
    act(() => list.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Open localhost:8080, Running");
  });

  it("never pulls focus back after the person moves it away", async () => {
    const scope = freshScope();
    fixture.invoke.mockResolvedValue({ root: scope, servers: [server(scope, 3000), server(scope, 5173)] });
    await localDevServers.refresh(scope, { force: true });
    const view = mount(page(scope));
    const outside = document.createElement("input");
    document.body.append(outside);
    view.querySelector<HTMLButtonElement>("[data-server-row]")!.focus();
    act(() => (document.activeElement as HTMLElement).blur());
    await flush();
    fixture.invoke.mockResolvedValue({ root: scope, servers: [server(scope, 5173)] });
    await act(() => localDevServers.refresh(scope, { force: true }));
    expect(document.activeElement).toBe(document.body);
    outside.remove();
  });

  it("returns focus to the list when the failure card closes", async () => {
    const scope = freshScope();
    fixture.invoke.mockResolvedValueOnce({ root: scope, servers: [server(scope, 5173)] });
    await localDevServers.refresh(scope, { force: true });
    fixture.invoke.mockRejectedValue(new Error("probe failed"));
    await localDevServers.refresh(scope, { force: true });
    const view = mount(page(scope));
    const close = view.querySelector<HTMLButtonElement>('[aria-label="Dismiss"]')!;
    close.focus();
    act(() => close.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(view.querySelector('[data-slot="browser-bottom-card"]')).toBeNull();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Open localhost:5173, Unknown");
  });

  it("keeps Check again focusable while a check runs", async () => {
    const scope = freshScope();
    fixture.invoke.mockResolvedValue({ root: scope, servers: [server(scope, 5173)] });
    await localDevServers.refresh(scope, { force: true });
    const view = mount(page(scope));
    let finish: (value: unknown) => void = () => {};
    fixture.invoke.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const check = view.querySelector<HTMLButtonElement>('[aria-label="Check again"]')!;
    check.focus();
    act(() => check.click());
    expect(check.disabled).toBe(false);
    expect(check.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(check);
    // A second press while busy starts nothing new.
    act(() => check.click());
    expect(fixture.invoke).toHaveBeenCalledTimes(2);
    await act(async () => finish({ root: scope, servers: [server(scope, 5173)] }));
    expect(check.getAttribute("aria-disabled")).toBeNull();
  });

  it("uses the icon a tab already confirmed for the server's origin", async () => {
    const scope = freshScope();
    fixture.invoke.mockResolvedValue({ root: scope, servers: [server(scope, 5173)] });
    await localDevServers.refresh(scope, { force: true });
    const view = mount(page(scope));
    expect(view.querySelector("[data-server-row] img")).toBeNull();
    const icon = "data:image/png;base64,QUJD";
    act(() => {
      beginBrowserTabFaviconNavigation("zeros-browser-tab-a", "http://localhost:5173/");
      publishBrowserTabFavicon("zeros-browser-tab-a", "http://localhost:5173/login", icon);
    });
    expect(view.querySelector("[data-server-row] img")?.getAttribute("src")).toBe(icon);
  });

  it("shows one cloud empty state and never probes", () => {
    const html = renderToStaticMarkup(page(CLOUD));
    expect(html).toContain("Previews aren’t available in cloud workspaces yet");
    expect(html).toContain("Open the workspace on your Mac to preview localhost.");
    expect(html).not.toContain("Local servers");
    expect(fixture.invoke).not.toHaveBeenCalled();
  });

  it("asks for a workspace and never probes without a folder", () => {
    const html = renderToStaticMarkup(page("__ambient__"));
    expect(html).toContain("Open a workspace to see its local servers.");
    expect(html).not.toContain("Server options");
    expect(fixture.invoke).not.toHaveBeenCalled();
  });

  it("names a row's folder relative to the workspace, or its process at the root", () => {
    const base = { port: 3000, url: "http://localhost:3000", lastSeenAt: 1, status: "online" as const };
    expect(localRowFolder(base, "/a/b")).toBeUndefined();
    expect(localRowFolder({ ...base, processName: "node" }, "/a/b")).toBe("node");
    expect(localRowFolder({ ...base, processName: "node", cwd: "/a/b" }, "/a/b/")).toBe("node");
    expect(localRowFolder({ ...base, processName: "node", cwd: "/a/b/site/web" }, "/a/b")).toBe("site/web");
    expect(localRowFolder({ ...base, processName: "node", cwd: "/a/bc" }, "/a/b")).toBe("node");
    expect(localRowFolder({ ...base, cwd: "/a/b/site" }, null)).toBeUndefined();
  });
});

describe("AgentBrowserStartPage", () => {
  const agentPage = (props: Partial<React.ComponentProps<typeof AgentBrowserStartPage>> = {}) =>
    React.createElement(AgentBrowserStartPage, {
      conversationId: "chat-1",
      scope: "/work/web",
      active: true,
      addressAvailable: true,
      ...props,
    });

  it("names the chat's agent and lists the same servers", async () => {
    fixture.state.chats = [{ id: "chat-1", agentName: "Claude Code" }];
    fixture.invoke.mockResolvedValue({ root: "/work/web", servers: [server("/work/web", 5173, { title: "Vite App" })] });
    await localDevServers.refresh("/work/web", { force: true });
    const html = renderToStaticMarkup(agentPage());
    expect(html).toContain("Claude Code’s browser opens here when it visits a page. Meanwhile, open a server or enter an address.");
    expect(html).toContain('aria-label="Open Vite App in a new tab, Running"');
    expect(html).not.toContain("Open a site, or pick a server");
  });

  it("falls back to a generic name and drops the address hint when the field can't open a page", () => {
    const html = renderToStaticMarkup(agentPage({ addressAvailable: false }));
    expect(html).toContain("The agent’s browser opens here when it visits a page.");
    expect(html).not.toContain("enter an address");
  });

  it("opens a row in a new preview tab of the tab's own workspace", async () => {
    fixture.invoke.mockResolvedValue({ root: "/work/web", servers: [server("/work/web", 5173)] });
    await localDevServers.refresh("/work/web", { force: true });
    fixture.state.activeScope = "/work/other";
    const view = mount(agentPage());
    act(() => view.querySelector<HTMLButtonElement>("[data-server-row]")!.click());
    expect(fixture.dispatch).toHaveBeenCalledTimes(1);
    const action = fixture.dispatch.mock.calls[0][0];
    expect(action).toMatchObject({ type: "ADD_WORKBENCH_TAB", scope: "/work/web" });
    expect(action.tab).toMatchObject({ type: "browser", url: "http://localhost:5173/" });
    expect(action.tab.browserConversationId).toBeUndefined();
  });
});

describe("planServerPreviewOpen", () => {
  const tab = (id: string, extra: Partial<WorkbenchTab>): WorkbenchTab =>
    ({ id, type: "browser", title: "Browser", ...extra }) as WorkbenchTab;

  it("reuses an exact preview tab but never an agent's or a chat preview's tab", () => {
    // Tabs store the canonical form.
    const url = "http://localhost:5173/";
    const agent = tab("agent", { url, browserConversationId: "chat-1" });
    const chatPreview = tab("chat-preview", {
      url,
      previewSource: { chatId: "c", port: 5173, executionId: "e", portId: "p" } as WorkbenchTab["previewSource"],
    });
    expect(planServerPreviewOpen([agent, chatPreview], url)).toMatchObject({ type: "ADD_WORKBENCH_TAB" });
    expect(planServerPreviewOpen([agent, tab("plain", { url })], "http://localhost:5173")).toEqual({
      type: "ACTIVATE_WORKBENCH_TAB",
      id: "plain",
    });
  });

  it("refuses anything that is not a browsable http(s) URL", () => {
    expect(planServerPreviewOpen([], "javascript:alert(1)")).toBeNull();
  });
});
