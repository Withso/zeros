// @vitest-environment jsdom
// Control with a letter moves the cursor in every text field of a Mac. The app's keys
// that also listen to Control leave it alone while somebody types. Keys a person
// chose have the rule of the shortcut list instead (state/shortcuts.ts).
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => {
  HTMLCanvasElement.prototype.getContext = () => null;
  const app = { platform: "MacIntel", openBrowser: vi.fn(), openFeedback: vi.fn(), togglePanel: vi.fn() };
  Object.defineProperty(Navigator.prototype, "platform", { configurable: true, get: () => app.platform });
  return app;
});
vi.mock("../workbench/use-open-browser", () => ({ useOpenBrowserInWorkbench: () => app.openBrowser }));
vi.mock("../../features/feedback/submit-feedback", () => ({ isFeedbackConfigured: () => true }));
vi.mock("../../features/agent/composer-editor/suggestion-popup", () => ({ ComposerSuggestionPopup: () => null }));
vi.mock("../../platform/git", async original => ({ ...(await original<object>()), listWorkspaceMentionPaths: vi.fn(async () => []) }));

import { patchShortcutChanges, type ShortcutChanges, type ShortcutPatch } from "../../../../shared/shortcut-changes";
import { useComposerEditor } from "../../features/agent/composer-editor/use-composer-editor";
import { loadShortcuts, saveShortcuts } from "../../state/shortcuts";
import { useBothSidesToggle } from "../both-sides";
import { ShellFrame } from "../shell-frame";
import { resetSidebarCollapsedForTests, setSidebarCollapsed, sidebarCollapsed } from "../sidebar-collapsed";
import { resetSidebarPeekForTests } from "../sidebar-peek";
import { useFeedbackHotkey } from "../use-feedback-hotkey";
import { useOpenBrowserHotkey } from "../use-open-browser-hotkey";
import { useToggleWorkbenchHotkey } from "../workbench/use-toggle-workbench-hotkey";

const CLOUD = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const REMOTE = "remote://33333333-3333-4333-8333-333333333333/app";
function MessageBox({ cwd }: { cwd: string }) {
  return useComposerEditor({
    agentId: "claude", agentName: "Claude", agentSupportsImage: true, modelId: null, cwd, originUrl: null, availableCommands: [],
    placeholder: "Message", onSubmit: () => {}, discoverSkills: false, stageIntoContextGraph: false,
  }).editorContent;
}
function Window({ cwd }: { cwd: string }) {
  useOpenBrowserHotkey();
  useFeedbackHotkey(app.openFeedback);
  useToggleWorkbenchHotkey(app.togglePanel);
  useBothSidesToggle({ available: { sidebar: true, panel: false }, workbenchCollapsed: true, toggleWorkbench: app.togglePanel, revealWorkbench: app.togglePanel });
  return createElement("div", null,
    createElement(MessageBox, { cwd }), createElement("input"), createElement("textarea"), createElement("button"),
    createElement("div", { className: "xterm" }, createElement("textarea", { className: "xterm-helper-textarea" })));
}

const KEYS = {
  "the sidebar": { key: "b", code: "KeyB", keyCode: 66 },
  "the Browser": { key: "B", code: "KeyB", keyCode: 66, shiftKey: true },
  "feedback": { key: "f", code: "KeyF", keyCode: 70, altKey: true },
};
const done = () => ({ "the sidebar": sidebarCollapsed(), "the Browser": app.openBrowser.mock.calls.length > 0, "feedback": app.openFeedback.mock.calls.length > 0 });
const nothing = { "the sidebar": false, "the Browser": false, "feedback": false };

let host: HTMLDivElement, root: Root;
const press = (from: Element, init: KeyboardEventInit) => {
  const event = new KeyboardEvent("keydown", { bubbles: true, composed: true, cancelable: true, ...init });
  act(() => { from.dispatchEvent(event); });
  return event;
};
async function show(cwd = "/code/app") {
  act(() => root.render(createElement(ShellFrame, { sidebar: null, sidebarNavActive: false, children: createElement(Window, { cwd }) })));
  await act(async () => {});
}
const at = (selector: string) => host.querySelector(selector)!;

let saved: ShortcutChanges;
const change = (patch: ShortcutPatch) => act(() => saveShortcuts(patch));

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  saved = {};
  vi.stubGlobal("__ZEROS_NATIVE__", {
    isElectron: true,
    on: () => () => {},
    invoke: async (command: string, args?: { patch: ShortcutPatch }) => {
      if (command === "shortcuts_save") saved = patchShortcutChanges(saved, args!.patch);
      return { changes: saved, damaged: false };
    },
  });
  app.platform = "MacIntel";
  app.openBrowser.mockClear();
  app.openFeedback.mockClear();
  app.togglePanel.mockClear();
  // jsdom has no layout and doesn't know which elements can be edited.
  Object.defineProperties(Range.prototype, {
    getClientRects: { configurable: true, value: () => [] },
    getBoundingClientRect: { configurable: true, value: () => new DOMRect() },
  });
  Object.defineProperty(HTMLElement.prototype, "isContentEditable", {
    configurable: true, get(this: HTMLElement) { return this.closest('[contenteditable="true"]') !== null; },
  });
  resetSidebarPeekForTests();
  resetSidebarCollapsedForTests();
  setSidebarCollapsed(false);
  await loadShortcuts();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  delete (HTMLElement.prototype as { isContentEditable?: boolean }).isContentEditable;
  vi.unstubAllGlobals();
});

