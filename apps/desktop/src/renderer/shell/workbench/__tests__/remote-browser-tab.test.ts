// @vitest-environment jsdom
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { REMOTE_PAGE_EVENT, type RemotePageState } from "../../../../../shared/remote-pages";
import { browserFrameName } from "../../../features/browser/browser-frame-name";
import { publishNativeSurfaceOverlayIntent } from "../../../shared/ui/native-surface-overlay";
import { BrowserNoticeStack } from "../../../features/browser/browser-notice-stack";
import { browserNoticeTabHost, resetBrowserNoticesForTests } from "../../../features/browser/browser-notice-store";
import { useRemotePagePlace } from "../../../features/browser/use-remote-page";
import { notifyRemoteRouter, setRemoteRouter } from "../../../platform/bridge/remote-router";
import { TooltipProvider } from "../../../shared/ui/primitives";
import { useWorkspaceStore } from "../../../state/workspace-store";
import { WorkbenchTabContent } from "../tab-content";
import { createBrowserTab, defaultScopeFor, type WorkbenchTab } from "../tab-model";

// A page of another computer in its tab: main has the page, and this side only says where it lies and what it is about.

const native = vi.hoisted(() => ({
  asked: [] as Array<Record<string, unknown>>,
  /** Any other command to main. Those are for pages of this Mac. */
  others: [] as string[],
  answers: {} as Record<string, unknown>,
  listeners: new Map<string, Set<(payload: unknown) => void>>(),
  host: {} as { name: string; connected: boolean; recovering?: boolean; state: string | null; paused?: boolean },
}));
vi.mock("../../../platform/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/runtime")>()),
  nativeInvoke: async (command: string, args: Record<string, unknown> = {}) => {
    if (command !== "remote_hosts_page") { native.others.push(command); return { ok: true }; }
    native.asked.push(args);
    const answer = native.answers[args.do as string];
    return answer === undefined ? (args.do === "picture" ? "data:image/png;base64,AA" : true) : answer;
  },
  nativeListen: async (event: string, listener: (payload: unknown) => void) => {
    const set = native.listeners.get(event) ?? new Set();
    native.listeners.set(event, set.add(listener));
    return () => set.delete(listener);
  },
  isElectron: () => true,
  useNativeRuntime: () => ({ ready: true }),
}));
vi.mock("../../../platform/bridge/remote-host-bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/bridge/remote-host-bridge")>()),
  activeRemoteHostBridge: () => ({ host: () => native.host, connected: () => native.host.connected }),
}));
vi.mock("../../../features/agent/sessions-hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../features/agent/sessions-hooks")>()),
  useAgentSessions: () => ({}),
}));

const HOST = "11111111-1111-4111-8111-111111111111", WORKSPACE = "22222222-2222-4222-8222-222222222222";
const scope = remoteWorkspaceKey({ hostId: HOST, workspaceId: WORKSPACE }), CART = "http://localhost:5173/cart";
const place = { x: 400, y: 80, width: 1000, height: 500 };

let host: HTMLDivElement, root: Root, opens: boolean | undefined;
const flush = () => act(async () => { await new Promise(done => setImmediate(done)); });

