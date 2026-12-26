// @vitest-environment jsdom
// Control with a letter moves the cursor in every text field of a Mac. The app's keys
// that also listen to Control leave it alone while somebody types.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => {
  const app = { platform: "MacIntel", openBrowser: vi.fn(), openFeedback: vi.fn(), togglePanel: vi.fn() };
  Object.defineProperty(Navigator.prototype, "platform", { configurable: true, get: () => app.platform });
  return app;
});
vi.mock("../workbench/use-open-browser", () => ({ useOpenBrowserInWorkbench: () => app.openBrowser }));
vi.mock("../../features/feedback/submit-feedback", () => ({ isFeedbackConfigured: () => true }));
vi.mock("../../features/agent/composer-editor/suggestion-popup", () => ({ ComposerSuggestionPopup: () => null }));
vi.mock("../../platform/git", async original => ({ ...(await original<object>()), listWorkspaceMentionPaths: vi.fn(async () => []) }));

import { useComposerEditor } from "../../features/agent/composer-editor/use-composer-editor";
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

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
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

  it.each(["button", ".xterm-helper-textarea"])("does with Control what it did before outside text: %s", async (place) => {
    await show();
    press(at(place), { ...chord, ctrlKey: true });
    expect(done()).toEqual({ ...nothing, [name]: true });
  });

  it("takes Control in a text field outside macOS", async () => {
    app.platform = "Win32";
    await show();
    press(at("input"), { ...chord, ctrlKey: true });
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
