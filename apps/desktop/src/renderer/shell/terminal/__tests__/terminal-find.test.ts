// @vitest-environment jsdom
import { act, createElement as h, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LogTerminal, type LogTerminalHandle } from "../log-terminal";
import { TerminalSessionView } from "../terminal-session-view";
import { useTerminalStore } from "../terminal-store";

const pty = vi.hoisted(() => {
  HTMLCanvasElement.prototype.getContext = () => null;
  return { write: vi.fn(async (_: { data: string }) => {}), id: "" };
});
const chat = vi.hoisted(() => ({ popup: false, add: vi.fn(() => true) }));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class { activate() {} dispose() {} fit() {} proposeDimensions() { return { cols: 80, rows: 24 }; } },
}));
vi.mock("../../../platform/pty", () => ({
  ptyCreate: async () => ({ sessionId: pty.id, pid: 1, cwd: "", cols: 80, rows: 24 }),
  ptyKill: async () => {},
  ptyResize: async () => {},
  ptyWrite: pty.write,
  ptyTerminals: async () => [],
  onPtyExit: async () => () => {},
  onPtyData: async () => () => {},
}));
vi.mock("../../../platform/bridge/direct-terminals", () => ({ isDirectPty: () => false, onDirectPtyReconnected: () => () => {},
  watchCloudTerminalView: () => () => {} }));
vi.mock("../../../features/agent/renderers/syntax", () => ({ ensureThemeColors: async () => undefined, getThemeColorsSync: () => undefined }));
vi.mock("../../workbench/tabs/add-to-chat-popup", async (original) => ({
  ...(await original<object>()), AddToChatPopover: ({ open }: { open: boolean }) => { chat.popup = open; return null; },
}));
vi.mock("../terminal-chat-attach", async (original) => ({ ...(await original<object>()), addTerminalSelectionToChat: chat.add }));

let root: Root;
let term: Terminal;
const windowKeys = vi.fn();

const terminal = (visible = true) => act(async () => root.render(h(TerminalSessionView, {
  sessionId: pty.id, cwd: "/fixture/a", visible, onTerminalReady: (value) => { if (value) term = value as Terminal; },
})));
const write = (data: string) => act(async () => new Promise<void>((resolve) => term.write(data, resolve)));

