// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isShortcutChordQuery,
  matchesShortcutChord,
  shortcutChordGlyph,
} from "../shortcut-chord";
import { SHORTCUT_CATEGORIES } from "../../../../shared/shortcut-table";
import { ShortcutsPalette } from "../shortcuts-palette";
import { useShortcutsHotkey } from "../use-shortcuts-hotkey";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
Element.prototype.scrollIntoView ??= () => {};
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;

type Init = Partial<Pick<KeyboardEventInit, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">>;
const press = (init: Init) =>
  new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });

describe("shortcutChordGlyph", () => {
  it("writes ⌘ and ⌃ chords in the catalog's ⌃⌥⇧⌘ glyph order", () => {
    expect(shortcutChordGlyph(press({ key: "T", code: "KeyT", metaKey: true, shiftKey: true }))).toBe("⇧⌘T");
    expect(shortcutChordGlyph(press({ key: "†", code: "KeyT", metaKey: true, altKey: true }))).toBe("⌥⌘T");
    expect(shortcutChordGlyph(press({ key: "?", code: "Slash", metaKey: true, shiftKey: true }))).toBe("⇧⌘/");
    expect(shortcutChordGlyph(press({ key: "Tab", code: "Tab", ctrlKey: true, shiftKey: true }))).toBe("⌃⇧Tab");
    expect(shortcutChordGlyph(press({ key: "ArrowUp", code: "ArrowUp", metaKey: true }))).toBe("⌘↑");
    expect(shortcutChordGlyph(press({ key: "Enter", code: "Enter", metaKey: true }))).toBe("⌘↵");
    expect(shortcutChordGlyph(press({ key: "3", code: "Digit3", metaKey: true, ctrlKey: true }))).toBe("⌃⌘3");
  });

  it("leaves plain and Option-only typing, Escape, editing keys and ⌥⌘/ alone", () => {
    expect(shortcutChordGlyph(press({ key: "t", code: "KeyT" }))).toBeNull();
    expect(shortcutChordGlyph(press({ key: "T", code: "KeyT", shiftKey: true }))).toBeNull();
    expect(shortcutChordGlyph(press({ key: "@", code: "KeyL", altKey: true }))).toBeNull();
    expect(shortcutChordGlyph(press({ key: "Escape", code: "Escape", metaKey: true }))).toBeNull();
    expect(shortcutChordGlyph(press({ key: "Backspace", code: "Backspace", metaKey: true }))).toBeNull();
    expect(shortcutChordGlyph(press({ key: "Meta", code: "MetaLeft", metaKey: true }))).toBeNull();
    expect(shortcutChordGlyph(press({ key: "÷", code: "Slash", metaKey: true, altKey: true }))).toBeNull();
  });
});

describe("matchesShortcutChord", () => {
  it("matches a chord exactly, in any modifier order, and inside digit ranges", () => {
    expect(isShortcutChordQuery("⇧⌘T")).toBe(true);
    expect(isShortcutChordQuery("new chat")).toBe(false);
    expect(matchesShortcutChord(["⇧⌘T"], "⇧⌘T")).toBe(true);
    expect(matchesShortcutChord(["⇧⌥⌘T"], "⌥⇧⌘T")).toBe(true);
    expect(matchesShortcutChord(["⌥⌘T"], "⇧⌘T")).toBe(false);
    expect(matchesShortcutChord(["⌘1–9"], "⌘4")).toBe(true);
    expect(matchesShortcutChord(["⌃⌘1–7"], "⌃⌘8")).toBe(false);
    expect(matchesShortcutChord(["⌃Tab", "⌃⇧Tab"], "⌃⇧Tab")).toBe(true);
  });

  it("finds every catalog shortcut by its own chord", () => {
    for (const shortcut of SHORTCUT_CATEGORIES.flatMap((category) => category.shortcuts)) {
      for (const chord of shortcut.keys.filter(isShortcutChordQuery)) {
        expect(matchesShortcutChord(shortcut.keys, chord), chord).toBe(true);
      }
    }
  });
});

describe("pressing a chord in the shortcuts search box", () => {
  let host: HTMLDivElement;
  let root: Root;
  let onOpenChange: ReturnType<typeof vi.fn<(open: boolean) => void>>;
  const laterHotkey = vi.fn();

  function Harness({ open }: { open: boolean }) {
    useShortcutsHotkey(() => onOpenChange(!open));
    return createElement(ShortcutsPalette, { open, onOpenChange });
  }

  beforeEach(async () => {
    // Importing the module installed the capture; an app hotkey such as ⌘K
    // registers its own capture listener later, before the list opens.
    window.addEventListener("keydown", laterHotkey, true);
    onOpenChange = vi.fn<(open: boolean) => void>();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root.render(createElement(Harness, { open: true })));
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    window.removeEventListener("keydown", laterHotkey, true);
    laterHotkey.mockReset();
  });

  const input = () => document.querySelector<HTMLInputElement>("[aria-label='Search shortcuts']")!;
  const rowLabels = () =>
    [...document.querySelectorAll("[cmdk-item]")].map((item) => item.querySelector("span")?.textContent);

  it("shows the chord as the query and filters to its shortcut instead of running it", async () => {
    const event = press({ key: "T", code: "KeyT", metaKey: true, shiftKey: true });
    await act(async () => { input().dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
    expect(laterHotkey).not.toHaveBeenCalled();
    expect(input().value).toBe("⇧⌘T");
    expect(rowLabels()).toEqual(["New terminal agent"]);
  });

  it("keeps word search, editing chords, Escape and ⌥⌘/ working", async () => {
    const paste = press({ key: "v", code: "KeyV", metaKey: true });
    await act(async () => { input().dispatchEvent(paste); });
    expect(paste.defaultPrevented).toBe(false);
    expect(laterHotkey).toHaveBeenCalledTimes(1);

    const toggle = press({ key: "÷", code: "Slash", metaKey: true, altKey: true });
    await act(async () => { input().dispatchEvent(toggle); });
    expect(onOpenChange).toHaveBeenLastCalledWith(false);

    await act(async () => { input().dispatchEvent(press({ key: "Escape", code: "Escape" })); });
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });
});
