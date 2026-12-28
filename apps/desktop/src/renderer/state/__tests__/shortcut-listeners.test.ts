// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { patchShortcutChanges, type ShortcutChanges, type ShortcutPatch } from "../../../../shared/shortcut-changes";
import type { ShortcutPress } from "../../../../shared/shortcut-keys";
import type { ShortcutId } from "../../../../shared/shortcut-table";
import { isShortcut, loadShortcuts, onShortcut, readKeysFirst, saveShortcuts, shortcutText, useShortcutAriaKeys, useShortcutText, type ShortcutOptions } from "../shortcuts";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let saved: ShortcutChanges = {};
let stops: (() => void)[] = [];
let fromMain: (press: ShortcutPress) => void;
beforeEach(async () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  Object.assign(window, {
    __ZEROS_NATIVE__: {
      isElectron: true,
      on: (_: string, handler: typeof fromMain) => { fromMain = handler; return () => {}; },
      invoke: async (command: string, args?: { patch: ShortcutPatch }) => {
        if (command === "shortcuts_save") saved = patchShortcutChanges(saved, args!.patch);
        return { changes: saved, damaged: false };
      },
    },
  });
  saved = {};
  await loadShortcuts();
});
afterEach(() => {
  for (const stop of stops) stop();
  stops = [];
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const change = (patch: ShortcutPatch) => saveShortcuts(patch);
function listen(id: ShortcutId, options?: ShortcutOptions) {
  const run = vi.fn();
  stops.push(onShortcut(id, run, options));
  return run;
}
/** A press on `target`, which has a listener of its own as an editor or a terminal has. */
function press(init: KeyboardEventInit, target: Element = document.body.appendChild(document.createElement("div"))) {
  const inner = vi.fn();
  target.addEventListener("keydown", inner);
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  target.removeEventListener("keydown", inner);
  return { event, inner };
}
const inside = (html: string, selector: string) => {
  const host = document.body.appendChild(document.createElement("div"));
  host.innerHTML = html;
  return host.querySelector(selector)!;
};
const COMMAND_D = { key: "d", code: "KeyD", metaKey: true };
const CONTROL_K = { key: "k", code: "KeyK", ctrlKey: true };

describe("a command's keys", () => {
  it("move to the person's, and the standard ones stop working", async () => {
    const run = listen("toggle-sidebar");
    await change({ "toggle-sidebar": { keys: "⌘D", code: "KeyD" } });
    press({ key: "b", code: "KeyB", metaKey: true });
    press({ key: "b", code: "KeyB", ctrlKey: true });
    expect(run).not.toHaveBeenCalled();
    const { event, inner } = press(COMMAND_D);
    expect(run).toHaveBeenCalledOnce();
    expect(event.defaultPrevented).toBe(true);
    // An editor's own ⌘D must not run too.
    expect(inner).not.toHaveBeenCalled();
    await change({ "toggle-sidebar": null });
    press({ key: "b", code: "KeyB", metaKey: true });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("do nothing while it is off", async () => {
    const run = listen("search-files", { capture: true });
    await change({ "search-files": { off: true } });
    const { event, inner } = press({ key: "p", code: "KeyP", metaKey: true });
    expect(run).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
    expect(inner).toHaveBeenCalledOnce();
  });

  it("run a menu command only when the person chose them: the menu bar has its standard ones", async () => {
    const run = listen("open-settings");
    press({ key: ",", code: "Comma", metaKey: true });
    expect(run).not.toHaveBeenCalled();
    await change({ "open-settings": { keys: "⌘D", code: "KeyD" } });
    press(COMMAND_D);
    expect(run).toHaveBeenCalledOnce();
  });

  it("read a letter that Option hides by its place", async () => {
    const run = listen("search-files");
    await change({ "search-files": { keys: "⌥⌘G", code: "KeyU" } });
    press({ key: "©", code: "KeyU", altKey: true, metaKey: true });
    expect(run).toHaveBeenCalledOnce();
  });

  it("take over the quiet stand-ins of other commands", async () => {
    const sidebar = listen("toggle-sidebar"), design = listen("browser-design-mode", { when: () => false });
    press({ key: "b", code: "KeyB", ctrlKey: true });
    expect(sidebar).toHaveBeenCalledOnce();
    await change({ "browser-design-mode": { keys: "⌃B", code: "KeyB" } });
    press({ key: "b", code: "KeyB", ctrlKey: true });
    expect(sidebar).toHaveBeenCalledOnce();
    expect(design).not.toHaveBeenCalled();
    // A text field keeps ⌃B to itself, and the sidebar still doesn't get it.
    press({ key: "b", code: "KeyB", ctrlKey: true }, inside("<textarea></textarea>", "textarea"));
    expect(sidebar).toHaveBeenCalledOnce();
  });

  it("reach whatever else uses them where the command can't run", async () => {
    listen("browser-design-mode", { when: () => false });
    await change({ "browser-design-mode": { keys: "⌘D", code: "KeyD" } });
    const { event, inner } = press(COMMAND_D);
    expect(event.defaultPrevented).toBe(false);
    expect(inner).toHaveBeenCalledOnce();
  });

  it("run a toggle once while they are held, and nothing else either", async () => {
    const run = listen("command-palette", { capture: true, once: true });
    await change({ "command-palette": { keys: "⌘D", code: "KeyD" } });
    press(COMMAND_D);
    const { event, inner } = press({ ...COMMAND_D, repeat: true });
    expect(run).toHaveBeenCalledOnce();
    expect(event.defaultPrevented).toBe(true);
    expect(inner).not.toHaveBeenCalled();
  });

  it("arrive from the main process where they would reload the page", () => {
    const run = listen("run");
    fromMain({ key: "r", code: "KeyR", control: false, alt: false, shift: false, meta: true });
    expect(run).toHaveBeenCalledOnce();
  });

  it.each([
    ["French ⌘;", "new-chat", "⌘;", { key: ";", code: "Comma" }],
    ["French ⌘)", "run", "⌘)", { key: ")", code: "Minus" }],
    ["German ⌘ß", "close-tab", "⌘ß", { key: "ß", code: "Minus" }],
    ["Dvorak ⌘W", "copy-chat", "⌘W", { key: "w", code: "Comma" }],
  ] as const)("work where a US keyboard has a key of the menu bar: %s", async (_, id, keys, init) => {
    const run = listen(id);
    await change({ [id]: { keys, code: init.code }, "close-tab": id === "close-tab" ? { keys, code: init.code } : { off: true } });
    const { event } = press({ ...init, metaKey: true });
    expect(run).toHaveBeenCalledOnce();
    expect(event.defaultPrevented).toBe(true);
  });

  it("leave composed text alone", async () => {
    const run = listen("search-files");
    await change({ "search-files": { keys: "⌘D", code: "KeyD" } });
    press({ ...COMMAND_D, isComposing: true });
    expect(run).not.toHaveBeenCalled();
  });
});

describe("a smaller place keeps its own keys", () => {
  it.each([
    ["Design", COMMAND_D, "⌘D", '<div data-design-workspace-surface=""><button></button></div>', "button"],
    ["Design, which can't tell a letter with Option before the layout is read", { key: "©", code: "KeyG", metaKey: true, altKey: true }, "⌥⌘G", '<div data-design-workspace-surface=""><button></button></div>', "button"],
    ["a terminal", { key: "t", code: "KeyT", metaKey: true }, "⌘T", '<div data-terminal-session="a"><textarea></textarea></div>', "textarea"],
    ["a terminal that ⌘K clears", { key: "k", code: "KeyK", metaKey: true }, "⌘K", '<div data-clearable-terminal=""><textarea></textarea></div>', "textarea"],
    ["the composer", { key: "u", code: "KeyU", metaKey: true }, "⌘U", '<div data-composer-ask=""><textarea></textarea></div>', "textarea"],
    ["the composer of a new workspace", { key: "u", code: "KeyU", metaKey: true }, "⌘U", '<div data-dispatcher-composer=""><textarea></textarea></div>', "textarea"],
    ["the new Design tab", { key: ".", code: "Period", metaKey: true }, "⌘.", '<div data-design-workspace-surface=""><b data-design-new-tab=""></b><button></button></div>', "button"],
  ])("%s", async (_, keydown, keys, html, selector) => {
    const run = listen("search-files");
    await change({ "search-files": { keys, code: keydown.code } });
    const { event, inner } = press(keydown, inside(html, selector));
    expect(run).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
    expect(inner).toHaveBeenCalledOnce();
    document.body.replaceChildren();
    press(keydown);
    expect(run).toHaveBeenCalledOnce();
  });

  it("the composer's own, which also work while nothing has the keyboard, Design's tab included", async () => {
    const run = listen("attach-files"), general = listen("search-files");
    await change({ "attach-files": { keys: "⌃⌘D", code: "KeyD" } });
    const own = { ...COMMAND_D, ctrlKey: true };
    press(own, inside("<input>", "input"));
    expect(run).not.toHaveBeenCalled();
    press(own, document.body);
    inside('<div data-design-workspace-surface=""></div>', "div");
    press(own, document.body);
    expect(run).toHaveBeenCalledTimes(2);
    // A shortcut that works everywhere has the same keys: outside the composer they are its own.
    await change({ "search-files": { keys: "⌃⌘D", code: "KeyD" } });
    press(own, document.body);
    expect(general).toHaveBeenCalledOnce();
    press(own, inside('<div data-composer-ask=""><textarea></textarea></div>', "textarea"));
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("a text field the Control keys that it uses, also from what reads its keys itself", async () => {
    await change({ "close-tab": { keys: "⌃H", code: "KeyH" } });
    const answers: boolean[] = [];
    const html = '<div data-find-bar=""><input><button></button></div>';
    for (const selector of ["input", "button"]) {
      const target = inside(html, selector);
      target.addEventListener("keydown", (event) => answers.push(isShortcut(event as KeyboardEvent, "close-tab")));
      press({ key: "h", code: "KeyH", ctrlKey: true }, target);
    }
    expect(answers).toEqual([false, true]);
  });

  it("a terminal's own, but not from the find bar over it", async () => {
    const run = listen("search-files");
    await change({ "search-files": { keys: "⌘T", code: "KeyT" } });
    const html = '<div data-terminal-session="a"><textarea></textarea><div data-find-bar=""><input></div></div>';
    const keydown = { key: "t", code: "KeyT", metaKey: true };
    press(keydown, inside(html, "textarea"));
    expect(run).not.toHaveBeenCalled();
    document.body.replaceChildren();
    press(keydown, inside(html, "input"));
    expect(run).toHaveBeenCalledOnce();
  });

  it("a terminal that can be cleared, also one that a chat runs in", async () => {
    const clear = listen("clear-terminal"), general = listen("search-files");
    await change({ "clear-terminal": { keys: "⌘D", code: "KeyD" }, "search-files": { keys: "⌘D", code: "KeyD" } });
    press(COMMAND_D, inside('<div data-clearable-terminal=""><textarea></textarea></div>', "textarea"));
    expect([clear, general].map((run) => run.mock.calls.length)).toEqual([1, 0]);
    press(COMMAND_D, inside('<div data-terminal-session="log"><textarea></textarea></div>', "textarea"));
    expect([clear, general].map((run) => run.mock.calls.length)).toEqual([1, 1]);
  });

  it("and lets the others have them where it can't run", async () => {
    const run = listen("search-files");
    listen("open-model-picker", { when: () => false });
    await change({ "open-model-picker": { keys: "⌃⌘D", code: "KeyD" }, "search-files": { keys: "⌃⌘D", code: "KeyD" } });
    press({ ...COMMAND_D, ctrlKey: true }, inside('<div data-dispatcher-composer=""><textarea></textarea></div>', "textarea"));
    expect(run).toHaveBeenCalledOnce();
  });

  it("Design also while nothing has the keyboard", async () => {
    const run = listen("search-files");
    await change({ "search-files": { keys: "⌘D", code: "KeyD" } });
    inside('<div data-design-workspace-surface=""></div>', "div");
    press(COMMAND_D, document.body);
    expect(run).not.toHaveBeenCalled();
    // Its other keys are nobody's there.
    await change({ "search-files": { keys: "⌃⌘D", code: "KeyD" } });
    press({ ...COMMAND_D, ctrlKey: true }, document.body);
    expect(run).toHaveBeenCalledOnce();
  });

  it("Design not from a tab that isn't on screen", async () => {
    const run = listen("search-files");
    await change({ "search-files": { keys: "⌘D", code: "KeyD" } });
    inside('<div inert=""><div data-design-workspace-surface=""></div></div>', "div");
    press(COMMAND_D, document.body);
    expect(run).toHaveBeenCalledOnce();
  });

  it("the older Design tab only the keys it has", async () => {
    const run = listen("search-files");
    await change({ "search-files": { keys: "F2", code: "F2" } });
    press({ key: "F2", code: "F2" }, inside('<div data-design-workspace-surface=""><button></button></div>', "button"));
    expect(run).toHaveBeenCalledOnce();
  });

  it.each([
    ["a terminal", '<div class="xterm"><textarea></textarea></div>', "textarea", false],
    ["Vim keys", '<div data-vim-keys=""><div></div></div>', "div > div > div", false],
    ["a text field", "<input>", "input", false],
    ["a button", "<button></button>", "button", true],
  ])("Control with a letter macOS edits text with, in %s", async (_, html, selector, runs) => {
    const run = listen("search-files");
    await change({ "search-files": { keys: "⌃K", code: "KeyK" } });
    const { event } = press(CONTROL_K, inside(html, selector));
    expect(run).toHaveBeenCalledTimes(runs ? 1 : 0);
    expect(event.defaultPrevented).toBe(runs);
  });

  it("other Control letters work in a text field, but not in a terminal", async () => {
    const run = listen("search-files");
    await change({ "search-files": { keys: "⌃G", code: "KeyG" } });
    press({ key: "g", code: "KeyG", ctrlKey: true }, inside('<div class="xterm"><textarea></textarea></div>', "textarea"));
    expect(run).not.toHaveBeenCalled();
    press({ key: "g", code: "KeyG", ctrlKey: true }, inside("<input>", "input"));
    expect(run).toHaveBeenCalledOnce();
  });
});

describe("Control with a letter on a Mac", () => {
  const TERMINAL = '<div class="xterm"><textarea></textarea></div>';
  const CONTROL_L = { key: "l", code: "KeyL", ctrlKey: true }, CONTROL_O = { key: "o", code: "KeyO", ctrlKey: true };
  const CONTROL_R = { key: "r", code: "KeyR", ctrlKey: true };
  const both = () => [listen("add-selection-to-chat", { capture: true }), listen("toggle-all-steps", { capture: true })];

  it("stays with a terminal that has the keyboard, also under an open dialog", () => {
    const runs = both();
    const target = inside(`${TERMINAL}<div role="dialog"><button></button></div>`, "textarea");
    for (const init of [CONTROL_L, CONTROL_O]) {
      const { event, inner } = press(init, target);
      expect([event.defaultPrevented, inner.mock.calls.length]).toEqual([false, 1]);
    }
    expect(runs.map((run) => run.mock.calls.length)).toEqual([0, 0]);
  });

  it("does what it did outside a terminal, and with Command in one", () => {
    const [add, steps] = both();
    press(CONTROL_L, inside("<button></button>", "button"));
    press(CONTROL_O, inside('<div role="dialog"><button></button></div>', "button"));
    expect([add, steps].map((run) => run.mock.calls.length)).toEqual([1, 1]);
    press({ key: "l", code: "KeyL", metaKey: true }, inside(TERMINAL, "textarea"));
    expect(add).toHaveBeenCalledTimes(2);
  });

  it("stays with the app when Option or Shift is held too", () => {
    const panel = listen("toggle-right-panel"), browser = listen("open-browser");
    press({ key: "b", code: "KeyB", ctrlKey: true, altKey: true }, inside(TERMINAL, "textarea"));
    press({ key: "B", code: "KeyB", ctrlKey: true, shiftKey: true }, inside(TERMINAL, "textarea"));
    expect([panel, browser].map((run) => run.mock.calls.length)).toEqual([1, 1]);
  });

  it("stays with the app in a terminal on other systems", () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    const runs = both();
    press(CONTROL_L, inside(TERMINAL, "textarea"));
    press(CONTROL_O, inside(TERMINAL, "textarea"));
    expect(runs.map((run) => run.mock.calls.length)).toEqual([1, 1]);
  });

  it("stays with a terminal when a person chose it, and the command leaves its old keys", async () => {
    const [add, steps] = both();
    await change({ "add-selection-to-chat": { keys: "⌃O", code: "KeyO" }, "toggle-all-steps": { keys: "⌃L", code: "KeyL" } });
    expect([shortcutText("add-selection-to-chat"), shortcutText("toggle-all-steps")]).toEqual(["⌃O", "⌃L"]);
    const target = inside(TERMINAL, "textarea");
    for (const init of [CONTROL_L, CONTROL_O]) expect(press(init, target).event.defaultPrevented).toBe(false);
    expect([add, steps].map((run) => run.mock.calls.length)).toEqual([0, 0]);
    press(CONTROL_O, inside("<button></button>", "button"));
    press(CONTROL_L, inside("<button></button>", "button"));
    expect([add, steps].map((run) => run.mock.calls.length)).toEqual([1, 1]);
  });

  it("can't reload the page: ⌃R that nothing used ends in the window", () => {
    const cancelled = (target: Element, init: KeyboardEventInit = {}) => press({ ...CONTROL_R, ...init }, target).event.defaultPrevented;
    // A terminal hears it first and cancels it itself, as an editor does.
    expect(press(CONTROL_R, inside(TERMINAL, "textarea")).inner).toHaveBeenCalledOnce();
    for (const html of ["<button></button>", "<input>", '<div role="dialog"><input></div>'])
      expect(cancelled(inside(html, "button, input"))).toBe(true);
    expect(cancelled(document.body)).toBe(true);
    expect(cancelled(document.body, { altKey: true })).toBe(false);
    expect(cancelled(document.body, { key: "e", code: "KeyE" })).toBe(false);
  });

  it("leaves ⌃R to the browser where Zeros isn't the Mac app", () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    expect(press(CONTROL_R).event.defaultPrevented).toBe(false);
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    delete (window as { __ZEROS_NATIVE__?: unknown }).__ZEROS_NATIVE__;
    expect(press(CONTROL_R).event.defaultPrevented).toBe(false);
  });
});

describe("a list that reads keys", () => {
  it("gets every press first, and one it takes runs nothing", async () => {
    const run = listen("search-files");
    await change({ "search-files": { keys: "⌘D", code: "KeyD" } });
    const reader = vi.fn((event: KeyboardEvent) => event.key === "d");
    const stop = readKeysFirst(reader);
    const { event, inner } = press(COMMAND_D);
    expect(run).not.toHaveBeenCalled();
    expect(inner).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
    stop();
    press(COMMAND_D);
    expect(run).toHaveBeenCalledOnce();
    expect(reader).toHaveBeenCalledOnce();
  });

  it("also keeps the repeats of a press that ended the question, until the next one", async () => {
    const run = listen("search-files");
    const stop = readKeysFirst(() => { stop(); return true; });
    const COMMAND_P = { key: "p", code: "KeyP", metaKey: true };
    press(COMMAND_P);
    // macOS sends no keyup for a letter that is let go before Command.
    for (const held of [COMMAND_P, { ...COMMAND_P, metaKey: false }]) {
      const { event, inner } = press({ ...held, repeat: true });
      expect(event.defaultPrevented).toBe(true);
      expect(inner).not.toHaveBeenCalled();
    }
    expect(run).not.toHaveBeenCalled();
    press(COMMAND_P);
    expect(run).toHaveBeenCalledOnce();
  });
});

describe("saving", () => {
  it("shows the new keys everywhere, and none while a command is off", async () => {
    let root!: Root;
    const host = document.body.appendChild(document.createElement("div"));
    const Label = () => createElement("i", { title: useShortcutAriaKeys("search-files") }, useShortcutText("search-files"));
    act(() => { root = createRoot(host); root.render(createElement(Label)); });
    expect(host.innerHTML).toBe('<i title="Meta+P">⌘P</i>');
    await act(() => change({ "search-files": { keys: "⌃⌘P", code: "KeyP" } }));
    expect(host.innerHTML).toBe('<i title="Control+Meta+P">⌃⌘P</i>');
    await act(() => change({ "search-files": { off: true } }));
    expect(host.innerHTML).toBe("<i></i>");
    act(() => root.unmount());
  });

  it("changes nothing when it fails", async () => {
    window.__ZEROS_NATIVE__!.invoke = async () => { throw new Error("disk full"); };
    await expect(change({ "search-files": { off: true } })).rejects.toThrow("disk full");
    expect(shortcutText("search-files")).toBe("⌘P");
  });
});
