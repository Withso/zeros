// @vitest-environment jsdom
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ asked: [] as Array<[string, Record<string, unknown>]>, places: async () => ({ ok: true }) as unknown, takes: async () => ({ ok: true, dataUrl: "data:image/png;base64,AAAA" }) as unknown, events: new Map<string, (payload: unknown) => void>() }));
vi.mock("../../../platform/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/runtime")>()),
  isElectron: () => true,
  nativeInvoke: async (command: string, args: Record<string, unknown> = {}) => {
    native.asked.push([command, args]);
    return command === "html-frame:place-picker" ? native.places() : native.takes();
  },
  nativeListen: async (event: string, hears: (payload: unknown) => void) => { native.events.set(event, hears); return () => { native.events.delete(event); }; },
}));

import { htmlFrameName, type HtmlFrameKind } from "../../../../../shared/html-frame-name";
import { useHtmlPicker } from "../use-html-picker";

let root: Root, host: HTMLDivElement, picker: ReturnType<typeof useHtmlPicker>, posts: string[], shown: object | null, kind: HtmlFrameKind;
const name = () => htmlFrameName(kind, "a1");
function Probe() {
  const ref = useRef<HTMLIFrameElement>(null);
  picker = useHtmlPicker({ ref, name: name(), kind, document: shown }, { active: true, livePicks: true });
  return createElement("iframe", { ref, name: name(), onLoad: picker.onLoad });
}
const draw = () => act(async () => root.render(createElement(Probe)));
const frame = () => host.querySelector("iframe")!;
const loads = () => act(async () => { frame().dispatchEvent(new Event("load")); });
const says = (data: unknown, origin = "null", source: unknown = frame().contentWindow) => act(async () => { window.dispatchEvent(new MessageEvent("message", { data, origin, source: source as Window })); });
const pick = (selector: string, change: object = {}) => ({ type: "zeros:picker:single-selected", payload: { selector, tag: "h1", componentName: null, rect: { x: 10, y: 20, width: 100, height: 30 }, click: { x: 12, y: 22 }, altKey: false, hasShadowRoot: false, href: "", colorIndex: 0, text: "Bread", ...change } });
const picked = () => picker.selectedElements.map(({ selector }) => selector);
const placed = () => native.asked.filter(([command]) => command === "html-frame:place-picker").map(([, args]) => args.frameName);
const on = () => act(async () => picker.setDesignMode(true));

async function make(of: HtmlFrameKind) {
  kind = of;
  shown = {};
  await draw();
  Object.defineProperties(frame(), { clientWidth: { value: 800 }, clientHeight: { value: 600 }, offsetWidth: { value: 800 }, offsetHeight: { value: 600 } });
  frame().getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 }) as DOMRect;
  frame().contentWindow!.postMessage = ((message: { type: string }) => { posts.push(message.type.slice("zeros:picker:".length)); }) as never;
  await loads();
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Object.assign(native, { asked: [], places: async () => ({ ok: true }), takes: async () => ({ ok: true, dataUrl: "data:image/png;base64,AAAA" }) });
  posts = [];
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); });

