// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { registerLiveChatFileStager } from "../../../features/agent/composer-file-attachment-delivery";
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
  Object.defineProperties(Range.prototype, { getClientRects: { configurable: true, value: () => [] }, getBoundingClientRect: { configurable: true, value: () => new DOMRect() } });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1000, 500));
  // Without a layout the frame has no size, and nothing in it could be picked.
  for (const [side, size] of [["clientWidth", 1000], ["clientHeight", 500]] as const) vi.spyOn(HTMLElement.prototype, side, "get").mockReturnValue(size);
  native.listeners.clear();
  clearPreviewNavigationsForTest();
  resetAnnotateNotesForTesting();
});

afterEach(() => { vi.restoreAllMocks(); });

/** A tab on `/cart` in Annotate, whose page has loaded. `from`: where the page comes from. */
async function open(scope: string, from = ORIGIN) {
  const tab = createBrowserTab({ url: `${TAB}${CART}`, ...(from !== TAB && { previewSource: { chatId: "chat-1", port: 3000 } }) });
  if (from !== TAB) stagePreviewNavigation(tab.id, { url: `${TAB}${CART}`, admissionUrl: `${from}${CART}`, native: true });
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
    await act(async () => { for (const hear of [...native.listeners.get("browser-frame-navigated") ?? []]) hear({ frameName, url: `${from}${path}`, title: "Cart", loading: false, inPage }); });
    await settle();
  };
  await goes(CART, false);
  await act(async () => frame.dispatchEvent(new Event("load")));
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Toggle Annotate Mode"]')!.click());
  await settle();
  const asked: Array<Record<string, unknown>> = [];
  vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation(((message: Record<string, unknown>) => { asked.push(message); }) as never);
  /** What the picker in the page says. */
  const hears = (op: string, more: object) => hearsAtOnce([op, more]);
  /** All of it before the window draws again. */
  const hearsAtOnce = async (...said: Array<[string, object]>) => {
    await act(async () => { for (const [op, more] of said) window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow, origin: from, data: { type: `zeros:picker:${op}`, ...more } })); });
    await settle();
  };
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
  return { tab, now, goes, noted, says, host, asked, hears, hearsAtOnce };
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

// A note that is being written, while the app in the page goes on without loading.

const pick = (from: string, path: string, selector: string, change: object = {}) => ({
  selector, tag: "button", componentName: null, rect: { x: 10, y: 20, width: 90, height: 30 }, click: { x: 12, y: 22 }, altKey: false, hasShadowRoot: false, href: `${from}${path}`, colorIndex: 0, mark: 1, text: "Edit", ...change,
});
const openNote = () => document.querySelector<HTMLElement>("[data-annotate-note]:not([aria-hidden])");
const writes = async (words: string) => {
  const field = openNote()!.querySelector<HTMLElement>("[contenteditable]")!;
  await act(async () => { field.append(document.createTextNode(words)); field.dispatchEvent(new InputEvent("input", { bubbles: true })); });
  await settle();
};
/** What the agent reads of each part. */
async function sends(host: HTMLElement, label: string | RegExp) {
  useWorkspaceStore.setState({ activeChatId: "chat-1" } as never);
  const files: File[] = [], stop = registerLiveChatFileStager("chat-1", (delivery) => { files.push(...delivery.files); return true; });
  const button = [...host.querySelectorAll("button")].find((one) => (one.getAttribute("aria-label") ?? one.textContent ?? "").match(label))!;
  await act(async () => button.click());
  await settle();
  stop();
  const words = await new Promise<string>((done) => { const reader = new FileReader(); reader.onload = () => done(String(reader.result)); reader.readAsText(files.find(({ type }) => type.startsWith("text/"))!); });
  return words.split("\n").map((line) => line.trim()).filter((line) => /^(selector|url|note):/.test(line));
}
const NOT_CHECKED = "note: place noted earlier, not checked again", PAGES = [["Local", LOCAL, TAB], ["Cloud", CLOUD, ORIGIN]] as const;

it.each(PAGES)("leaves an open note to the page it was made on while another one stands there (%s)", async (_place, scope, from) => {
  const { goes, hears, host } = await open(scope, from);
  await hears("picks-changed", { reason: "click", active: 0, picks: [pick(from, CART, "#edit")], page: `${from}${CART}` });
  await writes("Make it larger");
  // The shop has the same button in its row 4. Its page says so before and after the app hears where it is.
  const row = { reason: "resolved", active: 0, picks: [pick(from, SHOP, "tr:nth-of-type(4) > button")], page: `${from}${SHOP}` };
  await hears("picks-changed", row);
  await goes(SHOP);
  await hears("picks-changed", row);
  // A page without one says what it was told, and that it isn't there.
  await hears("picks-changed", { ...row, picks: [pick(from, CART, "#edit", { missing: true })] });
  expect(openNote()!.querySelectorAll("[data-annotate-pill] svg")).toHaveLength(0);
  expect(await sends(host, /^Add to chat$/)).toEqual(["selector: #edit", `url: ${from}${CART}`, NOT_CHECKED]);
});

