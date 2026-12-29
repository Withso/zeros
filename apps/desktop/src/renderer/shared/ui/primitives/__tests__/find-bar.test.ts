// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { navigationShortcutBlocked } from "@/renderer/shared/lib/navigation-shortcuts";
import { FindBar, findCountLabel, findStepShortcut, type FindBarProps } from "../../find-bar";
import { TooltipProvider } from "../tooltip";

describe("findCountLabel", () => {
  it.each([
    ["", { position: 0, total: 0 }, ""],
    ["  ", { position: 0, total: 0 }, ""],
    ["login", { position: 4, total: 6 }, "4 of 6"],
    ["login", { position: 4, total: 6, more: true }, "4 of 6+"],
    ["login", { position: 0, total: 6 }, "6"],
    ["login", { position: 0, total: 0 }, "No matches"],
    ["login", { position: 0, total: 0, more: true }, "No matches so far"],
    ["login", { position: 0, total: 0, searching: true }, ""],
    ["the", { position: 1_000, total: 4_310 }, "1,000 of 1,000+"],
    ["the", { position: 1_204, total: 4_310 }, "1,000+"],
    ["the", { position: 1_204, total: 4_310, exact: true }, "1,204 of 4,310"],
  ])("%j with %j reads %j", (query, result, label) => {
    expect(findCountLabel(query, result)).toBe(label);
  });
});

const key = (init: KeyboardEventInit) => new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });

describe("find shortcuts", () => {
  it("steps with Command+G and Shift+Command+G", () => {
    expect(findStepShortcut(key({ key: "g", code: "KeyG", metaKey: true }))).toBe(1);
    expect(findStepShortcut(key({ key: "G", code: "KeyG", metaKey: true, shiftKey: true }))).toBe(-1);
    expect(findStepShortcut(key({ key: "g", code: "KeyG", ctrlKey: true }))).toBeNull();
  });
});

describe("FindBar", () => {
  let host: HTMLElement;
  let root: Root;
  const outside = vi.fn();
  const props = {
    label: "Find in chat",
    onQueryChange: vi.fn(),
    result: { position: 4, total: 6 },
    onStep: vi.fn(),
    onClose: vi.fn(),
    keyAction: (event) => (event.metaKey && event.key === "w" ? "close" : event.metaKey && event.key === "f" ? "find" : null),
    focusRequest: 1,
  } satisfies FindBarProps;
  const render = (next: Partial<FindBarProps> = {}) =>
    act(() => root.render(createElement(TooltipProvider, null, createElement(FindBar, { ...props, ...next }))));
  const input = () => host.querySelector("input")!;
  const type = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), value);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
  const count = () => host.querySelector("[data-find-count]")!.textContent;
  const spoken = () => host.querySelector('[role="status"]')!.textContent;
  const press = (init: KeyboardEventInit, target: Element = input()) => {
    const event = key(init);
    act(() => { target.dispatchEvent(event); });
    return event;
  };

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    document.addEventListener("keydown", outside);
    render();
    type("login");
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    document.removeEventListener("keydown", outside);
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([[1, "1 file not searched"], [2, "2 files not searched"]] as const)("reports %i skipped files next to the count", (skipped, label) => {
    render({ result: { ...props.result, skipped } });
    expect(host.textContent).toContain(label);
    expect(spoken()).toContain(label);
  });

  it("takes focus with its text selected, again on each request", () => {
    expect(document.activeElement).toBe(input());
    input().setSelectionRange(2, 2);
    input().blur();
    render({ focusRequest: 2 });
    expect(document.activeElement).toBe(input());
    expect([input().selectionStart, input().selectionEnd]).toEqual([0, 5]);
  });

  it.each([
    [{ key: "Enter" }, 1],
    [{ key: "Enter", shiftKey: true }, -1],
    [{ key: "g", code: "KeyG", metaKey: true }, 1],
    [{ key: "G", code: "KeyG", metaKey: true, shiftKey: true }, -1],
  ])("steps on %j", (init, direction) => {
    expect(press(init).defaultPrevented).toBe(true);
    expect(props.onStep).toHaveBeenCalledExactlyOnceWith(direction);
  });

  it("still steps on ⌘G when a person gave those keys to Find", () => {
    render({ keyAction: () => "find" });
    press({ key: "g", code: "KeyG", metaKey: true });
    expect(props.onStep).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("selects its text on the keys that open it", () => {
    input().setSelectionRange(2, 2);
    expect(press({ key: "f", code: "KeyF", metaKey: true }).defaultPrevented).toBe(true);
    expect([input().selectionStart, input().selectionEnd]).toEqual([0, 5]);
  });

  it.each([
    { key: "Escape" },
    { key: "w", code: "KeyW", metaKey: true },
  ])("closes itself on %j", (init) => {
    expect(press(init).defaultPrevented).toBe(true);
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  it("leaves other keys, and every key of an input method, alone", () => {
    for (const init of [{ key: "a" }, { key: "t", code: "KeyT", metaKey: true }, { key: "Enter", isComposing: true }]) {
      expect(press(init).defaultPrevented).toBe(false);
    }
    expect(props.onStep).not.toHaveBeenCalled();
  });

  it("keeps ⌘ with an arrow for the caret in its field", () => {
    const event = press({ key: "ArrowLeft", metaKey: true });
    expect(event.defaultPrevented).toBe(false);
    expect(navigationShortcutBlocked(event)).toBe(true);
  });

  it("lets Enter press the button that has focus", () => {
    const next = host.querySelector<HTMLButtonElement>('button[aria-label="Next match"]')!;
    expect(press({ key: "Enter" }, next).defaultPrevented).toBe(false);
    act(() => next.click());
    expect(props.onStep).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("shows the count, and nothing to step to when there is no match", () => {
    expect(count()).toBe("4 of 6");
    render({ result: { position: 0, total: 0 } });
    expect(count()).toBe("No matches");
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="Next match"]')!.disabled).toBe(true);
  });
  it("reads out a new answer, but not each match a growing chat adds", () => {
    expect(spoken()).toBe("4 of 6");
    render({ result: { position: 4, total: 9 } });
    expect([count(), spoken()]).toEqual(["4 of 9", "4 of 6"]);
    render({ result: { position: 5, total: 9 } });
    expect(spoken()).toBe("5 of 9");
    render({ result: { position: 5, total: 9, searching: true } });
    expect(spoken()).toBe("5 of 9");
    render({ result: { position: 0, total: 0, more: true } });
    expect(spoken()).toBe("No matches so far");
    render({ result: { position: 0, total: 0 } });
    expect(spoken()).toBe("No matches");
  });

  it("keeps the cursor in the field when the bar is clicked", () => {
    const outsider = document.body.appendChild(document.createElement("input"));
    outsider.focus();
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    host.querySelector('button[aria-label="Next match"]')!.dispatchEvent(down);
    outsider.remove();
    expect(down.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(input());
    const inField = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    input().dispatchEvent(inField);
    expect(inField.defaultPrevented).toBe(false);
  });

  it("searches for what an input method wrote once it is done, and its Enter is no step", () => {
    props.onQueryChange.mockClear();
    act(() => { input().dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })); });
    render({ result: { position: 0, total: 0 } });
    type("に");
    expect(props.onQueryChange).not.toHaveBeenCalled();
    expect(count()).toBe("No matches");
    press({ key: "Enter", isComposing: true });
    act(() => { input().dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })); });
    expect(props.onQueryChange).toHaveBeenCalledExactlyOnceWith("に");
    // Chromium sends the Enter that picked the word once more.
    press({ key: "Enter" });
    expect(props.onStep).not.toHaveBeenCalled();
  });
});
