// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://shop.example.test/login"}
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ANNOTATE_PICK_COLORS } from "../../../../../shared/annotate-colors";
import { PICKER_SCRIPT } from "../../../../../electron/iframe-picker-script";
import { sanitizePickerSelection } from "../picker-message-guard";

// jsdom has no layout: every test element gets an explicit viewport rect.
const rects = new WeakMap<Element, DOMRect>();
const realRect = Element.prototype.getBoundingClientRect;
const realRects = Element.prototype.getClientRects;
const realAttachShadow = Element.prototype.attachShadow;
// It can't escape names either, and the picker leaves classes out of a place then.
Object.assign(globalThis, { CSS: { escape: (name: string) => name.replace(/[^\w-]/g, "\\$&").replace(/^\d/, (digit) => `\\3${digit} `) } });
let overlayRoot: ShadowRoot | null = null;
let parent: { postMessage: ReturnType<typeof vi.fn> };

function setRect(el: Element, x: number, y: number, width: number, height: number) {
  rects.set(el, new DOMRect(x, y, width, height));
}

function html(markup: string) {
  document.body.innerHTML = markup;
}

function $(selector: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(selector);
  if (!el) throw new Error(`missing ${selector}`);
  return el;
}

function install() {
  const proxy = new Proxy(window, {
    get(target, key) {
      if (key === "parent") return parent;
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === "function" && typeof key === "string" && /^[a-z]/.test(key)
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
  new Function("window", PICKER_SCRIPT)(proxy);
}

function fromParent(op: string, extra: Record<string, unknown> = {}) {
  const event = new MessageEvent("message", { data: { type: `zeros:picker:${op}`, ...extra } });
  Object.defineProperty(event, "source", { value: parent });
  window.dispatchEvent(event);
}

// Async so MutationObserver microtasks run between timers.
async function flush() {
  await vi.advanceTimersByTimeAsync(200);
}

function sent(op?: string): Array<Record<string, unknown>> {
  return parent.postMessage.mock.calls
    .map(([message]) => message as Record<string, unknown>)
    .filter((message) => !op || message.type === `zeros:picker:${op}`);
}

function lastSent(op: string): Record<string, unknown> {
  const all = sent(op);
  expect(all.length, `no ${op} message`).toBeGreaterThan(0);
  return all[all.length - 1];
}

type Pick = { tag: string; colorIndex: number; mark: number; missing: boolean; selector: string; text?: string; hasShadowRoot: boolean };
function lastPicks(): Pick[] {
  return lastSent("picks-changed").picks as Pick[];
}

function mouse(type: string, el: Element, x: number, y: number, init: MouseEventInit = {}) {
  const event = new MouseEvent(type, {
    bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 0, ...init,
  });
  el.dispatchEvent(event);
  return event;
}

function click(el: Element, init: MouseEventInit = {}, end?: { x: number; y: number }) {
  const r = rects.get(el) ?? new DOMRect(1, 1, 1, 1);
  const x = r.x + 1;
  const y = r.y + 1;
  mouse("mousemove", el, x, y, init);
  mouse("mousedown", el, x, y, init);
  mouse("mouseup", el, end?.x ?? x, end?.y ?? y, init);
  return mouse("click", el, end?.x ?? x, end?.y ?? y, init);
}

function key(type: "keydown" | "keyup", keyName: string, init: KeyboardEventInit = {}, target: EventTarget = document.body) {
  const event = new KeyboardEvent(type, {
    key: keyName,
    code: keyName === " " ? "Space" : keyName,
    bubbles: true,
    cancelable: true,
    composed: true,
    ...init,
  });
  target.dispatchEvent(event);
  return event;
}

function layers(): HTMLElement[] {
  return overlayRoot ? (Array.from(overlayRoot.children) as HTMLElement[]) : [];
}

function visibleLayers(zIndex: string): HTMLElement[] {
  return layers().filter(
    (el) => el.style.getPropertyValue("z-index") === zIndex && el.style.getPropertyValue("display") === "block",
  );
}

/** Colour channels, so expectations compare numbers rather than CSS text. */
function channels(value: string): number[] {
  return (value.match(/\d+(\.\d+)?/g) ?? []).map(Number);
}

function hexChannels(hex: string, alpha?: number): number[] {
  const n = parseInt(hex.slice(1), 16);
  const out = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  return alpha === undefined ? out : [...out, alpha];
}

const FORM = `
  <form class="bz-form" id="login">
    <span class="bz-lbl">Email</span>
    <input class="bz-in" name="email" value="alex@example.com">
    <button class="bz-sbtn" type="button">Continue</button>
  </form>
  <ul class="list"><li>One</li><li>Two</li><li>Three</li><li>Four</li><li>Five</li>
    <li>Six</li><li>Seven</li><li>Eight</li><li>Nine</li></ul>`;

function layoutForm() {
  setRect(document.body, 0, 0, 800, 600);
  setRect($("form"), 40, 100, 380, 200);
  setRect($(".bz-lbl"), 50, 110, 60, 20);
  setRect($("input"), 50, 140, 300, 32);
  setRect($("button"), 50, 200, 120, 32);
  setRect($("ul"), 450, 100, 300, 400);
  document.querySelectorAll("li").forEach((li, i) => setRect(li, 460, 110 + i * 30, 200, 24));
}

beforeEach(async () => {
  vi.useFakeTimers();
  parent = { postMessage: vi.fn() };
  overlayRoot = null;
  Element.prototype.getBoundingClientRect = function () {
    return rects.get(this) ?? new DOMRect(0, 0, 0, 0);
  };
  Element.prototype.getClientRects = function () {
    const r = rects.get(this);
    return (r ? [r] : []) as unknown as DOMRectList;
  };
  Element.prototype.attachShadow = function (init: ShadowRootInit) {
    const root = realAttachShadow.call(this, init);
    if (this.tagName === "ZEROS-DESIGN-MODE") overlayRoot = root;
    return root;
  };
  // jsdom does not implement window focus.
  vi.spyOn(window, "focus").mockImplementation(() => undefined);
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0));
  html(FORM);
  layoutForm();
  install();
  fromParent("activate");
  await flush();
  parent.postMessage.mockClear();
});

afterEach(() => {
  const sentinel = (window as unknown as Record<string, { destroy?: () => void }>).__zerosPickerInstalled__;
  sentinel?.destroy?.();
  delete (window as unknown as Record<string, unknown>).__zerosPickerInstalled__;
  Element.prototype.getBoundingClientRect = realRect;
  Element.prototype.getClientRects = realRects;
  Element.prototype.attachShadow = realAttachShadow;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("Annotate picking: click and ⇧ click", () => {
  it("picks one element with a square 2px border and 14% tint in colour 1, and no name", async () => {
    click($("input"));
    await flush();
    const order = sent().map((m) => m.type);
    expect(order.indexOf("zeros:picker:picks-changed")).toBeLessThan(
      order.indexOf("zeros:picker:single-selected"),
    );
    const single = lastSent("single-selected").payload as Pick;
    expect(single).toMatchObject({ tag: "input", colorIndex: 0, hasShadowRoot: false });
    expect(lastPicks()).toEqual([expect.objectContaining({ tag: "input", colorIndex: 0, missing: false })]);

    const [box] = visibleLayers("2");
    expect(box.style.getPropertyValue("border-top-width")).toBe("2px");
    expect(channels(box.style.getPropertyValue("border-top-color"))).toEqual(hexChannels(ANNOTATE_PICK_COLORS[0]));
    expect(box.style.getPropertyValue("border-radius")).toBe("0");
    expect(channels(box.style.getPropertyValue("background-color"))).toEqual(hexChannels(ANNOTATE_PICK_COLORS[0], 0.14));
    // Offset 3px outside the element.
    expect(box.style.getPropertyValue("left")).toBe("47px");
    expect(box.style.getPropertyValue("top")).toBe("137px");
    expect(box.style.getPropertyValue("width")).toBe("306px");
    // A pick never carries a name on the page (the hover tab is hidden).
    expect(visibleLayers("5")).toHaveLength(0);
  });

  it("keeps the page from seeing the pick's mouse and pointer events", async () => {
    const seen: string[] = [];
    for (const type of ["pointerdown", "mousedown", "mouseup", "click"]) {
      document.addEventListener(type, () => seen.push(type), true);
      $("button").addEventListener(type, () => seen.push(`button-${type}`));
    }
    const pointer = new MouseEvent("pointerdown", { bubbles: true, cancelable: true, composed: true, button: 0 });
    $("button").dispatchEvent(pointer);
    const clicked = click($("button"));
    expect(seen).toEqual([]);
    expect(clicked.defaultPrevented).toBe(true);
    expect(pointer.defaultPrevented).toBe(false);
  });

  it("click replaces the picks; ⇧ click adds in colour order and drops a repeat", async () => {
    click($("input"));
    click($("button"), { shiftKey: true });
    click($(".bz-lbl"), { shiftKey: true });
    await flush();
    expect(lastPicks().map((p) => [p.tag, p.colorIndex])).toEqual([
      ["input", 0], ["button", 1], ["span", 2],
    ]);
    click($("button"), { shiftKey: true });
    await flush();
    expect(lastPicks().map((p) => [p.tag, p.colorIndex])).toEqual([["input", 0], ["span", 2]]);
    // The freed colour is reused before any colour repeats.
    click($("li"), { shiftKey: true });
    await flush();
    expect(lastPicks().map((p) => p.colorIndex)).toEqual([0, 2, 1]);
    click($("ul"));
    await flush();
    expect(lastPicks().map((p) => [p.tag, p.colorIndex])).toEqual([["ul", 0]]);
  });

  it("sends the whole ordered list as batch-selected when Shift is released", async () => {
    click($("input"), { shiftKey: true });
    click($("form"), { shiftKey: true });
    expect(sent("batch-selected")).toHaveLength(0);
    key("keyup", "Shift");
    const batch = lastSent("batch-selected").elements as Pick[];
    expect(batch.map((p) => [p.tag, p.colorIndex])).toEqual([["input", 0], ["form", 1]]);
    expect(lastSent("batch-selected").page).toBe(location.href);
    // A second release without changes sends nothing more.
    key("keyup", "Shift");
    fromParent("flush-batch");
    expect(sent("batch-selected")).toHaveLength(1);
  });

  it("numbers its marks, and each keeps its number while it follows its part", async () => {
    const marks = () => lastPicks().map((p) => p.mark);
    click($("button"));
    await flush();
    const [first] = marks();
    expect([Number.isSafeInteger(first), (lastSent("single-selected").payload as Pick).mark]).toEqual([true, first]);
    click($("input"), { shiftKey: true });
    await flush();
    const [, second] = marks();
    expect([marks()[0], second > first]).toEqual([first, true]);
    key("keyup", "Shift");
    expect((lastSent("batch-selected").elements as Pick[]).map((p) => p.mark)).toEqual([first, second]);
    // Up to the form, and the page puts something before it.
    key("keydown", "ArrowUp");
    await flush();
    $("form").before(document.createElement("form"));
    await flush();
    expect([lastPicks().map((p) => p.tag), marks()]).toEqual([["button", "form"], [first, second]]);
    // Dropped and picked again is another one, in the same colour.
    click($("button"), { shiftKey: true });
    click($("button"), { shiftKey: true });
    await flush();
    expect([lastPicks().map((p) => p.colorIndex), marks()[0], marks()[1] > second]).toEqual([[1, 0], second, true]);
  });

  it("takes the numbers back from the window, and goes on after them", async () => {
    const held = (selector: string, mark: unknown) => ({ selector, tag: "button", text: "Continue", colorIndex: 0, click: { x: 1, y: 1 }, mark }), later = Date.now() + 1e6;
    fromParent("set-picks", { picks: [held("form button", later), held("#gone", 7), held("#older", undefined), held("#other", "7")] });
    await flush();
    const [found, gone, older, other] = lastPicks().map((p) => p.mark);
    expect([found, gone]).toEqual([later, 7]);
    click($("input"), { shiftKey: true });
    await flush();
    expect(new Set([found, gone, older, other, lastPicks()[4].mark]).size).toBe(5);
    expect(lastPicks()[4].mark).toBeGreaterThan(later);
  });

  it("keeps a parent and its child picked together", async () => {
    click($("input"), { shiftKey: true });
    click($("form"), { shiftKey: true });
    await flush();
    expect(lastPicks().map((p) => p.tag)).toEqual(["input", "form"]);
    expect(visibleLayers("2")).toHaveLength(2);
  });

  it("repeats the eight colours after the eighth pick", async () => {
    document.querySelectorAll("li").forEach((li) => click(li, { shiftKey: true }));
    await flush();
    expect(lastPicks().map((p) => p.colorIndex)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 0]);
    const colours = visibleLayers("2").map((box) => box.style.getPropertyValue("border-top-color"));
    expect(colours[8]).toBe(colours[0]);
    expect(new Set(colours.slice(0, 8)).size).toBe(8);
  });

  it("counts a drag under 8px as a click and makes a longer one a region, not a pick", async () => {
    const input = $("input");
    click(input, {}, { x: 51 + 7, y: 141 });
    expect(lastSent("single-selected").payload).toMatchObject({ tag: "input" });
    parent.postMessage.mockClear();
    click($("button"), {}, { x: 51 + 40, y: 201 + 30 });
    await flush();
    expect(sent("single-selected")).toHaveLength(0);
    expect(sent("picks-changed")).toHaveLength(0);
    expect(lastSent("region-drag")).toMatchObject({ phase: "end", rect: { x: 51, y: 201, width: 40, height: 30 } });
  });

  it("downgrades ⌥ click off loopback to a reviewed pick", async () => {
    click($("input"), { altKey: true });
    expect(lastSent("single-selected").payload).toMatchObject({ tag: "input", altKey: true, colorIndex: 0 });
  });
});

describe("Annotate hover and ↑ ↓", () => {
  it("shows a 1.5px border and a name tab with the tag and first class", async () => {
    mouse("mousemove", $("input"), 60, 150);
    await flush();
    const [box] = visibleLayers("4");
    expect(box.style.getPropertyValue("border-top-width")).toBe("1.5px");
    expect(channels(box.style.getPropertyValue("border-top-color"))).toEqual(hexChannels(ANNOTATE_PICK_COLORS[0]));
    const [tab] = visibleLayers("5");
    expect(tab.textContent).toBe("input .bz-in");
    expect(tab.style.getPropertyValue("font-size")).toBe("11.5px");
    expect(channels(tab.style.getPropertyValue("color"))).toEqual([255, 255, 255]);
    // Above the border's top-left edge: 140 - 3 - 18.
    expect(tab.style.getPropertyValue("top")).toBe("119px");
    expect(tab.style.getPropertyValue("left")).toBe("47px");
  });

  it("moves the hover to the parent and first child; a click then picks it", async () => {
    mouse("mousemove", $("input"), 60, 150);
    expect(key("keydown", "ArrowUp").defaultPrevented).toBe(true);
    await flush();
    expect(visibleLayers("5")[0].textContent).toBe("form .bz-form");
    key("keydown", "ArrowDown");
    await flush();
    expect(visibleLayers("5")[0].textContent).toBe("span .bz-lbl");
    key("keydown", "ArrowUp");
    // A click without moving the pointer picks the hovered form.
    mouse("mousedown", $("input"), 60, 150);
    mouse("mouseup", $("input"), 60, 150);
    expect(lastSent("single-selected").payload).toMatchObject({ tag: "form" });
  });

  it("↵ picks the hovered element", async () => {
    mouse("mousemove", $("button"), 60, 210);
    expect(key("keydown", "Enter").defaultPrevented).toBe(true);
    expect(lastSent("single-selected").payload).toMatchObject({ tag: "button" });
  });

  it("does nothing at the page root or below a leaf", async () => {
    mouse("mousemove", document.body, 5, 5);
    await flush();
    key("keydown", "ArrowUp");
    await flush();
    expect(visibleLayers("5")[0].textContent).toBe("body");
    click($("input"));
    await flush();
    parent.postMessage.mockClear();
    expect(key("keydown", "ArrowDown").defaultPrevented).toBe(true);
    await flush();
    expect(sent("picks-changed")).toHaveLength(0);
  });

  it("moves a pick to its parent, keeping its colour", async () => {
    click($("input"));
    click($("button"), { shiftKey: true });
    await flush();
    key("keydown", "ArrowUp");
    await flush();
    expect(lastPicks().map((p) => [p.tag, p.colorIndex])).toEqual([["input", 0], ["form", 1]]);
    expect(lastSent("picks-changed").reason).toBe("move");
    expect(lastSent("picks-changed").active).toBe(1);
  });

  it("⇧↑ keeps the pick and adds its parent in the next colour; ⇧↓ adds the first child", async () => {
    click($("button"));
    key("keydown", "ArrowUp", { shiftKey: true });
    await flush();
    expect(lastPicks().map((p) => [p.tag, p.colorIndex])).toEqual([["button", 0], ["form", 1]]);
    expect(lastSent("picks-changed").reason).toBe("add-related");
    // Already picked: ⇧↓ from the form reaches the label, a new element.
    key("keydown", "ArrowDown", { shiftKey: true });
    await flush();
    expect(lastPicks().map((p) => [p.tag, p.colorIndex])).toEqual([
      ["button", 0], ["form", 1], ["span", 2],
    ]);
    // Shift-held keyboard adds reach the legacy batch on release.
    key("keyup", "Shift");
    expect((lastSent("batch-selected").elements as Pick[]).map((p) => p.tag)).toEqual(["button", "form", "span"]);
  });

  it("never moves a pick onto an element that is already picked", async () => {
    click($("form"));
    click($("input"), { shiftKey: true });
    await flush();
    parent.postMessage.mockClear();
    key("keydown", "ArrowUp");
    await flush();
    expect(sent("picks-changed")).toHaveLength(0);
  });

  it("lets the parent forward ↑ ↓ for a given pick", async () => {
    click($("input"));
    click($("li"), { shiftKey: true });
    await flush();
    fromParent("move-pick", { direction: "up", add: false, index: 0 });
    await flush();
    expect(lastPicks().map((p) => p.tag)).toEqual(["form", "li"]);
    fromParent("move-pick", { direction: "sideways" });
    fromParent("move-pick", { direction: "up", add: true, index: 1 });
    await flush();
    expect(lastPicks().map((p) => [p.tag, p.colorIndex])).toEqual([["form", 0], ["li", 1], ["ul", 2]]);
  });

  it("leaves arrows, Space and ↵ to a focused page text field", async () => {
    const input = $("input") as HTMLInputElement;
    input.focus();
    expect(key("keydown", "ArrowUp", {}, input).defaultPrevented).toBe(false);
    expect(key("keydown", " ", {}, input).defaultPrevented).toBe(false);
    expect(sent("space-held")).toHaveLength(0);
    // Picking elsewhere takes focus back to Annotate.
    click($("button"));
    expect(document.activeElement).not.toBe(input);
    expect(key("keydown", " ").defaultPrevented).toBe(true);
    expect(lastSent("space-held").held).toBe(true);
  });
});

describe("Annotate Space and Escape", () => {
  it("holding Space passes clicks to the page and fades the overlays", async () => {
    click($("input"));
    await flush();
    parent.postMessage.mockClear();
    const seen: string[] = [];
    $("button").addEventListener("click", () => seen.push("click"));
    const down = key("keydown", " ");
    expect(down.defaultPrevented).toBe(true);
    expect(lastSent("space-held").held).toBe(true);
    const host = document.querySelector("zeros-design-mode") as HTMLElement;
    expect(host.style.getPropertyValue("opacity")).toBe("0.35");
    expect(key("keydown", " ", { repeat: true }).defaultPrevented).toBe(true);
    click($("button"));
    expect(seen).toEqual(["click"]);
    expect(sent("single-selected")).toHaveLength(0);
    // Other keys, Escape included, belong to the page while Space is held.
    expect(key("keydown", "Escape").defaultPrevented).toBe(false);
    expect(key("keyup", " ").defaultPrevented).toBe(true);
    expect(lastSent("space-held").held).toBe(false);
    expect(host.style.getPropertyValue("opacity")).toBe("1");
    // The open page state (here: focus target) is left alone, and picking resumes.
    click($("button"));
    expect(lastSent("single-selected").payload).toMatchObject({ tag: "button" });
  });

  it("resumes picking when the window loses focus mid-hold", async () => {
    key("keydown", " ");
    window.dispatchEvent(new Event("blur"));
    expect(lastSent("space-held").held).toBe(false);
  });

  it("forwards Space from the app chrome", async () => {
    fromParent("space-hold", { held: true });
    expect(lastSent("space-held").held).toBe(true);
    fromParent("space-hold", { held: false });
    expect(lastSent("space-held").held).toBe(false);
  });

  it("Escape clears the picks first, then leaves the mode", async () => {
    click($("input"));
    await flush();
    key("keydown", "Escape");
    expect(lastPicks()).toEqual([]);
    expect(lastSent("picks-changed").reason).toBe("escape");
    expect(sent("exited")).toHaveLength(0);
    key("keydown", "Escape");
    expect(sent("exited")).toHaveLength(1);
    expect(document.querySelector("zeros-design-mode")).toBeNull();
    expect(document.body.style.getPropertyValue("cursor")).toBe("");
  });
});

describe("Annotate page changes", () => {
  it("marks what the app still holds from before the page loaded again, in its order and colours, and says what is gone", async () => {
    const held = (selector: string, tag: string, text: string, colorIndex: number) =>
      ({ selector, tag, text, colorIndex, click: { x: 51, y: 141 }, rect: { x: 1, y: 2, width: 3, height: 4 }, componentName: null, altKey: false, hasShadowRoot: false, href: "https://shop.example.test/login" });
    click($("ul"));
    fromParent("set-picks", { picks: [held("#gone", "h1", "Welcome", 3), held(".bz-in", "input", "", 1), held("form button", "button", "Continue", 0)] });
    await flush();
    expect(lastSent("picks-changed")).toMatchObject({ reason: "resolved", active: 2, page: location.href });
    expect(lastPicks().map((p) => [p.tag, p.colorIndex, p.missing])).toEqual([["h1", 3, true], ["input", 1, false], ["button", 0, false]]);
    // The one that is there says where it is now; the one that is gone, where it was.
    expect((lastPicks() as unknown as Array<{ rect: object }>).map(({ rect }) => rect)).toEqual([{ x: 1, y: 2, width: 3, height: 4 }, { x: 50, y: 140, width: 300, height: 32 }, { x: 50, y: 200, width: 120, height: 32 }]);
    expect(visibleLayers("2")).toHaveLength(2);
    // It comes later, for example with the page's own script.
    const late = document.createElement("h1");
    late.id = "gone";
    setRect(late, 40, 20, 200, 40);
    document.body.append(late);
    await vi.advanceTimersByTimeAsync(1_200);
    expect(lastPicks().map((p) => p.missing)).toEqual([false, false, false]);
    // The app knows what it takes back.
    fromParent("remove-selection-at", { index: 0 });
    click($("button"), { shiftKey: true });
    await flush();
    expect(lastPicks().map((p) => p.tag)).toEqual(["input"]);
  });

  it("marks nothing that it is given while it sleeps, or that names nothing", async () => {
    fromParent("set-picks", { picks: [null, {}, { selector: 7 }] });
    await flush();
    expect([lastPicks(), visibleLayers("2")]).toEqual([[], []]);
    fromParent("deactivate");
    parent.postMessage.mockClear();
    fromParent("set-picks", { picks: [{ selector: ".bz-in", tag: "input", click: { x: 1, y: 1 } }] });
    fromParent("activate");
    await flush();
    expect([sent("picks-changed"), visibleLayers("2")]).toEqual([[], []]);
  });

  it("follows a re-rendered element by selector and reports a gone one as missing", async () => {
    click($("button"));
    await flush();
    parent.postMessage.mockClear();
    // Hot reload replaces the node.
    const replacement = document.createElement("button");
    replacement.className = "bz-sbtn";
    replacement.textContent = "Continue";
    setRect(replacement, 60, 260, 140, 32);
    $("button").replaceWith(replacement);
    await flush();
    expect(lastPicks()).toEqual([expect.objectContaining({ tag: "button", missing: false })]);
    expect(lastSent("picks-changed").reason).toBe("resolved");
    expect(visibleLayers("2")[0].style.getPropertyValue("top")).toBe("257px");

    replacement.remove();
    await flush();
    expect(lastPicks()).toEqual([expect.objectContaining({ missing: true, tag: "button" })]);
    expect(visibleLayers("2")).toHaveLength(0);
  });

  it.each([["Continue", true], ["Continue to the address for the delivery", false]])("finds a moved element by its text when that names it: %s", async (words, missing) => {
    $("button").textContent = words;
    click($("button"));
    await flush();
    const moved = document.createElement("button");
    moved.textContent = words;
    setRect(moved, 10, 400, 100, 30);
    $("button").remove();
    $("ul").before(moved);
    await vi.advanceTimersByTimeAsync(1200);
    expect(lastPicks()).toEqual([expect.objectContaining({ missing, tag: "button" })]);
  });

  it("redraws picks when the page scrolls a nested container", async () => {
    click($("li"));
    await flush();
    setRect($("li"), 460, 50, 200, 24);
    $("ul").dispatchEvent(new Event("scroll"));
    await flush();
    expect(visibleLayers("2")[0].style.getPropertyValue("top")).toBe("47px");
  });

  it("stops fighting a page that keeps removing the overlay host", async () => {
    let removals = 0;
    const observer = new MutationObserver(() => {
      const host = document.querySelector("zeros-design-mode");
      if (host && removals < 1000) {
        removals += 1;
        host.remove();
      }
    });
    observer.observe(document.documentElement, { childList: true });
    document.querySelector("zeros-design-mode")?.remove();
    click($("input"));
    await vi.advanceTimersByTimeAsync(900);
    observer.disconnect();
    expect(removals).toBeLessThanOrEqual(10);
    // After the window passes, a later render attaches again.
    await vi.advanceTimersByTimeAsync(1500);
    click($("button"));
    await flush();
    expect(document.querySelector("zeros-design-mode")).not.toBeNull();
  });

  it("flags elements inside a shadow root", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    setRect(host, 0, 520, 100, 40);
    const root = host.attachShadow({ mode: "open" });
    root.innerHTML = '<a class="inner">Docs</a>';
    const inner = root.querySelector("a")!;
    setRect(inner, 0, 520, 50, 20);
    click(inner);
    expect(lastSent("single-selected").payload).toMatchObject({ tag: "a", hasShadowRoot: true });
  });

  it("shields embedded frames so a click can't pick or reach inside them", async () => {
    const frame = document.createElement("iframe");
    document.body.append(frame);
    setRect(frame, 100, 320, 300, 150);
    await flush();
    const shield = visibleLayers("1")[0];
    expect(shield.style.getPropertyValue("pointer-events")).toBe("auto");
    expect(shield.style.getPropertyValue("left")).toBe("100px");
    mouse("mousemove", shield, 150, 350);
    await flush();
    expect(visibleLayers("5")[0].textContent).toMatch(/^Can't pick inside/);
    mouse("mousedown", shield, 150, 350);
    mouse("mouseup", shield, 150, 350);
    expect(sent("single-selected")).toHaveLength(0);
    // Holding Space lifts the shields so the frame can be used.
    key("keydown", " ");
    await flush();
    expect(visibleLayers("1")).toHaveLength(0);
  });
});

describe("Annotate parent controls", () => {
  it("does not echo removals the parent made", async () => {
    click($("input"));
    click($("button"), { shiftKey: true });
    await flush();
    parent.postMessage.mockClear();
    fromParent("remove-selection-at", { index: 0 });
    await flush();
    expect(visibleLayers("2")).toHaveLength(1);
    fromParent("clear-selections");
    await flush();
    expect(visibleLayers("2")).toHaveLength(0);
    expect(sent("picks-changed")).toHaveLength(0);
  });

  it("lights a pick with a 3px border and 24% fill", async () => {
    click($("input"));
    await flush();
    fromParent("light-pick", { index: 0 });
    await flush();
    const [box] = visibleLayers("2");
    expect(box.style.getPropertyValue("border-top-width")).toBe("3px");
    expect(channels(box.style.getPropertyValue("background-color"))).toEqual(hexChannels(ANNOTATE_PICK_COLORS[0], 0.24));
    fromParent("light-pick", { index: null });
    await flush();
    expect(visibleLayers("2")[0].style.getPropertyValue("border-top-width")).toBe("2px");
  });

  it("draws numbered pins on elements and rects, follows them and reports gone ones", async () => {
    fromParent("set-pins", {
      pins: [
        { id: "n1", number: 1, targets: [{ selector: "form#login", tag: "form", text: "" }] },
        { id: "n2", number: 2, targets: [], rect: { x: 500, y: 900, width: 100, height: 50 } },
        { id: "n3", number: 3, targets: [{ selector: "#gone", tag: "div", text: "Nothing" }] },
        { id: "", number: 4, targets: [{ selector: "form" }] },
      ],
    });
    await flush();
    const pinsDrawn = visibleLayers("6");
    expect(pinsDrawn.map((p) => p.textContent)).toEqual(["1", "2"]);
    expect(pinsDrawn[0].style.getPropertyValue("left")).toBe("25px");
    expect(pinsDrawn[0].style.getPropertyValue("top")).toBe("85px");
    expect(pinsDrawn[0].style.getPropertyValue("min-width")).toBe("20px");
    expect(pinsDrawn[1].style.getPropertyValue("top")).toBe("885px");
    expect(lastSent("pins-status").pins).toEqual([
      { id: "n1", found: true, places: [expect.stringContaining("login")] }, { id: "n2", found: true, places: [] }, { id: "n3", found: false, places: [null] },
    ]);

    fromParent("highlight-pin", { id: "n1" });
    await flush();
    const [dashed] = visibleLayers("3");
    expect(dashed.style.getPropertyValue("border-top-style")).toBe("dashed");

    pinsDrawn[0].dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(lastSent("pin-click").id).toBe("n1");

    // Scrolling moves the element; the pin follows.
    setRect($("form"), 40, 20, 380, 200);
    window.dispatchEvent(new Event("scroll"));
    await flush();
    expect(visibleLayers("6")[0].style.getPropertyValue("top")).toBe("5px");

    $("form").remove();
    await vi.advanceTimersByTimeAsync(1200);
    expect(lastSent("pins-status").pins).toEqual([
      { id: "n1", found: false, places: [null] }, { id: "n2", found: true, places: [] }, { id: "n3", found: false, places: [null] },
    ]);
  });
});

describe("Annotate finds a part again", () => {
  const rows = (...names: string[]) =>
    `<table>${names.map((name) => `<tr><td>${name}</td><td>${name.length * 100 + name.charCodeAt(0)}</td><td><a>Edit</a><a>Delete</a></td></tr>`).join("")}</table>`;
  const cards = (...names: string[]) =>
    names.map((name) => `<section><h2>${name}</h2><div><button>Buy</button><button>More</button></div></section>`).join("");
  const list = (...names: string[]) => `<ul>${names.map((name) => `<li>${name}</li>`).join("")}</ul>`;
  const images = (...names: string[]) => `<div>${names.map((name) => `<img src="${name}.png?v=1">`).join("")}</div>`;
  const figures = (...names: string[]) => names.map((name) => `<figure><img src="${name}.png"><figcaption>${name}</figcaption></figure>`).join("");
  /** A list of orders: what it is, and how it stands. */
  const orders = (...list: Array<[string, string]>) => `<h2>Orders</h2><table>${list.map(([name, state]) => `<tr><td>${name}</td><td><span>${state}</span> <a>Edit</a></td></tr>`).join("")}</table>`;
  const boxes = (...list: Array<[string, string]>) => `<div>${list.map(([name, state]) => `<div><div>${name}</div><div><b>${state}</b> <i>since Monday</i></div></div>`).join("")}</div>`;
  const steps = (...names: string[]) => names.map((name, i) => `<section id="step-${i + 1}"><h3>${name}</h3><p>About ${name}</p></section>`).join("");
  const entries = (...states: string[]) => `<dl>${states.map((state, i) => `<dt>${["Rye", "Oat", "Spelt"][i]}</dt><dd><b>${state}</b> <a>Edit</a></dd>`).join("")}</dl>`;
  /** A page made of plain boxes: a bar, the headline with two links, and the end of the page. */
  const landing = (headline: string) =>
    `<div><b>Bakery</b><a>Contact</a></div><div><h1>${headline}</h1><p>Baked at night</p><p><a>Get started</a><a>Sign in</a></p></div><div><i>Imprint</i><a>Contact</a></div>`;
  /** The same button in the bar and under the headline. */
  const twice = (look: string, before = "", headline = "Fresh bread", box = "hero") =>
    `<nav class="bar"><b>Bakery</b><a class="btn">Get started</a></nav>${before}<section class="${box}"><h1>${headline}</h1><a class="${look}">Get started</a><a class="btn">Sign in</a></section>`;
  const LONG = "Our bread sells best early on Saturday";
  const many = (...first: string[]) => list(...first, ...Array.from({ length: 2_100 }, (_, i) => `Item ${i}`));

  // What the page was, the part that was clicked, what the page is now, and where that part is now. Null: it is gone.
  const cases: Array<[string, string, string, string, string | null]> = [
    ["stays on a page that did not change", rows("Sourdough", "Croissant"), "tr:nth-of-type(2) td", rows("Sourdough", "Croissant"), "tr:nth-of-type(2) td"],
    ["moves with its row when one is added before", rows("Sourdough", "Croissant"), "tr:nth-of-type(2) td", rows("Baguette", "Sourdough", "Croissant"), "tr:nth-of-type(3) td"],
    ["is gone with its row", rows("Sourdough", "Croissant", "Lemon cake"), "tr:nth-of-type(2) td", rows("Sourdough", "Lemon cake"), null],
    ["is gone when the words of a row changed, which may be another one", rows("Sourdough", "Croissant"), "tr:nth-of-type(2) td", rows("Sourdough", "Brioche"), null],
    ["stays on the only word like it when other words of its row changed", "<p><b>Rye</b> <i>4</i></p><p><b>Oat</b> <i>5</i></p>", "p:nth-of-type(2) b", "<p><b>Rye</b> <i>4</i></p><p><b>Oat</b> <i>6</i></p>", "p:nth-of-type(2) b"],
    ["is gone when the only word like it stands in another row", orders(["Rye", "Open"], ["Lemon cake", "Late"], ["Oat", "Open"]), "tr:nth-of-type(2) span", orders(["Rye", "Open"], ["Lemon cake", "Open"], ["Oat", "Late"]), null],
    ["stays at its place, also when another row took that place and the only word like it, which looks the same", orders(["Rye", "Open"], ["Lemon cake", "Late"], ["Oat", "Open"]), "tr:nth-of-type(2) span", orders(["Rye", "Open"], ["Oat", "Late"]), "tr:nth-of-type(2) span"],
    ["is gone when a phrase that only its row had stands in another", orders(["Rye", "Open"], ["Oat", "Waiting for delivery"]), "tr:nth-of-type(2) span", orders(["Rye", "Waiting for delivery"], ["Oat", "Open"]), null],
    ["is gone when another row, made of plain boxes, says the same with the same words beside it", boxes(["Rye", "Open"], ["Oat", "Late"], ["Spelt", "Open"]), "body > div > div:nth-of-type(2) b", boxes(["Rye", "Late"], ["Oat", "Open"], ["Spelt", "Open"]), null],
    ["moves with its row when the only word like it moved along", orders(["Rye", "Open"], ["Lemon cake", "Late"]), "tr:nth-of-type(2) span", orders(["Spelt", "Open"], ["Rye", "Open"], ["Lemon cake", "Late"]), "tr:nth-of-type(3) span"],
    ["moves when its words name it by themselves", `<p>Rye</p><p>${LONG}</p>`, "p:nth-of-type(2)", `<p>Spelt</p><p>Rye</p><p>${LONG}</p>`, "p:nth-of-type(3)"],
    ["stays on the only button like it when everything around it is new", "<h1>Sales</h1><p>Bread</p><table><tr><td>Rye</td></tr></table><p><button>Order flour</button></p>", "button", "<h1>Sales, week 12</h1><p>Cakes</p><p><button>Order flour</button></p>", "button"],
    ["stays on a link of a page whose headline changed", landing("Fresh bread"), "p:nth-of-type(2) a:nth-of-type(2)", landing("Fresh bread, every day"), "p:nth-of-type(2) a:nth-of-type(2)"],
    ["stays on a link that is at the top and at the bottom of a page whose headline changed", landing("Fresh bread"), "div:nth-of-type(1) a", landing("Fresh bread, every day"), "div:nth-of-type(1) a"],
    ["is gone when the same words are elsewhere, and other words of its own box changed", "<div><b>Bakery</b><a>Order</a></div><div><h1>Fresh bread</h1><a>Order</a></div>", "div:nth-of-type(2) a", "<div><b>Bakery</b><a>Order</a></div><div><h1>Cakes</h1><a>Order</a></div>", null],
    ["is gone when the only word like it is there twice", "<p>Rye</p><p><b>Late</b></p><p>Oat</p>", "b", "<p>Rye</p><p><b>Late</b></p><p>Oat <b>Late</b></p>", null],
    ["stays on the only picture like it when the words around it are new", `<p>Rye</p>${images("bread", "cakes")}`, "img:nth-of-type(2)", `<p>Oat</p>${images("bread", "cakes")}`, "img:nth-of-type(2)"],
    ["is gone with its numbered step, when the next one takes its number", steps("Mix", "Knead", "Bake"), "#step-2 h3", steps("Mix", "Bake"), null],
    ["is gone as a numbered step, when the next one takes its number", steps("Mix", "Knead", "Bake"), "#step-2", steps("Mix", "Bake"), null],
    ["moves with its step to another number", steps("Mix", "Knead"), "#step-2 h3", steps("Weigh", "Mix", "Knead"), "#step-3 h3"],
    ["stays in the bar when the same words are elsewhere, and the rest of the page changed", "<nav><a>Home</a><a>Shop</a></nav><p>Rye <a>Shop</a></p>", "nav a:nth-of-type(2)", "<nav><a>Home</a><a>Shop</a></nav><p>Oat</p><p>Rye <a>Shop</a></p>", "nav a:nth-of-type(2)"],
    ["is gone when the word beside it went to another entry, whose name stands outside", entries("Late", "Open"), "dd a", entries("Open", "Late"), null],
    ["is gone when the word beside it went to another entry, and each looks its own way", "<h3>Rye</h3><p><b>Late</b> <a>Edit</a></p><h3>Oat</h3><p>Open <a>Edit</a></p>", "a", "<h3>Rye</h3><p>Open <a>Edit</a></p><h3>Oat</h3><p><b>Late</b> <a>Edit</a></p>", null],
    ["moves with its card when every card has the same button", cards("Bread", "Cakes"), "section:nth-of-type(2) button", cards("Offers", "Bread", "Cakes"), "section:nth-of-type(3) button"],
    ["is gone with its card when every card has the same button", cards("Bread", "Cakes", "Drinks"), "section:nth-of-type(2) button", cards("Bread", "Drinks"), null],
    ["is gone with its card when one card is left", cards("Bread", "Cakes"), "section:nth-of-type(1) button", cards("Cakes"), null],
    ["is gone when a second card with the same button comes before it", cards("Cakes"), "button", cards("Bread", "Cakes"), null],
    ["is gone with its card, though each card has one heading", cards("Bread", "Cakes", "Drinks"), "section:nth-of-type(2) h2", cards("Bread", "Drinks"), null],
    ["moves with its row when every row has the same links", rows("Sourdough", "Croissant"), "tr:nth-of-type(2) a:nth-of-type(2)", rows("Baguette", "Sourdough", "Croissant"), "tr:nth-of-type(3) a:nth-of-type(2)"],
    ["stays where the same words are twice in one list", list("Milk", "Milk"), "li:nth-of-type(2)", list("Milk", "Milk"), "li:nth-of-type(2)"],
    ["is gone when nobody can say which of two it was", list("Milk", "Milk"), "li:nth-of-type(2)", list("Egg", "Milk", "Milk"), null],
    ["is gone from its list when another list has the same words", list("Milk", "Egg") + list("Milk", "Salt"), "ul:nth-of-type(1) li", list("Egg") + list("Milk", "Salt"), null],
    ["stays on a picture without words", images("bread", "cakes"), "img:nth-of-type(2)", images("bread", "cakes"), "img:nth-of-type(2)"],
    ["moves with a picture that has words beside it", figures("bread", "cakes"), "figure:nth-of-type(2) img", figures("offers", "bread", "cakes"), "figure:nth-of-type(3) img"],
    ["is gone with a picture when nothing beside it tells which one it was", images("open", "late", "open"), "img:nth-of-type(2)", images("open", "open", "late"), null],
    ["is gone with a picture without words", images("bread", "cakes", "drinks"), "img:nth-of-type(2)", images("bread", "drinks"), null],
    ["stays on a heading that was only reworded", "<main><h1>Bakery</h1><p>Open</p></main>", "h1", "<main><h1>Our bakery</h1><p>Open</p></main>", "h1"],
    ["stays on a part with an id that was only reworded", '<ul><li>Rye</li><li id="oat">Oat</li></ul>', "#oat", '<ul><li>Spelt</li><li>Rye</li><li id="oat">Oat bread</li></ul>', "#oat"],
    ["stays on a part that got a class and a box around it", "<p>Rye</p><p>Oat</p>", "p:nth-of-type(2)", '<p>Rye</p><div><p class="red">Oat</p></div>', "p.red"],
    ["stays when only its class changed, though the same words are elsewhere", twice("btn"), "section a", twice("lg:red"), "section a"],
    ["stays when only the class of its box changed", twice("btn"), "section a", twice("btn", "", "Fresh bread", "wide"), "section a"],
    ["is gone when it has another class and stands elsewhere", twice("btn"), "section a", twice("red", "<section><p>Offers</p></section>"), null],
    ["is gone when it has another class and other words around it", twice("btn"), "section a", twice("red", "", "Cakes"), null],
    ["is gone when a part with another class and the same words took the place of its row", rows("Rye", "Oat").replace(/<a>/g, '<a class="btn">'), "tr:nth-of-type(2) a", rows("Rye", "Spelt"), null],
    ["is gone when its class changed and the only box around it is one of two now", '<div class="hero"><h1>Bread</h1><a class="btn">Order</a></div><p><a>Order</a></p>', "a", '<div class="hero"><h1>Bread</h1></div><div class="hero"><h1>Bread</h1><a class="red">Order</a></div><p><a>Order</a></p>', null],
    ["stays on words with a sign that the app does not keep", "<p>Rye</p><p>Oat\u0007bread</p>", "p:nth-of-type(2)", "<p>Rye</p><p>Oat\u0007bread</p>", "p:nth-of-type(2)"],
    ["moves with its row in a form whose fields carry the names of its own parts", `<form><input name="parentElement"><input name="contains">${rows("Rye", "Oat")}</form>`, "tr:nth-of-type(2) a", `<form><input name="parentElement"><input name="contains">${rows("Spelt", "Rye", "Oat")}</form>`, "tr:nth-of-type(3) a"],
    ["is gone when the page changed only far below its first words", `<p>${LONG}, ${LONG}, ${LONG}, ${LONG}</p><b>Late</b><i>Rye</i>`, "b", `<p>${LONG}, ${LONG}, ${LONG}, ${LONG}</p><b>Open</b><b>Late</b><i>Rye</i>`, null],
    ["stays on a page that is too large to compare", many("Rye", "Oat"), "li:nth-of-type(2)", many("Rye", "Oat"), "li:nth-of-type(2)"],
    ["is gone from a page that is too large to compare", many("Rye", "Oat"), "li:nth-of-type(2)", many("Spelt", "Rye", "Oat"), null],
  ];

  function show(markup: string) {
    html(markup);
    document.querySelectorAll("body *").forEach((el, i) => setRect(el, 20, 40 + i * 20, 100, 16));
  }

  // As the app holds it: past its guard.
  async function pickIn(markup: string, selector: string) {
    show(markup);
    await flush();
    click($(selector));
    await flush();
    const viewport = { width: 100_000, height: 100_000 };
    const pick = sanitizePickerSelection(lastPicks()[0], { origin: location.origin, viewport });
    parent.postMessage.mockClear();
    return pick!;
  }

  it.each(cases)("a note that is open %s", async (_name, before, selector, after, now) => {
    const pick = await pickIn(before, selector);
    fromParent("deactivate");
    show(after);
    fromParent("activate");
    fromParent("set-picks", { picks: [pick] });
    await flush();
    const [found] = lastPicks() as unknown as Array<{ missing: boolean; text?: string; rect: { y: number } }>;
    if (now) expect([found.missing, found.rect.y, found.text]).toEqual([false, rects.get($(now))!.y, $(now).textContent!.replace("\u0007", " ")]);
    else expect([found.missing, found.rect, found.text ?? ""]).toEqual([true, pick.rect, pick.text ?? ""]);
  });

  it.each(cases)("a note on a page that draws itself again %s", async (_name, before, selector, after, now) => {
    await pickIn(before, selector);
    show(after);
    await flush();
    const [found] = lastPicks() as unknown as Array<{ missing: boolean; rect: { y: number } }>;
    expect([found.missing, ...(now ? [found.rect.y] : [])]).toEqual([!now, ...(now ? [rects.get($(now))!.y] : [])]);
  });

  it.each(cases)("a saved note %s", async (_name, before, selector, after, now) => {
    const { tag, text = "", around, ...pick } = await pickIn(before, selector);
    fromParent("deactivate");
    show(after);
    fromParent("activate");
    fromParent("set-pins", { pins: [{ id: "n1", number: 1, targets: [{ selector: pick.selector, tag, text, around }] }] });
    await flush();
    const [status] = lastSent("pins-status").pins as Array<{ id: string; found: boolean; places: Array<string | null> }>;
    expect([status.id, status.found, status.places.map((place) => place && document.querySelector(place))]).toEqual(["n1", now !== null, [now && $(now)]]);
    expect(visibleLayers("6").map((pin) => pin.style.getPropertyValue("top"))).toEqual(now ? [`${rects.get($(now))!.y - 15}px`] : []);
  });

  it("says where a part stands after the page put something before it, also without drawing it again", async () => {
    const { tag, text = "", around, selector } = await pickIn(cards("Bread", "Cakes"), "section:nth-of-type(2) button");
    fromParent("set-pins", { pins: [
      { id: "n1", number: 1, targets: [{ selector, tag, text, around }] },
      { id: "open", number: 2, quiet: true, targets: [{ selector, tag, text, around }, { selector: "td", tag: "td", text: "Gone", around: "|" }] },
    ] });
    await flush();
    const places = () => (lastSent("pins-status").pins as Array<{ places: Array<string | null> }>).map((pin) => pin.places.map((place) => place && document.querySelector(place)));
    const button = $("section:nth-of-type(2) button");
    expect([places(), visibleLayers("6")]).toEqual([[[button], [button, null]], [expect.anything()]]);
    document.body.insertAdjacentHTML("afterbegin", cards("Offers"));
    await flush();
    expect(places()).toEqual([[button], [button, null]]);
    // The note that is open hears it, too, and nothing when only a class changed.
    expect([lastSent("picks-changed").reason, document.querySelector(lastPicks()[0].selector)]).toEqual(["resolved", button]);
    parent.postMessage.mockClear();
    button.className = "busy";
    $("section:nth-of-type(3)").className = "busy";
    await flush();
    expect(sent("picks-changed")).toEqual([]);
  });

  it("looks for a part again where it stood last, when the page moved it before", async () => {
    const page = (...before: string[]) => `<h1>Sales</h1>${before.map((text) => `<p>${text}</p>`).join("")}<p><button>Order flour</button></p>`;
    const { tag, text = "", around, selector } = await pickIn(page("Bread"), "button");
    fromParent("set-pins", { pins: [{ id: "n1", number: 1, targets: [{ selector, tag, text, around }] }] });
    await flush();
    $("h1").insertAdjacentHTML("afterend", "<p>Rolls</p>");
    await flush();
    show(page("Cakes", "Tarts"));
    await vi.advanceTimersByTimeAsync(1200);
    expect((lastSent("pins-status").pins as Array<{ found: boolean }>).map(({ found }) => found)).toEqual([true]);
  });

  it("rests while nobody sees the page: it measures nothing of its own accord, and still says what stands elsewhere", async () => {
    const { tag, text = "", around, selector } = await pickIn("<h1>Sales</h1><button>Order flour</button>", "button");
    fromParent("set-pins", { pins: [{ id: "n1", number: 1, targets: [{ selector, tag, text, around }] }] });
    await vi.advanceTimersByTimeAsync(1200);
    let measured = 0;
    const counted = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function () { measured += 1; return counted.call(this); };
    const during = async (ms: number) => { measured = 0; await vi.advanceTimersByTimeAsync(ms); return measured; };
    expect(await during(2_000)).toBeGreaterThan(0);
    fromParent("rest", { on: true });
    expect(await during(5_000)).toBe(0);
    $("h1").insertAdjacentHTML("afterend", "<button>Order salt</button>");
    await flush();
    expect(lastSent("pins-status")).toMatchObject({ page: location.href, pins: [{ id: "n1", found: true, places: [expect.stringMatching(/nth-of-type\(2\)$/)] }] });
    fromParent("rest", { on: false });
    expect(await during(100)).toBeGreaterThan(0);
    // Annotate that starts anew looks again, whatever was said before.
    fromParent("rest", { on: true });
    fromParent("deactivate");
    fromParent("activate");
    fromParent("set-pins", { pins: [{ id: "n1", number: 1, targets: [{ selector: "h1", tag: "h1", text: "Sales" }] }] });
    await flush();
    expect(await during(2_000)).toBeGreaterThan(0);
  });

  it("says once more where its picks stand when somebody sees the page again, because nobody heard it before", async () => {
    await pickIn(cards("Bread", "Cakes"), "section:nth-of-type(2) button");
    fromParent("rest", { on: true });
    $("section").insertAdjacentHTML("beforebegin", "<section><h2>Offers</h2></section>");
    await flush();
    const [heard, place] = [sent("picks-changed").length, lastPicks()[0]!.selector];
    expect(place).toContain("section:nth-of-type(3)");
    fromParent("rest", { on: false });
    await flush();
    expect([sent("picks-changed").length, lastSent("picks-changed").reason, lastPicks().map(({ selector }) => selector)]).toEqual([heard + 1, "resolved", [place]]);
    // Nothing is picked, so there is nothing to say.
    fromParent("clear-selections");
    fromParent("rest", { on: true });
    fromParent("rest", { on: false });
    await flush();
    expect(sent("picks-changed")).toHaveLength(heard + 1);
  });

  it("a note saved by an earlier version stays by its place and words, or by its words alone", async () => {
    show(rows("Baguette", "Sourdough", "Croissant", LONG) + images("bread"));
    const target = (selector: string, tag: string, text: string) => ({ selector, tag, text });
    const targets = [
      target("tr:nth-of-type(1) > td:nth-of-type(1)", "td", "Baguette"),
      target("tr:nth-of-type(1) > td:nth-of-type(1)", "td", LONG),
      target("tr:nth-of-type(1) > td:nth-of-type(1)", "td", "Croissant"),
      target("tr:nth-of-type(1) > td:nth-of-type(1)", "td", "Brioche"),
      target("tr:nth-of-type(2) > td:nth-of-type(3) > a:nth-of-type(1)", "a", "Edit"),
      target("tr:nth-of-type(9) > td:nth-of-type(3) > a:nth-of-type(1)", "a", "Edit"),
      target("img", "img", ""),
    ];
    fromParent("set-pins", { pins: targets.map((one, i) => ({ id: `n${i}`, number: i + 1, targets: [one] })) });
    await flush();
    expect((lastSent("pins-status").pins as Array<{ found: boolean }>).map(({ found }) => found)).toEqual([true, true, false, false, true, false, true]);
  });
});

describe("Annotate shortcut and pin anchors", () => {
  // D13: ⇧⌘D typed into a page field stays with the field, active or not.
  it("leaves ⇧⌘D to a focused page text field and to an input method", async () => {
    const chord = { key: "D", code: "KeyD", metaKey: true, shiftKey: true };
    const input = $("input") as HTMLInputElement;
    input.focus();
    expect(key("keydown", "D", chord, input).defaultPrevented).toBe(false);
    input.blur();
    expect(key("keydown", "D", { ...chord, isComposing: true }).defaultPrevented).toBe(false);
    expect(sent("toggle-request")).toHaveLength(0);
    fromParent("deactivate");
    input.focus();
    expect(key("keydown", "D", chord, input).defaultPrevented).toBe(false);
    input.blur();
    expect(key("keydown", "D", chord).defaultPrevented).toBe(true);
    expect(sent("toggle-request")).toHaveLength(1);
  });

  it("names where a hovered or clicked pin sits", async () => {
    fromParent("set-pins", {
      pins: [{ id: "n1", number: 1, targets: [{ selector: "form#login", tag: "form", text: "" }] }],
    });
    await flush();
    const [pin] = visibleLayers("6");
    setRect(pin, 25, 85, 20, 20);
    pin.dispatchEvent(new MouseEvent("mouseenter"));
    expect(lastSent("pin-hover")).toMatchObject({ id: "n1", rect: { x: 25, y: 85, width: 20, height: 20 } });
    pin.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(lastSent("pin-click")).toMatchObject({ id: "n1", rect: { x: 25, y: 85, width: 20, height: 20 } });
  });
});

describe("Annotate on hostile or busy pages", () => {
  it("leaves Escape to a focused page text field and to an input method", async () => {
    click($("button"));
    await flush();
    parent.postMessage.mockClear();
    const input = $("input") as HTMLInputElement;
    input.focus();
    expect(key("keydown", "Escape", {}, input).defaultPrevented).toBe(false);
    input.blur();
    // Escape that cancels a composition is the input method's.
    expect(key("keydown", "Escape", { isComposing: true }).defaultPrevented).toBe(false);
    await flush();
    expect(sent("picks-changed")).toHaveLength(0);
    expect(sent("exited")).toHaveLength(0);
    expect(visibleLayers("2")).toHaveLength(1);
  });

  it("never reads script or style text into a pick", async () => {
    const box = document.createElement("section");
    box.innerHTML = '<script>window.state = { token: "abc123" }</script><style>.x{}</style><b>Plan</b> details';
    document.body.append(box);
    setRect(box, 0, 520, 200, 40);
    click(box);
    expect((lastSent("single-selected").payload as Pick).text).toBe("Plan details");
  });

  it("bounds the text search for many gone pin targets", async () => {
    const extra = Array.from({ length: 100 }, (_, i) => `<p>Para ${i}</p>`).join("");
    document.body.insertAdjacentHTML("beforeend", extra);
    const walkers = vi.spyOn(document, "createTreeWalker");
    const targets = Array.from({ length: 10 }, (_, i) => ({ selector: `#gone-${i}`, tag: "p", text: `Nothing ${i}` }));
    fromParent("set-pins", {
      pins: Array.from({ length: 10 }, (_, i) => ({ id: `n${i}`, number: i + 1, targets })),
    });
    await vi.advanceTimersByTimeAsync(250);
    // 100 targets x 100 paragraphs would be 10,000 comparisons a round.
    expect(walkers.mock.calls.length).toBeLessThanOrEqual(2000);
    walkers.mockClear();
    await vi.advanceTimersByTimeAsync(20_000);
    // Later rounds back off instead of rescanning every 500 ms.
    expect(walkers.mock.calls.length).toBeLessThan(20 * 2000);
    expect(lastSent("pins-status").pins).toHaveLength(10);
  });

  it("clips a frame's shield to the scroll pane around it", async () => {
    const pane = document.createElement("div");
    pane.style.setProperty("overflow-x", "auto");
    pane.style.setProperty("overflow-y", "auto");
    const frame = document.createElement("iframe");
    pane.append(frame);
    document.body.append(pane);
    setRect(pane, 0, 300, 800, 200);
    // Scrolled half out of the pane, over the header above it.
    setRect(frame, 100, 200, 300, 200);
    await flush();
    let [shield] = visibleLayers("1");
    expect(shield.style.getPropertyValue("top")).toBe("300px");
    expect(shield.style.getPropertyValue("height")).toBe("100px");
    // Scrolled fully out: nothing is shielded.
    setRect(frame, 100, 0, 300, 150);
    pane.dispatchEvent(new Event("scroll"));
    await flush();
    expect(visibleLayers("1")).toHaveLength(0);
    // An absolute frame whose containing block is outside the pane escapes it.
    frame.style.setProperty("position", "absolute");
    pane.dispatchEvent(new Event("scroll"));
    await flush();
    [shield] = visibleLayers("1");
    expect(shield.style.getPropertyValue("top")).toBe("0px");
  });

  it("keeps a press with whoever had it when Space changed mid-press", async () => {
    const seen: string[] = [];
    for (const type of ["mouseup", "click"]) {
      $("button").addEventListener(type, () => seen.push(type));
    }
    // Pressed while Space is held, released after Space: the page's press.
    key("keydown", " ");
    mouse("mousedown", $("button"), 60, 210);
    key("keyup", " ");
    mouse("mouseup", $("button"), 60, 210);
    mouse("click", $("button"), 60, 210);
    expect(seen).toEqual(["mouseup", "click"]);
    expect(sent("single-selected")).toHaveLength(0);
    // Pressed while picking, released with Space held: still Annotate's, and
    // not a pick either.
    seen.length = 0;
    mouse("mousedown", $("button"), 60, 210);
    key("keydown", " ");
    mouse("mouseup", $("button"), 60, 210);
    expect(mouse("click", $("button"), 60, 210).defaultPrevented).toBe(true);
    key("keyup", " ");
    expect(seen).toEqual([]);
    expect(sent("single-selected")).toHaveLength(0);
  });

  it("keeps presses on its own pins and shields from the page", async () => {
    const frame = document.createElement("iframe");
    document.body.append(frame);
    setRect(frame, 100, 320, 300, 150);
    fromParent("set-pins", { pins: [{ id: "n1", number: 1, targets: [{ selector: "form#login", tag: "form", text: "" }] }] });
    await flush();
    const seen: string[] = [];
    for (const type of ["pointerdown", "mousedown", "mouseup", "click"]) {
      document.addEventListener(type, () => seen.push(type));
      window.addEventListener(type, () => seen.push(`window-${type}`));
    }
    const [shield] = visibleLayers("1");
    const [pin] = visibleLayers("6");
    for (const target of [shield, pin]) {
      for (const type of ["pointerdown", "mousedown", "mouseup", "click"]) {
        mouse(type, target, 150, 350);
      }
    }
    expect(seen).toEqual([]);
    expect(lastSent("pin-click").id).toBe("n1");
  });
});

function hostStyle(name: string): string {
  return (overlayRoot?.host as HTMLElement | undefined)?.style.getPropertyValue(name) ?? "";
}

function press(el: Element, from: { x: number; y: number }, to: { x: number; y: number }, release = true) {
  mouse("mousedown", el, from.x, from.y);
  mouse("mousemove", el, to.x, to.y, { buttons: 1 });
  if (release) mouse("mouseup", el, to.x, to.y);
}

describe("Annotate regions", () => {
  it("draws a region with a drag and posts its box while it grows", async () => {
    mouse("mousedown", $("form"), 60, 110);
    mouse("mousemove", $("form"), 64, 113, { buttons: 1 });
    expect(sent("region-drag")).toHaveLength(0);
    mouse("mousemove", $("form"), 200, 250, { buttons: 1 });
    expect(lastSent("region-drag")).toMatchObject({
      phase: "move",
      rect: { x: 60, y: 110, width: 140, height: 140 },
      scroll: { x: 0, y: 0 },
    });
    mouse("mousemove", $("form"), 220, 260, { buttons: 1 });
    await flush();
    expect(lastSent("region-drag")).toMatchObject({ phase: "move", rect: { width: 160, height: 150 } });
    mouse("mouseup", $("form"), 210, 270);
    expect(lastSent("region-drag")).toMatchObject({
      phase: "end",
      rect: { x: 60, y: 110, width: 150, height: 160 },
    });
    expect(sent("picks-changed")).toHaveLength(0);
    // The hover box hides while the region is drawn.
    expect(visibleLayers("3")).toHaveLength(0);
  });

  describe("on a picture that the parent shows in the page's place", () => {
    let under: Element | null = null, own: Element | null = null;
    const at = (from: () => Element | null) => ({ value: from, configurable: true });
    beforeEach(() => { under = own = null; Object.defineProperty(document, "elementFromPoint", at(() => under)); setRect(document.documentElement, 0, 0, 1024, 768); });
    afterEach(() => { delete (document as unknown as Record<string, unknown>).elementFromPoint; });
    /** The parent takes a picture. */
    const stand = async (still: number, bare = true) => { fromParent("stand", { still, bare }); await flush(); fromParent("stand-kept", { still }); await flush(); };
    const press = async (el: Element | null, more: object = {}) => {
      under = el;
      const before = sent("single-selected").length, answers = sent("picks-changed").length + sent("pin-click").length;
      fromParent("press-at", { x: 60, y: 210, still: 1, ...more });
      await flush();
      // It always answers, so that nobody waits for it.
      expect(sent("picks-changed").length + sent("pin-click").length).toBeGreaterThan(answers);
      return sent("single-selected").length > before;
    };
    const payload = () => lastSent("single-selected").payload as { tag: string; click: object; rect: object; altKey?: boolean };

    it("takes a press on it like one on the page", async () => {
      await stand(1);
      expect([await press($("button")), lastPicks().map(({ tag }) => tag), payload().click]).toEqual([true, ["button"], { x: 60, y: 210 }]);
      await press($("input"), { shift: true, y: 150 });
      expect(lastPicks().map(({ tag }) => tag)).toEqual(["button", "input"]);
      await press($("input"), { shift: true, y: 150 });
      expect(lastPicks().map(({ tag }) => tag)).toEqual(["button"]);
      await press($("button"), { alt: true });
      expect(payload().altKey).toBe(true);
      // Into an open part of the page's own, as deep as the pointer sees.
      const outer = document.body.appendChild(document.createElement("div")), inner = outer.attachShadow({ mode: "open" }).appendChild(document.createElement("i"));
      Object.defineProperty(outer.shadowRoot!, "elementFromPoint", at(() => inner));
      setRect(outer, 40, 190, 100, 60);
      setRect(inner, 40, 190, 90, 50);
      await stand(2);
      await press(outer, { still: 2 });
      expect(lastPicks().map(({ tag }) => tag)).toEqual(["i"]);
      // And what the page puts into such a part.
      const slotted = outer.appendChild(document.createElement("em"));
      inner.replaceWith(document.createElement("slot"));
      setRect(slotted, 40, 190, 90, 50);
      await stand(3);
      await press(slotted, { still: 3 });
      expect(lastPicks().map(({ tag }) => tag)).toEqual(["em"]);
    });

    it("notes first what is in sight, and stops when it takes too long", async () => {
      document.body.insertAdjacentHTML("afterbegin", `<section>${"<p></p>".repeat(50)}</section>`.repeat(40));
      for (const part of document.querySelectorAll("section, p")) setRect(part, 0, 5_000, 800, 20);
      let ms = 0;
      const now = vi.spyOn(performance, "now").mockImplementation(() => ms += 1), rect = Element.prototype.getBoundingClientRect;
      const reads = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) { return rect.call(this); });
      fromParent("stand", { still: 1, bare: true });
      await flush();
      expect(reads.mock.calls.length).toBeLessThan(1_500);
      reads.mockRestore();
      now.mockRestore();
      fromParent("stand-kept", { still: 1 });
      expect(await press($("button"))).toBe(true);
    });

    it("picks what goes on inside, turns or grows, and says where it was on the picture", async () => {
      $("form").insertAdjacentHTML("beforeend", "<i></i><b>1</b>");
      setRect($("i"), 200, 250, 14, 14);
      setRect($("b"), 230, 250, 10, 14);
      await stand(1);
      setRect($("i"), 197, 247, 20, 20);
      $("b").outerHTML = "<b>2</b>";
      setRect($("b"), 230, 250, 18, 14);
      setRect($("form"), 40, 100, 380, 240);
      expect(await press($("form"), { x: 60, y: 280 })).toBe(true);
      expect([payload().rect, lastSent("single-selected").still]).toEqual([{ x: 40, y: 100, width: 380, height: 200 }, 1]);
      // The turning one itself as well, and beside it.
      expect([await press($("i"), { x: 205, y: 255 }), await press($("form"), { x: 220, y: 255 })]).toEqual([true, true]);
      // The number that came anew wasn't on the picture.
      expect([await press($("b"), { x: 235, y: 255 }), await press($("b"), { x: 246, y: 255 })]).toEqual([false, false]);
    });

    it("picks nothing where something else stood on the picture", async () => {
      const put = (markup: string, ...box: [number, number, number, number]) => { document.body.insertAdjacentHTML("beforeend", markup); const el = document.body.lastElementChild!; setRect(el, ...box); return el as HTMLElement; };
      const toast = put("<aside>Saved</aside>", 40, 190, 200, 60), snow = put('<s style="pointer-events:none"></s>', 55, 205, 10, 10), faint = put('<u style="opacity:0"></u>', 40, 190, 200, 60);
      await stand(1);
      // It was under the message, which has gone since: in any of the ways in which one goes.
      for (const [goes, back] of [
        [() => rects.delete(toast), () => setRect(toast, 40, 190, 200, 60)], [() => setRect(toast, 40, 400, 200, 60), () => setRect(toast, 40, 190, 200, 60)],
        [() => { toast.style.visibility = "hidden"; }, () => { toast.style.visibility = ""; }], [() => { toast.style.opacity = "0"; }, () => { toast.style.opacity = ""; }],
        [() => { toast.style.pointerEvents = "none"; }, () => { toast.style.pointerEvents = ""; }], [() => toast.remove(), () => document.body.append(toast)],
      ]) {
        goes();
        expect(await press($("button"))).toBe(false);
        back();
        expect(await press($("button"))).toBe(true);
      }
      // What lets the pointer through, or can't be seen, was never what the person pressed.
      snow.remove();
      expect(await press($("button"))).toBe(true);
      expect(await press(faint)).toBe(true);
      faint.style.opacity = "1";
      expect(await press(faint)).toBe(false);
      faint.remove();
      expect(await press($("button"))).toBe(true);
      // The page went down by a banner's height. What is under the press now was elsewhere then.
      setRect($("button"), 50, 240, 120, 32);
      setRect($("input"), 50, 180, 300, 32);
      expect([await press($("input")), await press($("form"))]).toEqual([false, false]);
      // Nor what came anew, nor anything on a picture that nobody knows.
      setRect($("button"), 50, 200, 120, 32);
      expect([await press(put("<dialog></dialog>", 0, 0, 800, 600)), await press($("button"), { still: 7 }), await press($("button"), { still: undefined }), await press(null)]).toEqual([false, false, false, false]);
      expect(await press($("button"))).toBe(true);
    });

    it("knows what was cut off on the picture", async () => {
      document.body.insertAdjacentHTML("beforeend", '<div id="log" style="overflow-x:auto;overflow-y:auto"><p>1</p><p>2</p></div><nav style="overflow-y:hidden"><a>Pay</a></nav>');
      setRect($("#log"), 450, 520, 300, 60);
      const [first, second] = document.querySelectorAll("p");
      setRect(first!, 450, 470, 300, 40);
      setRect(second!, 450, 530, 300, 40);
      setRect($("nav"), 450, 100, 300, 0);
      setRect($("a"), 450, 100, 300, 200);
      await stand(1);
      // A line above the pane that shows only the last ones covered nobody.
      setRect(first!, 450, 410, 300, 40);
      expect(await press($("ul"), { x: 600, y: 490 })).toBe(true);
      expect(await press(second!, { x: 600, y: 550 })).toBe(true);
      // What was folded together wasn't there to be pressed, although it had its size.
      setRect($("nav"), 450, 100, 300, 200);
      expect(await press($("a"), { x: 700, y: 250 })).toBe(false);
    });

    it("takes a thing for certain only where it was before the picture and after it", async () => {
      fromParent("stand", { still: 1, bare: true });
      await flush();
      setRect($("button"), 50, 215, 120, 32);
      fromParent("stand-kept", { still: 1 });
      expect([await press($("button"), { y: 205 }), await press($("form"), { y: 205 }), await press($("button"), { y: 240 }), await press($("button"), { y: 225 })]).toEqual([false, false, false, true]);
      // Its number is told only for one that the parent has.
      fromParent("stand", { still: 2, bare: true });
      await flush();
      expect(await press($("button"), { y: 225 })).toBe(true);
      expect(lastSent("single-selected").still).toBe(1);
      // The last three are known.
      for (const still of [2, 3, 4]) await stand(still);
      expect([await press($("button"), { still: 1 }), await press($("button"), { still: 2, y: 225 })]).toEqual([false, true]);
    });

    it("gives a pin its press where it stood", async () => {
      fromParent("set-pins", { pins: [{ id: "note-1", number: 1, targets: [{ selector: "button", tag: "button", text: "Continue" }] }] });
      await flush();
      const host = overlayRoot!.host, pin = layers().find((layer) => layer.textContent === "1")!;
      Object.defineProperty(overlayRoot!, "elementFromPoint", at(() => own));
      own = pin;
      setRect(pin, 35, 185, 20, 20);
      await stand(1);
      await press(host, { x: 40, y: 190 });
      expect(sent("pin-click").map(({ id }) => id)).toEqual(["note-1"]);
      await press(host, { x: 60, y: 210 });
      // It has moved on, and the page is under the press.
      setRect(pin, 35, 285, 20, 20);
      expect(await press($("form"), { x: 45, y: 190 })).toBe(false);
      // A frame's shield is nobody's.
      own = null;
      await press(host, { x: 40, y: 190 });
      expect(sent("pin-click")).toHaveLength(1);
    });

    it("takes its marks off the page while the parent shows them, and tells what they are", async () => {
      // While they are in the picture nothing may be cut from that, and its number isn't told.
      await stand(9, false);
      expect([await press($("button"), { still: 9 }), lastSent("single-selected").still]).toEqual([true, undefined]);
      fromParent("set-pins", { pins: [{ id: "note-1", number: 1, targets: [{ selector: "button", tag: "button", text: "Continue" }] }] });
      click($("input"));
      await flush();
      const shows = () => (overlayRoot!.host as HTMLElement).style.getPropertyValue("opacity") || "1";
      const box = visibleLayers("2")[0]!, pin = layers().find((layer) => layer.textContent === "1")!;
      setRect(box, 47, 137, 306, 38);
      setRect(pin, 35, 185, 20, 20);
      const frame = document.body.appendChild(document.createElement("iframe"));
      setRect(frame, 100, 320, 300, 150);
      await flush();
      setRect(visibleLayers("1")[0]!, 100, 320, 300, 150);
      await stand(1, false);
      expect([shows(), lastSent("stood").still]).toEqual(["1", 1]);
      Object.defineProperty(window, "scrollY", { value: 40, configurable: true });
      await stand(2);
      const { still, scroll, marks } = lastSent("stood") as { still: number; scroll: object; marks: Array<{ box: object; look: Record<string, string>; text: string }> };
      expect([shows(), still, scroll, marks.map(({ box, text }) => ({ box, text }))]).toEqual(["0", 2, { x: 0, y: 40 }, [{ box: { x: 47, y: 137, width: 306, height: 38 }, text: "" }, { box: { x: 35, y: 185, width: 20, height: 20 }, text: "1" }]]);
      expect([channels(marks[0]!.look.background!), marks[0]!.look.zIndex, marks[1]!.look.color!.match(/\d+/g), marks[1]!.look.borderRadius]).toEqual([hexChannels(ANNOTATE_PICK_COLORS[0], 0.14), "2", ["255", "255", "255"], "999px"]);
      Object.defineProperty(window, "scrollY", { value: 0, configurable: true });
      // Space makes them faint, once the page itself is there again.
      fromParent("space-hold", { held: true });
      expect(shows()).toBe("0");
      fromParent("stand", { still: 0, bare: false });
      await flush();
      expect(shows()).toBe("0.35");
      fromParent("space-hold", { held: false });
      expect([shows(), await press($("button"))]).toEqual(["1", false]);
      await stand(3);
      fromParent("deactivate");
      expect(shows()).toBe("1");
      // Outside of the mode there are none.
      await stand(4);
      expect(lastSent("stood")).toMatchObject({ still: 4, marks: [] });
    });

    it("names what a frame held on the picture", async () => {
      await stand(1);
      setRect($("input"), 50, 340, 300, 32);
      setRect($(".bz-lbl"), 50, 145, 60, 20);
      $("button").remove();
      const names = async (rect: object, still?: number) => { fromParent("capture-prepare", { requestId: `r${sent("capture-ready").length}`, rect, still }); await flush(); return (lastSent("capture-ready").elements as Array<{ tag: string }>).map(({ tag }) => tag); };
      const part = { x: 45, y: 138, width: 320, height: 100 };
      expect([await names(part, 1), (overlayRoot!.host as HTMLElement).style.getPropertyValue("visibility")]).toEqual([["input"], ""]);
      expect([await names(part, 9), await names(part)]).toEqual([[], ["span"]]);
      under = $("form");
      expect(await names({ x: 360, y: 150, width: 20, height: 20 }, 1)).toEqual(["form"]);
    });

    it("isn't any of this in a page that stands for itself, nor outside of the mode", async () => {
      await stand(1);
      fromParent("space-hold", { held: true });
      under = $("button");
      const answers = () => sent("picks-changed").length + sent("single-selected").length;
      let before = answers();
      fromParent("press-at", { x: 60, y: 210, still: 1 });
      await flush();
      expect(answers()).toBe(before);
      fromParent("space-hold", { held: false });
      fromParent("press-at", { x: "60", y: 210, still: 1 });
      fromParent("deactivate");
      before = answers();
      fromParent("press-at", { x: 60, y: 210, still: 1 });
      await flush();
      expect(answers()).toBe(before);
      expect(sent("ready").every((message) => !("still" in message))).toBe(true);
    });
  });

  it("paints a drag's box itself where the page lies over the parent, as the parent says, and nowhere else", async () => {
    const drag = () => { mouse("mousedown", $("form"), 60, 110); mouse("mousemove", $("form"), 200, 250, { buttons: 1 }); };
    drag();
    await flush();
    expect(visibleLayers("4")).toHaveLength(0);
    key("keydown", "Escape");
    fromParent("activate", { dragSize: { color: "red", "font-size": "11px" } });
    click($("input"));
    await flush();
    drag();
    const [box] = visibleLayers("4"), size = box.firstElementChild as HTMLElement;
    const at = (el: HTMLElement, ...names: string[]) => names.map((name) => el.style.getPropertyValue(name));
    // The colour that the region gets: the pick holds the first one.
    expect(channels(box.style.getPropertyValue("border-top-color"))).toEqual(hexChannels(ANNOTATE_PICK_COLORS[1]));
    expect(channels(box.style.getPropertyValue("background-color"))).toEqual(hexChannels(ANNOTATE_PICK_COLORS[1], 0.06));
    expect([at(box, "border-top-width", "border-top-style", "left", "top", "width", "height"), size.textContent, at(size, "color", "font-size", "top", "bottom")]).toEqual([
      ["2px", "dashed", "60px", "110px", "140px", "140px"], "140 × 140", ["red", "11px", "100%", "auto"],
    ]);
    // At the page's foot its size stands inside. It follows at once, without another message.
    mouse("mousemove", $("form"), 220, window.innerHeight - 10, { buttons: 1 });
    await flush();
    expect([visibleLayers("4").length, size.textContent, at(size, "top", "bottom")]).toEqual([1, `160 × ${window.innerHeight - 120}`, ["auto", "4px"]]);
    mouse("mouseup", $("form"), 220, 260);
    expect(visibleLayers("4")).toHaveLength(0);
    // Space, Escape and the end of the mode take it away as well.
    for (const over of [() => key("keydown", " "), () => key("keydown", "Escape"), () => fromParent("deactivate")]) {
      drag();
      expect(visibleLayers("4")).toHaveLength(1);
      over();
      await flush();
      expect(visibleLayers("4")).toHaveLength(0);
      key("keyup", " ");
    }
    // Whoever paints it itself says nothing of it.
    fromParent("activate");
    drag();
    await flush();
    expect(visibleLayers("4")).toHaveLength(0);
  });

  it("keeps the page from seeing a drag's moves", async () => {
    const seen: string[] = [];
    for (const type of ["mousemove", "pointermove"]) {
      document.addEventListener(type, () => seen.push(type), true);
    }
    mouse("mousemove", $("form"), 60, 110);
    expect(seen).toEqual(["mousemove"]);
    seen.length = 0;
    mouse("mousedown", $("form"), 60, 110);
    mouse("pointermove", $("form"), 90, 140, { buttons: 1 });
    mouse("mousemove", $("form"), 90, 140, { buttons: 1 });
    mouse("mouseup", $("form"), 90, 140);
    expect(seen).toEqual([]);
  });

  it("stops a region at the viewport edge", () => {
    press($("ul"), { x: 900, y: 600 }, { x: 4000, y: 3000 });
    expect(lastSent("region-drag")).toMatchObject({
      phase: "end",
      rect: { x: 900, y: 600, width: window.innerWidth - 900, height: window.innerHeight - 600 },
    });
  });

  it("makes no region from a drag thinner than 8px", () => {
    press($("form"), { x: 60, y: 110 }, { x: 260, y: 114 });
    expect(lastSent("region-drag").phase).toBe("cancel");
    expect(sent("single-selected")).toHaveLength(0);
  });

  it("finishes a drag released outside the page on the next move", () => {
    mouse("mousedown", $("form"), 60, 110);
    mouse("mousemove", $("form"), 120, 160, { buttons: 1 });
    mouse("mousemove", $("form"), 130, 170, { buttons: 0 });
    expect(lastSent("region-drag")).toMatchObject({ phase: "end", rect: { width: 70, height: 60 } });
  });

  it("drags a region from a frame's shield, which still picks nothing", async () => {
    const frame = document.createElement("iframe");
    document.body.append(frame);
    setRect(frame, 100, 320, 300, 150);
    await flush();
    const [shield] = visibleLayers("1");
    press(shield, { x: 150, y: 350 }, { x: 250, y: 420 });
    expect(lastSent("region-drag")).toMatchObject({ phase: "end", rect: { x: 150, y: 350, width: 100, height: 70 } });
    parent.postMessage.mockClear();
    mouse("mousedown", shield, 150, 350);
    mouse("mouseup", shield, 150, 350);
    expect(sent("single-selected")).toHaveLength(0);
    expect(sent("region-drag")).toHaveLength(0);
  });

  it("leaves a press on a pin to the pin", async () => {
    fromParent("set-pins", { pins: [{ id: "n1", number: 1, targets: [{ selector: "form#login", tag: "form", text: "" }] }] });
    await flush();
    const [pin] = visibleLayers("6");
    press(pin, { x: 30, y: 90 }, { x: 200, y: 260 });
    expect(sent("region-drag")).toHaveLength(0);
  });

  it("drops a drag in progress with Space or Escape, keeping the picks", async () => {
    click($("input"));
    await flush();
    press($("form"), { x: 60, y: 110 }, { x: 200, y: 250 }, false);
    key("keydown", "Escape");
    expect(lastSent("region-drag").phase).toBe("cancel");
    expect(lastPicks()).toHaveLength(1);
    mouse("mouseup", $("form"), 200, 250);
    expect(lastSent("region-drag").phase).toBe("cancel");
    press($("form"), { x: 60, y: 110 }, { x: 200, y: 250 }, false);
    key("keydown", " ");
    expect(lastSent("region-drag").phase).toBe("cancel");
    key("keyup", " ");
  });

  it("hands Escape to the parent's regions with the picks, then leaves the mode", () => {
    fromParent("set-regions", { live: 1, colors: [1] });
    key("keydown", "Escape");
    expect(sent("regions-escape")).toHaveLength(1);
    expect(sent("exited")).toHaveLength(0);
    fromParent("set-regions", { live: 0, colors: [] });
    key("keydown", "Escape");
    expect(sent("exited")).toHaveLength(1);
  });

  it("sends the tool keys and ⌘Z to the parent only while regions are drawn", () => {
    expect(key("keydown", "p").defaultPrevented).toBe(false);
    expect(sent("region-key")).toHaveLength(0);
    fromParent("set-regions", { live: 2, colors: [] });
    expect(key("keydown", "p").defaultPrevented).toBe(true);
    key("keydown", "A");
    key("keydown", "z", { metaKey: true });
    key("keydown", "z", { metaKey: true, shiftKey: true });
    key("keydown", "r", { repeat: true });
    expect(sent("region-key").map((m) => m.key)).toEqual(["pen", "arrow", "undo"]);
    const input = $("input") as HTMLInputElement;
    input.focus();
    expect(key("keydown", "p", {}, input).defaultPrevented).toBe(false);
  });

  it("gives the next pick a colour the note's regions do not hold", async () => {
    fromParent("set-regions", { live: 1, colors: [0, 1, "x", 99] });
    click($("input"));
    await flush();
    expect(lastPicks()[0].colorIndex).toBe(2);
  });

  it("hides its overlays for a capture and names the elements in the region", async () => {
    click($("input"));
    await flush();
    fromParent("capture-prepare", { requestId: "cap-1", rect: { x: 35, y: 95, width: 390, height: 210 } });
    expect(hostStyle("visibility")).toBe("hidden");
    expect(sent("capture-ready")).toHaveLength(0);
    await flush();
    const ready = lastSent("capture-ready");
    expect(ready.requestId).toBe("cap-1");
    expect(ready.elements).toEqual([expect.objectContaining({ tag: "form", selector: expect.stringContaining("login") })]);
    fromParent("capture-done", { requestId: "other" });
    expect(hostStyle("visibility")).toBe("hidden");
    fromParent("capture-done", { requestId: "cap-1" });
    expect(hostStyle("visibility")).toBe("visible");
  });

  it("names the element around a region drawn inside it", async () => {
    // jsdom has no hit testing.
    Object.defineProperty(document, "elementFromPoint", { value: () => $("input"), configurable: true });
    fromParent("capture-prepare", { requestId: "cap-2", rect: { x: 60, y: 145, width: 20, height: 20 } });
    await flush();
    delete (document as unknown as Record<string, unknown>).elementFromPoint;
    expect(lastSent("capture-ready").elements).toEqual([expect.objectContaining({ tag: "input" })]);
  });

  it("shows its overlays again when the parent never finishes a capture", async () => {
    fromParent("capture-prepare", { requestId: "cap-3", rect: { x: 0, y: 0, width: 50, height: 50 } });
    expect(hostStyle("visibility")).toBe("hidden");
    await vi.advanceTimersByTimeAsync(2000);
    expect(hostStyle("visibility")).toBe("visible");
  });

  it("reports the page's scroll when it changes", async () => {
    Object.defineProperty(window, "scrollY", { value: 300, configurable: true });
    window.dispatchEvent(new Event("scroll"));
    await flush();
    expect(lastSent("page-scroll")).toMatchObject({ x: 0, y: 300 });
    Object.defineProperty(window, "scrollY", { value: 0, configurable: true });
  });
});