describe.each(Object.entries(KEYS))("the key for %s on a Mac", (name, chord) => {
  it.each([["This Mac", "/code/app"], ["the cloud", CLOUD], ["another computer", REMOTE]])("leaves Control to the message box in %s", async (_, cwd) => {
    await show(cwd);
    const event = press(at("[role=textbox]"), { ...chord, ctrlKey: true });
    expect([event.defaultPrevented, done()]).toEqual([false, nothing]);
  });

  it.each(["input", "textarea"])("leaves Control to a plain %s", async (field) => {
    await show();
    const event = press(at(field), { ...chord, ctrlKey: true });
    expect([event.defaultPrevented, done()]).toEqual([false, nothing]);
  });

  it("leaves Control to an editor inside a shadow root", async () => {
    await show();
    const inside = at("button").appendChild(document.createElement("div")).attachShadow({ mode: "open" }).appendChild(document.createElement("textarea"));
    press(inside, { ...chord, ctrlKey: true });
    expect(done()).toEqual(nothing);
  });

  it("still takes Command while somebody types", async () => {
    await show();
    press(at("input"), { ...chord, metaKey: true });
    expect(done()).toEqual({ ...nothing, [name]: true });
  });

  it("still takes Control outside text and the terminal", async () => {
    await show();
    press(at("button"), { ...chord, ctrlKey: true });
    expect(done()).toEqual({ ...nothing, [name]: true });
  });

  it("leaves plain Control+B to the terminal and keeps the modified shortcuts", async () => {
    await show();
    const event = press(at(".xterm-helper-textarea"), { ...chord, ctrlKey: true });
    const plain = name === "the sidebar";
    expect(event.defaultPrevented).toBe(!plain);
    expect(done()).toEqual(plain ? nothing : { ...nothing, [name]: true });
  });
});

describe.each(["Win32", "Linux x86_64"])("Control shortcuts on %s", (platform) => {
  it.each(Object.entries(KEYS))("still opens %s from the message box", async (name, chord) => {
    app.platform = platform;
    await show();
    press(at("[role=textbox]"), { ...chord, ctrlKey: true });
    expect(done()).toEqual({ ...nothing, [name]: true });
  });
});

it("leaves Control+Option+F to the text when Option types a symbol, and opens feedback with it elsewhere", async () => {
  const layout = Promise.resolve(new Map([["KeyF", "f"]]));
  Object.defineProperty(navigator, "keyboard", { configurable: true, value: { getLayoutMap: () => layout } });
  try {
    await show();
    const symbol = { key: "ƒ", code: "KeyF", keyCode: 70, altKey: true, ctrlKey: true };
    expect(press(at("[role=textbox]"), symbol).defaultPrevented).toBe(false);
    await act(async () => { await layout; });
    expect(app.openFeedback).not.toHaveBeenCalled();
    expect(press(at("button"), symbol).defaultPrevented).toBe(true);
    await act(async () => { await layout; });
    expect(app.openFeedback).toHaveBeenCalledOnce();
  } finally {
    delete (navigator as { keyboard?: unknown }).keyboard;
  }
});

it("still hides both sides with ⌘. and the right panel with ⌥⌘B from the message box", async () => {
  await show();
  press(at("[role=textbox]"), { key: ".", code: "Period", keyCode: 190, metaKey: true });
  expect(sidebarCollapsed()).toBe(true);
  press(at("[role=textbox]"), { key: "b", code: "KeyB", keyCode: 66, metaKey: true, altKey: true });
  expect(app.togglePanel).toHaveBeenCalledTimes(1);
});

describe.each([["the message box", "[role=textbox]"], ["a plain field", "input"], ["a plain text area", "textarea"]])("the sidebar's keys in %s", (_, field) => {
  const control = (key: string, more?: KeyboardEventInit) => ({ key, code: `Key${key.toUpperCase()}`, keyCode: key.toUpperCase().charCodeAt(0), ctrlKey: true, ...more });
  const command = { key: "b", code: "KeyB", keyCode: 66, metaKey: true };
  const toggles = (init: KeyboardEventInit) => {
    const before = sidebarCollapsed(), { defaultPrevented } = press(at(field), init), ran = sidebarCollapsed() !== before;
    expect(defaultPrevented).toBe(ran);
    return ran;
  };

  it("are the person's when chosen, nobody's when off, and Command's again after a reset", async () => {
    await show();
    await change({ "toggle-sidebar": { keys: "⌃G", code: "KeyG" } });
    expect([toggles(control("g")), toggles(control("b")), toggles(command)]).toEqual([true, false, false]);
    await change({ "toggle-sidebar": { off: true } });
    expect([toggles(control("g")), toggles(control("b")), toggles(command)]).toEqual([false, false, false]);
    await change({ "toggle-sidebar": null });
    expect([toggles(control("g")), toggles(control("b")), toggles(command)]).toEqual([false, false, true]);
  });

  it("run once while they are held", async () => {
    await show();
    press(at(field), command);
    press(at(field), { ...command, repeat: true });
    expect(sidebarCollapsed()).toBe(true);
    await change({ "toggle-sidebar": { keys: "⌃G", code: "KeyG" } });
    press(at(field), control("g"));
    press(at(field), control("g", { repeat: true }));
    expect(sidebarCollapsed()).toBe(false);
  });
});

it("leaves a held Control+B to the text, and hides the sidebar once with it elsewhere", async () => {
  await show();
  const held = { key: "b", code: "KeyB", keyCode: 66, ctrlKey: true };
  for (const repeat of [false, true, true]) expect(press(at("[role=textbox]"), { ...held, repeat }).defaultPrevented).toBe(false);
  expect(sidebarCollapsed()).toBe(false);
  for (const repeat of [false, true, true]) press(at("button"), { ...held, repeat });
  expect(sidebarCollapsed()).toBe(true);
});