const bar = () => document.querySelector<HTMLElement>("[data-find-bar]");
const input = () => bar()!.querySelector("input")!;
const count = () => bar()!.querySelector("[data-find-count]")!.textContent;
const shell = () => document.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")!;
/** Returns whether something took the key. */
function press(target: Element, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", {
    key, code: key.length === 1 ? `Key${key.toUpperCase()}` : key, keyCode: key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0,
    bubbles: true, cancelable: true, ...init,
  });
  act(() => { target.dispatchEvent(event); });
  return event.defaultPrevented;
}
function type(text: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), text);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  pty.write.mockClear();
  chat.add.mockClear();
  windowKeys.mockClear();
  pty.id = useTerminalStore.getState().createSession("/fixture/a").id;
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(500);
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  window.addEventListener("keydown", windowKeys);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  window.removeEventListener("keydown", windowKeys);
  document.body.innerHTML = "";
  useTerminalStore.setState({ sessions: [], activeTerminalTabByFolder: {} });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("find in a terminal", () => {
  it("opens on ⌘F, steps with its keys, and gives the cursor back when it closes", async () => {
    await terminal();
    await write("one needle\r\nNEEDLE two\r\nneedle three");
    shell().focus();
    expect(press(shell(), "f", { metaKey: true })).toBe(true);
    // Nothing above it sees the key too, so a chat beside it opens no bar.
    expect(windowKeys).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input());
    type("needle");
    expect(count()).toBe("3 of 3");
    press(input(), "Enter");
    expect(count()).toBe("1 of 3");
    press(input(), "Enter", { shiftKey: true });
    expect(count()).toBe("3 of 3");
    press(input(), "g", { metaKey: true, shiftKey: true });
    expect(count()).toBe("2 of 3");

    // Back in the terminal the bar stays, and its keys still work.
    shell().focus();
    press(shell(), "g", { metaKey: true });
    expect(count()).toBe("3 of 3");
    press(shell(), "f", { metaKey: true });
    expect(document.activeElement).toBe(input());
    expect([input().selectionStart, input().selectionEnd]).toEqual([0, 6]);

    press(input(), "Escape");
    expect(bar()).toBeNull();
    expect(document.activeElement).toBe(shell());
    expect(pty.write).not.toHaveBeenCalled();
  });

  it("leaves ⌃F to the shell, and every other key while the bar is closed", async () => {
    await terminal();
    shell().focus();
    press(shell(), "f", { ctrlKey: true });
    expect(bar()).toBeNull();
    await vi.waitFor(() => expect(pty.write).toHaveBeenCalledWith(expect.objectContaining({ data: "\x06" })));
    expect(press(shell(), "g", { metaKey: true })).toBe(false);
    expect(windowKeys).toHaveBeenCalled();
  });

  it("opens from the terminal's own tab and toolbar, not from a field or another tab", async () => {
    const page = document.body.appendChild(document.createElement("div"));
    page.innerHTML = `
      <div id="own" data-workbench-tab="true" aria-selected="true" tabindex="0"></div>
      <div id="other" data-workbench-tab="true" aria-selected="false" tabindex="0"></div>
      <div data-terminal-workbench=""><button id="tool"></button><input id="name" /><div id="body"></div>
      </div>
      <div data-terminal-panel=""><button id="docked"></button></div>`;
    const at = (id: string) => page.querySelector(`#${id}`)!;
    await act(async () => root.unmount());
    root = createRoot(at("body"));
    await terminal();
    for (const id of ["other", "name", "docked"]) {
      expect([id, press(at(id), "f", { metaKey: true })]).toEqual([id, false]);
      expect(bar()).toBeNull();
    }
    await write("needle needle");
    for (const id of ["own", "tool"]) {
      expect(press(at(id), "g", { metaKey: true })).toBe(false);
      expect([id, press(at(id), "f", { metaKey: true })]).toEqual([id, true]);
      expect(document.activeElement).toBe(input());
      type("needle");
      expect([press(at(id), "g", { metaKey: true, shiftKey: true }), count()]).toEqual([true, "1 of 2"]);
      press(input(), "Escape");
      expect(document.activeElement).toBe(shell());
    }
    await terminal(false);
    expect(press(at("own"), "f", { metaKey: true })).toBe(false);
  });

  it("closes on ⌘W without the key reaching the tab under it", async () => {
    await terminal();
    press(shell(), "f", { metaKey: true });
    expect(press(input(), "w", { metaKey: true })).toBe(true);
    expect(bar()).toBeNull();
    expect(windowKeys).not.toHaveBeenCalled();
  });

  it("holds the Add to chat popup back while it is open, but not its keys", async () => {
    await terminal();
    await write("a needle");
    const select = () => act(async () => { term.clearSelection(); term.selectAll(); });
    await select();
    expect(chat.popup).toBe(true);
    press(shell(), "f", { metaKey: true });
    expect(chat.popup).toBe(false);
    await select();
    expect(chat.popup).toBe(false);
    shell().focus();
    press(shell(), "l", { metaKey: true });
    press(shell(), "l", { ctrlKey: true });
    expect(chat.add).toHaveBeenCalledTimes(2);
    expect(pty.write).not.toHaveBeenCalled();
    press(input(), "Escape");
    await select();
    expect(chat.popup).toBe(true);
  });

  it("is gone once the terminal is hidden, and does not come back with it", async () => {
    await terminal();
    press(shell(), "f", { metaKey: true });
    type("needle");
    await terminal(false);
    expect(bar()).toBeNull();
    press(shell(), "f", { metaKey: true });
    expect(bar()).toBeNull();
    await terminal();
    expect(bar()).toBeNull();
  });
});

it("finds in a script log, and follows a log that starts over", async () => {
  const log = createRef<LogTerminalHandle>();
  const render = (shown: boolean) => act(async () => root.render(h(LogTerminal, { ref: log, visible: true, shown })));
  await render(false);
  expect(press(shell(), "f", { metaKey: true })).toBe(false);
  expect(bar()).toBeNull();
  await render(true);
  const show = (text: string) => act(async () => { log.current!.show(text); await new Promise((resolve) => setTimeout(resolve, 260)); });
  await show("install\r\nerror one\r\n");
  press(shell(), "f", { metaKey: true });
  type("error");
  expect(count()).toBe("1 of 1");
  await show("install\r\nerror one\r\nerror two\r\n");
  expect(count()).toBe("1 of 2");
  // A new run begins with an empty log.
  await act(async () => log.current!.reset());
  await render(false);
  expect(document.activeElement).toBe(input());
  await render(true);
  await show("a new run\r\nan error\r\n");
  expect(count()).toBe("1 of 1");
  press(input(), "Escape");
  expect(document.activeElement).toBe(shell());
});