it.each(PAGES)("asks the first page again once it is back, and takes its word (%s)", async (_place, scope, from) => {
  const { goes, hears, host, asked } = await open(scope, from), sought = () => asked.filter(({ type }) => type === "zeros:picker:set-picks").map(({ picks }) => (picks as Array<{ selector: string }>).map(({ selector }) => selector));
  await hears("picks-changed", { reason: "click", active: 0, picks: [pick(from, CART, "#edit")], page: `${from}${CART}` });
  await writes("Make it larger");
  await goes(SHOP);
  await hears("picks-changed", { reason: "resolved", active: 0, picks: [pick(from, SHOP, "tr:nth-of-type(4) > button")], page: `${from}${SHOP}` });
  asked.length = 0;
  await goes(CART);
  // For what was picked there, not for what the shop made of it.
  expect(sought()).toEqual([["#edit"]]);
  await hears("picks-changed", { reason: "resolved", active: 0, picks: [pick(from, CART, "li:nth-of-type(3) > button")], page: `${from}${CART}` });
  expect(await sends(host, /^Add to chat$/)).toEqual(["selector: li:nth-of-type(3) > button", `url: ${from}${CART}`]);
});

it.each(PAGES.flatMap((page) => [true, false].flatMap((saved) => [false, true].map((shift) => [...page, saved, shift] as const))))("adds a mark of the other page to an open note as to a saved one (%s, from %s at %s, saved: %s, with ⇧: %s)", async (_place, scope, from, saved, shift) => {
  const { goes, hears, host, now } = await open(scope, from), first = pick(from, CART, "#edit");
  if (saved) {
    let id = "";
    await act(async () => {
      const made = addAnnotateNote(scope, { pageUrl: now().url!, segments: [{ type: "text", text: "Make it larger " }, { type: "item", itemId: "a" }], items: [{ ...first, kind: "element", id: "a" }] });
      id = made.ok ? made.note.id : "";
    });
    await settle();
    await hears("pin-click", { id, rect: null });
  } else {
    await hears("picks-changed", { reason: "click", active: 0, picks: [first], page: `${from}${CART}` });
    await writes("Make it larger");
  }
  await goes(SHOP);
  const total = pick(from, SHOP, "#total", { colorIndex: shift && !saved ? 1 : 0, mark: 2, text: "Total" }), page = `${from}${SHOP}`;
  if (shift) {
    // With ⇧ its picker keeps what it had, so it names that as well: what it took for the note's part here.
    const all = saved ? [total] : [pick(from, SHOP, "tr:nth-of-type(4) > button"), total];
    await hears("picks-changed", { reason: "toggle", active: all.length - 1, picks: all, page });
    await hears("batch-selected", { elements: all, click: { x: 1, y: 1 }, page });
  } else {
    await hears("picks-changed", { reason: "click", active: 0, picks: [total], page });
    await hears("single-selected", { payload: total });
  }
  expect(await sends(host, saved ? /Send$/ : /^Add to chat$/)).toEqual(["selector: #edit", `url: ${from}${CART}`, NOT_CHECKED, "selector: #total", `url: ${from}${SHOP}`]);
});

it.each(PAGES.flatMap((page) => [false, true].map((shift) => [...page, shift] as const)))("keeps a new mark of the other page, and the note's own, when the page says more before the window draws again (%s, from %s at %s, with ⇧: %s)", async (_place, scope, from, shift) => {
  const { goes, hears, hearsAtOnce, host } = await open(scope, from), page = `${from}${SHOP}`;
  await hears("picks-changed", { reason: "click", active: 0, picks: [pick(from, CART, "#edit")], page: `${from}${CART}` });
  await writes("Make it larger");
  await goes(SHOP);
  await hears("picks-changed", { reason: "resolved", active: 0, picks: [pick(from, SHOP, "tr:nth-of-type(4) > button")], page });
  // It has the first colour as well, and reads the same.
  const rye = (row: number) => ({ active: 0, picks: [pick(from, SHOP, `tr:nth-of-type(${row}) > button`, { mark: 2 })], page });
  if (shift) await hearsAtOnce(["picks-changed", { reason: "toggle", active: -1, picks: [], page }], ["picks-changed", { reason: "toggle", ...rye(1) }]);
  else await hearsAtOnce(["picks-changed", { reason: "click", ...rye(1) }], ["single-selected", { payload: rye(1).picks[0] }], ["picks-changed", { reason: "resolved", ...rye(2) }]);
  // With ⇧ the person took the note's own out.
  expect(await sends(host, /^Add to chat$/)).toEqual(shift
    ? ["selector: tr:nth-of-type(1) > button", `url: ${page}`]
    : ["selector: #edit", `url: ${from}${CART}`, NOT_CHECKED, "selector: tr:nth-of-type(2) > button", `url: ${page}`]);
});

