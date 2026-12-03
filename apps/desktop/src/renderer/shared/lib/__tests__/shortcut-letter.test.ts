import { afterEach, expect, it, vi } from "vitest";

import { handleShortcutLetter, matchesShortcutLetter } from "../shortcut-letter";

afterEach(() => vi.unstubAllGlobals());

function keydown(key: string, code: string, altKey = true): KeyboardEvent {
  return Object.assign(new Event("keydown", { cancelable: true }), {
    key,
    code,
    altKey,
  }) as KeyboardEvent;
}

it.each([
  ["Dvorak comma", ",", "KeyW", "w"],
  ["AZERTY comma", ",", "KeyM", "m"],
  ["a named key", "Unidentified", "KeyT", "t"],
  ["multiple letters", "λλ", "KeyT", "t"],
])("does not use the physical code for %s", (_, key, code, letter) => {
  expect(matchesShortcutLetter({ key, code }, letter)).toBe(false);
});

it.each([",", "Dead", "λλ"])("ignores an Option layout mapping of %s", async (mappedKey) => {
  const layout = Promise.resolve(new Map([["KeyT", mappedKey]]));
  vi.stubGlobal("navigator", { keyboard: { getLayoutMap: () => layout } });
  vi.stubGlobal("document", { activeElement: {} });
  const action = vi.fn();

  handleShortcutLetter(keydown("\uFFFD", "KeyT"), "t", action);
  await layout;
  expect(action).not.toHaveBeenCalled();
});

it.each(["е", "א"])("falls back to the physical key for an Option layout mapping of %s", async (mappedKey) => {
  const layout = Promise.resolve(new Map([["KeyT", mappedKey]]));
  vi.stubGlobal("navigator", { keyboard: { getLayoutMap: () => layout } });
  vi.stubGlobal("document", { activeElement: {} });
  const action = vi.fn();
  const other = vi.fn();
  const event = keydown(mappedKey, "KeyT");

  handleShortcutLetter(event, "t", action);
  handleShortcutLetter(event, "k", other);
  await layout;
  expect(action).toHaveBeenCalledOnce();
  expect(other).not.toHaveBeenCalled();
});

it("uses Dvorak on the first Option chord after switching from ABC", async () => {
  let layout = new Map([["KeyT", "t"], ["KeyK", "k"]]);
  // Electron's keyboard layout API is not an EventTarget.
  const getLayoutMap = vi.fn(async () => layout);
  vi.stubGlobal("navigator", { keyboard: { getLayoutMap } });
  vi.stubGlobal("document", { activeElement: {} });
  const add = vi.fn();
  const other = vi.fn();
  handleShortcutLetter(keydown("\uFFFD", "KeyT"), "t", add);
  await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(1));

  layout = new Map([["KeyT", "y"], ["KeyK", "t"]]);
  const first = keydown("\uFFFD", "KeyK");
  handleShortcutLetter(first, "t", add);
  handleShortcutLetter(first, "b", other);
  handleShortcutLetter(keydown("\uFFFD", "KeyT"), "t", add);
  await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(2));
  expect(other).not.toHaveBeenCalled();
  expect(getLayoutMap).toHaveBeenCalledTimes(3);
});

it("handles printed letters synchronously and leaves unrelated keys alone", () => {
  const getLayoutMap = vi.fn();
  vi.stubGlobal("navigator", { keyboard: { getLayoutMap } });
  const action = vi.fn();
  const printed = keydown("T", "KeyK");
  handleShortcutLetter(printed, "t", action);
  handleShortcutLetter(keydown("Y", "KeyT"), "t", action);
  handleShortcutLetter(keydown("\uFFFD", "KeyK", false), "t", action);
  handleShortcutLetter(keydown("ArrowLeft", "ArrowLeft"), "t", action);
  expect(action).toHaveBeenCalledTimes(1);
  expect(printed.defaultPrevented).toBe(true);
  expect(getLayoutMap).not.toHaveBeenCalled();
});

it("cancels the native Option action as the key is dispatched, before resolving the layout", async () => {
  let resolveLayout!: (map: Map<string, string>) => void;
  const layout = new Promise<Map<string, string>>(resolve => { resolveLayout = resolve; });
  vi.stubGlobal("navigator", { keyboard: { getLayoutMap: () => layout } });
  vi.stubGlobal("document", { activeElement: {} });
  const action = vi.fn();
  const target = new EventTarget();
  target.addEventListener("keydown", event => handleShortcutLetter(event as KeyboardEvent, "t", action));
  const dispatched = target.dispatchEvent(keydown("Dead", "KeyK"));
  expect(action).not.toHaveBeenCalled();
  resolveLayout(new Map([["KeyK", "t"]]));
  await layout;
  expect(action).toHaveBeenCalledOnce();
  expect(dispatched).toBe(false);
});

it("drops deferred Option chords after cancellation, focus movement, or another handler's claim", async () => {
  const layout = Promise.resolve(new Map([["KeyK", "t"]]));
  const document = { activeElement: {} };
  vi.stubGlobal("navigator", { keyboard: { getLayoutMap: () => layout } });
  vi.stubGlobal("document", document);
  const action = vi.fn();
  const controller = new AbortController();
  handleShortcutLetter(keydown("Dead", "KeyK"), "t", action, controller.signal);
  controller.abort();
  handleShortcutLetter(keydown("\uFFFD", "KeyK"), "t", action);
  document.activeElement = {};
  const claimed = keydown("\uFFFD", "KeyK");
  claimed.preventDefault();
  handleShortcutLetter(claimed, "t", action);
  await layout;
  expect(action).not.toHaveBeenCalled();
});
