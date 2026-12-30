// @vitest-environment jsdom
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { REMOTE_PAGE_EVENT, REMOTE_PAGE_PICKER_EVENT, type RemotePageState } from "../../../../../shared/remote-pages";
import { clearPendingFileDeliveriesForTesting, hasPendingFileDelivery, registerLiveChatFileStager } from "../../../features/agent/composer-file-attachment-delivery";
import { annotateDraftFor, annotateNotesFor, resetAnnotateNotesForTesting, setAnnotateMultiEdit } from "../../../features/browser/annotate-notes-store";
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
  host: {} as { name: string; connected: boolean; recovering?: boolean; state: string | null; paused?: boolean; grant?: object },
  takesFiles: true,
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
const says = (tab: string, change: Partial<RemotePageState> = {}) => emit(REMOTE_PAGE_EVENT, { tab, url: CART, title: "Your cart", favicon: null, loading: false, arriving: false, stands: true, back: false, forward: false, failed: null, refused: null, holds: false, signIn: null, loaded: 1, ...change });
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
  Object.assign(native, { asked: [], others: [], answers: { part: { dataUrl: PICTURE } }, takesFiles: true, host: { name: "studio-linux", connected: true, state: null, grant: { repositories: {} } } });
  native.listeners.clear();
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
  expect([end(), did("reload")]).toEqual([["studio-linux", false, true], []]);
  await away();
  expect([instead(), did("hide").length > 0]).toEqual(["studio-linux is offline. The page loads again when it’s back.", true]);
  // Nothing is tried on this Mac instead.
  expect([did("open").length, native.others.filter(command => command.startsWith("browser:"))]).toEqual([1, []]);
  await reach({ connected: true });
  expect([instead(), did("reload").length]).toEqual([null, 1]);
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
    expect(did("again", "reload").length).toBe(3);
  } finally { vi.useRealTimers(); }
});

it("leaves a public site alone while the computer is away", async () => {
  const { frame } = await mount("https://docs.example/");
  await says(frame, { url: "https://docs.example/", title: "Docs" });
  await away();
  expect(instead()).toBeNull();
  await reach({ connected: true });
  expect(did("reload", "again")).toEqual([]);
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
const note = () => host.querySelector<HTMLElement>("[data-annotate-note]:not([aria-hidden])");
const writes = async (words: string) => { const field = note()!.querySelector<HTMLElement>("[contenteditable]")!; await act(async () => { field.append(document.createTextNode(words)); field.dispatchEvent(new InputEvent("input", { bubbles: true })); }); await flush(); };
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
  expect([did("hide"), did("show").at(-1), did("picture").at(-1)]).toEqual([[], { do: "show", tab: frame, bounds: { x: 400, y: 80, width: 1000, height: 500 }, scale: 1, aside: true }, { do: "picture", tab: frame, drawn: true }]);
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
  await hears(frame, "picks-changed", { reason: "move", active: 0, picks: [pick("#row", { tag: "div" })] });
  expect([note()!.textContent!.includes("div"), still(), shown()]).toEqual([true, "data:image/png;base64,MOVED", false]);
  // While one is taken the page may change again.
  const gives: ((picture: string) => void)[] = [];
  native.answers.picture = undefined;
  Object.defineProperty(native.answers, "picture", { configurable: true, get: () => new Promise(done => gives.push(done)) });
  for (const selector of ["#a", "#b", "#c"]) await hears(frame, "picks-changed", { reason: "move", active: 0, picks: [pick(selector)] });
  expect(gives).toHaveLength(1);
  gives[0]!("data:image/png;base64,ONE");
  await flush();
  expect([gives.length, still()]).toEqual([2, "data:image/png;base64,ONE"]);
  gives[1]!("data:image/png;base64,TWO");
  await flush();
  expect([gives.length, still()]).toEqual([2, "data:image/png;base64,TWO"]);
  const key = (type: string) => act(async () => { document.body.dispatchEvent(new KeyboardEvent(type, { key: " ", bubbles: true })); });
  await key("keydown");
  expect([shown(), note() !== null, told().at(-1)]).toEqual([true, true, "space-hold"]);
  await key("keyup");
  gives.at(-1)!("data:image/png;base64,THREE");
  await flush();
  expect([shown(), still(), note() !== null]).toEqual([false, "data:image/png;base64,THREE", true]);
});

