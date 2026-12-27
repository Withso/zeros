// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  showAdjacentShellTab: vi.fn((_direction: -1 | 1) => true),
  closeActiveShellTab: vi.fn(),
}));
vi.mock("../shell-tabs-store", () => store);

import { useShellTabHotkeys } from "../shell-tab-hotkeys";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

function Probe() {
  useShellTabHotkeys();
  return null;
}

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root?.render(createElement(Probe)));
  store.showAdjacentShellTab.mockClear();
  store.closeActiveShellTab.mockClear();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
  host = null;
});

/** An xterm root with its hidden input, as every terminal surface renders it. */
function terminalInput(wrapper: Record<string, string> = {}): HTMLTextAreaElement {
  const surface = document.createElement("div");
  for (const [name, value] of Object.entries(wrapper)) surface.setAttribute(name, value);
  const xterm = document.createElement("div");
  xterm.className = "xterm";
  const input = document.createElement("textarea");
  input.className = "xterm-helper-textarea";
  xterm.append(input);
  surface.append(xterm);
  document.body.append(surface);
  return input;
}

function press(target: Element, options: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...options });
  target.dispatchEvent(event);
  return event;
}

describe("Control+Tab workspace tab cycling", () => {
  it.each([
    ["next", false, 1],
    ["previous", true, -1],
  ] as const)("cycles to the %s tab outside a terminal", (_name, shiftKey, direction) => {
    const button = document.createElement("button");
    document.body.append(button);
    const event = press(button, { key: "Tab", code: "Tab", ctrlKey: true, shiftKey });
    expect(store.showAdjacentShellTab).toHaveBeenCalledWith(direction);
    expect(event.defaultPrevented).toBe(true);
  });

  it("cycles from the composer and other text fields", () => {
    const input = document.createElement("textarea");
    document.body.append(input);
    press(input, { key: "Tab", code: "Tab", ctrlKey: true });
    expect(store.showAdjacentShellTab).toHaveBeenCalledWith(1);
  });

  it.each([
    ["a workbench terminal", { "data-terminal-session": "pty-1" }],
    ["a Setup or Run tab", { "data-terminal-id": "setup" }],
    ["a conversation terminal agent", {}],
  ])("leaves Control+Tab and Control+Shift+Tab to %s", (_name, wrapper) => {
    const input = terminalInput(wrapper);
    const reached: boolean[] = [];
    input.addEventListener("keydown", (event) => reached.push(event.shiftKey));
    for (const shiftKey of [false, true]) {
      const event = press(input, { key: "Tab", code: "Tab", ctrlKey: true, shiftKey });
      expect(event.defaultPrevented).toBe(false);
    }
    expect(reached).toEqual([false, true]);
    expect(store.showAdjacentShellTab).not.toHaveBeenCalled();
  });

  it("leaves Command+W in a workbench terminal to Close terminal", () => {
    press(terminalInput({ "data-terminal-session": "pty-1" }), { key: "w", code: "KeyW", metaKey: true });
    expect(store.closeActiveShellTab).not.toHaveBeenCalled();
  });

  it("still closes the workspace tab with Command+W from a conversation terminal", () => {
    press(terminalInput(), { key: "w", code: "KeyW", metaKey: true });
    expect(store.closeActiveShellTab).toHaveBeenCalledTimes(1);
  });

  it("leaves Command+W to an open find bar, which closes itself", () => {
    const bar = document.createElement("div");
    bar.setAttribute("data-find-bar", "");
    const input = bar.appendChild(document.createElement("input"));
    document.body.append(bar);
    expect(press(input, { key: "w", code: "KeyW", metaKey: true }).defaultPrevented).toBe(false);
    expect(store.closeActiveShellTab).not.toHaveBeenCalled();
  });
});
