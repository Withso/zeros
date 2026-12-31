// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// What Annotate and Canvas do with what a page's picker says: the same for every page, wherever it lies.

const native = vi.hoisted(() => ({ asked: [] as Array<[string, Record<string, unknown>]>, shot: "data:image/png;base64,AAAA" as string | null, takes: null as ((rect: Record<string, unknown>) => Promise<string | null>) | null, hears: (_heard: unknown) => {} }));
vi.mock("../../../platform/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/runtime")>()),
  isElectron: () => true,
  useNativeRuntime: () => ({ ready: true }),
  nativeInvoke: async (command: string, args: Record<string, unknown> = {}) => {
    native.asked.push([command, args]);
    if (args.do !== "part" && command !== "iframe-picker:capture-region") return { ok: true };
    const shot = native.takes ? await native.takes((args.rect ?? args) as Record<string, unknown>) : native.shot;
    return shot === null ? { ok: false, error: "busy" } : { ok: true, dataUrl: shot };
  },
  nativeListen: async (_event: string, hears: (heard: unknown) => void) => { native.hears = hears; return () => {}; },
}));

import type { RemotePageState } from "../../../../../shared/remote-pages";
import { useIframeWebview, usePagePicker, type PickerPage, type UseIframeWebviewResult } from "../use-iframe-webview";
import { useRemotePicker } from "../use-remote-picker";

const PAGE = "http://localhost:3000/cart";
type Picker = Omit<ReturnType<typeof useRemotePicker>, "onMarks" | "pressAt" | "sees" | "state">;
interface World { page: Picker & Partial<Pick<UseIframeWebviewResult, "reload">>; anew: () => Promise<void>; posts: Array<Record<string, unknown>>; hears: (message: unknown, origin?: string, source?: unknown) => Promise<void>; draw: (change: { live?: boolean; active?: boolean }) => Promise<void> }
let root: Root, host: HTMLDivElement, world: World;
const pins: unknown[] = [], places: string[][] = [];

async function frame(url = PAGE): Promise<World> {
  const made = { posts: [] } as unknown as World;
  let set: { live?: boolean; active?: boolean } = { live: true, active: true };
  function Probe() {
    const { ref, ...page } = useIframeWebview({ initialUrl: url, frameName: "zeros-browser-tab-1", active: set.active, livePicks: set.live, onPinEvent: event => pins.push(event), onPinsStatus: (heard, page) => places.push([...heard.map(({ id }) => id), ...(page ? [page] : [])]) });
    made.page = page;
    return createElement("iframe", { ref, name: "zeros-browser-tab-1" });
  }
  made.draw = async change => { set = { ...set, ...change }; await act(async () => root.render(createElement(Probe))); };
  await made.draw({});
  const node = host.querySelector("iframe")!;
  Object.defineProperties(node, { clientWidth: { value: 800 }, clientHeight: { value: 600 }, offsetWidth: { value: 800 }, offsetHeight: { value: 600 } });
  node.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 }) as DOMRect;
  node.contentWindow!.postMessage = ((message: Record<string, unknown>) => { made.posts.push(message); }) as never;
  made.hears = (data, origin = new URL(url).origin, source = node.contentWindow) => act(async () => { for (const one of [data].flat()) window.dispatchEvent(new MessageEvent("message", { data: one, origin, source: source as Window })); });
  made.anew = () => act(async () => made.page.reload!());
  await act(async () => { node.dispatchEvent(new Event("load")); });
  return made;
}
/** A page of another computer: main has it, and speaks for its picker. */
async function elsewhere(url = PAGE): Promise<World> {
  const made = {} as World, tab = "zeros-browser-elsewhere:1", where = { current: { clientWidth: 800, clientHeight: 600 } as HTMLElement }, still = { current: null };
  let set: { live?: boolean; active?: boolean } = { live: true, active: true }, loaded = 1;
  function Probe() {
    made.page = useRemotePicker(tab, where, { url, arriving: false, loaded } as RemotePageState, still, { active: set.active, livePicks: set.live, onPinEvent: event => pins.push(event), onPinsStatus: (heard, page) => places.push([...heard.map(({ id }) => id), ...(page ? [page] : [])]) });
    return null;
  }
  made.draw = async change => { set = { ...set, ...change }; await act(async () => root.render(createElement(Probe))); };
  Object.defineProperty(made, "posts", { get: () => native.asked.flatMap(([, args]) => args.do === "say" ? [args.message] : []) });
  made.hears = (message, origin = new URL(url).origin) => act(async () => native.hears({ tab, origin, keys: true, said: [message].flat().map(one => JSON.stringify(one)) }));
  made.anew = async () => { loaded += 1; await made.draw({}); };
  await made.draw({});
  return made;
}
const pick = (selector: string, change: object = {}) => ({ selector, tag: "h1", componentName: null, rect: { x: 10, y: 20, width: 100, height: 30 }, click: { x: 12, y: 22 }, altKey: false, hasShadowRoot: false, href: PAGE, colorIndex: 0, text: "Your cart", ...change });
const single = (selector: string, change?: object) => ({ type: "zeros:picker:single-selected", payload: pick(selector, change) });
const picks = (reason: string, ...selectors: string[]) => ({ type: "zeros:picker:picks-changed", reason, active: selectors.length - 1, picks: selectors.map(selector => pick(selector)) });
const picked = () => world.page.selectedElements.map(({ selector, screenshot }) => [selector, screenshot]);
const said = () => world.posts.map(({ type }) => String(type).slice("zeros:picker:".length));
const on = async () => { await act(async () => world.page.setDesignMode(true)); };

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Object.assign(native, { asked: [], shot: "data:image/png;base64,AAAA", takes: null });
  pins.length = 0;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); });

