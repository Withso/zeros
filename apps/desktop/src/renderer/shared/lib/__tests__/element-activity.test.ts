// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { observeElementActivity } from "../element-activity";

let watched: Set<Element>;
let mutationObservers: Set<MutationObserver>;
let parentReads: number;
const listeners = { add: vi.spyOn(window, "addEventListener"), remove: vi.spyOn(window, "removeEventListener") };
const blurs = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.filter(([type]) => type === "blur").length;
const NativeMutationObserver = globalThis.MutationObserver;

beforeEach(() => {
  watched = new Set(); mutationObservers = new Set(); parentReads = 0;
  listeners.add.mockClear(); listeners.remove.mockClear();
  document.hasFocus = () => true;
  vi.stubGlobal("IntersectionObserver", class {
    observe(element: Element) { watched.add(element); }
    unobserve(element: Element) { watched.delete(element); }
    disconnect() { watched.clear(); }
  });
  vi.stubGlobal("MutationObserver", class extends NativeMutationObserver {
    observe(target: Node, options?: MutationObserverInit) { parentReads++; mutationObservers.add(this); super.observe(target, options); }
    disconnect() { mutationObservers.delete(this); super.disconnect(); }
  });
  Element.prototype.checkVisibility = function (this: Element) {
    return !this.closest("[style*='visibility: hidden']");
  };
});
afterEach(() => { document.body.innerHTML = ""; vi.unstubAllGlobals(); });

/** `count` rows of three nested elements in one list; the innermost is watched. */
function rows(count: number) {
  const list = document.body.appendChild(document.createElement("div"));
  const words = Array.from({ length: count }, () => {
    const row = list.appendChild(document.createElement("div"));
    return row.appendChild(document.createElement("span")).appendChild(document.createElement("span"));
  });
  return { list, words };
}
const settle = () => new Promise<void>(resolve => { setTimeout(resolve); });
const held = () => ({ watched: watched.size, mutationObservers: mutationObservers.size,
  focus: blurs(listeners.add) - blurs(listeners.remove) });

describe("element activity for many rows at once", () => {
  it("answers each row at once and walks their parents once for the whole batch", async () => {
    const { words } = rows(60), seen = words.map(() => vi.fn());
    const stops = words.map((word, index) => observeElementActivity(word, seen[index]!));
    for (const changed of seen) expect(changed.mock.calls).toEqual([[true]]);
    await settle();
    // 60 × (word, its span, its row), then the list, body and html they share.
    expect(parentReads).toBe(60 * 3 + 3);
    parentReads = 0;
    stops.slice(1).forEach(stop => stop());
    await settle();
    expect(parentReads).toBe(3 + 3);
    stops[0]!();
    expect(held()).toEqual({ watched: 0, mutationObservers: 0, focus: 0 });
  });

  it("wakes a row whose parent is shown in the same moment, before the walk", async () => {
    const { list, words: [word] } = rows(1), changed = vi.fn();
    list.style.visibility = "hidden";
    const stop = observeElementActivity(word!, changed);
    expect(changed).toHaveBeenLastCalledWith(false);
    list.style.visibility = "";
    await settle();
    expect(changed).toHaveBeenLastCalledWith(true);
    list.style.visibility = "hidden";
    await settle();
    expect(changed).toHaveBeenLastCalledWith(false);
    stop();
  });

  it("keeps watching a row that joins while another one leaves", async () => {
    const { list, words: [first, second] } = rows(2), changed = vi.fn();
    const stopFirst = observeElementActivity(first!, vi.fn());
    await settle();
    stopFirst();
    const stopSecond = observeElementActivity(second!, changed);
    await settle();
    list.style.visibility = "hidden";
    await settle();
    expect(changed).toHaveBeenLastCalledWith(false);
    stopSecond();
    expect(held()).toEqual({ watched: 0, mutationObservers: 0, focus: 0 });
  });

  it("holds nothing after rows that left before their walk", async () => {
    const stops = rows(60).words.map(word => observeElementActivity(word, vi.fn()));
    stops.forEach(stop => stop());
    await settle();
    expect(held()).toEqual({ watched: 0, mutationObservers: 0, focus: 0 });
    expect(parentReads).toBe(0);
  });
});
