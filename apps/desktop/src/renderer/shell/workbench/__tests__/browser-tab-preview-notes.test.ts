// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { addAnnotateNote, annotateNotesFor, resetAnnotateNotesForTesting } from "../../../features/browser/annotate-notes-store";
import { browserFrameName } from "../../../features/browser/browser-frame-name";
import { clearPreviewNavigationsForTest, previewNavigationForTab, stagePreviewNavigation } from "../../../features/browser/preview-navigation";
import { TooltipProvider } from "../../../shared/ui/primitives";
import { useWorkspaceStore } from "../../../state/workspace-store";
import { WorkbenchTabContent } from "../tab-content";
import { createBrowserTab, defaultScopeFor } from "../tab-model";

// A preview comes from an origin of its own, while its tab and the notes on it say `localhost`.

const native = vi.hoisted(() => ({ listeners: new Map<string, Set<(payload: unknown) => void>>() }));
vi.mock("../../../platform/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/runtime")>()),
  nativeInvoke: async () => ({ ok: true }),
  nativeListen: async (event: string, listener: (payload: unknown) => void) => {
    const set = native.listeners.get(event) ?? new Set();
    native.listeners.set(event, set.add(listener));
    return () => set.delete(listener);
  },
  isElectron: () => true,
  useNativeRuntime: () => ({ ready: true }),
}));
vi.mock("../../../platform/cloud-workspace-access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/cloud-workspace-access")>()),
  workspacePreviewAvailable: () => true, usePreviewAvailable: () => true, previewUnavailable: () => null,
}));
vi.mock("../../../features/team/cloud-workspace-account-access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../features/team/cloud-workspace-account-access")>()),
  useCloudWorkspaceAccountAccess: () => true, hasCloudWorkspaceAccountAccess: () => true,
}));
vi.mock("../../../features/agent/sessions-hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../features/agent/sessions-hooks")>()),
  useAgentSessions: () => ({}),
}));

const LOCAL = "/repo/app", CLOUD = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const ORIGIN = "https://preview.example.test", TAB = "http://localhost:3000";
const CART = "/cart?flag&q=a%20b", SHOP = "/shop?flag&q=a%20b";
const settle = () => act(async () => { for (let turn = 0; turn < 3; turn += 1) await new Promise((done) => setImmediate(done)); });

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  native.listeners.clear();
  clearPreviewNavigationsForTest();
  resetAnnotateNotesForTesting();
});

/** A tab with a note on `/cart`, in Annotate, whose page has loaded. */
async function open(scope: string) {
  const tab = createBrowserTab({ url: `${TAB}${CART}`, previewSource: { chatId: "chat-1", port: 3000 } });
  stagePreviewNavigation(tab.id, { url: `${TAB}${CART}`, admissionUrl: `${ORIGIN}${CART}`, native: true });
  useWorkspaceStore.setState((state) => ({ workbenchByScope: { ...state.workbenchByScope, [scope]: { ...defaultScopeFor(scope), tabs: [tab], activeId: tab.id } } }) as never);
  const now = () => useWorkspaceStore.getState().workbenchByScope[scope]!.tabs.find(({ id }) => id === tab.id)!;
  function Tab() {
    const shown = useWorkspaceStore((state) => state.workbenchByScope[scope]!.tabs.find(({ id }) => id === tab.id)!);
    return createElement(WorkbenchTabContent, { tab: shown, active: true, scope });
  }
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  onTestFinished(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
  await act(async () => root.render(createElement(TooltipProvider, null, createElement(Tab))));
  await settle();
  const frame = host.querySelector("iframe")!, frameName = browserFrameName(tab.id, scope);
  /** Main has seen the frame there. The page goes on by itself, without a new document. */
  const goes = async (path: string, inPage = true) => {
    await act(async () => { for (const hear of [...native.listeners.get("browser-frame-navigated") ?? []]) hear({ frameName, url: `${ORIGIN}${path}`, title: "Cart", loading: false, inPage }); });
    await settle();
  };
  await goes(CART, false);
  await act(async () => frame.dispatchEvent(new Event("load")));
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Toggle Annotate Mode"]')!.click());
  await settle();
  const note = (url: string) => {
    const saved = addAnnotateNote(scope, {
      pageUrl: url, segments: [{ type: "item", itemId: url }],
      items: [{ kind: "element", id: url, colorIndex: 0, selector: "#before", tag: "button", componentName: null, text: "Buy", hasShadowRoot: false, href: url, rect: { x: 0, y: 0, width: 9, height: 9 } }],
    });
    return saved.ok ? saved.note.id : "";
  };
  /** Where the note's part stands, once the page has said it of itself. */
  const says = async (id: string, page: string, place: string) => {
    await act(async () => window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow, origin: ORIGIN, data: { type: "zeros:picker:pins-status", pins: [{ id, found: true, places: [place] }], page },
    })));
    const item = annotateNotesFor(scope).find((entry) => entry.id === id)!.items[0]!;
    return item.kind === "element" ? item.selector : null;
  };
  const noted = async (url: string) => { let id = ""; await act(async () => { id = note(url); }); await settle(); return id; };
  return { tab, now, goes, noted, says, host };
}

it.each([["Local", LOCAL], ["Cloud", CLOUD]])("takes the word of the preview in front for where a note's part stands, and of no other page (%s)", async (_place, scope) => {
  const { tab, now, noted, says } = await open(scope), id = await noted(now().url!);
  const before = [now().url, previewNavigationForTab(tab.id, now().url!)];
  expect(await says(id, `${ORIGIN}/other`, "#other")).toBe("#before");
  expect(await says(id, `${ORIGIN}/cart?flag&q=c`, "#search")).toBe("#before");
  expect(await says(id, `https://other.example.test${CART}`, "#origin")).toBe("#before");
  expect(await says(id, `${ORIGIN}${CART}`, "#now")).toBe("#now");
  expect(await says(id, `${ORIGIN}${CART}&__zsr_cap=word#part`, "#later")).toBe("#later");
  // Only what main has seen moves the tab.
  expect([now().url, previewNavigationForTab(tab.id, now().url!)]).toEqual(before);
});

it("goes with a cloud preview to its next page, and hears nothing of the old one once the tab means another", async () => {
  const { now, goes, noted, says, host } = await open(CLOUD), cart = await noted(now().url!), at = now().url;
  await goes(SHOP);
  expect(now().url).toContain(`${TAB}/shop?`);
  const shop = await noted(now().url!);
  expect(await says(shop, `${ORIGIN}${CART}`, "#cart")).toBe("#before");
  expect(await says(shop, `${ORIGIN}${SHOP}`, "#shop")).toBe("#shop");
  // Its other note is opened from the list. The old page is still in the frame until the new one is let in.
  await act(async () => host.querySelector('button[aria-label="Notes"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  await act(async () => document.querySelector<HTMLElement>(`[data-annotate-note-row="${cart}"]`)!.click());
  await settle();
  expect([now().url, host.querySelector("iframe")!.src]).toEqual([at, expect.stringContaining(ORIGIN)]);
  expect(await says(cart, `${ORIGIN}${SHOP}`, "#of-the-shop")).toBe("#before");
});
