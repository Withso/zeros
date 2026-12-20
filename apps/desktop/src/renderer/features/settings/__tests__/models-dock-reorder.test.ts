// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const opus = { agentId: "claude", model: "claude-opus-5-5[1m]" };
const sol = { agentId: "codex", model: "gpt-6.1-sol" };
const grok = { agentId: "cursor", model: "grok-4.7" };

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement;

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("zeros-model-dock", JSON.stringify({ v: 1, entries: [opus, sol, grok] }));
  // jsdom has no layout: each spot sits 100px after the last.
  Object.defineProperty(HTMLElement.prototype, "offsetLeft", {
    configurable: true,
    get(this: HTMLElement) {
      return this.parentElement ? Array.from(this.parentElement.children).indexOf(this) * 100 : 0;
    },
  });
  host = document.createElement("div");
  document.body.append(host);
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host.remove();
  delete (HTMLElement.prototype as { offsetLeft?: number }).offsetLeft;
});

async function mount() {
  vi.resetModules();
  const dock = await import("../../agent/model-dock");
  const { FavoritesSection } = await import("../models-dock");
  root = createRoot(host);
  act(() => root!.render(createElement(FavoritesSection, { providers: [] })));
  return dock;
}

const tiles = () => Array.from(host.querySelectorAll<HTMLElement>("[role=listitem] [draggable=true]"));
const shownOrder = () => tiles().map((tile) => tile.getAttribute("aria-label")?.split(",")[0]);
const list = () => host.querySelector<HTMLElement>("[role=list]")!;

function drag(target: Element, type: string, clientX = 0) {
  const data = new Map<string, string>();
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    clientX: { value: clientX },
    dataTransfer: {
      value: {
        get types() { return ["application/x-zeros-favorite"]; },
        setData: (key: string, value: string) => data.set(key, value),
        getData: (key: string) => data.get(key) ?? (dragged ? JSON.stringify(dragged) : ""),
        effectAllowed: "move",
        dropEffect: "move",
      },
    },
  });
  act(() => void target.dispatchEvent(event));
}
let dragged: unknown = null;

describe("reordering favorites", () => {
  it("previews the new order while dragging and saves it on drop", async () => {
    const dock = await mount();
    const before = shownOrder();
    dragged = { kind: "tile", index: 0 };
    drag(tiles()[0]!, "dragstart");
    drag(list(), "dragover", 250);
    expect(shownOrder()).toEqual([before[1], before[2], before[0]]);
    expect(dock.getFavorites().entries).toEqual([opus, sol, grok]);
    drag(list(), "drop", 250);
    drag(tiles()[2]!, "dragend");
    expect(dock.getFavorites().entries).toEqual([sol, grok, opus]);
    expect(shownOrder()).toEqual([before[1], before[2], before[0]]);
  });

  it("restores the saved order when a drag ends without a drop", async () => {
    const dock = await mount();
    const before = shownOrder();
    dragged = { kind: "tile", index: 2 };
    drag(tiles()[2]!, "dragstart");
    drag(list(), "dragover", 10);
    expect(shownOrder()).toEqual([before[2], before[0], before[1]]);
    drag(tiles()[0]!, "dragend");
    expect(shownOrder()).toEqual(before);
    expect(dock.getFavorites().entries).toEqual([opus, sol, grok]);
  });

  it("leaves a press on a tile uncancelled so the browser can start a drag", async () => {
    await mount();
    const press = new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 });
    act(() => void tiles()[0]!.dispatchEvent(press));
    expect(press.defaultPrevented).toBe(false);
    expect(document.querySelector("[role=menu]")).toBeNull();
    act(() => tiles()[0]!.click());
    expect(document.querySelector("[role=menu]")).not.toBeNull();
  });

  it("moves a favorite left and right from its menu", async () => {
    const dock = await mount();
    const openMenu = (tile: number) => {
      act(() => void tiles()[tile]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
      const items = Array.from(document.querySelectorAll<HTMLElement>("[role=menuitem]"));
      return (name: string) => items.find((el) => el.textContent === name);
    };
    const first = openMenu(0);
    expect(first("Move left")?.hasAttribute("data-disabled")).toBe(true);
    act(() => first("Move right")!.click());
    expect(dock.getFavorites().entries).toEqual([sol, opus, grok]);
    const last = openMenu(2);
    expect(last("Move right")?.hasAttribute("data-disabled")).toBe(true);
    act(() => last("Move left")!.click());
    expect(dock.getFavorites().entries).toEqual([sol, grok, opus]);
  });
});
