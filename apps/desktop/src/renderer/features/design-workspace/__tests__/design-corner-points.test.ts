// @vitest-environment jsdom

import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const previews = vi.hoisted(() => ({ show: vi.fn(async () => ({})), clear: vi.fn(async () => ({})) }));
vi.mock("../state/design-selection", () => ({
  previewDesignNodeStylesTransient: previews.show, clearDesignNodeStylePreviewTransient: previews.clear,
}));

import { DesignCornerPoints } from "../design-corner-points";
import {
  designCornerPreviewStyles, designCornersHeld, designCornerStyles, designDrawnRadius, designQuietSpacingMarks, designSpacingEntryValue,
} from "../design-layout-tools";
import { designLayoutToolsKey, emphasizeDesignLayoutTools } from "../state/design-layout-tools-live";

const free = { alt: false, shift: false };
const radii = (...values: [string, string, string, string]) =>
  ({ "top-left": values[0], "top-right": values[1], "bottom-right": values[2], "bottom-left": values[3] });

describe("corner points", () => {
  it("change all corners, with keys the one, the row or the side", () => {
    expect(designCornersHeld("top-left", free)).toHaveLength(4);
    expect(designCornersHeld("top-left", { alt: true, shift: false })).toEqual(["top-left"]);
    expect(designCornersHeld("top-left", { alt: false, shift: true })).toEqual(["top-left", "top-right"]);
    expect(designCornersHeld("bottom-right", { alt: false, shift: true })).toEqual(["bottom-right", "bottom-left"]);
    expect(designCornersHeld("bottom-right", { alt: true, shift: true })).toEqual(["top-right", "bottom-right"]);
  });

  it("previews every corner, so a key let go of gives the others back their own", () => {
    expect(designCornerPreviewStyles(["top-left"], 24, radii("4px", "50%", "6px 8px", "0px"))).toEqual({
      "border-top-left-radius": "24px", "border-top-right-radius": "50%",
      "border-bottom-right-radius": "6px 8px", "border-bottom-left-radius": "0px",
    });
  });

  it("saves its corners, and one value once all four are the same", () => {
    expect(designCornerStyles(["top-left"], 8, radii("0px", "0px", "8px", "8px"))).toEqual({ "border-top-left-radius": "8px" });
    expect(designCornerStyles(["top-left", "top-right"], 8, radii("0px", "0px", "8px", "8px"))).toMatchObject({
      "border-radius": "8px", "border-top-left-radius": null, "border-bottom-left-radius": null,
    });
  });

  it("pulls a pill from the edge that is drawn", () => {
    const pill = { "top-left": 999, "top-right": 999, "bottom-right": 999, "bottom-left": 999 };
    expect(designDrawnRadius("top-left", pill, 200, 40)).toBe(20);
    expect(designDrawnRadius("top-left", { ...pill, "top-right": 0, "bottom-right": 0, "bottom-left": 0 }, 200, 40)).toBe(40);
    expect(designDrawnRadius("top-left", { "top-left": 0, "top-right": 0, "bottom-right": 0, "bottom-left": 0 }, 200, 40)).toBe(0);
  });

});

describe("spacing marks", () => {
  const gaps = [0, 40, 80].map((x) => ({ key: `gap:${x}`, property: "column-gap", x, y: 0 }));
  it("show the nearest of many gaps close together, all of a few", () => {
    const quiet = (zoom: number, x: number | null) =>
      designQuietSpacingMarks({ gaps, paddings: [], zoom, pointer: x === null ? null : { x, y: 20 } });
    expect(quiet(1, 70)).toEqual(["gap:0", "gap:40"]);
    expect(quiet(1, null)).toEqual(["gap:40", "gap:80"]);
    expect(quiet(2, 70)).toEqual([]);
  });
  it("show a padding of zero only near the pointer", () => {
    const paddings = [{ property: "padding-top", value: 0, x: 50, y: 12 }, { property: "padding-left", value: 8, x: 4, y: 50 }];
    const quiet = (y: number) => designQuietSpacingMarks({ gaps: [], paddings, zoom: 1, pointer: { x: 50, y } });
    expect(quiet(90)).toEqual(["padding-top"]);
    expect(quiet(30)).toEqual([]);
  });
  it("reads a typed number with or without px", () => {
    expect(["12", " 8px ", ".5", "-4", "auto", ""].map(designSpacingEntryValue)).toEqual([12, 8, 0.5, null, null, null]);
  });
});