describe.each([["a frame of the window", frame], ["a page of another computer", elsewhere]])("%s", (_name, make) => {
  beforeEach(async () => { world = await make(); });

  it("shows what is picked with its picture, and only while picking is on", async () => {
    await world.hears(single("#title"));
    expect(picked()).toEqual([]);
    await on();
    expect(said()).toContain("activate");
    await world.hears(single("#title"));
    expect(picked()).toEqual([["#title", native.shot]]);
    await act(async () => world.page.clearSelectedElements());
    expect([picked(), said().at(-1)]).toEqual([[], "clear-selections"]);
    await act(async () => world.page.setDesignMode(false));
    await world.hears(single("#title"));
    expect([picked(), said().at(-1)]).toEqual([[], "deactivate"]);
  });

  it("follows each ⇧ pick, or waits until ⇧ is up", async () => {
    await on();
    await world.hears(picks("toggle", "#title"));
    expect(picked().map(([selector]) => selector)).toEqual(["#title"]);
    await act(async () => world.page.clearSelectedElements());
    await world.draw({ live: false });
    await world.hears(picks("toggle", "#title", "#total"));
    expect(picked()).toEqual([]);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keyup", { key: "Shift" })); });
    expect(said().at(-1)).toBe("flush-batch");
    await world.hears({ type: "zeros:picker:batch-selected", elements: [pick("#title"), pick("#total", { colorIndex: 1 })], click: { x: 1, y: 1 } });
    expect(picked()).toEqual([["#title", native.shot], ["#total", native.shot]]);
  });

  it("asks the page that loaded again for what was picked, until it answers, and takes new pictures", async () => {
    const asks = () => world.posts.filter(({ type }) => type === "zeros:picker:set-picks").map(({ picks: held }) => (held as Array<{ selector: string }>).map(({ selector }) => selector));
    await on();
    await world.hears(picks("toggle", "#title", "#total"));
    const held = world.page.selectedElements;
    await world.anew();
    if (world.page.selectedElements.length) throw new Error("still picked");
    await act(async () => world.page.findPicks(held));
    expect([world.page.selectedElements.map(({ selector }) => selector), world.page.picksMeta.reason, asks()]).toEqual([["#title", "#total"], "sought", [["#title", "#total"]]]);
    expect(JSON.stringify(world.posts)).not.toContain("data:image");
    // Its picker is there only now.
    await world.hears({ type: "zeros:picker:ready" });
    expect(asks()).toEqual([["#title", "#total"], ["#title", "#total"]]);
    native.shot = "data:image/png;base64,ANEW";
    const answer = picks("resolved", "#title", "#total");
    await world.hears({ ...answer, picks: [answer.picks[0], { ...answer.picks[1], missing: true }] });
    expect(world.page.selectedElements.map(({ selector, screenshot, missing }) => [selector, screenshot, missing])).toEqual([["#title", "data:image/png;base64,ANEW", undefined], ["#total", undefined, true]]);
    expect(world.page.picksMeta.reason).toBe("resolved");
    await world.hears({ type: "zeros:picker:ready" });
    expect(asks()).toHaveLength(2);
    // Only this window says that it looks for something.
    await world.hears(picks("sought", "#title"));
    expect(world.page.selectedElements).toHaveLength(2);
  });

  it("keeps what was picked on another page as it was, and takes the page's word for its own, whichever marks go or come", async () => {
    const SHOP = "http://localhost:3000/shop", now = () => world.page.selectedElements.map(({ selector, href, unchecked }) => [selector, href === PAGE, unchecked === true]);
    // Its number tells which one it is, whatever stands in its place now.
    const at = (page: string, ...marks: Array<[string, number, number]>) => marks.map(([selector, colorIndex, mark]) => pick(selector, { colorIndex, mark, href: page }));
    const says = (reason: string, page: string, list: object[], active = list.length - 1) => world.hears({ type: "zeros:picker:picks-changed", reason, active, picks: list, page });
    await on();
    await says("toggle", PAGE, at(PAGE, ["#a", 0, 1], ["#b", 1, 2], ["#c", 2, 3]));
    await vi.waitFor(() => expect(world.page.selectedElements.every(({ screenshot }) => screenshot)).toBe(true));
    const taken = native.asked.filter(([, { rect }]) => rect).length;
    await says("resolved", SHOP, at(SHOP, ["#a4", 0, 1], ["#b4", 1, 2], ["#c4", 2, 3]));
    expect(now()).toEqual([["#a", true, true], ["#b", true, true], ["#c", true, true]]);
    // The person drops the second one, adds one of this page, and goes to the part around that.
    await says("toggle", SHOP, at(SHOP, ["#a4", 0, 1], ["#c4", 2, 3], ["#d", 1, 4]));
    expect(now()).toEqual([["#a", true, true], ["#c", true, true], ["#d", false, false]]);
    await says("move", SHOP, at(SHOP, ["#a4", 0, 1], ["#c4", 2, 3], ["#row", 1, 4]));
    await world.hears({ type: "zeros:picker:batch-selected", elements: at(SHOP, ["#a4", 0, 1], ["#c4", 2, 3], ["#row", 1, 4]), click: { x: 1, y: 1 }, page: SHOP });
    expect(now()).toEqual([["#a", true, true], ["#c", true, true], ["#row", false, false]]);
    // An arrow key moves the frame of the first one here. That is no word about where it was picked.
    await says("move", SHOP, at(SHOP, ["#table", 0, 1], ["#c4", 2, 3], ["#row", 1, 4]), 0);
    expect(now()).toEqual([["#a", true, true], ["#c", true, true], ["#row", false, false]]);
    // Of what isn't there, no picture is taken.
    expect(native.asked.filter(([, { rect }]) => rect).length - taken).toBeLessThanOrEqual(3);
    await says("resolved", PAGE, at(PAGE, ["#a2", 0, 1], ["#c2", 2, 3], ["#x", 1, 4]));
    expect(now()).toEqual([["#a2", true, false], ["#c2", true, false], ["#row", false, true]]);
    // A click starts over, also with the colour of the first.
    await says("click", SHOP, at(SHOP, ["#e", 0, 5]));
    expect(now()).toEqual([["#e", false, false]]);
  });

  it("tells marks apart by their number alone, and takes one without for new", async () => {
    const SHOP = "http://localhost:3000/shop", now = () => world.page.selectedElements.map(({ selector, screenshot, unchecked }) => [selector, screenshot, unchecked === true]);
    const says = (reason: string, page: string, ...list: object[]) => ({ type: "zeros:picker:picks-changed", reason, active: list.length - 1, picks: list, page });
    await on();
    await world.hears(says("click", PAGE, pick("#a", { mark: 1 })));
    expect(now()).toEqual([["#a", "data:image/png;base64,AAAA", false]]);
    native.shot = "data:image/png;base64,SHOP";
    // Both before the window draws again. The second one stands elsewhere by then, and reads like the first of the other page.
    await world.hears([says("toggle", SHOP), says("toggle", SHOP, pick("#rye", { mark: 2, href: SHOP })), says("resolved", SHOP, pick("#rye2", { mark: 2, href: SHOP }))]);
    expect(now()).toEqual([["#rye2", "data:image/png;base64,SHOP", false]]);
    await world.hears(says("resolved", PAGE, pick("#a", { mark: 2 }), pick("#b", { colorIndex: 1, mark: 2 }), pick("#c", { colorIndex: 2, mark: "2" })));
    // Each number stands for one, and what isn't a number for none.
    expect(now().map(([selector, , unchecked]) => [selector, unchecked])).toEqual([["#rye2", true], ["#b", false], ["#c", false]]);
  });

  it("follows the page with what Canvas has picked", async () => {
    await world.draw({ live: false });
    await on();
    await world.hears({ ...single("#title"), page: PAGE });
    await world.hears({ ...picks("resolved", "#row"), page: "http://localhost:3000/shop" });
    expect(world.page.selectedElements.map(({ selector, unchecked }) => [selector, unchecked])).toEqual([["#row", undefined]]);
  });

  it("takes no picture of a part that is on another page", async () => {
    await on();
    native.shot = null;
    await world.hears({ ...picks("click"), picks: [pick("#title", { mark: 1 })], page: PAGE });
    native.shot = "data:image/png;base64,SHOP";
    native.asked.length = 0;
    await world.hears({ ...picks("resolved"), picks: [pick("#row", { mark: 1 })], page: "http://localhost:3000/shop" });
    expect([picked(), native.asked.filter(([, { rect }]) => rect)]).toEqual([[["#title", undefined]], []]);
  });

  it("asks a page that loaded again out of sight once more when its tab is back, because nobody heard its answer", async () => {
    const asks = () => world.posts.filter(({ type }) => type === "zeros:picker:set-picks").length;
    await on();
    await world.hears(picks("toggle", "#title", "#total"));
    const held = world.page.selectedElements;
    await world.draw({ active: false });
    await world.anew();
    await act(async () => world.page.findPicks(held));
    const asked = asks(), answer = picks("resolved", "#title", "#new");
    await world.hears(answer);
    await world.hears(single("#other"));
    expect([world.page.picksMeta.reason, picked().map(([selector]) => selector)]).toEqual(["sought", ["#title", "#total"]]);
    await world.draw({ active: true });
    expect(asks()).toBe(asked + 1);
    await world.hears(answer);
    expect([world.page.picksMeta.reason, picked().map(([selector]) => selector)]).toEqual(["resolved", ["#title", "#new"]]);
    // It has answered, so nothing is left to ask.
    await world.draw({ active: false });
    await world.draw({ active: true });
    expect(asks()).toBe(asked + 1);
  });

  it("counts no answer about pins that waits its turn while the next page comes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await on();
      await act(async () => world.page.setPins([{ id: "note-1", number: 1, targets: [] }]));
      const status = { type: "zeros:picker:pins-status", pins: [{ id: "note-1", found: false, places: [] }] };
      const waits = async () => { places.length = 0; for (let count = 0; count < 40; count += 1) await world.hears(status); return places.length; };
      const heard = await waits();
      await world.hears({ ...status, page: PAGE });
      await act(async () => { vi.advanceTimersByTime(1_100); });
      expect([heard < 40, places.length, places.at(-1)]).toEqual([true, heard + 1, ["note-1", PAGE]]);
      const again = await waits();
      await world.anew();
      await act(async () => { vi.advanceTimersByTime(1_100); });
      expect(places).toHaveLength(again);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets the page rest while its tab is out of sight, and look again once it is back", async () => {
    const rests = () => world.posts.filter(({ type }) => type === "zeros:picker:rest").map(({ on: out }) => out);
    await world.draw({ active: false });
    await world.draw({ active: true });
    expect(rests()).toEqual([]);
    await on();
    await world.draw({ active: false });
    await world.draw({});
    // Its picker came only now.
    await world.hears({ type: "zeros:picker:ready" });
    await world.draw({ active: true });
    expect(rests()).toEqual([true, true, false]);
  });

  it("has the picture of what is picked last, though main takes only one at a time", async () => {
    const gives: Array<() => void> = [];
    let busy = false;
    native.takes = async ({ y }) => {
      if (busy) return null;
      busy = true;
      await new Promise<void>(done => gives.push(done));
      busy = false;
      return `data:image/png;base64,${y}`;
    };
    const give = async () => { expect(gives).toHaveLength(1); await act(async () => { gives.pop()!(); }); };
    await on();
    // One click is said twice, as a change of the picks and as the pick.
    await world.hears(picks("click", "#title"));
    await world.hears(single("#title"));
    await give();
    expect([picked(), gives]).toEqual([[["#title", "data:image/png;base64,20"]], []]);
    // Later the page may look different there.
    await world.hears(single("#title"));
    await give();
    // ↑ is pressed again before the first one is there.
    for (const [selector, y] of [["#row", 40], ["#cart", 60]] as const) await world.hears({ type: "zeros:picker:picks-changed", reason: "move", active: 0, picks: [pick(selector, { rect: { x: 10, y, width: 100, height: 30 } })] });
    await give();
    await give();
    expect(picked()).toEqual([["#cart", "data:image/png;base64,60"]]);
    // A new page's is its own, also in the same place.
    await world.hears(picks("click", "#title"));
    await world.anew();
    await on();
    await world.hears(picks("click", "#title"));
    await give();
    await give();
    expect(picked()).toEqual([["#title", "data:image/png;base64,20"]]);
  });

  it("takes nothing that isn't shaped like a pick of that page, and not too many at once", async () => {
    await on();
    for (const bad of [null, "zeros:picker:single-selected", { type: "zeros:picker:single-selected" }, single("#a", { href: "https://bank.example/" }), single("a".repeat(9_000)), single("#a", { tag: "<img src=x>" }), single("#a", { rect: { x: 0, y: 0, width: 1e99, height: 1 } })]) await world.hears(bad);
    await world.hears(single("#a"), "null");
    expect(picked()).toEqual([]);
    native.shot = null;
    for (let count = 0; count < 40; count += 1) await world.hears(single(`#p${count}`));
    expect(Number(picked()[0]![0]!.slice(2))).toBeLessThan(20);
  });

  it("lets go of what was picked when its tab is put away or its page changes", async () => {
    await on();
    await world.draw({ active: false });
    await world.hears(single("#title"));
    expect(picked()).toEqual([]);
    await world.draw({ active: true });
    await world.hears(single("#title"));
    await world.anew();
    expect(picked()).toEqual([]);
  });

  it("knows only the pins it sent, and hands over where they are", async () => {
    await on();
    await act(async () => world.page.setPins([{ id: "note-1", number: 1, targets: [] }]));
    expect(world.posts.at(-1)).toMatchObject({ type: "zeros:picker:set-pins", pins: [{ id: "note-1" }] });
    await world.hears({ type: "zeros:picker:pin-click", id: "someone-elses", rect: null });
    await world.hears({ type: "zeros:picker:pin-hover", id: "note-1", rect: { x: 790, y: 5, width: 20, height: 20 } });
    expect(pins).toEqual([{ type: "hover", id: "note-1", rect: { x: 790, y: 5, width: 10, height: 20 } }]);
  });
});

