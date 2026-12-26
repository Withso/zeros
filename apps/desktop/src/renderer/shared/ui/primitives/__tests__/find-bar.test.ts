// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FindBar, findCountLabel, findStepShortcut, isFindShortcut, type FindBarProps } from "../../find-bar";
import { TooltipProvider } from "../tooltip";

describe("findCountLabel", () => {
  it.each([
    ["", { position: 0, total: 0 }, ""],
    ["  ", { position: 0, total: 0 }, ""],
    ["login", { position: 4, total: 6 }, "4 of 6"],
    ["login", { position: 4, total: 6, more: true }, "4 of 6+"],
    ["login", { position: 0, total: 6 }, "6"],
    ["login", { position: 0, total: 0 }, "No matches"],
    ["login", { position: 0, total: 0, more: true }, ""],
    ["login", { position: 0, total: 0, searching: true }, ""],
    ["the", { position: 1_000, total: 4_310 }, "1,000 of 1,000+"],
    ["the", { position: 1_204, total: 4_310 }, "1,000+"],
  ])("%j with %j reads %j", (query, result, label) => {
    expect(findCountLabel(query, result)).toBe(label);
  });
});

const key = (init: KeyboardEventInit) => new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });

describe("find shortcuts", () => {
  it("takes Command+F and leaves Control+F to the shell and the text field", () => {
    expect(isFindShortcut(key({ key: "f", code: "KeyF", metaKey: true }))).toBe(true);
    expect(isFindShortcut(key({ key: "f", code: "KeyF", ctrlKey: true }))).toBe(false);
    expect(isFindShortcut(key({ key: "F", code: "KeyF", metaKey: true, shiftKey: true }))).toBe(false);
    expect(isFindShortcut(key({ key: "f", code: "KeyF", metaKey: true, altKey: true }))).toBe(false);
  });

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
    query: "login",
    onQueryChange: vi.fn(),
    result: { position: 4, total: 6 },
    onStep: vi.fn(),
    onClose: vi.fn(),
    focusRequest: 1,
  } satisfies FindBarProps;
  const render = (next: Partial<FindBarProps> = {}) =>
    act(() => root.render(createElement(TooltipProvider, null, createElement(FindBar, { ...props, ...next }))));
  const input = () => host.querySelector("input")!;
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
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    document.removeEventListener("keydown", outside);
    vi.clearAllMocks();
    vi.unstubAllGlobals();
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

  it("lets Enter press the button that has focus", () => {
    const next = host.querySelector<HTMLButtonElement>('button[aria-label="Next match"]')!;
    expect(press({ key: "Enter" }, next).defaultPrevented).toBe(false);
    act(() => next.click());
    expect(props.onStep).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("shows the count, and nothing to step to when there is no match", () => {
    expect(host.querySelector('[role="status"]')?.textContent).toBe("4 of 6");
    render({ result: { position: 0, total: 0 } });
    expect(host.querySelector('[role="status"]')?.textContent).toBe("No matches");
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="Next match"]')!.disabled).toBe(true);
  });
});