describe.each(["file", "card"] as const)("the page of a %s", (of) => {
  beforeEach(() => make(of));

  it("is told nothing and changes nothing until the person starts", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    frame().focus();
    for (const claim of [{ type: "zeros:picker:ready" }, { type: "zeros:picker:toggle-request" }, pick("#a"), { type: "zeros:picker:picks-changed", reason: "click", active: 0, picks: [pick("#a").payload] }]) await says(claim);
    expect([picker.designModeActive, picked(), posts, native.asked]).toEqual([false, [], [], []]);
  });

  it("gets the picker from main, and its picks are taken from its own window only", async () => {
    await on();
    expect(placed()).toEqual([name()]);
    await says({ type: "zeros:picker:ready" });
    expect(posts).toContain("activate");
    await says(pick("#other"), "null", window);
    await says(pick("#web"), "http://localhost:3000");
    expect(picked()).toEqual([]);
    await says(pick("#bread", { href: "https://elsewhere.example/" }));
    expect([picked(), picker.selectedElements[0]!.href]).toEqual([["#bread"], ""]);
    expect(native.asked.at(-1)).toEqual(["iframe-picker:capture-region", expect.objectContaining({ frameName: name() })]);
    // It can't claim the person's keys while it is on, either.
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    frame().focus();
    await says({ type: "zeros:picker:toggle-request" });
    expect(picker.designModeActive).toBe(true);
  });

  it("opens a note for an ⌥ click, and never writes to the message box", async () => {
    await on();
    await says(pick("#bread", { altKey: true }));
    expect([picked(), picker.altClickedElement]).toEqual([["#bread"], null]);
  });

  it("takes one picture for a click, and one of its own for the same place in the next document", async () => {
    const taken = () => native.asked.filter(([command]) => command === "iframe-picker:capture-region").length;
    const click = async (selector: string) => { await says({ type: "zeros:picker:picks-changed", reason: "click", active: 0, picks: [pick(selector).payload] }); await says(pick(selector)); };
    const answers: Array<(shot: unknown) => void> = [];
    native.takes = () => new Promise(resolve => { answers.push(resolve); });
    await on();
    await click("#bread");
    expect(taken()).toBe(1);
    shown = {};
    await draw();
    await loads();
    await click("#cake");
    // Main takes one at a time; the first is still of the old page.
    expect(taken()).toBe(1);
    await act(async () => answers[0]!({ ok: true, dataUrl: "data:image/png;base64,OLD0" }));
    expect([taken(), picker.selectedElements.map(({ selector, screenshot }) => [selector, screenshot])]).toEqual([2, [["#cake", undefined]]]);
    await act(async () => answers[1]!({ ok: true, dataUrl: "data:image/png;base64,NEW0" }));
    expect(picker.selectedElements.map(({ screenshot }) => screenshot)).toEqual(["data:image/png;base64,NEW0"]);
  });

  it("goes on in the document that the app shows next, without the old picks", async () => {
    await on();
    await says(pick("#bread"));
    shown = {};
    await draw();
    expect([picked(), picker.state.isLoading, placed().length]).toEqual([[], true, 1]);
    // Main answers for a page that has just gone.
    await loads();
    expect([picker.designModeActive, picker.state.isLoading, placed().length]).toEqual([true, false, 2]);
    posts.length = 0;
    await says({ type: "zeros:picker:ready" });
    expect(posts).toContain("activate");
  });

  it("stops where main can't put the picker in, but not for a document that is gone", async () => {
    let answer!: (placed: unknown) => void;
    native.places = () => new Promise(resolve => { answer = resolve; });
    await on();
    shown = {};
    await draw();
    await act(async () => answer({ ok: false }));
    expect(picker.designModeActive).toBe(true);
    const early = answer;
    await loads();
    await act(async () => early({ ok: false }));
    expect(picker.designModeActive).toBe(true);
    await act(async () => answer({ ok: false }));
    expect(picker.designModeActive).toBe(false);
  });

  it("goes by its last start: an earlier one that fails late ends nothing", async () => {
    const answers: Array<(placed: unknown) => void> = [];
    native.places = () => new Promise(resolve => { answers.push(resolve); });
    await on();
    await act(async () => picker.setDesignMode(false));
    await on();
    const [first, second] = answers;
    await act(async () => second!({ ok: true }));
    await act(async () => first!({ ok: false }));
    expect([answers.length, picker.designModeActive]).toEqual([2, true]);
  });
});

it("ends for an artifact whose page leaves by itself, at once, and the next page gets nothing", async () => {
  await make("card");
  await on();
  await says(pick("#bread"));
  await act(async () => native.events.get("html-frame-left")!({ frameName: htmlFrameName("card", "other") }));
  expect(picker.designModeActive).toBe(true);
  await act(async () => native.events.get("html-frame-left")!({ frameName: name() }));
  expect([picker.designModeActive, picked()]).toEqual([false, []]);
  await loads();
  posts.length = 0;
  await says({ type: "zeros:picker:ready" });
  await says(pick("#forged"));
  expect([placed().length, posts, picked()]).toEqual([1, [], []]);
});

it("ends for an artifact that loads its own page again, and goes on for a file, which can't", async () => {
  await make("card");
  await on();
  posts.length = 0;
  await loads();
  expect([picker.designModeActive, placed().length, posts]).toEqual([false, 1, []]);
  await act(async () => root.unmount());
  root = createRoot(host);
  native.asked = [];
  await make("file");
  await on();
  // The old page's `load` came after the app had already shown the next.
  await loads();
  expect([picker.designModeActive, placed().length]).toEqual([true, 2]);
});

it("hears nothing from a page that was still loading when the person started", async () => {
  await make("card");
  shown = {};
  await draw();
  await on();
  posts.length = 0;
  await says(pick("#early"));
  await says({ type: "zeros:picker:exited" });
  expect([picker.designModeActive, picked(), posts, placed()]).toEqual([true, [], [], []]);
  await loads();
  await says(pick("#bread"));
  expect([picked(), placed().length]).toEqual([["#bread"], 1]);
});
