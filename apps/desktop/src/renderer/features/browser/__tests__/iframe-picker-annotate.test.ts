// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://shop.example.test/login"}
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ANNOTATE_PICK_COLORS } from "../../../../../shared/annotate-colors";
import { PICKER_SCRIPT } from "../../../../../electron/iframe-picker-script";

// jsdom has no layout: every test element gets an explicit viewport rect.
const rects = new WeakMap<Element, DOMRect>();
const realRect = Element.prototype.getBoundingClientRect;
const realRects = Element.prototype.getClientRects;
const realAttachShadow = Element.prototype.attachShadow;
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

type Pick = { tag: string; colorIndex: number; missing: boolean; selector: string; text?: string; hasShadowRoot: boolean };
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
    // A second release without changes sends nothing more.
    key("keyup", "Shift");
    fromParent("flush-batch");
    expect(sent("batch-selected")).toHaveLength(1);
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

  it("finds a moved element by its text when the selector no longer matches", async () => {
    click($("button"));
    await flush();
    const moved = document.createElement("button");
    moved.textContent = "Continue";
    setRect(moved, 10, 400, 100, 30);
    $("button").remove();
    $("ul").before(moved);
    await vi.advanceTimersByTimeAsync(1200);
    expect(lastPicks()).toEqual([expect.objectContaining({ missing: false, tag: "button" })]);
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
      { id: "n1", found: true }, { id: "n2", found: true }, { id: "n3", found: false },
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
      { id: "n1", found: false }, { id: "n2", found: true }, { id: "n3", found: false },
    ]);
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

  it("takes a press on the picture that the parent shows in the page's place like one on the page", async () => {
    let under: Element | null = null, own: Element | null = null;
    const at = (from: () => Element | null) => ({ value: from, configurable: true });
    Object.defineProperty(document, "elementFromPoint", at(() => under));
    try {
      const press = async (el: Element | null, more: object = {}) => { under = el; fromParent("press-at", { x: 60, y: 150, ...more }); await flush(); };
      await press($("input"));
      expect([lastPicks().map(({ tag }) => tag), (lastSent("single-selected").payload as { click: object }).click]).toEqual([["input"], { x: 60, y: 150 }]);
      await press($("button"), { shift: true });
      expect(lastPicks().map(({ tag }) => tag)).toEqual(["input", "button"]);
      await press($("button"), { shift: true });
      expect(lastPicks().map(({ tag }) => tag)).toEqual(["input"]);
      await press($("button"), { alt: true });
      expect((lastSent("single-selected").payload as { altKey?: boolean }).altKey).toBe(true);
      // What has changed since the picture was taken isn't what the person pressed.
      const box = { x: 20, y: 140, width: 90, height: 24 }, picked = sent("single-selected").length;
      vi.spyOn($("button"), "getBoundingClientRect").mockReturnValue({ ...box, left: 20, top: 140, right: 110, bottom: 164, toJSON: () => box });
      await press($("button"), { changed: [{ x: 0, y: 0, width: 800, height: 32 }, { x: 96, y: 160, width: 32, height: 32 }] });
      expect(sent("single-selected")).toHaveLength(picked);
      await press($("button"), { changed: [{ x: 0, y: 0, width: 800, height: 32 }, { x: 110, y: 140, width: 32, height: 32 }] });
      expect([sent("single-selected").length, lastPicks().map(({ tag }) => tag)]).toEqual([picked + 1, ["button"]]);
      // Into an open part of the page's own, as deep as the pointer sees.
      const outer = document.body.appendChild(document.createElement("div")), inner = outer.attachShadow({ mode: "open" }).appendChild(document.createElement("i"));
      Object.defineProperty(outer.shadowRoot!, "elementFromPoint", at(() => inner));
      await press(outer);
      expect(lastPicks().map(({ tag }) => tag)).toEqual(["i"]);
      // A pin is the pin's, and a frame's shield nobody's.
      fromParent("set-pins", { pins: [{ id: "note-1", number: 1, targets: [{ selector: "input", tag: "input", text: "" }] }] });
      await flush();
      const host = overlayRoot!.host, picks = sent("picks-changed").length;
      Object.defineProperty(overlayRoot!, "elementFromPoint", at(() => own));
      own = layers().find((layer) => layer.textContent === "1")!;
      await press(host);
      expect(lastSent("pin-click").id).toBe("note-1");
      await press(host, { changed: [{ x: -10, y: -10, width: 2_000, height: 2_000 }] });
      own = null;
      await press(host);
      await press(null);
      // Not outside the mode, nor while the page itself has the pointer, nor at a place that is none.
      await press($("input"), { x: "60" });
      fromParent("space-hold", { held: true });
      await press($("input"));
      fromParent("space-hold", { held: false });
      fromParent("deactivate");
      await flush();
      const after = sent("single-selected").length;
      await press($("input"));
      expect([sent("pin-click").length, sent("single-selected").length - after, picks]).toEqual([1, 0, sent("picks-changed").filter((message) => (message.picks as unknown[]).length > 0).length]);
    } finally {
      delete (document as unknown as Record<string, unknown>).elementFromPoint;
    }
  });

  it("paints a drag's box itself where the page lies over the parent, as the parent says, and nowhere else", async () => {
    const drag = () => { mouse("mousedown", $("form"), 60, 110); mouse("mousemove", $("form"), 200, 250, { buttons: 1 }); };
    drag();
    await flush();
    expect(visibleLayers("4")).toHaveLength(0);
    key("keydown", "Escape");
    fromParent("activate", { dragSize: { color: "rgb(1, 2, 3)", "font-size": "11px" } });
    click($("input"));
    await flush();
    drag();
    const [box] = visibleLayers("4"), size = box.firstElementChild as HTMLElement;
    const at = (el: HTMLElement, ...names: string[]) => names.map((name) => el.style.getPropertyValue(name));
    // The colour that the region gets: the pick holds the first one.
    expect(channels(box.style.getPropertyValue("border-top-color"))).toEqual(hexChannels(ANNOTATE_PICK_COLORS[1]));
    expect(channels(box.style.getPropertyValue("background-color"))).toEqual(hexChannels(ANNOTATE_PICK_COLORS[1], 0.06));
    expect([at(box, "border-top-width", "border-top-style", "left", "top", "width", "height"), size.textContent, at(size, "color", "font-size", "top", "bottom")]).toEqual([
      ["2px", "dashed", "60px", "110px", "140px", "140px"], "140 × 140", ["rgb(1, 2, 3)", "11px", "100%", "auto"],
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