async function mount(...urls: Array<string | undefined>) {
  setRemoteRouter({ opensPages: () => opens, connected: () => native.host.connected } as never);
  const tabs = urls.map(url => createBrowserTab(url ? { url } : {}));
  useWorkspaceStore.setState(state => ({ workbenchByScope: { ...state.workbenchByScope, [scope]: { ...defaultScopeFor(scope), tabs, activeId: tabs[0]!.id } } }) as never);
  function Tabs() {
    const { tabs, activeId } = useWorkspaceStore(state => state.workbenchByScope[scope]!);
    return tabs.filter(tab => tab.type === "browser").map(tab => createElement("div", { key: tab.id, "data-tab": tab.id },
      createElement(WorkbenchTabContent, { tab, active: tab.id === activeId, scope }),
      createElement(BrowserNoticeStack, { host: browserNoticeTabHost(scope, tab.id), hidden: tab.id !== activeId })));
  }
  await act(async () => root.render(createElement(TooltipProvider, null, createElement(Tabs))));
  await flush();
  const now = () => useWorkspaceStore.getState().workbenchByScope[scope]!, tab = tabs[0]!;
  return { tab, frame: browserFrameName(tab.id, scope), tabs: () => now().tabs.filter(tab => tab.type === "browser") as WorkbenchTab[], show: (id: string) => act(async () => useWorkspaceStore.getState().dispatch({ type: "ACTIVATE_WORKBENCH_TAB", id, scope })) };
}
const emit = async (event: string, payload: unknown) => { await act(async () => { for (const listener of [...native.listeners.get(event) ?? []]) listener(payload); }); await flush(); };
/** What main says of a page, from nothing on. */
const says = (tab: string, change: Partial<RemotePageState> = {}) => emit(REMOTE_PAGE_EVENT, { tab, url: CART, title: "Your cart", favicon: null, loading: false, arriving: false, stands: true, back: false, forward: false, failed: null, refused: null, holds: false, signIn: null, ...change });
/** Its computer's connection. */
const reach = async (change: Partial<typeof native.host>) => { Object.assign(native.host, { recovering: undefined, state: null }, change); await act(async () => notifyRemoteRouter()); await flush(); };
const away = () => reach({ connected: false, state: "relay-disconnected" });
const did = (...what: string[]) => native.asked.filter(({ do: it }) => what.includes(it as string));
/** Not what the frame hides behind a line of its own. */
const instead = () => host.querySelector("[data-remote-page-state]:not([inert] *)")?.textContent ?? null;
/** All that stands in place of the page is one globe over one sentence. */
const globe = () => { const state = host.querySelector('[data-slot="empty-state"]:not([inert] *)')!; return [[...state.querySelectorAll("svg")].map(icon => icon.classList.contains("lucide-globe")), state.querySelectorAll("p").length, state.querySelectorAll("button").length]; };
const button = (label: string) => [...host.querySelectorAll("button")].filter(node => !node.closest("[inert]")).find(node => (node.getAttribute("aria-label") ?? node.textContent) === label);
const press = async (label: string) => { await act(async () => button(label)!.click()); await flush(); };

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ ...place, left: place.x, top: place.y, right: 1400, bottom: 580, toJSON: () => ({}) });
  Object.assign(native, { asked: [], others: [], answers: {}, host: { name: "studio-linux", connected: true, state: null } });
  native.listeners.clear();
  opens = true;
  resetBrowserNoticesForTests();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  setRemoteRouter(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("opens its page in main for that computer and workspace, and shows what that says of it", async () => {
  const { tab, frame, tabs } = await mount(CART);
  expect(did("open")).toEqual([{ do: "open", tab: frame, hostId: HOST, workspaceId: WORKSPACE, url: CART }]);
  await says(frame, { url: "http://localhost:5173/pay", title: "Pay", back: true });
  expect(tabs()).toMatchObject([{ id: tab.id, url: "http://localhost:5173/pay", title: "Pay" }]);
  expect(host.querySelector<HTMLInputElement>('[aria-label="Browser URL"]')!.value).toBe("http://localhost:5173/pay");
  expect(host.querySelector("[data-browser-computer]")!.textContent).toBe("studio-linux");
  expect([button("Back")!.disabled, button("Forward")!.disabled]).toEqual([false, true]);
  // What another tab's page says isn't this one's.
  await says("zeros-browser-elsewhere:other", { title: "Other" });
  expect(tabs()[0]!.title).toBe("Pay");
  // Nothing of it is ever loaded in the window itself, where `localhost` is this Mac.
  expect([host.querySelector("iframe, webview"), native.others.filter(command => command.startsWith("browser:"))]).toEqual([null, []]);
  // Picking and noting don't exist there yet.
  expect([...host.querySelectorAll("button")].map(node => node.getAttribute("aria-label")).filter(label => /annotate|canvas/i.test(label ?? ""))).toEqual([]);
  await press("Reload");
  await press("Back");
  expect(did("reload", "back").map(({ do: it }) => it)).toEqual(["reload", "back"]);
  await act(async () => root.render(null));
  expect(native.asked.at(-1)).toEqual({ do: "close", tab: frame });
});

it("lays the page where its tab is, and puts it away before anything of the app shows there", async () => {
  const { tab, frame, tabs, show } = await mount(CART, "http://localhost:6006/");
  expect(did("show")).toEqual([]);
  await says(frame);
  expect(did("show").at(-1)).toEqual({ do: "show", tab: frame, bounds: place, scale: 1 });
  expect([...host.querySelectorAll("img")].length).toBe(0);
  // A menu opens: in the same event, so before it is drawn.
  native.asked.length = 0;
  const menu = document.createElement("div");
  menu.setAttribute("role", "menu");
  act(() => { publishNativeSurfaceOverlayIntent(true); expect([did("cover").length > 0, did("hide")]).toEqual([true, []]); document.body.append(menu); });
  await flush();
  expect(did("show")).toEqual([]);
  expect(host.querySelector("img")!.getAttribute("src")).toBe("data:image/png;base64,AA");
  await act(async () => { menu.remove(); publishNativeSurfaceOverlayIntent(false); });
  await flush();
  expect([did("show").length, host.querySelector("img")]).toEqual([1, null]);
  // Another tab comes to the front. This one's page goes on out of sight.
  native.asked.length = 0;
  await show(tabs()[1]!.id);
  expect([did("hide").at(-1), did("close")]).toEqual([{ do: "hide", tab: frame }, []]);
  await show(tab.id);
  expect(did("show").at(-1)).toMatchObject({ tab: frame });
});

it("draws a page that floats over the chat smaller, not narrower", async () => {
  function Float({ shown }: { shown: boolean }) {
    const hostRef = useRef<HTMLDivElement>(null);
    useRemotePagePlace({ tab: "float", shown, hostRef, width: 2_500 });
    return createElement("div", { ref: hostRef });
  }
  await act(async () => root.render(createElement(Float, { shown: true })));
  expect(native.asked).toEqual([{ do: "show", tab: "float", bounds: place, scale: 0.4 }]);
  // While it is dragged, the picture moves instead.
  await act(async () => root.render(createElement(Float, { shown: false })));
  expect(native.asked.at(-1)).toEqual({ do: "hide", tab: "float" });
});

it("keeps the page while the connection comes back, and loads it again after its computer was offline", async () => {
  const { frame } = await mount(CART), end = () => { const chip = host.querySelector("[data-browser-computer]")!; return [chip.textContent, chip.classList.contains("text-yellow-text"), chip.classList.contains("text-fg3")]; };
  await says(frame);
  await reach({ connected: false, recovering: true });
  expect([end(), instead(), did("hide")]).toEqual([["Reconnecting", true, false], null, []]);
  await reach({ connected: true });
  expect([end(), did("reload", "renew")]).toEqual([["studio-linux", false, true], []]);
  await away();
  expect([instead(), did("hide").length > 0]).toEqual(["studio-linux is offline. The page loads again when it’s back.", true]);
  // Nothing is tried on this Mac instead.
  expect([did("open").length, native.others.filter(command => command.startsWith("browser:"))]).toEqual([1, []]);
  await reach({ connected: true });
  // By itself: only the person's own Reload counts like a click.
  expect([instead(), did("reload", "renew").map(({ do: it }) => it)]).toEqual([null, ["renew"]]);
});

it("asks again, not all the time, for what its computer couldn't give while it was away", async () => {
  await away();
  const { frame } = await mount(CART);
  await says(frame, { stands: false, title: "", refused: { why: "offline" } });
  expect(instead()).toBe("studio-linux is offline. The page loads again when it’s back.");
  expect(did("again")).toEqual([]);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    await reach({ connected: true });
    expect([did("again").length, instead()]).toEqual([1, null]);
    await act(async () => { vi.advanceTimersByTime(6_000); });
    expect(did("again").length).toBe(3);
    await says(frame);
    await act(async () => { vi.advanceTimersByTime(60_000); });
    expect(did("again", "reload", "renew").length).toBe(3);
  } finally { vi.useRealTimers(); }
});