/** Something else than a web page, that only whoever shows it knows. */
it("leaves it to the page's side who is heard, and asks for no origin around pins, Space and pictures", async () => {
  const posts: string[] = [], captured: unknown[] = [], documents = { current: 0 };
  let hear: Parameters<PickerPage["listen"]>[0] = () => {}, picker!: ReturnType<typeof usePagePicker>;
  const page: PickerPage = {
    viewport: () => ({ width: 800, height: 600 }), keys: () => ({ windowFocused: true, frameFocused: true }),
    post: ({ type, requestId }) => {
      posts.push(String(type).slice("zeros:picker:".length));
      if (posts.at(-1) === "capture-prepare") hear({ type: "zeros:picker:capture-ready", requestId, elements: [] }, "null");
    }, listen: next => { hear = next; return () => {}; }, inject: () => {}, isOwnApp: () => false,
    capture: async rect => { captured.push(rect); return { dataUrl: "data:image/png;base64,AAAA", box: rect }; },
  };
  const Probe = () => { picker = usePagePicker(page, documents, false, { active: true, onPinEvent: event => pins.push(event) }); return null; };
  await act(async () => root.render(createElement(Probe)));
  await act(async () => picker.setDesignMode(true));
  await act(async () => picker.setPins([{ id: "note-1", number: 1, targets: [] }]));
  expect(posts).toEqual(expect.arrayContaining(["activate", "set-pins"]));
  await act(async () => hear({ type: "zeros:picker:space-held", held: true }, "null"));
  expect(picker.pageSpaceHeld).toBe(true);
  await act(async () => hear({ type: "zeros:picker:pin-hover", id: "note-1", rect: null }, "null"));
  expect(pins).toHaveLength(1);
  let taken: unknown;
  await act(async () => { taken = await picker.captureRegion({ x: 1, y: 2, width: 30, height: 40 }); });
  expect([taken, captured]).toMatchObject([{ screenshot: "data:image/png;base64,AAAA", elements: [] }, [{ x: 1, y: 2, width: 30, height: 40 }]]);
});

