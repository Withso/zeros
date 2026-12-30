// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { REMOTE_AUTHORITY_REFUSALS } from "@zeros/protocol/remote-authority";

const there = vi.hoisted(() => ({ looks: 0, servers: async (): Promise<unknown> => [], host: { name: "studio-linux", connected: true, recovering: undefined as true | undefined, state: null as string | null }, others: [] as string[] }));
const bridge = vi.hoisted(() => ({ host: () => there.host, connected: () => there.host.connected, takesFiles: () => true, rows: { subscribe: () => () => {}, view: () => [] }, previewServers: () => { there.looks++; return there.servers(); } }));
vi.mock("../../../../platform/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../platform/runtime")>()),
  nativeInvoke: async (command: string) => { there.others.push(command); return true; }, nativeListen: async () => () => {}, isElectron: () => true, useNativeRuntime: () => ({ ready: true }),
}));
vi.mock("../../../../platform/bridge/remote-host-bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../platform/bridge/remote-host-bridge")>()),
  activeRemoteHostBridge: () => bridge,
}));
vi.mock("../../../../features/agent/sessions-hooks", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../../../features/agent/sessions-hooks")>()), useAgentSessions: () => ({}) }));

import { RemoteRefusedError } from "../../../../platform/bridge/remote-unavailable";
import { notifyRemoteRouter, setRemoteRouter } from "../../../../platform/bridge/remote-router";
import { forgetRemoteServersForTests } from "../../../../features/browser/remote-servers";
import { publishBrowserTabFavicon, beginBrowserTabFaviconNavigation, currentBrowserTabFavicon, resetBrowserTabFaviconsForTests, showBrowserTabFavicon } from "../../../../features/browser/browser-tab-favicon-store";
import { browserNoticeTabHost, resetBrowserNoticesForTests } from "../../../../features/browser/browser-notice-store";
import { BrowserNoticeStack } from "../../../../features/browser/browser-notice-stack";
import { TooltipProvider } from "../../../../shared/ui/primitives";
import { useWorkspaceStore } from "../../../../state/workspace-store";
import { createBrowserTab, defaultScopeFor } from "../../tab-model";
import { WorkbenchTabContent } from "../../tab-content";

const folder = remoteWorkspaceKey({ hostId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" });
const SHOP = { port: 5173, title: "Storefront", program: "pnpm dev" }, BOOK = { port: 6006, title: "Storybook", folder: "docs", program: "node" }, BARE = { port: 8080 };
let host: HTMLDivElement, root: Root;
const flush = () => act(async () => { await new Promise(done => setImmediate(done)); });

async function mount(active = true) {
  const tab = createBrowserTab();
  useWorkspaceStore.setState(state => ({ workbenchByScope: { ...state.workbenchByScope, [folder]: { ...defaultScopeFor(folder), tabs: [tab], activeId: tab.id } } }) as never);
  function Shown() {
    const now = useWorkspaceStore(state => state.workbenchByScope[folder]!.tabs[0]!);
    return createElement("div", null, createElement(WorkbenchTabContent, { tab: now, active, scope: folder }), createElement(BrowserNoticeStack, { host: browserNoticeTabHost(folder, tab.id), hidden: false }));
  }
  await act(async () => root.render(createElement(TooltipProvider, null, createElement(Shown))));
  await flush();
}
const rows = () => [...host.querySelectorAll<HTMLElement>("[data-server-row]")].map(row => row.textContent!.replace("↵", ""));
/** Not what the frame hides behind a line of its own. */
const said = () => host.querySelector("section:not([inert] *)")?.textContent;
/** In place of the whole start page: a globe over one sentence, and nothing else but what can be pressed. */
const instead = () => {
  const state = host.querySelector('[data-slot="empty-state"]:not([inert] *)');
  if (!state) return null;
  expect([[...state.querySelectorAll("svg:not(button *)")].map(icon => icon.classList.contains("lucide-globe")), state.querySelectorAll("p").length]).toEqual([[true], 1]);
  expect([said(), host.querySelector("h2"), host.querySelector('[data-slot="browser-bottom-card"]'), rows()]).toEqual([undefined, null, null, []]);
  return [state.querySelector("p")!.textContent, ...[...state.querySelectorAll("button")].map(button => button.textContent)];
};
const FAILED = ["Couldn’t check for servers on studio-linux.", "Try again"];
const again = async () => { await act(async () => [...host.querySelectorAll("button")].find(node => node.textContent === "Try again")!.click()); await flush(); };
/** As the next look finds it, which comes by itself. */
const next = async () => { await act(async () => { vi.advanceTimersByTime(5_100); }); await flush(); };
const reach = async (change: object) => { Object.assign(there.host, { recovering: undefined, state: null }, change); await act(async () => notifyRemoteRouter()); await flush(); };

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  Object.assign(there, { looks: 0, servers: async () => [SHOP, BOOK, BARE], others: [] });
  Object.assign(there.host, { connected: true, recovering: undefined, state: null });
  setRemoteRouter({ opensPages: () => true, connected: () => there.host.connected } as never);
  forgetRemoteServersForTests();
  resetBrowserTabFaviconsForTests();
  resetBrowserNoticesForTests();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  setRemoteRouter(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("lists what that computer says runs there, and nothing from this Mac", async () => {
  // This Mac's own server on the same port has an icon, which would be another site's here.
  beginBrowserTabFaviconNavigation("zeros-browser-own", "http://localhost:5173/");
  expect(publishBrowserTabFavicon("zeros-browser-own", "http://localhost:5173/", "data:image/png;base64,MACS")).toBe(true);
  let answer!: (servers: unknown) => void;
  there.servers = () => new Promise(done => { answer = done; });
  await mount();
  expect([host.querySelector("h2")!.textContent, host.querySelector("[aria-busy]")!.getAttribute("aria-label"), rows()]).toEqual(["Servers on studio-linux", "Checking for servers on studio-linux", []]);
  await act(async () => answer([SHOP, BOOK, BARE]));
  await flush();
  expect(rows()).toEqual(["Storefrontlocalhost:5173pnpm devRunning", "Storybooklocalhost:6006docsRunning", "localhost:8080Running"]);
  expect([host.querySelectorAll("section img").length, host.querySelector("section h2")!.parentElement!.querySelectorAll("button").length]).toEqual([0, 0]);
  expect([host.querySelector("[data-browser-computer]"), host.querySelector('[placeholder="Search or enter URL"]')]).toEqual([null, expect.anything()]);
  // Nothing on this Mac was asked what runs.
  expect(there.others.filter(command => /server|port/i.test(command))).toEqual([]);
});

it("opens the marked row from the empty address field", async () => {
  await mount();
  const field = host.querySelector<HTMLInputElement>('[aria-label="Browser URL"]')!, key = (name: string) => act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); }), marked = () => host.querySelector("[data-highlighted]")?.getAttribute("data-server-url");
  await act(async () => field.focus());
  expect(marked()).toBe("http://localhost:5173/");
  await key("ArrowDown");
  expect(marked()).toBe("http://localhost:6006/");
  await key("Enter");
  if (!field.value) await act(async () => field.form!.requestSubmit());
  await flush();
  expect(useWorkspaceStore.getState().workbenchByScope[folder]!.tabs[0]).toMatchObject({ type: "browser" });
  expect(field.value).toBe("http://localhost:6006/");
});

it("says that nothing runs only when that computer said so", async () => {
  const fails = async () => { throw new RemoteRefusedError("failed"); };
  there.servers = fails;
  await mount();
  expect(instead()).toEqual(FAILED);
  let answer!: (servers: unknown) => void;
  there.servers = () => new Promise(done => { answer = done; });
  await again();
  // It stays until there is an answer, and can't be pressed twice.
  expect([instead(), host.querySelector<HTMLButtonElement>('[data-slot="empty-state"] button')!.disabled]).toEqual([FAILED, true]);
  await act(async () => answer([]));
  await flush();
  expect([said(), instead()]).toEqual([expect.stringContaining("No servers running in this workspace"), null]);
  // What was so a moment ago isn't said beside that it can't be known now.
  there.servers = fails;
  await next();
  expect(instead()).toEqual(FAILED);
});

it("keeps what it knew when a later look fails, and follows what starts and stops", async () => {
  await mount();
  there.servers = async () => { throw new RemoteRefusedError("failed"); };
  await next();
  expect([rows().length, instead()]).toEqual([3, null]);
  there.servers = async () => [BOOK];
  await next();
  expect([rows(), instead()]).toEqual([["Storybooklocalhost:6006docsRunning"], null]);
});

it("waits for a computer that takes its time to say what runs, and asks once", async () => {
  let answer = (_servers: object[]) => {};
  there.servers = async () => { throw new RemoteRefusedError("failed"); };
  await mount();
  there.looks = 0;
  there.servers = () => new Promise(done => { answer = done; });
  await again();
  for (let count = 0; count < 5; count += 1) await next();
  expect(there.looks).toBe(1);
  await act(async () => answer([BOOK]));
  expect([rows(), instead()]).toEqual([["Storybooklocalhost:6006docsRunning"], null]);
});

it("tells who may open none why, without a list", async () => {
  there.servers = async () => { throw new RemoteRefusedError("full-terminal-required"); };
  await mount();
  expect(instead()).toEqual(["You need a full terminal on studio-linux to open its pages."]);
  there.servers = async () => { throw new RemoteRefusedError("isolation-unavailable"); };
  await next();
  expect(instead()).toEqual([REMOTE_AUTHORITY_REFUSALS["isolation-unavailable"]]);
});

it("looks for nothing while its computer is away or its tab isn't shown, and again when it's back", async () => {
  await mount();
  await reach({ connected: false, state: "relay-disconnected" });
  const looks = there.looks;
  expect(instead()).toEqual(["studio-linux is offline."]);
  await next();
  expect(there.looks).toBe(looks);
  await reach({ connected: true });
  expect([there.looks > looks, rows().length]).toEqual([true, 3]);
  // On its way back: what was there stays.
  await reach({ connected: false, recovering: true });
  expect(rows()).toHaveLength(3);
  await act(async () => root.unmount());
  root = createRoot(host);
  await reach({ connected: true });
  there.looks = 0;
  await mount(false);
  await next();
  expect(there.looks).toBe(0);
});

it("keeps the icon of a page there to its own tab", () => {
  showBrowserTabFavicon("zeros-browser-elsewhere:a", "http://localhost:5173/", "data:image/png;base64,THERES==");
  // A tab of this Mac's own page at the same address begins without one.
  expect([currentBrowserTabFavicon("zeros-browser-elsewhere:a"), beginBrowserTabFaviconNavigation("zeros-browser-own", "http://localhost:5173/")]).toEqual(["data:image/png;base64,THERES==", null]);
});