it("picks what the person presses beside a note, and gives the page back with Escape. The words stay", async () => {
  const { frame, shown } = await annotates();
  await picks(frame, "#title");
  await writes("Make it larger");
  expect(shown()).toBe(false);
  await pressBeside();
  expect([did("say").at(-1), note() !== null, shown()]).toEqual([{ do: "say", tab: frame, message: { type: "zeros:picker:press-at", x: 500, y: 320, shift: false, alt: false } }, true, false]);
  await picks(frame, "#total", { colorIndex: 1 });
  expect([note()!.textContent!.includes("Make it larger"), shown()]).toEqual([true, false]);
  await pointer("pointerdown", 900, 400, picture(), { shiftKey: true });
  await pointer("pointerup", 900, 400, picture(), { shiftKey: true });
  expect(did("say").at(-1)!.message).toMatchObject({ x: 500, y: 320, shift: true });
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
});

it("keeps a note's words when its page loads anew, goes away, or the person may not open it any more", async () => {
  const { frame, shown } = await annotates();
  for (const [index, happens] of [
    () => says(frame, { loading: true, arriving: true }),
    // So quickly that nobody saw it go.
    () => says(frame, { loaded: 7 }),
    () => away(),
    () => says(frame, { refused: { why: "full-terminal-required" }, loaded: 9 }),
  ].entries()) {
    await says(frame, { loaded: index + 2 });
    await picks(frame, "#title");
    await writes(`words ${index}`);
    await happens();
    expect([note(), JSON.stringify(annotateDraftFor(scope, CART)?.segments).includes(`words ${index}`)]).toEqual([null, true]);
    await reach({ connected: true });
  }
  expect(button(LEAVE)).toBeUndefined();
  await says(frame, { loaded: 10 });
  expect([button(LEAVE) !== undefined, told().at(-1) === "activate" || told().includes("activate"), shown()]).toEqual([true, true, note() === null]);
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
  expect([did("part").at(-1), note() !== null, told().at(-1)]).toEqual([{ do: "part", tab: frame, rect: LAMP, fit: true }, true, "capture-done"]);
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
  await hears(frame, "page-scroll", { x: 0, y: 40 });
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
  expect([frames(), note(), shown(), JSON.stringify(annotateDraftFor(scope, CART)?.segments).includes("Make it larger")]).toEqual([[], null, true, true]);
  // The next one joins those words.
  await drag(frame, "end", LAMP);
  await readies(frame);
  expect([note()!.textContent!.includes("Make it larger"), host.querySelectorAll("[data-annotate-region-thumb]").length]).toEqual([true, 2]);
  await says(frame, { refused: { why: "full-terminal-required" }, loaded: 0, stands: false });
  expect([frames(), note()]).toEqual([[], null]);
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

it("keeps the note where its chat's computer is offline, and says so in today's words", async () => {
  const { frame } = await annotates();
  await says(frame, { url: "https://docs.example/", title: "Docs", loaded: 2 });
  await emit(REMOTE_PAGE_PICKER_EVENT, { tab: frame, origin: "https://docs.example", keys: true, said: [JSON.stringify({ type: "zeros:picker:single-selected", payload: pick("#title", { href: "https://docs.example/" }) })] });
  await writes("Like this one");
  await away();
  await press("Add to chat");
  expect([note()!.textContent!.includes("Like this one"), hasPendingFileDelivery(CHAT)]).toEqual([true, false]);
  await reach({ connected: true });
  await press("Add to chat");
  expect([note(), hasPendingFileDelivery(CHAT)]).toEqual([null, true]);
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
