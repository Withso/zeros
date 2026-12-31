// @vitest-environment jsdom
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { REMOTE_PAGE_EVENT, REMOTE_PAGE_PICKER_EVENT, type RemotePageState } from "../../../../../shared/remote-pages";
import { clearPendingFileDeliveriesForTesting, hasPendingFileDelivery, registerLiveChatFileStager } from "../../../features/agent/composer-file-attachment-delivery";
import { annotateDraftFor, annotateNotesFor, resetAnnotateNotesForTesting, setAnnotateMultiEdit } from "../../../features/browser/annotate-notes-store";
import { browserFrameName } from "../../../features/browser/browser-frame-name";
import { browserFloatKey, dockBrowserTab, floatBrowserTab, registerBrowserFloatSlot } from "../../../features/browser/browser-float-store";
import { publishNativeSurfaceOverlayIntent } from "../../../shared/ui/native-surface-overlay";
import { BrowserNoticeStack } from "../../../features/browser/browser-notice-stack";
import { browserNoticeTabHost, resetBrowserNoticesForTests } from "../../../features/browser/browser-notice-store";
import { useRemotePagePlace } from "../../../features/browser/use-remote-page";
import { notifyRemoteRouter, setRemoteRouter } from "../../../platform/bridge/remote-router";
import { TooltipProvider } from "../../../shared/ui/primitives";
import { useWorkspaceStore } from "../../../state/workspace-store";
import { openPage } from "../open-page";
import { WorkbenchTabContent } from "../tab-content";
import { createBrowserTab, defaultScopeFor, type WorkbenchTab } from "../tab-model";

// A page of another computer in its tab: main has the page, and this side only says where it lies and what it is about.

const native = vi.hoisted(() => ({
  asked: [] as Array<Record<string, unknown>>,
  /** Any other command to main. Those are for pages of this Mac. */
  others: [] as string[],
  answers: {} as Record<string, unknown>,
  listeners: new Map<string, Set<(payload: unknown) => void>>(),
  host: {} as { name: string; connected: boolean; recovering?: boolean; state: string | null; paused?: boolean; grant?: object },
  takesFiles: true,
  /** The pictures that stood in the page's place, and what the picker marks on them. */
  stills: [] as unknown[],
  marks: [] as object[] | null,
  aside: false,
  /** Those that the window hasn't let go of. */
  held: new Set<unknown>(),
}));
const bridge = vi.hoisted(() => ({
  host: () => native.host, connected: () => native.host.connected, takesFiles: () => native.takesFiles, readTakesFiles: async () => native.takesFiles,
  rows: { subscribe: () => () => {}, view: () => [{ hostId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222", repository: { repositoryId: "web" } }] },
}));
vi.mock("../../../platform/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/runtime")>()),
  nativeInvoke: async (command: string, args: Record<string, unknown> = {}) => {
    if (command !== "remote_hosts_page") { native.others.push(command); return { ok: true }; }
    native.asked.push(args);
    if (args.do === "show") native.aside = args.aside === true;
    if (args.do === "still") {
      const { stills, marks, aside } = native;
      const given = native.answers.picture, picture = await (given === undefined ? "data:image/png;base64,AA" : given);
      if (!picture || (aside && !marks)) return null;
      return { number: stills.push(picture), ...(stills[args.than as number - 1] !== picture && { picture: new TextEncoder().encode(picture as string) }), ...(aside && { marks }), scroll: native.answers.scroll };
    }
    const given = native.answers[args.do as string], answer = typeof given === "function" ? given(args) : given;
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
  activeRemoteHostBridge: () => bridge,
}));
vi.mock("../../../features/agent/sessions-hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../features/agent/sessions-hooks")>()),
  useAgentSessions: () => ({}),
}));

const HOST = "11111111-1111-4111-8111-111111111111", WORKSPACE = "22222222-2222-4222-8222-222222222222";
const scope = remoteWorkspaceKey({ hostId: HOST, workspaceId: WORKSPACE }), CART = "http://localhost:5173/cart";
const CHAT = remoteScopedId({ hostId: HOST, workspaceId: WORKSPACE }, "33333333-3333-4333-8333-333333333333"), ANNOTATE = "Toggle Annotate Mode", LEAVE = "Leave Annotate mode";
const place = { x: 400, y: 80, width: 1000, height: 500 };

const PICTURE = "data:image/png;base64,iVBORw0KGgo=";

let host: HTMLDivElement, root: Root, opens: boolean | undefined;
/** Reading a picture takes three turns. */
const flush = () => act(async () => { for (let turn = 0; turn < 3; turn += 1) await new Promise(done => setImmediate(done)); });

async function mount(...urls: Array<string | undefined>) {
  setRemoteRouter({ opensPages: () => opens, connected: () => native.host.connected } as never);
  const tabs = urls.map(url => createBrowserTab(url ? { url } : {}));
  useWorkspaceStore.setState(state => ({ workbenchByScope: { ...state.workbenchByScope, [scope]: { ...defaultScopeFor(scope), tabs, activeId: tabs[0]!.id } } }) as never);
  function Tabs() {
    const { tabs, activeId } = useWorkspaceStore(state => state.workbenchByScope[scope]!);
    return tabs.filter(tab => tab.type === "browser").map(tab => createElement("div", { key: tab.id, "data-tab": tab.id, "aria-hidden": tab.id !== activeId, className: tab.id === activeId ? undefined : "invisible", ...(tab.id !== activeId && { inert: "" }) },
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
const says = (tab: string, change: Partial<RemotePageState> = {}) => emit(REMOTE_PAGE_EVENT, { tab, url: CART, title: "Your cart", favicon: null, loading: false, arriving: false, stands: true, back: false, forward: false, failed: null, refused: null, stopped: false, holds: false, signIn: null, loaded: 1, ...change });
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
  Object.defineProperties(Range.prototype, { getClientRects: { configurable: true, value: () => [] }, getBoundingClientRect: { configurable: true, value: () => new DOMRect() } });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ ...place, left: place.x, top: place.y, right: 1400, bottom: 580, toJSON: () => ({}) });
  Object.assign(native, { asked: [], others: [], stills: [], marks: [], aside: false, answers: { part: { dataUrl: PICTURE } }, takesFiles: true, host: { name: "studio-linux", connected: true, state: null, grant: { repositories: {} } } });
  native.listeners.clear();
  native.held.clear();
  // jsdom paints nothing. Its canvas says which picture is on it.
  vi.stubGlobal("createImageBitmap", async (blob: Blob) => {
    const shows = await new Promise(done => { const reader = new FileReader(); reader.onload = () => done(reader.result); reader.readAsText(blob); }), picture = { width: 2_000, height: 1_000, shows, close: () => native.held.delete(picture) };
    if (shows === "broken") throw new Error("broken");
    native.held.add(picture);
    return picture;
  });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) { return { drawImage: (picture: { shows: string }) => { expect(native.held).toContain(picture); this.setAttribute("src", picture.shows); } } as never; });
  opens = true;
  resetBrowserNoticesForTests();
  resetAnnotateNotesForTesting();
  clearPendingFileDeliveriesForTesting();
  useWorkspaceStore.setState({ activeChatId: CHAT, chats: [{ id: CHAT, folder: scope, title: "Free delivery" }] } as never);
  for (const [name, size] of [["clientWidth", 1_000], ["clientHeight", 500]] as const) vi.spyOn(HTMLElement.prototype, name, "get").mockReturnValue(size);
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
  // Canvas doesn't exist there.
  expect([...host.querySelectorAll("button")].map(node => node.getAttribute("aria-label")).filter(label => /annotate|canvas/i.test(label ?? ""))).toEqual([ANNOTATE]);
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