it("leaves a public site alone while the computer is away", async () => {
  const { frame } = await mount("https://docs.example/");
  await says(frame, { url: "https://docs.example/", title: "Docs" });
  await away();
  expect(instead()).toBeNull();
  await reach({ connected: true });
  expect(did("reload", "renew", "again")).toEqual([]);
});

it("stands a globe over one sentence in place of the page, whatever keeps it away", async () => {
  const { frame } = await mount(CART);
  for (const [why, words] of [["full-terminal-required", "You need a full terminal on studio-linux to open its pages."], ["paused", /^Previews are paused until .+\. Chats go on\.$/], ["address", "This address can’t be opened here."]] as const) {
    await says(frame, { stands: false, refused: { why, until: Date.now() + 60_000 } });
    expect([instead(), globe()]).toEqual([typeof words === "string" ? words : expect.stringMatching(words), [[true], 1, 0]]);
  }
  await away();
  expect([instead(), globe()]).toEqual(["studio-linux is offline. The page loads again when it’s back.", [[true], 1, 0]]);
});

it("says so when main can't take it, and doesn't stay loading", async () => {
  native.answers.open = false;
  await mount(CART);
  expect(instead()).toContain("Previews aren’t available on other computers yet");
  expect(button("Stop")).toBeUndefined();
});

