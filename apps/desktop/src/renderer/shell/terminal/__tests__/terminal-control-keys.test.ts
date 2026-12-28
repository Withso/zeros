// @vitest-environment jsdom
// Real xterm: what a press sends to the shell, by the keyboard in front of the person.
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Dialog, DialogContent, DialogTitle } from "../../../shared/ui/primitives/dialog";
import { onShortcut } from "../../../state/shortcuts";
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

const CLOUD = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const PLACEMENTS = [["this computer", "/fixture/a"], ["Cloud", CLOUD], ["another computer", CLOUD.replace("cloud:", "remote:")]] as const;
const copied = vi.fn(async (_: string) => {});
/** ⌃O, as a chat around the terminal listens to it. */
const steps = vi.fn();
let root: Root;
let term: Terminal;
let stop: () => void;

async function show(platform: string, cwd: string = PLACEMENTS[0][1]) {
  vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
  pty.id = useTerminalStore.getState().createSession(cwd).id;
  await act(async () => root.render(h(TerminalSessionView, {
    sessionId: pty.id, cwd, visible: true, onTerminalReady: (value) => { if (value) term = value as Terminal; },
  })));
  await act(async () => new Promise<void>((resolve) => term.write("cookie blocked", resolve)));
  shell().focus();
}
const shell = () => document.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")!;
const select = () => act(() => term.select(0, 0, 6));

/** What the press sent to the shell, and whether the platform may still act on it (a paste). */
function press(letter: string, modifiers: KeyboardEventInit, target: Element = shell()) {
  pty.write.mockClear();
  const event = new KeyboardEvent("keydown", {
    key: letter, code: `Key${letter.toUpperCase()}`, keyCode: letter.toUpperCase().charCodeAt(0),
    bubbles: true, cancelable: true, ...modifiers,
  });
  act(() => { target.dispatchEvent(event); });
  return { sent: pty.write.mock.calls.map(([{ data }]) => data).join(""), open: !event.defaultPrevented };
}
const control = (letter: string) => String.fromCharCode(letter.toUpperCase().charCodeAt(0) - 64);
const COMMAND = { metaKey: true }, CONTROL = { ctrlKey: true };

beforeEach(() => {
  chat.add.mockClear();
  copied.mockClear();
  steps.mockClear();
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(500);
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: copied } });
  stop = onShortcut("toggle-all-steps", steps, { capture: true });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  stop();
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  delete (navigator as { clipboard?: unknown }).clipboard;
  useTerminalStore.setState({ sessions: [], activeTerminalTabByFolder: {} });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe.each(PLACEMENTS)("on a Mac, in a terminal of %s", (_, cwd) => {
  it("Control and any letter goes to the program, with and without a selection", async () => {
    await show("MacIntel", cwd);
    const lost: string[] = [];
    for (const letter of "abcdefghijklmnopqrstuvwxyz") {
      if (press(letter, CONTROL).sent !== control(letter)) lost.push(letter);
      select();
      expect(term.hasSelection()).toBe(true);
      if (press(letter, CONTROL).sent !== control(letter)) lost.push(`${letter} with a selection`);
      // The selection and its button go away, as after any typing.
      else expect([term.hasSelection(), chat.popup]).toEqual([false, false]);
    }
    expect(lost).toEqual([]);
    expect([copied, chat.add, steps].map((mock) => mock.mock.calls.length)).toEqual([0, 0, 0]);
  });

  it("Command copies, pastes and adds to the chat, and never reaches the program", async () => {
    await show("MacIntel", cwd);
    expect(press("c", COMMAND).sent).toBe("");
    expect(copied).not.toHaveBeenCalled();
    select();
    expect(press("c", COMMAND).sent).toBe("");
    expect(copied.mock.calls).toEqual([["cookie"]]);
    expect(press("v", COMMAND)).toEqual({ sent: "", open: true });
    expect(press("l", COMMAND).sent).toBe("");
    expect(chat.add).toHaveBeenCalledOnce();
    expect(term.hasSelection()).toBe(true);
  });
});

it("keeps the Control keys of a dialog over a terminal from the program", async () => {
  await show("MacIntel");
  const over = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    await act(async () => over.render(h(Dialog, { open: true }, h(DialogContent, null, h(DialogTitle, null, "Over it"), h("input")))));
    const owner = document.activeElement!;
    expect(owner.closest('[role="dialog"]')).not.toBeNull();
    for (const letter of "clovr") expect([letter, press(letter, CONTROL, owner).sent]).toEqual([letter, ""]);
    // A key that still finds the terminal under it is the program's, as without the dialog.
    for (const letter of "clovr") expect(press(letter, CONTROL).sent).toBe(control(letter));
  } finally {
    await act(async () => over.unmount());
  }
});

it("keeps Option with Control or Command for the app on a Mac", async () => {
  await show("MacIntel");
  select();
  for (const modifier of [CONTROL, COMMAND]) for (const letter of "cvlb")
    expect([letter, press(letter, { ...modifier, altKey: true })]).toEqual([letter, { sent: "", open: true }]);
  expect(press("c", { ...CONTROL, ...COMMAND }).sent).toBe("");
  expect([copied, chat.add].map((mock) => mock.mock.calls.length)).toEqual([0, 0]);
});

describe.each(["Win32", "Linux x86_64"])("on %s Control stays the app's key", (platform) => {
  it("copies and adds to the chat while text is selected, and always pastes", async () => {
    await show(platform);
    expect(press("c", CONTROL).sent).toBe("\x03");
    expect(press("l", CONTROL).sent).toBe("\x0c");
    expect(press("v", CONTROL)).toEqual({ sent: "", open: true });
    select();
    expect(press("c", CONTROL).sent).toBe("");
    expect(copied.mock.calls).toEqual([["cookie"]]);
    expect(press("l", CONTROL).sent).toBe("");
    expect(chat.add).toHaveBeenCalledOnce();
    expect(press("v", CONTROL)).toEqual({ sent: "", open: true });
    expect(press("o", CONTROL).sent).toBe("");
    expect(steps).toHaveBeenCalledOnce();
  });
});