it("promises nothing for a page that the person stopped, and has it loaded when its address is pressed in the chat", async () => {
  const { frame, tabs } = await mount(CART), quiet = { stands: false, title: "", stopped: true };
  await says(frame, quiet);
  await away();
  expect(instead()).toBe("studio-linux is offline.");
  await reach({ connected: true });
  // Main knows whether it was stopped.
  await act(async () => { expect(openPage(scope, { url: CART })).toBe(true); });
  expect([did("visit"), tabs().length]).toEqual([[{ do: "visit", tab: frame }], 1]);
  // Without an address its tab only comes to the front, and another address has a tab of its own.
  await act(async () => { openPage(scope, {}); openPage(scope, { url: "http://localhost:6006/" }); });
  expect([did("visit").length, tabs().length]).toEqual([1, 2]);
  // Its own address again, in its tab, is asked for: what it says is true from there on.
  await away();
  await says(frame, { ...quiet, stopped: false, refused: { why: "offline" } });
  expect(instead()).toBe("studio-linux is offline. The page loads again when it’s back.");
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

// Annotate: the picker is in the page, which lies over the window. Its note is the app's own, so the page stands still under it.

const pick = (selector: string, change: object = {}) => ({ selector, tag: "h1", componentName: null, rect: { x: 40, y: 60, width: 200, height: 30 }, click: { x: 50, y: 70 }, altKey: false, hasShadowRoot: false, href: CART, colorIndex: 0, text: "Your cart", ...change });
const hears = (tab: string, op: string, more: object = {}, keys = true) => emit(REMOTE_PAGE_PICKER_EVENT, { tab, origin: "http://localhost:5173", keys, said: [JSON.stringify({ type: `zeros:picker:${op}`, ...more })] });
const picks = (tab: string, selector: string, change?: object) => hears(tab, "single-selected", { payload: pick(selector, change) });
/** What the app told the picker. */
const told = () => did("say").map(({ message }) => (message as { type: string }).type.slice("zeros:picker:".length));
const note = () => host.querySelector<HTMLElement>("[data-annotate-note]:not([aria-hidden]):not([inert] *)");
const writes = async (words: string) => { const field = note()!.querySelector<HTMLElement>("[contenteditable]")!; await act(async () => { field.append(document.createTextNode(words)); field.dispatchEvent(new InputEvent("input", { bubbles: true })); }); await flush(); };
/** ↑ in a note without words: the element around the one that is picked. */
const steps = async () => { await act(async () => { note()!.querySelector("[contenteditable]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true })); }); await flush(); };
const space = (type: "keydown" | "keyup") => act(async () => { document.body.dispatchEvent(new KeyboardEvent(type, { key: " ", bubbles: true })); });
const later = (ms: number) => act(async () => { await new Promise(done => setTimeout(done, ms)); });
/** Waits as long as this computer needs for it. */
const until = async (there: () => boolean) => { for (let turn = 0; turn < 200 && !there(); turn += 1) await later(20); expect(there()).toBe(true); };
/** Waits until nothing more is counted. */
const rests = async (count: () => number) => { for (let was = -1; was !== count();) { was = count(); await later(400); } };
/** What reached the box of the chat, in letters. */
async function staged() {
  const got: Array<[string, string]> = [], files: File[] = [];
  registerLiveChatFileStager(CHAT, delivery => { files.push(...delivery.files); return true; })();
  const words = (file: File) => new Promise<string>(done => { const reader = new FileReader(); reader.onload = () => done(String(reader.result)); reader.readAsText(file); });
  for (const file of files) got.push([file.name, file.type.startsWith("text/") ? await words(file) : file.type]);
  return got;
}
async function annotates(...urls: string[]) {
  const at = await mount(CART, ...urls);
  await says(at.frame);
  await press(ANNOTATE);
  /** In its place, over the window. */
  return { ...at, shown: () => { const last = did("show", "hide").at(-1); return last?.do === "show" && !last.aside; } };
}
const pointer = (type: string, x: number, y: number, target: Element = document.body, more: MouseEventInit = {}) => act(async () => { target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, ...more })); });
const picture = () => host.querySelector("[data-browser-page-picture]")!;
/** From one point to another, in the page's own pixels, and let go there. */
const drags = async (target: Element, [x, y]: [number, number], [toX, toY]: [number, number], lets = true) => {
  await pointer("pointerdown", 400 + x, 80 + y, target);
  await pointer("pointermove", 400 + (x + toX) / 2, 80 + (y + toY) / 2, target);
  await pointer("pointermove", 400 + toX, 80 + toY, target);
  if (lets) await pointer("pointerup", 400 + toX, 80 + toY, target);
  await flush();
};
const pressBeside = () => drags(picture(), [500, 320], [502, 321]);

it("puts a note on a picked element into the chat with its picture, while the page stands still", async () => {
  const { frame, shown } = await annotates();
  expect([told().includes("activate"), did("inject").length, shown()]).toEqual([true, 1, true]);
  let give = (_picture: string) => {};
  native.answers.picture = new Promise(done => { give = done; });
  await picks(frame, "#title");
  // Until its picture is there, the page is.
  expect([note() !== null, shown(), host.querySelector("[data-browser-page-picture]")]).toEqual([true, true, null]);
  give("data:image/png;base64,STILL");
  await flush();
  const still = () => host.querySelector("[data-browser-page-picture]")?.getAttribute("src");
  expect([shown(), still()]).toEqual([false, "data:image/png;base64,STILL"]);
  // It only stands aside: out of the window it would draw nothing any more.
  expect([did("hide"), did("show").at(-1), did("still").at(-1)]).toEqual([[], { do: "show", tab: frame, bounds: { x: 400, y: 80, width: 1000, height: 500 }, scale: 1, aside: true }, { do: "still", tab: frame, than: 1 }]);
  expect(did("part")).toEqual([{ do: "part", tab: frame, rect: { x: 40, y: 60, width: 200, height: 30 }, fit: false }]);
  await writes("Make it larger");
  await press("Add to chat");
  expect([note(), shown()]).toEqual([null, true]);
  // The picture stays under the page until that is back.
  expect(still()).toBe("data:image/png;base64,STILL");
  await act(async () => { await new Promise(done => setTimeout(done, 200)); });
  expect(still()).toBeUndefined();
  const [image, words] = await staged();
  expect(image![1]).toBe("image/png");
  expect([words![1].includes("Make it larger"), words![1].includes("#title"), words![1].includes(CART)]).toEqual([true, true, true]);
  // Only what the person sends: agents' tools never read what is picked there.
  expect(useWorkspaceStore.getState().browserPickerSelection ?? null).toBeNull();
});

it("collects ⇧ picks in the live page, and opens the note when ⇧ is up", async () => {
  const { frame, shown } = await annotates();
  await hears(frame, "picks-changed", { reason: "toggle", active: 0, picks: [pick("#title")] });
  await hears(frame, "picks-changed", { reason: "toggle", active: 1, picks: [pick("#title"), pick("#total", { colorIndex: 1 })] });
  expect([note(), shown()]).toEqual([null, true]);
  await hears(frame, "batch-selected", { elements: [pick("#title"), pick("#total", { colorIndex: 1, rect: { x: 40, y: 200, width: 90, height: 20 } })], click: { x: 1, y: 1 } });
  expect([note() !== null, shown(), did("part").length]).toEqual([true, false, 2]);
});

it("shows in the still page what its picker marks, and gives the live one to who holds Space", async () => {
  const { frame, shown } = await annotates(), still = () => host.querySelector("[data-browser-page-picture]")!.getAttribute("src");
  await picks(frame, "#title");
  native.answers.picture = "data:image/png;base64,MOVED";
  await steps();
  await hears(frame, "picks-changed", { reason: "move", active: 0, picks: [pick("#row", { tag: "div" })] });
  await later(300);
  expect([note()!.textContent!.includes("div"), still(), shown()]).toEqual([true, "data:image/png;base64,MOVED", false]);
  // While one is taken the page may change again.
  const gives: ((picture: string) => void)[] = [];
  native.answers.picture = undefined;
  Object.defineProperty(native.answers, "picture", { configurable: true, get: () => new Promise(done => gives.push(done)) });
  await later(300);
  for (const selector of ["#a", "#b", "#c"]) await hears(frame, "picks-changed", { reason: "move", active: 0, picks: [pick(selector)] });
  expect(gives).toHaveLength(1);
  gives[0]!("data:image/png;base64,ONE");
  await flush();
  expect([gives.length, still()]).toEqual([1, "data:image/png;base64,ONE"]);
  await later(300);
  expect(gives).toHaveLength(2);
  gives[1]!("data:image/png;base64,TWO");
  await flush();
  expect([gives.length, still()]).toEqual([2, "data:image/png;base64,TWO"]);
  await space("keydown");
  expect([shown(), note() !== null, told().at(-1)]).toEqual([true, true, "space-hold"]);
  await space("keyup");
  gives.at(-1)!("data:image/png;base64,THREE");
  await flush();
  expect([shown(), still(), note() !== null]).toEqual([false, "data:image/png;base64,THREE", true]);
});

it("takes few pictures of a page that stands still, and none that nobody sees", async () => {
  const { tab, tabs, frame, show } = await annotates("http://localhost:6006/"), pictures = () => did("still").length;
  await picks(frame, "#title");
  native.asked.length = 0;
  const began = performance.now();
  // Each time it says that its picker is new, it is told what to mark.
  const marks = async (times: number) => { for (let count = 0; count < times; count += 1) { await hears(frame, "ready"); await later(5); } };
  await marks(100);
  const most = 1 + (performance.now() - began) / 250;
  expect([pictures() > 0, pictures() <= most]).toEqual([true, true]);
  await later(300);
  await show(tabs()[1]!.id);
  native.asked.length = 0;
  await marks(20);
  await later(300);
  expect(pictures()).toBe(0);
  // Seen again it's shown as it is now.
  await show(tab.id);
  await until(() => pictures() > 0);
  await later(300);
  expect(pictures()).toBe(1);
  // The same goes for a window that nobody sees.
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  await marks(3);
  expect(pictures()).toBe(1);
  hidden.mockReturnValue(false);
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(pictures()).toBe(2);
});

it("lets go of each picture as soon as the next one is there", async () => {
  const { frame } = await framed(), shows = () => [native.held.size, picture()?.getAttribute("src"), (picture() as HTMLCanvasElement | null)?.width];
  await later(300);
  for (const name of ["ONE", "TWO", "THREE"]) {
    turns(name);
    await hears(frame, "page-scroll", { x: 0, y: 0 });
    await later(300);
    expect(shows()).toEqual([1, `data:image/png;base64,${name}`, 2_000]);
  }
  // Under a hand two: the one that shows, and the last that came.
  await drags(picture(), [500, 300], [600, 400], false);
  for (const name of ["FOUR", "FIVE"]) { turns(name); await hears(frame, "page-scroll", { x: 0, y: 0 }); await later(300); }
  expect(shows()).toEqual([2, "data:image/png;base64,THREE", 2_000]);
  await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  await flush();
  expect(shows()).toEqual([1, "data:image/png;base64,FIVE", 2_000]);
  // One that nobody can read leaves the one before.
  native.answers.picture = "broken";
  await hears(frame, "page-scroll", { x: 0, y: 0 });
  await later(300);
  expect(shows()).toEqual([1, "data:image/png;base64,FIVE", 2_000]);
  await space("keydown");
  await later(200);
  expect(shows().slice(0, 2)).toEqual([0, undefined]);
  await space("keyup");
});

it("shows the pins as they are once the page has marked them, and nothing it marks unasked", async () => {
  const { frame } = await changes(""), pictures = () => did("still").length;
  await rests(pictures);
  const marked = pictures();
  await hears(frame, "pins-status", { pins: [] });
  await until(() => pictures() > marked);
  await later(1_000);
  await hears(frame, "pins-status", { pins: [] });
  await later(300);
  expect(pictures()).toBe(marked + 1);
});

it("takes few pictures of a page that goes on loading something", async () => {
  const { frame } = await mount(CART), pictures = () => did("picture").length;
  // A clock of its own: on a slow computer the last wait was over before the page had changed.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    const passes = (ms: number) => act(async () => { vi.advanceTimersByTime(ms); });
    for (let count = 0; count < 60; count += 1) { await says(frame, { loading: count % 2 === 0 }); await passes(5); }
    await says(frame, { url: "http://localhost:5173/pay" });
    // 300 ms have passed: one at once, and one 250 ms later.
    expect(pictures()).toBe(2);
    await passes(190);
    expect(pictures()).toBe(2);
    // The last one is of what is there now.
    await passes(20);
    expect(pictures()).toBe(3);
    await passes(1_000);
    expect(pictures()).toBe(3);
  } finally { vi.useRealTimers(); }
});

it("hears of a page that stands still only what was asked of it", async () => {
  const { frame, shown } = await changes(""), [saved] = annotateNotesFor(scope), words = note()!.textContent, pictures = did("still").length;
  await press("Save note");
  await picks(frame, "#total", { tag: "b" });
  const before = note()!.textContent, taken = did("still").length;
  expect([before === words, taken > pictures]).toEqual([false, true]);
  const rect = { x: 100, y: 100, width: 20, height: 20 };
  for (const [op, more] of [
    ["single-selected", { payload: pick("#a", { tag: "i" }) }], ["batch-selected", { elements: [pick("#a", { tag: "i" })], click: { x: 1, y: 1 } }],
    ["picks-changed", { reason: "resolved", active: -1, picks: [] }], ["picks-changed", { reason: "toggle", active: 0, picks: [pick("#a", { tag: "i" })] }],
    ["pin-hover", { id: saved!.id, rect }], ["pin-click", { id: saved!.id, rect }], ["space-held", { held: true }], ["exited", {}],
    ["region-drag", { phase: "move", rect: LAMP, scroll: { x: 0, y: 0 } }], ["region-drag", { phase: "end", rect: LAMP, scroll: { x: 0, y: 0 } }],
  ] as const) {
    await hears(frame, op, more);
    expect([frames(), host.querySelector("[data-annotate-region-draft]")]).toEqual([[], null]);
    expect([op, note()?.textContent, host.querySelector("[data-annotate-pin-preview]"), button(LEAVE) !== undefined, shown(), did("still").length]).toEqual([op, before, null, true, false, taken]);
  }
  await steps();
  expect(told().at(-1)).toBe("move-pick");
  await hears(frame, "picks-changed", { reason: "move", active: 0, picks: [pick("#row", { tag: "div" })] });
  expect(note()!.textContent).toContain("div");
  // An answer that comes much later is none.
  await later(1_050);
  await hears(frame, "picks-changed", { reason: "move", active: 0, picks: [pick("#row", { tag: "span" })] });
  expect(note()!.textContent).not.toContain("span");
  // Space gives the page back, and with it its word.
  await space("keydown");
  await hears(frame, "exited");
  expect([note(), button(LEAVE)]).toEqual([null, undefined]);
  await space("keyup");
});

it("sends where a part stands now, also when the page moved it behind the picture", async () => {
  const { frame } = await annotates();
  await picks(frame, "#title");
  await writes("Make it larger");
  await drags(picture(), [500, 300], [700, 400]);
  await readies(frame, [{ selector: "#lamp", tag: "img", text: "" }]);
  await later(1_050);
  await rests(() => did("still").length);
  const [taken, boxes, count] = [did("still").length, frames(), host.querySelectorAll("[data-annotate-pill]").length];
  // It counts for this part only, and only as its place.
  for (const other of [{ reason: "resolved", picks: [] }, { reason: "resolved", picks: [pick("#a", { tag: "i" })] }, { reason: "click", picks: [pick("#a")] }])
    await hears(frame, "picks-changed", { active: 0, ...other });
  await hears(frame, "picks-changed", { reason: "resolved", active: 0, picks: [pick("main > h1:nth-of-type(2)", { rect: { x: 40, y: 260, width: 200, height: 30 } })] });
  expect([did("still").length, frames(), host.querySelectorAll("[data-annotate-pill]").length]).toEqual([taken, boxes, count]);
  await press("Add to chat");
  const words = (await staged()).find(([name]) => /\.(md|txt)$/.test(name))![1];
  expect([words.includes("selector: main > h1:nth-of-type(2)"), words.includes("#title"), words.includes("#a"), words.includes("Region 200 × 100")]).toEqual([true, false, false, true]);
});

it("takes the picture of a part where it stands in the page that loaded again, however long that page took to say so", async () => {
  const { frame } = await annotates(), parts = () => did("part").map(({ rect }) => (rect as { y: number }).y), stills = () => did("still").length;
  await picks(frame, "#title");
  await writes("Make it larger");
  await says(frame, { loaded: 7 });
  await rests(stills);
  await later(1_050);
  native.asked.length = 0;
  const stands = (y: number, selector: string) => hears(frame, "picks-changed", { reason: "resolved", active: 0, picks: [pick(selector, { rect: { x: 40, y, width: 200, height: 30 } })] });
  await stands(260, "main > h1:nth-of-type(2)");
  await rests(stills);
  // The picture in the page's place shows it there as well.
  expect([parts(), stills() > 0]).toEqual([[260], true]);
  // That was the answer. What the page says after it changes the place only.
  const taken = stills();
  await later(1_050);
  await stands(300, "main > h1:nth-of-type(3)");
  await rests(stills);
  expect([parts(), stills()]).toEqual([[260], taken]);
  await press("Add to chat");
  expect((await staged()).find(([name]) => /\.(md|txt)$/.test(name))![1]).toContain("selector: main > h1:nth-of-type(3)");
});

it.each([false, true])("leaves an open note to the page it was made on, and asks that one again once it is back (back: %s)", async (back) => {
  const { frame } = await annotates(), shop = "http://localhost:5173/shop";
  const at = (selector: string, page: string) => hears(frame, "picks-changed", { reason: "resolved", active: 0, picks: [pick(selector, { href: page, mark: 1 })], page });
  const sought = () => did("say").map(({ message }) => message as { type: string; picks: Array<{ selector: string }> }).filter(({ type }) => type === "zeros:picker:set-picks").map(({ picks }) => picks.map(({ selector }) => selector));
  await picks(frame, "#title", { mark: 1 });
  await writes("Make it larger");
  // With Space the person goes on in the page, which loads nothing. Its row 4 reads the same.
  await space("keydown");
  await at("tr:nth-of-type(4) > h1", shop);
  await says(frame, { url: shop });
  await space("keyup");
  await at("tr:nth-of-type(4) > h1", shop);
  await rests(() => did("still").length);
  native.asked.length = 0;
  if (back) {
    await says(frame, { url: CART });
    expect(sought()).toEqual([["#title"]]);
    await at("main > h1:nth-of-type(2)", CART);
    await rests(() => did("still").length);
  }
  expect(note()!.querySelectorAll("[data-annotate-pill] svg")).toHaveLength(0);
  await press("Add to chat");
  const words = (await staged()).find(([name]) => /\.(md|txt)$/.test(name))![1];
  expect(words.split("\n").map(line => line.trim()).filter(line => /^(selector|url|note):/.test(line))).toEqual(back
    ? ["selector: main > h1:nth-of-type(2)", `url: ${CART}`] : ["selector: #title", `url: ${CART}`, "note: place noted earlier, not checked again"]);
});

it("knows a part of a saved note that went behind the picture as gone", async () => {
  const { frame } = await changes("");
  await rests(() => did("still").length);
  const taken = did("still").length, asks = did("say").map(({ message }) => message as { type: string; pins?: Array<{ id: string }> }).filter(({ type }) => type === "zeros:picker:set-pins");
  await later(1_050);
  await hears(frame, "pins-status", { pins: asks.at(-1)!.pins!.map(({ id }) => ({ id, found: false, places: [null] })) });
  expect([note()!.querySelectorAll("[data-annotate-pill] svg").length, did("still").length]).toEqual([1, taken]);
});

it("picks what the person presses beside a note, and gives the page back with Escape. The words stay", async () => {
  const { frame, shown } = await annotates();
  await picks(frame, "#title");
  await writes("Make it larger");
  expect(shown()).toBe(false);
  await pressBeside();
  expect([did("say").at(-1), note() !== null, shown()]).toEqual([{ do: "say", tab: frame, message: { type: "zeros:picker:press-at", x: 500, y: 320, shift: false, alt: false, still: 2 } }, true, false]);
  await picks(frame, "#total", { tag: "strong", colorIndex: 1 });
  expect([note()!.textContent!.includes("Make it larger"), note()!.textContent!.includes("strong"), shown()]).toEqual([true, true, false]);
  // With ⇧ the picks go into the note once it is up, however long that takes.
  await later(1_050);
  await pointer("pointerdown", 900, 400, picture(), { shiftKey: true });
  await pointer("pointerup", 900, 400, picture(), { shiftKey: true });
  expect(did("say").at(-1)!.message).toMatchObject({ x: 500, y: 320, shift: true });
  const both = [pick("#total", { tag: "strong", colorIndex: 1 }), pick("#price", { tag: "em", colorIndex: 2 })];
  await later(1_050);
  await hears(frame, "batch-selected", { elements: both, click: { x: 50, y: 70 } });
  expect(note()!.textContent).not.toContain("em");
  const lift = () => act(async () => { window.dispatchEvent(new KeyboardEvent("keyup", { key: "Shift" })); });
  await lift();
  await hears(frame, "batch-selected", { elements: both, click: { x: 50, y: 70 } });
  expect([note()!.textContent!.includes("em"), told().at(-1)]).toEqual([true, "flush-batch"]);
  // A capital letter in the note is no question.
  await later(1_050);
  await lift();
  await hears(frame, "batch-selected", { elements: [pick("#a", { tag: "sup" })], click: { x: 50, y: 70 } });
  expect(note()!.textContent).not.toContain("sup");
  await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  await flush();
  expect([note(), shown(), told().includes("clear-selections")]).toEqual([null, true, false]);
  await picks(frame, "#price", { colorIndex: 0 });
  expect([note()!.textContent!.includes("Make it larger"), shown()]).toEqual([true, false]);
});

it("shows a saved note at its pin for as long as the pointer is there, and opens it with a press", async () => {
  setAnnotateMultiEdit(true);
  const { frame, shown } = await annotates();
  await picks(frame, "#title");
  await writes("Make it larger");
  await press("Save note");
  const [saved] = annotateNotesFor(scope), rect = { x: 100, y: 100, width: 20, height: 20 };
  expect(did("say").at(-1)).toMatchObject({ message: { type: "zeros:picker:set-pins", pins: [{ id: saved!.id, number: 1 }] } });
  const preview = () => host.querySelector("[data-annotate-pin-preview]");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await hears(frame, "pin-hover", { id: saved!.id, rect });
    expect([preview() !== null, shown()]).toEqual([true, false]);
    // The page went out of sight, so for it the pointer is gone. It isn't.
    await hears(frame, "pin-hover", { id: null });
    await pointer("pointermove", 400 + 110, 80 + 110);
    await act(async () => { vi.advanceTimersByTime(1_000); });
    expect(preview()).not.toBeNull();
    // Away, but on to the preview.
    await pointer("pointermove", 400 + 130, 80 + 110);
    await pointer("pointermove", 400 + 140, 80 + 110, preview()!);
    await act(async () => { vi.advanceTimersByTime(1_000); });
    expect(preview()).not.toBeNull();
    await pointer("pointermove", 400 + 600, 80 + 400);
    await pointer("pointermove", 400 + 610, 80 + 400);
    await act(async () => { vi.advanceTimersByTime(250); });
    expect([preview(), shown()]).toEqual([null, true]);
    // Off the window altogether.
    await hears(frame, "pin-hover", { id: saved!.id, rect });
    await pointer("pointermove", 400 + 110, 80 + 110);
    await pointer("pointerleave", 0, 0, document.documentElement);
    await act(async () => { vi.advanceTimersByTime(250); });
    expect([preview(), shown()]).toEqual([null, true]);
    await hears(frame, "pin-hover", { id: saved!.id, rect });
    await pointer("pointerdown", 400 + 110, 80 + 110, host.querySelector("[data-browser-page-picture]")!);
  } finally { vi.useRealTimers(); }
  await flush();
  expect([note()!.getAttribute("aria-label"), shown()]).toEqual(["Note 1", false]);
  // An old one takes in what is pressed beside it as well.
  await pressBeside();
  expect([told().at(-1), note() !== null]).toEqual(["press-at", true]);
  // With a new note open, a press on its pin opens it, as in the live page.
  await act(async () => { note()!.querySelector("[contenteditable]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  await picks(frame, "#total");
  expect(note()!.getAttribute("aria-label")).not.toBe("Note 1");
  await pressBeside();
  await hears(frame, "pin-click", { id: saved!.id, rect });
  expect(note()!.getAttribute("aria-label")).toBe("Note 1");
});

it("leaves a note open when its page loads anew, goes away, or the person may not open it any more, and looks for its element", async () => {
  const { frame, shown } = await annotates();
  await picks(frame, "#title");
  await writes("words");
  for (const [index, happens] of [
    () => says(frame, { loading: true, arriving: true }),
    // So quickly that nobody saw it go.
    () => says(frame, { loaded: 7 }),
    // Its computer is away, and then what stood of it goes.
    async () => {
      await away();
      expect([note()!.textContent!.includes("words"), instead() !== null, shown()]).toEqual([true, true, false]);
      await says(frame, { stands: false, refused: { why: "offline" }, loaded: 0 });
    },
    () => says(frame, { stands: false, refused: { why: "full-terminal-required" }, loaded: 0 }),
  ].entries()) {
    native.asked.length = 0;
    await happens();
    await writes(` and ${index}`);
    await reach({ connected: true });
    await says(frame, { loaded: index + 20 });
    expect([told().filter(op => op === "activate" || op === "set-picks").slice(-2), button(LEAVE) !== undefined, shown()]).toEqual([["activate", "set-picks"], true, false]);
    // The page stands still under the note. It is heard on what it was asked.
    await hears(frame, "picks-changed", { reason: "resolved", active: 0, picks: [pick("#title", { missing: index === 3 })] });
    expect(note()!.textContent).toContain(`and ${index}`);
  }
  // The last time it wasn't there any more, and its pill says so.
  expect([note()!.querySelectorAll("[data-annotate-pill]").length, note()!.querySelectorAll("[data-annotate-pill] svg").length, note()!.textContent]).toEqual([1, 1, expect.stringContaining("words and 0 and 1 and 2 and 3")]);
  await press(LEAVE);
  expect(JSON.stringify(annotateDraftFor(scope, CART)?.segments)).toContain("and 3");
});

/** A saved note, open and changed. */
async function changes(words: string, ...urls: string[]) {
  setAnnotateMultiEdit(true);
  const at = await annotates(...urls);
  await picks(at.frame, "#title");
  await writes("Make it larger");
  await press("Save note");
  const [saved] = annotateNotesFor(scope);
  await hears(at.frame, "pin-click", { id: saved!.id, rect: { x: 100, y: 100, width: 20, height: 20 } });
  await writes(words);
  return at;
}
const saves = () => annotateNotesFor(scope).map(({ segments }) => segments.map(part => part.type === "text" ? part.text : "").join("").replace(/\s+/g, " ").trim());

it("leaves a saved note that is being changed open while its page is away, as in this Mac's own tabs", async () => {
  const { frame, shown } = await changes(" and blue");
  for (const [index, goes] of [
    () => away(),
    () => says(frame, { stands: false, refused: { why: "full-terminal-required" }, loaded: 0 }),
    () => says(frame, { stands: false, failed: -102, loaded: 0 }),
    () => says(frame, { arriving: true, loading: true, stands: false, loaded: 0 }),
  ].entries()) {
    await goes();
    expect([note()!.textContent!.includes("and blue"), shown()]).toEqual([true, false]);
    // What stands under the note is the page that came, and not the one that went.
    native.answers.picture = `data:image/png;base64,ANEW${index}`;
    await reach({ connected: true });
    await says(frame, { loaded: index + 2 });
    expect(host.querySelector("[data-browser-page-picture]")!.getAttribute("src")).toBe(native.answers.picture);
    expect([note()!.textContent!.includes("Make it larger and blue"), saves(), shown()]).toEqual([true, ["Make it larger"], false]);
  }
  await press("Save note");
  expect([note(), saves(), shown()]).toEqual([null, ["Make it larger and blue"], true]);
});

it("puts a pin's preview away with its page", async () => {
  const { frame } = await changes("");
  await press("Save note");
  const [saved] = annotateNotesFor(scope), preview = () => host.querySelector("[data-annotate-pin-preview]");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await hears(frame, "pin-hover", { id: saved!.id, rect: { x: 100, y: 100, width: 20, height: 20 } });
    expect(preview()).not.toBeNull();
    await away();
    await act(async () => { vi.advanceTimersByTime(250); });
    expect([preview(), button(LEAVE) !== undefined]).toEqual([null, true]);
  } finally { vi.useRealTimers(); }
});

it("has the changed words of a saved note again after Annotate went off by itself", async () => {
  const { tab, frame } = await changes(" and blue"), key = browserFloatKey(scope, tab.id), slot = document.body.appendChild(document.createElement("div"));
  const rights = (web: string[]) => reach({ connected: true, grant: { repositories: { web } } });
  for (const [ends, again] of [
    [async () => { await act(async () => { floatBrowserTab({ scope, tabId: tab.id, viewport: null }); registerBrowserFloatSlot(key, slot); }); await flush(); }, async () => { await act(async () => { dockBrowserTab(key); registerBrowserFloatSlot(key, null); }); await flush(); }],
    [() => rights(["read", "terminal"]), () => rights(["read", "terminal", "run-agent"])],
    // The page itself says so, while Space gives it back.
    [async () => { await space("keydown"); await hears(frame, "exited"); await space("keyup"); }, async () => {}],
  ] as const) {
    native.asked.length = 0;
    await ends();
    expect([note(), button(LEAVE), told().filter(op => op === "activate" || op === "deactivate").at(-1), saves()]).toEqual([null, undefined, "deactivate", ["Make it larger"]]);
    await again();
    // It doesn't begin again without the person.
    expect(button(LEAVE)).toBeUndefined();
    await press(ANNOTATE);
    expect(note()!.textContent).toContain("Make it larger and blue");
  }
  // Its tab was put away meanwhile, with the workspace for one.
  await act(async () => root.render(null));
  const { frame: other } = await mount(CART);
  await says(other);
  await press(ANNOTATE);
  expect(note()!.textContent).toContain("Make it larger and blue");
  // Put aside by the person they are gone, as today.
  await act(async () => { note()!.querySelector("[contenteditable]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  await flush();
  await press(LEAVE);
  await press(ANNOTATE);
  expect([note(), saves()]).toEqual([null, ["Make it larger"]]);
  slot.remove();
});

it("doesn't open a saved note again that wasn't changed", async () => {
  await changes("");
  await press(LEAVE);
  await press(ANNOTATE);
  expect([note(), saves()]).toEqual([null, ["Make it larger"]]);
});

// A frame over a part of the page. The first one is drawn in the live page, whose picker says where it is.

/** Where the frames are, as the app draws them over the picture. */
const frames = () => [...host.querySelectorAll<HTMLElement>("[data-annotate-region]")].map(({ style }) => [style.left, style.top, style.width, style.height].map(parseFloat));
/** Its picker takes its own marks away, and says what is there. */
const readies = async (tab: string, elements: object[] = []) => {
  await act(async () => { await new Promise(done => setTimeout(done, 50)); });
  const asks = did("say").map(({ message }) => message as { type: string; requestId?: string }).filter(({ type }) => type === "zeros:picker:capture-prepare");
  await hears(tab, "capture-ready", { requestId: asks.at(-1)!.requestId, elements });
};
const drag = (tab: string, phase: string, rect: object, scroll = { x: 0, y: 0 }) => hears(tab, "region-drag", { phase, rect, scroll });
const LAMP = { x: 100, y: 60, width: 300, height: 200 };
async function framed(...urls: string[]) {
  const at = await annotates(...urls);
  await drag(at.frame, "move", { ...LAMP, width: 200 });
  await drag(at.frame, "end", LAMP);
  await readies(at.frame, [{ selector: "#lamp", tag: "img", text: "" }]);
  return at;
}

it("frames a part of the page for a note, which goes to the chat as a picture", async () => {
  const { frame, shown } = await annotates();
  // Its page lies over the app, so its picker draws the frame while it grows, and is told how.
  expect(did("say").map(({ message }) => message as { type: string; dragSize?: object }).find(({ type }) => type === "zeros:picker:activate")!.dragSize).toHaveProperty("color");
  await drag(frame, "move", { ...LAMP, width: 200 });
  expect([note(), shown(), did("part")]).toEqual([null, true, []]);
  await drag(frame, "end", LAMP);
  // Now the app has it: over the still page, before its note is there.
  expect([shown(), frames(), note(), picture() !== null]).toEqual([false, [[100, 60, 300, 200]], null, true]);
  await readies(frame, [{ selector: "#lamp", tag: "img", text: "" }]);
  expect([did("part").at(-1), note() !== null, told().at(-1)]).toEqual([{ do: "part", tab: frame, rect: LAMP, fit: true, still: 2 }, true, "capture-done"]);
  // The keys of its tools work in the page only while a frame is there.
  expect(did("say").map(({ message }) => message).filter(message => (message as { type: string }).type === "zeros:picker:set-regions").at(-1)).toMatchObject({ live: 1 });
  await writes("Make it larger");
  await press("Add to chat");
  expect([note(), frames(), shown()]).toEqual([null, [], true]);
  const [image, words] = await staged();
  expect([image, words![1].includes("Make it larger"), words![1].includes("#lamp"), words![1].includes("300")]).toEqual([["region-1.png", "image/png"], true, true, true]);
});

it("moves a frame and draws in it while the page stands still", async () => {
  const { frame, shown } = await framed(), region = () => host.querySelector("[data-annotate-region]")!;
  await drags(region(), [150, 100], [190, 130]);
  expect(frames()).toEqual([[140, 90, 300, 200]]);
  await readies(frame);
  expect([did("part").at(-1)!.rect, note() !== null, shown()]).toEqual([{ ...LAMP, x: 140, y: 90 }, true, false]);
  await press("Rectangle");
  await drags(region(), [20, 20], [120, 90]);
  expect([region().querySelectorAll("path").length, frames(), note() !== null]).toEqual([1, [[140, 90, 300, 200]], true]);
  await press("Undo");
  expect(region().querySelectorAll("path").length).toBe(0);
});

it("frames another part in the still picture for the same note", async () => {
  const { frame, shown } = await framed();
  Object.assign(native.answers, { picture: "data:image/png;base64,FURTHER", scroll: { x: 0, y: 40 } });
  await hears(frame, "page-scroll", { x: 0, y: 40 });
  await later(300);
  expect(frames()).toEqual([[100, 20, 300, 200]]);
  native.asked.length = 0;
  await pointer("pointerdown", 400 + 700, 80 + 400, picture());
  await pointer("pointermove", 400 + 600, 80 + 300, picture());
  const draft = host.querySelector<HTMLElement>("[data-annotate-region-draft]")!;
  expect([draft.style.left, draft.style.width, draft.textContent, note() !== null]).toEqual(["600px", "100px", "100 × 100", true]);
  // It ends at the page's edge, and over the note as well.
  await pointer("pointerup", 400 + 2_000, 80 + 450, note()!);
  await readies(frame);
  expect([frames(), host.querySelector("[data-annotate-region-draft]"), did("part").at(-1)!.rect, shown(), host.querySelectorAll("[data-annotate-region-thumb]").length]).toEqual([
    [[100, 20, 300, 200], [700, 400, 300, 50]], null, { x: 700, y: 400, width: 300, height: 50 }, false, 2,
  ]);
  // Esc takes back one that isn't finished, a thin one is none, and another button does nothing.
  await drags(picture(), [500, 300], [600, 400], false);
  await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  await pointer("pointerup", 400 + 650, 80 + 420, picture());
  await drags(picture(), [500, 300], [600, 303]);
  await pointer("pointerdown", 900, 400, picture(), { button: 2 });
  await pointer("pointerup", 900, 400, picture(), { button: 2 });
  expect(told()).not.toContain("press-at");
  expect([frames().length, host.querySelector("[data-annotate-region-draft]"), note() !== null, button(LEAVE) !== undefined]).toEqual([2, null, true, true]);
});

it("shows the page where it scrolled to by itself, with the frame over the same part", async () => {
  const { frame } = await framed();
  await later(600);
  Object.assign(native.answers, { picture: "data:image/png;base64,FURTHER", scroll: { x: 0, y: 40 } });
  await hears(frame, "page-scroll", { x: 0, y: 40 });
  await later(300);
  expect([frames(), picture().getAttribute("src")]).toEqual([[[100, 20, 300, 200]], "data:image/png;base64,FURTHER"]);
});

/** The page changes by itself, there. */
const turns = (picture: string) => { native.answers.picture = `data:image/png;base64,${picture}`; };
/** What is there now, and what stood there in the pictures. */
const parts = ({ still }: { still?: number }) => ({ dataUrl: still ? `data:image/png;base64,SEEN000${still}` : PICTURE, box: LAMP });
const thumbs = () => [...host.querySelectorAll("[data-annotate-region-thumb] img, img[data-annotate-region-thumb]")].map(node => node.getAttribute("src"));
const moves = () => drags(host.querySelector("[data-annotate-region]")!, [frames()[0]![0]! + 50, frames()[0]![1]! + 40], [frames()[0]![0]! + 90, frames()[0]![1]! + 70]);
const asks = (op: string) => did("say").map(({ message }) => message as { type: string; still?: number }).filter(({ type }) => type === `zeros:picker:${op}`);

it("sends the part of the picture that the person framed, and what was in it, whatever the page does behind it", async () => {
  const { frame } = await framed();
  native.answers.part = parts;
  turns("OTHER");
  native.asked.length = 0;
  await moves();
  await readies(frame, [{ selector: "#header", tag: "header", text: "" }]);
  // Nobody asks the page itself for a picture any more.
  expect(did("part").map(({ still, rect }) => [still, rect])).toEqual([[2, { ...LAMP, x: 140, y: 90 }]]);
  expect([thumbs(), asks("capture-prepare").map(({ still }) => still)]).toEqual([["data:image/png;base64,SEEN0002"], [2]]);
  // A page that doesn't say what was in there leaves what was in the place before out.
  await moves();
  await later(600);
  await writes("Make it larger");
  await press("Add to chat");
  const [, words] = await staged();
  expect([words![1].includes("Make it larger"), /header|lamp/.test(words![1])]).toEqual([true, false]);
});

it("cuts nothing from a picture that has the app's own marks in it", async () => {
  const mark = { box: { x: 47, y: 57, width: 206, height: 36 }, look: { border: "2px solid black", background: "url(x)" }, text: "h1" };
  Object.assign(native, { marks: null });
  const { frame } = await annotates();
  native.answers.part = parts;
  await picks(frame, "#title");
  // The first one was taken while the page itself was in sight, with its marks. That one shows already.
  const shows = () => [picture().getAttribute("src"), [...host.querySelectorAll<HTMLElement>("[data-browser-page-marks] > *")].map(node => [node.textContent, node.style.left, node.style.top, node.style.width, node.style.height, node.style.borderWidth, node.style.pointerEvents])];
  expect(shows()).toEqual(["data:image/png;base64,AA", []]);
  native.asked.length = 0;
  await drags(picture(), [500, 300], [600, 400]);
  await later(300);
  // What is framed on that one waits.
  expect([did("part"), frames()]).toEqual([[], [[500, 300, 100, 100]]]);
  await drags(picture(), [300, 300], [350, 350], false);
  native.marks = [mark];
  await later(300);
  // The next one comes also under the hand, and only that one.
  const bare = native.stills.length;
  expect(shows()).toEqual(["data:image/png;base64,AA", [["h1", "47px", "57px", "206px", "36px", "2px", ""]]]);
  turns("OTHER");
  await hears(frame, "page-scroll", { x: 0, y: 0 });
  await later(300);
  expect([native.stills.length > bare, shows()[0]]).toEqual([true, "data:image/png;base64,AA"]);
  await pointer("pointerup", 400 + 350, 80 + 350);
  await readies(frame);
  await later(600);
  expect(did("part").map(({ rect, still }) => [rect, still])).toEqual([[{ x: 500, y: 300, width: 100, height: 100 }, bare], [{ x: 300, y: 300, width: 50, height: 50 }, bare]]);
  expect(shows()[0]).toBe("data:image/png;base64,OTHER");
});

it("picks on the picture what stood there, and shows what the page looks like now", async () => {
  const { frame } = await annotates();
  await picks(frame, "#title");
  await later(300);
  native.answers.part = parts;
  turns("OTHER");
  native.asked.length = 0;
  const seen = native.stills.length;
  await drags(picture(), [500, 320], [502, 321]);
  // Asked at once: no new picture has to be there for it.
  expect(native.asked[0]).toEqual({ do: "say", tab: frame, message: { type: "zeros:picker:press-at", x: 500, y: 320, shift: false, alt: false, still: seen } });
  await later(350);
  expect(picture().getAttribute("src")).toBe("data:image/png;base64,OTHER");
  // The picker says on which picture everything is where it says.
  native.asked.length = 0;
  await hears(frame, "single-selected", { payload: pick("#total", { tag: "b" }), still: seen });
  expect(did("part").map(({ still }) => still)).toEqual([seen]);
  // It can't say so of one that it doesn't know. It isn't the page itself then either.
  await later(600);
  for (const still of [undefined, "7", -0.5, null]) {
    native.asked.length = 0;
    await drags(picture(), [500, 320], [502, 321]);
    await hears(frame, "single-selected", { payload: pick(`#row-${String(still)}`), still });
    expect(did("part").map(({ still }) => still)).toEqual([expect.any(Number)]);
    await later(300);
  }
});

it("moves what is drawn over the picture only together with the picture", async () => {
  const { frame } = await framed();
  await later(300);
  turns("FURTHER");
  native.answers.scroll = { x: 0, y: 40 };
  const taken = did("still").length;
  await drags(host.querySelector("[data-annotate-region]")!, [150, 100], [170, 100], false);
  await hears(frame, "page-scroll", { x: 0, y: 40 });
  await later(300);
  // Not under the hand either.
  expect(did("still").length).toBeGreaterThan(taken);
  expect([frames()[0], picture().getAttribute("src")]).toEqual([[120, 60, 300, 200], "data:image/png;base64,AA"]);
  await pointer("pointerup", 400 + 170, 80 + 100, host.querySelector("[data-annotate-region]")!);
  await later(300);
  expect([frames()[0], picture().getAttribute("src")]).toEqual([[120, 20, 300, 200], "data:image/png;base64,FURTHER"]);
  await readies(frame);
});

it("keeps a drag that begins on the picture, whatever asks for the page meanwhile", async () => {
  const { frame, shown } = await changes(""), rect = { x: 100, y: 100, width: 20, height: 20 };
  await press("Save note");
  const [saved] = annotateNotesFor(scope), draft = () => host.querySelector("[data-annotate-region-draft]");
  // The preview goes as the pointer leaves the pin, and with it the reason for the picture.
  await hears(frame, "pin-hover", { id: saved!.id, rect });
  await later(300);
  expect(shown()).toBe(false);
  await drags(picture(), [500, 300], [560, 340], false);
  await later(600);
  expect([host.querySelector("[data-annotate-pin-preview]"), shown(), draft()?.textContent]).toEqual([null, false, "60 × 40"]);
  await pointer("pointermove", 400 + 600, 80 + 400);
  await pointer("pointerup", 400 + 600, 80 + 400);
  await readies(frame);
  expect([draft(), frames(), note() !== null, shown()]).toEqual([null, [[500, 300, 100, 100]], true, false]);
  // One that begins while the page comes back is a drag on what is still seen.
  await writes("Make it larger");
  await press("Save note");
  expect([shown(), picture()]).toEqual([true, expect.anything()]);
  await drags(picture(), [500, 300], [600, 400], false);
  await later(300);
  expect([shown(), draft()?.textContent]).toEqual([false, "100 × 100"]);
  await pointer("pointerup", 400 + 600, 80 + 400);
  await readies(frame);
  expect([frames().length, note() !== null, shown()]).toEqual([1, true, false]);
});

it("stands still only once main says that nobody holds the page any more", async () => {
  const { frame } = await annotates(), still = () => host.querySelector('[data-tab]:not([inert]) [data-browser-page-picture]') !== null;
  let lets = (_done: boolean) => {};
  native.answers.show = ({ aside }: { aside?: true }) => aside ? new Promise(done => { lets = done; }) : true;
  await picks(frame, "#title");
  await later(50);
  // The page goes on being heard: this drag is still in it.
  await drag(frame, "move", { ...LAMP, width: 200 });
  expect(host.querySelector("[data-annotate-region-draft]")).not.toBeNull();
  await drag(frame, "end", LAMP);
  expect(frames()).toEqual([[100, 60, 300, 200]]);
  await drag(frame, "move", { x: 600, y: 300, width: 50, height: 50 });
  // What began in the page and was never heard of again leaves nothing behind.
  await act(async () => lets(true));
  await flush();
  expect([host.querySelector("[data-annotate-region-draft]"), still()]).toEqual([null, true]);
  await drag(frame, "end", { x: 600, y: 300, width: 50, height: 50 });
  expect(frames()).toHaveLength(1);
  await readies(frame);
});

it("cuts a frame that is moved while its computer is away from what the person saw last", async () => {
  const { frame } = await framed();
  native.answers.part = parts;
  await later(300);
  const seen = native.stills.length;
  await away();
  await says(frame, { refused: { why: "offline" } });
  expect([instead() !== null, frames()]).toEqual([true, [[100, 60, 300, 200]]]);
  native.asked.length = 0;
  await moves();
  await readies(frame, [{ selector: "#header", tag: "header", text: "" }]);
  expect([did("part").map(({ rect, still }) => [rect, still]), thumbs()]).toEqual([[[{ ...LAMP, x: 140, y: 90 }, seen]], [`data:image/png;base64,SEEN000${seen}`]]);
  await writes("Make it larger");
  await press("Add to chat");
  const sent = await staged();
  expect([sent.map(([name]) => name), sent[1]![1].includes("#header")]).toEqual([["region-1.png", "annotate-notes.txt"], true]);
});

it("sends no picture rather than one of another place", async () => {
  const { frame } = await framed();
  for (const answer of [{}, { error: "capture unavailable" }, null]) {
    native.answers.part = parts;
    await moves();
    await readies(frame);
    expect(thumbs()).toHaveLength(1);
    native.answers.part = answer;
    await moves();
    await readies(frame);
    expect(thumbs()).toEqual([]);
  }
  // What the person saw after that was the page itself: an older picture isn't what they saw last.
  native.answers.part = parts;
  await space("keydown");
  await later(200);
  await away();
  await says(frame, { refused: { why: "offline" } });
  await space("keyup");
  native.asked.length = 0;
  await moves();
  await later(100);
  await readies(frame);
  expect(did("part").filter(({ still }) => still)).toEqual([]);
});

it("leaves the frame where it is let go while its picture is taken", async () => {
  const { frame } = await framed();
  await drags(host.querySelector("[data-annotate-region]")!, [150, 100], [190, 130]);
  const layer = host.querySelector("[data-annotate-layer]")!;
  expect([layer.hasAttribute("data-capturing"), layer.classList.contains("opacity-0"), frames()]).toEqual([true, false, [[140, 90, 300, 200]]]);
  await readies(frame);
});

it("keeps a press on a pin's preview from the page under it", async () => {
  const { frame } = await changes("");
  await press("Save note");
  const [saved] = annotateNotesFor(scope), preview = () => host.querySelector("[data-annotate-pin-preview]");
  await hears(frame, "pin-hover", { id: saved!.id, rect: { x: 100, y: 100, width: 20, height: 20 } });
  await later(300);
  expect(preview()).not.toBeNull();
  for (const label of ["Edit note", "Delete note"]) {
    if (!preview()) { await hears(frame, "pin-hover", { id: saved!.id, rect: { x: 100, y: 100, width: 20, height: 20 } }); await later(300); }
    const node = [...preview()!.querySelectorAll("button")].find(node => (node.getAttribute("aria-label") ?? node.textContent) === label)!;
    await pointer("pointerdown", 450, 230, node);
    await pointer("pointerup", 450, 230, node);
    await later(20);
    expect([label, told().includes("press-at")]).toEqual([label, false]);
    await act(async () => node.click());
    await flush();
    if (label === "Edit note") { expect(note()!.textContent).toContain("Make it larger"); await press("Save note"); }
  }
  expect([annotateNotesFor(scope), note()]).toEqual([[], null]);
});

it("lets go of a frame that is being drawn when its page goes", async () => {
  const { frame } = await changes(" and blue"), draft = () => host.querySelector("[data-annotate-region-draft]");
  await drags(picture(), [500, 300], [600, 400], false);
  expect(draft()).not.toBeNull();
  native.asked.length = 0;
  await says(frame, { stands: false, failed: -102, loaded: 0 });
  await pointer("pointermove", 400 + 620, 80 + 420);
  expect(draft()).toBeNull();
  await pointer("pointerup", 400 + 620, 80 + 420);
  expect([frames(), did("part"), note()!.textContent!.includes("and blue")]).toEqual([[], [], true]);
  // Also when it is there again at once, as another document.
  await says(frame);
  await drags(picture(), [500, 300], [600, 400], false);
  expect(draft()).not.toBeNull();
  await says(frame, { loaded: 2 });
  await pointer("pointermove", 400 + 620, 80 + 420);
  await pointer("pointerup", 400 + 620, 80 + 420);
  expect([draft(), frames()]).toEqual([null, []]);
});

it("keeps a frame's picture with the changed words of a saved note when Annotate goes off by itself", async () => {
  const { frame } = await changes(" and blue"), rights = (web: string[]) => reach({ connected: true, grant: { repositories: { web } } });
  await drags(picture(), [500, 300], [600, 400]);
  await readies(frame);
  const thumbs = () => host.querySelectorAll("[data-annotate-region-thumb]").length;
  expect([frames().length, thumbs()]).toEqual([1, 1]);
  await rights(["read", "terminal"]);
  expect([note(), frames(), button(LEAVE)]).toEqual([null, [], undefined]);
  await rights(["read", "terminal", "run-agent"]);
  await press(ANNOTATE);
  // As after every load, the frame itself has left the page.
  expect([note()!.textContent!.includes("and blue"), thumbs(), frames()]).toEqual([true, 1, []]);
});

it("keeps an element with the changed words of a saved note when the person leaves Annotate, also after its page loaded anew", async () => {
  for (const anew of [false, true]) {
    const { frame } = await changes(" and blue"), asks = (op: string) => did("say").map(({ message }) => message as { type: string; picks?: object[]; pins?: Array<{ id: string; targets: Array<{ selector: string }> }> }).filter(({ type }) => type === `zeros:picker:${op}`).at(-1)!;
    await pressBeside();
    await picks(frame, "#total", { colorIndex: 1 });
    if (anew) {
      await says(frame, { loaded: 7 });
      await hears(frame, "picks-changed", { reason: "resolved", active: 0, picks: asks("set-picks").picks });
    }
    await press(LEAVE);
    await press(ANNOTATE);
    expect(note()!.textContent).toContain("and blue");
    // The page says where they stand now.
    await hears(frame, "pins-status", { pins: asks("set-pins").pins!.map(({ id, targets }) => ({ id, found: true, places: targets.map(({ selector }) => selector) })) });
    await press("1Send");
    expect((await staged()).at(-1)![1]).toMatch(/and blue[^]*selector: #title[^]*selector: #total/);
    await act(async () => root.render(null));
    resetAnnotateNotesForTesting();
    native.asked.length = 0;
  }
});

it("lets go of a frame with its page, and gives the live page to who holds Space", async () => {
  const { tab, tabs, frame, show, shown } = await framed("http://localhost:6006/"), key = (type: string) => act(async () => { document.body.dispatchEvent(new KeyboardEvent(type, { key: " ", bubbles: true })); });
  await writes("Make it larger");
  await key("keydown");
  expect([shown(), frames().length]).toEqual([true, 1]);
  await key("keyup");
  await flush();
  expect(shown()).toBe(false);
  await show(tabs()[1]!.id);
  await drag(frame, "end", { ...LAMP, y: 300 });
  await show(tab.id);
  expect([frames().length, note() !== null, shown()]).toEqual([1, true, false]);
  await says(frame, { loaded: 2 });
  // The note stays open with its words and the frame's picture, as after every load.
  expect([frames(), note()!.textContent!.includes("Make it larger"), host.querySelectorAll("[data-annotate-region-thumb]").length, shown()]).toEqual([[], true, 1, false]);
  // The next one joins those words.
  await drags(picture(), [500, 300], [700, 400]);
  await readies(frame);
  expect([note()!.textContent!.includes("Make it larger"), host.querySelectorAll("[data-annotate-region-thumb]").length]).toEqual([true, 2]);
  await says(frame, { refused: { why: "full-terminal-required" }, loaded: 0, stands: false });
  expect([frames(), note()!.textContent!.includes("Make it larger")]).toEqual([[], true]);
});

it("takes no frame from a page that isn't one, and has the note also when its page says nothing or no picture comes", async () => {
  const { frame, shown } = await annotates();
  for (const rect of [{ ...LAMP, width: 3 }, { ...LAMP, width: -5 }, { ...LAMP, x: Number.MAX_VALUE }, { x: 2_000, y: 60, width: 300, height: 200 }, {}]) await drag(frame, "end", rect);
  expect([frames(), shown()]).toEqual([[], true]);
  native.answers.part = { error: "capture unavailable" };
  await drag(frame, "end", LAMP);
  await act(async () => { await new Promise(done => setTimeout(done, 600)); });
  expect([note() !== null, shown()]).toEqual([true, false]);
  await writes("Make it larger");
  await press("Add to chat");
  expect((await staged()).map(([name]) => name.endsWith(".png"))).toEqual([false]);
});

it("does nothing with a pick while another tab is in front, and still has the note afterwards", async () => {
  const { tab, tabs, frame, show, shown } = await annotates("http://localhost:6006/");
  await picks(frame, "#title");
  await writes("Make it larger");
  await show(tabs()[1]!.id);
  await picks(frame, "#total");
  await show(tab.id);
  expect([note()!.textContent!.includes("Make it larger"), did("part").length, shown()]).toEqual([true, 1, false]);
});

it("shows another tab's page while a note stays open in the tab that was left", async () => {
  const sheet = document.head.appendChild(document.createElement("style"));
  sheet.textContent = ".invisible { visibility: hidden }";
  Object.defineProperty(Element.prototype, "checkVisibility", { configurable: true, value(this: Element, options?: { visibilityProperty?: boolean }) { return !options?.visibilityProperty || getComputedStyle(this).visibility !== "hidden"; } });
  onTestFinished(() => { sheet.remove(); delete (Element.prototype as { checkVisibility?: unknown }).checkVisibility; });
  const { tab, tabs, frame, show } = await annotates("http://localhost:6006/"), other = browserFrameName(tabs()[1]!.id, scope);
  await picks(frame, "#title");
  await writes("Make it larger");
  native.asked.length = 0;
  await show(tabs()[1]!.id);
  await says(other, { url: "http://localhost:6006/" });
  const live = () => [did("show", "cover", "hide").filter(({ tab }) => tab === other).at(-1)?.do, host.querySelectorAll("[data-tab]:not([inert]) img").length];
  expect(live()).toEqual(["show", 0]);
  // One that lies over the window goes out of sight on its own.
  const menu = document.createElement("div");
  menu.innerHTML = '<div role="menu"></div>';
  await act(async () => { document.body.append(menu); });
  await flush();
  expect(live()).toEqual(["cover", 1]);
  await act(async () => { menu.className = "invisible"; menu.setAttribute("aria-hidden", "true"); });
  await flush();
  expect(live()).toEqual(["show", 0]);
  menu.remove();
  await show(tab.id);
  expect(note()!.textContent).toContain("Make it larger");
});

it("sends the changed words of a saved note also from another tab, and after its page was put aside", async () => {
  const { tab, tabs, frame, show } = await changes(" and blue", "http://localhost:6006/"), other = tabs()[1]!.id;
  await show(other);
  await says(browserFrameName(other, scope), { url: "http://localhost:6006/" });
  await press(ANNOTATE);
  await press("1Send");
  const sent = async () => (await staged()).at(-1)![1].replace(/\s+/g, " ");
  expect([await sent(), saves()]).toEqual([expect.stringContaining("Make it larger and blue"), []]);
  // It is gone from the tab it was open in too: nothing is left to save there.
  expect(note()).toBeNull();
  await press("Undo");
  expect(saves()).toEqual(["Make it larger and blue"]);

  await show(tab.id);
  await hears(frame, "pin-click", { id: annotateNotesFor(scope)[0]!.id, rect: { x: 100, y: 100, width: 20, height: 20 } });
  await writes(" today");
  await press(LEAVE);
  await show(other);
  await press("1Send");
  expect([await sent(), saves()]).toEqual([expect.stringContaining("and blue today"), []]);
});

it("loses no words of a saved note that is open in two tabs", async () => {
  const { tab, tabs, frame, show } = await changes("", "http://localhost:6006/"), other = tabs()[1]!.id, there = browserFrameName(other, scope);
  const opens = (at: string) => hears(at, "pin-click", { id: annotateNotesFor(scope)[0]!.id, rect: { x: 100, y: 100, width: 20, height: 20 } });
  const sent = async () => { await press("1Send"); return (await staged()).at(-1)![1].replace(/\s+/g, " "); };
  await show(other);
  await says(there, { url: CART });
  await press(ANNOTATE);
  await opens(there);
  // Both have it open, and only the one that isn't in front was changed.
  await show(tab.id);
  await writes(" and blue");
  await show(other);
  expect(await sent()).toContain("Make it larger and blue");
  await press("Undo");

  // One was closed again without a word. What stands in the other still counts.
  await show(tab.id);
  await opens(frame);
  await writes(" today");
  await show(other);
  await opens(there);
  await press(LEAVE);
  await show(tab.id);
  expect(await sent()).toContain("and blue today");
  await press("Undo");

  // Both were changed: what is seen goes.
  await opens(frame);
  await writes(" in A");
  await show(other);
  await press(ANNOTATE);
  await opens(there);
  await writes(" in B");
  await show(tab.id);
  expect(await sent()).toContain("today in A");
  await press("Undo");

  // Saved in one, and open without a change in the other.
  await opens(frame);
  await show(other);
  await opens(there);
  await writes(" for good");
  await press("Save note");
  await show(tab.id);
  expect(await sent()).toContain("for good");
  await press("Undo");

  // The one without a change isn't kept as one either.
  await opens(frame);
  await show(other);
  await opens(there);
  await writes(" really");
  await press("Save note");
  await show(tab.id);
  await press(LEAVE);
  await show(other);
  expect(await sent()).toContain("for good really");
});

it("sends what was written last in a saved note, and first what is in front", async () => {
  const { tab, tabs, frame, show } = await changes("", "http://localhost:6006/"), other = tabs()[1]!.id, there = browserFrameName(other, scope);
  const opens = (at: string) => hears(at, "pin-click", { id: annotateNotesFor(scope)[0]!.id, rect: { x: 100, y: 100, width: 20, height: 20 } });
  const sent = async () => { await press("1Send"); const words = (await staged()).at(-1)![1].replace(/\s+/g, " "); await press("Undo"); return words; };
  await show(other);
  await says(there, { url: CART });
  await press(ANNOTATE);
  // One was changed and left open, then the other saved.
  await show(tab.id);
  await writes(" one");
  await show(other);
  await opens(there);
  await writes(" two");
  await press("Save note");
  expect(await sent()).toMatch(/larger two(?! one)/);

  // The older words are in front again: they are what the person sees. Left there, they don't come back over the newer ones.
  await show(tab.id);
  await opens(frame);
  await writes(" three");
  await show(other);
  await opens(there);
  await writes(" four");
  await press("Save note");
  await show(tab.id);
  await press(LEAVE);
  await show(other);
  await opens(there);
  expect(note()!.textContent).toContain("two four");
  expect(await sent()).toContain("two four");

  // Written after the other was saved, and saved again as it was: neither takes the last words away.
  await show(tab.id);
  await press(ANNOTATE);
  await opens(frame);
  await show(other);
  await opens(there);
  await writes(" five");
  await press("Save note");
  await opens(there);
  await show(tab.id);
  await writes(" six");
  await show(other);
  await press("Save note");
  expect(await sent()).toContain("four six");

  // Kept, and only looked at in the other: nobody wrote since.
  await show(tab.id);
  await opens(frame);
  await writes(" seven");
  await press(LEAVE);
  await show(other);
  await opens(there);
  await press(LEAVE);
  await show(tab.id);
  await press(ANNOTATE);
  expect(await sent()).toContain("six seven");
});

it("adds a note to the chat while its computer is offline, where it waits like any other file", async () => {
  const { frame } = await annotates();
  await says(frame, { url: "https://docs.example/", title: "Docs", loaded: 2 });
  await emit(REMOTE_PAGE_PICKER_EVENT, { tab: frame, origin: "https://docs.example", keys: true, said: [JSON.stringify({ type: "zeros:picker:single-selected", payload: pick("#title", { href: "https://docs.example/" }) })] });
  await writes("Like this one");
  await away();
  await press("Add to chat");
  expect([note(), hasPendingFileDelivery(CHAT)]).toEqual([null, true]);
  expect((await staged()).at(-1)).toEqual([expect.stringMatching(/\.txt$/), expect.stringContaining("Like this one")]);
});

it("takes a page's word for nothing: no ⌥ click into the chat, no keys it doesn't have, no letters that aren't a pick", async () => {
  const { frame } = await mount(CART);
  await says(frame);
  await picks(frame, "#title");
  await hears(frame, "toggle-request", {}, false);
  // A page that is closed off, or none of the web's, isn't one that has a picker.
  for (const origin of ["null", "file://", "chrome-error://chromewebdata"]) await emit(REMOTE_PAGE_PICKER_EVENT, { tab: frame, origin, keys: true, said: ['{"type":"zeros:picker:toggle-request"}'] });
  expect([note(), button(LEAVE)]).toEqual([null, undefined]);
  await hears(frame, "toggle-request");
  expect(button(LEAVE)).toBeDefined();
  await emit(REMOTE_PAGE_PICKER_EVENT, { tab: frame, origin: "http://localhost:5173", keys: true, said: ["{", "null", '"zeros:picker:exited"'] });
  await emit(REMOTE_PAGE_PICKER_EVENT, { tab: "zeros-browser-elsewhere:other", origin: "http://localhost:5173", keys: true, said: ['{"type":"zeros:picker:exited"}'] });
  await picks(frame, "#a", { href: "https://bank.example/" });
  expect([note(), button(LEAVE) !== undefined]).toEqual([null, true]);
  await picks(frame, "#title", { altKey: true });
  expect([note() !== null, hasPendingFileDelivery(CHAT)]).toEqual([true, false]);
});

it("tells its picker nothing while no page is there, and has the note also without a picture", async () => {
  const { frame } = await annotates();
  // Main has no answer for a page that goes.
  native.answers.part = null;
  await picks(frame, "#title");
  await writes("Make it larger");
  await press("Add to chat");
  expect([note(), (await staged()).map(([name]) => name.endsWith(".png"))]).toEqual([null, [false]]);
  native.asked.length = 0;
  await says(frame, { loaded: 0, loading: true, arriving: true });
  await press(LEAVE);
  expect(told()).toEqual([]);
});

it("offers it only where a page is, and not to somebody who can't write in the chat", async () => {
  const off = () => button(ANNOTATE)?.getAttribute("aria-disabled") === "true", { frame } = await mount(undefined, CART);
  expect(off()).toBe(true);
  await act(async () => root.render(null));
  native.host.grant = { repositories: { web: ["read", "terminal"] } };
  await mount(CART);
  await says(frame);
  expect(button(ANNOTATE)).toBeUndefined();
});