it("says that it still loads only after a while, and only of what comes from that computer", async () => {
  const { frame } = await mount(CART), coming = { stands: false, title: "", loading: true, arriving: true };
  await says(frame);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const after = async (ms: number) => { await act(async () => { vi.advanceTimersByTime(ms); }); return host.textContent!.includes("Still loading from studio-linux…"); };
    await says(frame, coming);
    expect([await after(4_900), await after(200)]).toEqual([false, true]);
    expect(globe()).toEqual([[true], 1, 0]);
    await says(frame, { ...coming, url: "https://docs.example/" });
    expect(await after(10_000)).toBe(false);
  } finally { vi.useRealTimers(); }
});

it("opens a link to a page of that computer in a tab beside it, and nobody else's", async () => {
  const { frame, tabs } = await mount(CART);
  await says(frame);
  await emit("browser-frame-link", { frameName: "zeros-browser-elsewhere:other", url: "http://localhost:3000/" });
  expect(tabs()).toHaveLength(1);
  await emit("browser-frame-link", { frameName: frame, url: "http://localhost:6006/" });
  expect(tabs().map(tab => tab.url)).toEqual([CART, "http://localhost:6006/"]);
  expect(did("open").at(-1)).toMatchObject({ hostId: HOST, url: "http://localhost:6006/" });
});

it("asks before it leaves a page that may not be saved, and closes the tab when that was the question", async () => {
  const { frame, tabs } = await mount(CART);
  await says(frame, { holds: "page" });
  await press("Stay");
  await says(frame, { holds: false });
  await says(frame, { holds: "page" });
  await press("Leave");
  expect([did("stay", "leave").map(({ do: it }) => it), tabs().length]).toEqual([["stay", "leave"], 1]);
  await says(frame, { holds: false });
  await says(frame, { holds: "tab" });
  await press("Leave");
  expect(tabs()).toHaveLength(0);
});

it("trusts a certificate and signs in only in main, for that page's computer", async () => {
  const { frame } = await mount("https://localhost:5173/");
  await says(frame, { url: "https://localhost:5173/", stands: false, failed: -202 });
  await press("Continue anyway");
  expect(did("trust", "reload").map(({ do: it }) => it)).toEqual(["trust", "reload"]);
  await says(frame, { signIn: "http://localhost:5173" });
  await press("Sign in");
  const [name, word] = ["Username", "Password"].map(label => host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!);
  for (const [input, value] of [[name, "maya"], [word, "secret"]] as const) await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value); input!.dispatchEvent(new Event("input", { bubbles: true })); });
  await press("Sign in");
  expect(did("sign-in")).toEqual([{ do: "sign-in", tab: frame, origin: "http://localhost:5173", username: "maya", password: "secret" }]);
  expect(native.others.filter(command => command.startsWith("browser:"))).toEqual([]);
});

it("answers what a page wants of this Mac to its own computer's session", async () => {
  const { frame } = await mount(CART);
  await says(frame);
  await emit("browser-frame-permission", { id: "ask-1", origin: "http://localhost:5173", kinds: ["camera"], frameNames: [frame] });
  await press("Allow");
  expect(did("permission")).toEqual([{ do: "permission", id: "ask-1", allow: true, kinds: ["camera"] }]);
});

it("is blank while nothing is known of the computer, and keeps today's sentence for one that offers no pages", async () => {
  opens = undefined;
  await mount(CART);
  expect([native.asked, native.others.filter(command => command.startsWith("browser:")), host.querySelector("iframe"), instead()]).toEqual([[], [], null, null]);
  opens = false;
  await reach({ connected: true });
  expect(host.textContent).toContain("Previews aren’t available on other computers yet");
  expect(did("open")).toEqual([]);
  opens = true;
  await reach({ connected: true });
  expect(did("open")).toHaveLength(1);
});