describe("pulling a corner point", () => {
  let host: HTMLDivElement, root: Root;
  const commit = vi.fn(async (_styles: Record<string, string | null>) => {});
  const gestureCancelRef = { current: null as (() => void) | null };
  const box = { x: 0, y: 0, width: 200, height: 200, rotation: 0, scaleX: 1, scaleY: 1, originX: 0.5, originY: 0.5 };
  const node = { workspaceId: "w", frame: "home.html", nodeId: "box" };
  const show = (change: Partial<ComponentProps<typeof DesignCornerPoints>> = {}) => act(async () => root.render(createElement(DesignCornerPoints, {
    ...node, sourceVersion: "1", wholeFrame: false, box,
    overlay: { left: 0, top: 0, width: 200, height: 200, rotation: 0, pivotX: 100, pivotY: 100 },
    styles: { borderTopLeftRadius: "10px", borderTopRightRadius: "10px", borderBottomRightRadius: "10px", borderBottomLeftRadius: "10px" },
    zoom: 1, active: true, liveZoom: () => 1, gestureCancelRef, canPull: () => true, onCommit: commit, ...change,
  })));
  const point = (corner = "top-left") => host.querySelector<HTMLElement>(`[data-design-radius-handle="${corner}"]`)!;
  const lit = (name = "lit") => [...host.querySelectorAll<HTMLElement>(`[data-${name}]`)].map((element) => element.dataset.designRadiusHandle).filter(Boolean);
  const send = async (target: EventTarget, type: string, x = 0, y = 0, keys: PointerEventInit = {}) => {
    await act(async () => {
      target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, isPrimary: true, pointerId: 1, clientX: x, clientY: y, ...keys }));
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
  };
  const key = (type: string, name: string, keys: KeyboardEventInit = {}, target: EventTarget = window) =>
    act(async () => { target.dispatchEvent(new KeyboardEvent(type, { key: name, bubbles: true, cancelable: true, ...keys })); });

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("PointerEvent", class extends MouseEvent {
      pointerId: number; isPrimary: boolean;
      constructor(type: string, init: PointerEventInit = {}) { super(type, init); this.pointerId = init.pointerId ?? 1; this.isPrimary = init.isPrimary ?? false; }
    });
    HTMLElement.prototype.setPointerCapture = () => {};
    HTMLElement.prototype.hasPointerCapture = () => false;
    host = document.body.appendChild(document.createElement("div"));
    host.tabIndex = -1;
    host.dataset.designCanvasViewport = "";
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("saves once, whatever the keys did on the way", async () => {
    await show();
    await send(point(), "pointerdown", 16, 16);
    await send(window, "pointermove", 36, 36);
    expect(lit("pulled")).toHaveLength(4);
    await key("keydown", "Shift", { shiftKey: true });
    expect(lit("pulled")).toEqual(["top-left", "top-right"]);
    await key("keyup", "Shift");
    await key("keydown", "Alt", { altKey: true });
    expect(lit("pulled")).toEqual(["top-left"]);
    expect(point().getAttribute("aria-valuenow")).toBe("30");
    expect(point("top-right").getAttribute("aria-valuenow")).toBe("10");
    expect(previews.show).toHaveBeenLastCalledWith(expect.objectContaining({
      styles: { "border-top-left-radius": "30px", "border-top-right-radius": "10px", "border-bottom-right-radius": "10px", "border-bottom-left-radius": "10px" },
    }));
    await send(window, "pointerup", 36, 36, { altKey: true });
    expect(commit.mock.calls).toEqual([[{ "border-top-left-radius": "30px" }]]);
    expect(lit("pulled")).toEqual([]);
  });

  it("gives everything back with Escape and when pulled back to where it was", async () => {
    await show();
    for (const leave of [() => key("keydown", "Escape"), async () => { await send(window, "pointermove", 16, 16); await send(window, "pointerup", 16, 16); }]) {
      await send(point(), "pointerdown", 16, 16);
      await send(window, "pointermove", 46, 46);
      await leave();
      expect(previews.clear).toHaveBeenCalledTimes(1);
      previews.clear.mockClear();
    }
    expect(commit).not.toHaveBeenCalled();
    expect(gestureCancelRef.current).toBeNull();
  });

  it("opens its number with a click", async () => {
    await show();
    const open = async () => {
      await send(point(), "pointerdown", 16, 16);
      await send(window, "pointerup", 17, 16);
      return host.querySelector("input")!;
    };
    let input = await open();
    expect([input.value, document.activeElement === input]).toEqual(["10", true]);
    const type = (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await type("30");
    await key("keydown", "Escape", {}, input);
    expect([host.querySelector("input"), document.activeElement === host]).toEqual([null, true]);
    expect(commit).not.toHaveBeenCalled();
    input = await open();
    await type("wide");
    await key("keydown", "Enter", {}, input);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    await type("24");
    await key("keydown", "Enter", {}, input);
    expect(commit.mock.calls).toEqual([[expect.objectContaining({ "border-radius": "24px" })]]);
    expect(host.querySelector("input")).toBeNull();
  });

  it("steps with the arrow keys, also before the last step has come back", async () => {
    await show();
    await key("keydown", "ArrowUp", {}, point());
    await key("keydown", "ArrowUp", { shiftKey: true }, point());
    expect(previews.show).toHaveBeenLastCalledWith(expect.objectContaining({ styles: expect.objectContaining({ "border-bottom-right-radius": "21px" }) }));
    expect(commit).not.toHaveBeenCalled();
    await key("keydown", "ArrowDown", { altKey: true }, point());
    expect(commit.mock.calls).toEqual([[expect.objectContaining({ "border-radius": "21px" })]]);
    expect(previews.show).toHaveBeenLastCalledWith(expect.objectContaining({
      styles: { "border-top-left-radius": "20px", "border-top-right-radius": "21px", "border-bottom-right-radius": "21px", "border-bottom-left-radius": "21px" },
    }));
    // Before Cmd+Z undoes a step, it is saved.
    await key("keydown", "Meta", { metaKey: true });
    expect(commit).toHaveBeenLastCalledWith({ "border-top-left-radius": "20px" });
    await key("keydown", "z", { metaKey: true });
    act(() => root.unmount());
    root = createRoot(host);
    expect(commit).toHaveBeenCalledTimes(2);
  });

  it("saves steps once they rest, and when the point loses the keyboard", async () => {
    await show();
    await key("keydown", "ArrowUp", {}, point());
    await vi.waitFor(() => expect(commit).toHaveBeenCalledTimes(1), 2_000);
    await show({ styles: { borderTopLeftRadius: "11px", borderTopRightRadius: "11px", borderBottomRightRadius: "11px", borderBottomLeftRadius: "11px" } });
    point().focus();
    await key("keydown", "ArrowUp", {}, point());
    await act(async () => point().blur());
    expect(commit.mock.calls.map(([styles]) => styles["border-radius"])).toEqual(["11px", "12px"]);
  });

  it("leave a small layer its middle, unless a row of the card points at them", async () => {
    const sized = (height: number) => show({ box: { ...box, height }, overlay: { left: 0, top: 0, width: 200, height, rotation: 0, pivotX: 100, pivotY: 100 } });
    const root = () => host.querySelector<HTMLElement>("[data-design-corner-points]");
    await sized(79);
    expect(root()).toBeNull();
    const owner = {}, name = designLayoutToolsKey(node.workspaceId, node.frame, node.nodeId);
    act(() => emphasizeDesignLayoutTools(name, owner, ["border-radius"]));
    expect(root()).not.toBeNull();
    act(() => emphasizeDesignLayoutTools(name, owner, null));
    await sized(80);
    expect(root()?.dataset.tight).toBe("");
    await sized(160);
    expect(root()?.dataset.tight).toBeUndefined();
  });

  it("leaves a press with Cmd, and one that moves the canvas, to what lies under it", async () => {
    await show({ canPull: () => false });
    await send(point(), "pointerdown", 16, 16);
    await show();
    await send(point(), "pointerdown", 16, 16, { metaKey: true });
    expect(gestureCancelRef.current).toBeNull();
  });

  it("light up while a field points at them", async () => {
    await show();
    const owner = {}, name = designLayoutToolsKey(node.workspaceId, node.frame, node.nodeId);
    act(() => emphasizeDesignLayoutTools(name, owner, ["border-top-right-radius"]));
    expect(lit()).toEqual(["top-right"]);
    act(() => emphasizeDesignLayoutTools(name, owner, ["border-radius"]));
    expect(lit()).toHaveLength(4);
    act(() => emphasizeDesignLayoutTools(name, owner, null));
    expect(lit()).toEqual([]);
  });
});