it.each(PAGES)("adds what is clicked on the other page also where the note's own part stood (%s)", async (_place, scope, from) => {
  const { goes, hears, host } = await open(scope, from), page = `${from}${SHOP}`, there = pick(from, SHOP, "#edit", { mark: 2 });
  await hears("picks-changed", { reason: "click", active: 0, picks: [pick(from, CART, "#edit")], page: `${from}${CART}` });
  await writes("Make it larger");
  await goes(SHOP);
  await hears("picks-changed", { reason: "click", active: 0, picks: [there], page });
  await hears("single-selected", { payload: there });
  expect(await sends(host, /^Add to chat$/)).toEqual(["selector: #edit", `url: ${from}${CART}`, NOT_CHECKED, "selector: #edit", `url: ${page}`]);
});

it.each(PAGES.flatMap((page) => (["⇧", "two clicks", "saved", "saved and opened"] as const).map((how) => [...page, how] as const)))("says of a mark of the other page that it wasn't checked, once the note's own page is back (%s, from %s at %s, %s)", async (_place, scope, from, how) => {
  const { goes, hears, host, now, asked } = await open(scope, from), first = pick(from, CART, "#edit"), saved = how.startsWith("saved");
  const total = pick(from, SHOP, "#total", { colorIndex: 1, mark: 2, text: "Total" }), last = pick(from, SHOP, "#last", { mark: 3, text: "Last" });
  if (saved) {
    let id = "";
    await act(async () => {
      const made = addAnnotateNote(scope, { pageUrl: now().url!, segments: [{ type: "text", text: "Make it larger " }, { type: "item", itemId: "a" }, { type: "item", itemId: "b" }], items: [{ ...first, kind: "element", id: "a" }, { ...total, kind: "element", id: "b" }] });
      id = made.ok ? made.note.id : "";
    });
    await settle();
    if (how === "saved and opened") await hears("pin-click", { id, rect: null });
  } else {
    await hears("picks-changed", { reason: "click", active: 0, picks: [first], page: `${from}${CART}` });
    await writes("Make it larger");
    await goes(SHOP);
    if (how === "⇧") await hears("picks-changed", { reason: "toggle", active: 1, picks: [first, total], page: `${from}${SHOP}` });
    else for (const one of [{ ...total, colorIndex: 0 }, last]) await hears("picks-changed", { reason: "click", active: 0, picks: [one], page: `${from}${SHOP}` });
    await goes(CART);
  }
  // The cart has something like it, so it answers for all that it is asked about.
  const rows = (parts: unknown[]) => parts.map((_part, index) => `li:nth-of-type(${index + 3}) > button`);
  const pins = asked.filter(({ type }) => type === "zeros:picker:set-pins").at(-1)?.pins as Array<{ id: string; targets: unknown[] }> | undefined;
  await hears("pins-status", { pins: (pins ?? []).map(({ id, targets }) => ({ id, found: true, places: rows(targets) })), page: `${from}${CART}` });
  if (how === "⇧") await hears("picks-changed", { reason: "resolved", active: 1, picks: [{ ...first, selector: rows([1])[0] }, { ...total, selector: "li:nth-of-type(9)", href: first.href }], page: `${from}${CART}` });
  if (how === "two clicks") await hears("picks-changed", { reason: "resolved", active: 0, picks: [{ ...last, selector: "li:nth-of-type(9)", href: first.href }], page: `${from}${CART}` });
  const there = (selector: string) => [`selector: ${selector}`, `url: ${from}${SHOP}`, NOT_CHECKED];
  expect(await sends(host, saved ? /Send$/ : /^Add to chat$/)).toEqual([`selector: ${rows([1])[0]}`, `url: ${from}${CART}`, ...there("#total"), ...how === "two clicks" ? there("#last") : []]);
});