/** A page of Zeros' own reports the origin "null", as many pages do that nobody may pick in. */
it.each([[true, ["#title"], ["#total"]], [undefined, [], []]])("takes the picks of a page without an origin only from a closed-off frame (%s)", async (closedOff, single1, picks1) => {
  let hear: Parameters<PickerPage["listen"]>[0] = () => {}, picker!: ReturnType<typeof usePagePicker>;
  const documents = { current: 0 }, page: PickerPage = {
    viewport: () => ({ width: 800, height: 600 }), keys: () => ({ windowFocused: true, frameFocused: true }), post: () => {}, inject: () => {}, isOwnApp: () => false,
    listen: next => { hear = next; return () => {}; }, capture: async rect => ({ dataUrl: "data:image/png;base64,AAAA", box: rect }), ...(closedOff && { closedOff }),
  };
  const Probe = () => { picker = usePagePicker(page, documents, false, { active: true, livePicks: true, onPinsStatus: (_heard, of) => { said.push(of); } }); return null; };
  const said: unknown[] = [], selected = () => picker.selectedElements.map(({ selector }) => selector);
  await act(async () => root.render(createElement(Probe)));
  await act(async () => picker.setDesignMode(true));
  await act(async () => hear(single("#title", { href: "about:srcdoc" }), "null"));
  expect(selected()).toEqual(single1);
  await act(async () => hear(picks("toggle", "#total"), "null"));
  expect(selected()).toEqual(picks1);
  await act(async () => hear({ type: "zeros:picker:batch-selected", elements: [pick("#a", { href: "" }), pick("#b")], click: { x: 1, y: 1 } }, "null"));
  expect(selected()).toEqual(closedOff ? ["#a", "#b"] : []);
  await act(async () => hear({ type: "zeros:picker:pins-status", pins: [], page: "about:srcdoc" }, "null"));
  expect(said).toEqual([closedOff ? undefined : "about:srcdoc"]);
  // A web page in that place is not the page that Zeros put there.
  if (closedOff) await act(async () => hear(single("#web"), "http://localhost:3000"));
  expect(selected()).not.toContain("#web");
  expect(picker.selectedElements.every(({ href }) => href === "")).toBe(true);
});

