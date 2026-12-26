// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  matchesCommandPaletteHotkey,
  matchesFileSearchHotkey,
  useCommandPaletteHotkey,
} from "../use-command-palette-hotkey";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const key = {
  code: "KeyP",
  key: "p",
  metaKey: true,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  repeat: false,
  isComposing: false,
};

describe("file search shortcut", () => {
  it("matches Command+P by layout letter and physical position", () => {
    expect(matchesFileSearchHotkey(key)).toBe(true);
    expect(matchesFileSearchHotkey({ ...key, key: "з" })).toBe(true);
    expect(matchesCommandPaletteHotkey(key)).toBe(false);
  });

  it.each([
    { metaKey: false, ctrlKey: true },
    { ctrlKey: true },
    { altKey: true },
    { shiftKey: true },
    { code: "KeyK", key: "k" },
    { repeat: true },
    { isComposing: true },
  ])("leaves Control+P, other chords, composition and held keys alone: %j", (change) => {
    expect(matchesFileSearchHotkey({ ...key, ...change })).toBe(false);
  });
});

describe("useCommandPaletteHotkey", () => {
  let root: Root | undefined;
  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  const mount = (toggle: () => void, toggleFiles?: () => void) => {
    function Probe() {
      useCommandPaletteHotkey(toggle, toggleFiles);
      return null;
    }
    root = createRoot(document.body.appendChild(document.createElement("div")));
    act(() => root!.render(createElement(Probe)));
  };

  // Editors and terminals listen on focused descendants; capture claims the
  // chord on window before they see it.
  const press = (init: KeyboardEventInit) => {
    const target = document.body.appendChild(document.createElement("textarea"));
    const inner = vi.fn();
    target.addEventListener("keydown", inner);
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
    return { event, inner };
  };

  it("routes Command+P to file search ahead of focused editors", () => {
    const toggle = vi.fn();
    const toggleFiles = vi.fn();
    mount(toggle, toggleFiles);
    const { event, inner } = press({ key: "p", code: "KeyP", metaKey: true });
    expect(toggleFiles).toHaveBeenCalledTimes(1);
    expect(toggle).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
    expect(inner).not.toHaveBeenCalled();

    press({ key: "k", code: "KeyK", metaKey: true });
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(toggleFiles).toHaveBeenCalledTimes(1);
  });

  it("leaves Command+P to the page when no file search is wired", () => {
    const toggle = vi.fn();
    mount(toggle);
    const { event, inner } = press({ key: "p", code: "KeyP", metaKey: true });
    expect(toggle).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it("leaves Control+K to terminals and text fields on a Mac", () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const toggle = vi.fn();
    mount(toggle);
    const { event, inner } = press({ key: "k", code: "KeyK", ctrlKey: true });
    expect(toggle).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
    expect(inner).toHaveBeenCalledTimes(1);

    press({ key: "k", code: "KeyK", metaKey: true });
    expect(toggle).toHaveBeenCalledTimes(1);
  });

  it("leaves Control+P to terminals and text fields", () => {
    const toggleFiles = vi.fn();
    mount(vi.fn(), toggleFiles);
    const { event, inner } = press({ key: "p", code: "KeyP", ctrlKey: true });
    expect(toggleFiles).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
    expect(inner).toHaveBeenCalledTimes(1);
  });
});