describe("a frame of the window", () => {
  it("hears nothing about its pins while the page loads, and asks again once it is there", async () => {
    world = await frame();
    await on();
    await act(async () => world.page.setPins([{ id: "note-1", number: 1, targets: [] }]));
    const status = { type: "zeros:picker:pins-status", pins: [{ id: "note-1", found: false, places: [] }] }, asks = () => said().filter(op => op === "set-pins").length;
    places.length = 0;
    await world.anew();
    await world.hears(status);
    expect(places).toEqual([]);
    const asked = asks();
    await act(async () => { host.querySelector("iframe")!.dispatchEvent(new Event("load")); });
    expect(asks()).toBeGreaterThan(asked);
    await world.hears({ ...status, page: "http://localhost:3000/settings" });
    await world.hears({ ...status, page: 7 });
    expect(places).toEqual([["note-1", "http://localhost:3000/settings"], ["note-1"]]);
  });

  it("hears nobody but its own page", async () => {
    world = await frame();
    await on();
    await world.hears(single("#title"), undefined, window);
    expect(picked()).toEqual([]);
  });

  it("sends an ⌥ click straight to the chat from the person's own app, and opens a public site's like any other", async () => {
    world = await frame();
    await on();
    await world.hears(single("#title", { altKey: true }));
    expect([picked(), world.page.altClickedElement?.selector]).toEqual([[], "#title"]);
    await act(async () => root.unmount());
    root = createRoot(host);
    world = await frame("https://docs.example/");
    await on();
    await world.hears(single("#title", { altKey: true, href: "https://docs.example/" }));
    expect([picked().map(([selector]) => selector), world.page.altClickedElement]).toEqual([["#title"], null]);
  });

  it("turns picking on from its own keys only while it has the keyboard", async () => {
    world = await frame();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    await world.hears({ type: "zeros:picker:toggle-request" });
    expect(world.page.designModeActive).toBe(false);
    host.querySelector("iframe")!.focus();
    await world.hears({ type: "zeros:picker:toggle-request" });
    expect(world.page.designModeActive).toBe(true);
  });
});
