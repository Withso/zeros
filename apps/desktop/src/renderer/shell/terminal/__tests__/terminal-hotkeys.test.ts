// @vitest-environment jsdom
import { describe, expect, it } from "vitest";

import {
  matchesClearTerminalHotkey,
  resolveTerminalHotkey,
  terminalPanelStripIds,
  workbenchTerminalTarget,
} from "../terminal-hotkeys";
import { resolveNewTabShortcut } from "../../use-new-chat-hotkey";

function key(
  overrides: Partial<
    Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "isComposing">
  > = {},
) {
  return {
    key: "j",
    code: "KeyJ",
    metaKey: true,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    ...overrides,
  };
}

describe("resolveTerminalHotkey", () => {
  it("maps Control+backquote to focus, inside or outside a terminal", () => {
    const focus = key({ metaKey: false, ctrlKey: true, key: "`", code: "Backquote" });
    expect(resolveTerminalHotkey(focus, false)).toEqual({ kind: "focus" });
    expect(resolveTerminalHotkey(focus, true)).toEqual({ kind: "focus" });
    expect(resolveTerminalHotkey({ ...focus, shiftKey: true }, false)).toBeNull();
    expect(resolveTerminalHotkey({ ...focus, metaKey: true }, false)).toBeNull();
  });

  it("maps Command+J to the panel toggle everywhere", () => {
    expect(resolveTerminalHotkey(key(), false)).toEqual({ kind: "toggle-panel" });
    expect(resolveTerminalHotkey(key(), true)).toEqual({ kind: "toggle-panel" });
    expect(resolveTerminalHotkey(key({ altKey: true }), false)).toBeNull();
    expect(resolveTerminalHotkey(key({ metaKey: false, ctrlKey: true }), true)).toBeNull();
  });

  it("maps Shift+Command+1–9 to a panel tab by physical digit", () => {
    expect(resolveTerminalHotkey(key({ shiftKey: true, key: "!", code: "Digit1" }), false)).toEqual({
      kind: "select",
      index: 0,
    });
    expect(resolveTerminalHotkey(key({ shiftKey: true, key: "(", code: "Digit9" }), true)).toEqual({
      kind: "select",
      index: 8,
    });
    expect(resolveTerminalHotkey(key({ shiftKey: true, key: ")", code: "Digit0" }), false)).toBeNull();
    expect(resolveTerminalHotkey(key({ key: "1", code: "Digit1" }), false)).toBeNull();
  });

  it("claims Command+W and Command+T only inside a terminal", () => {
    const close = key({ key: "w", code: "KeyW" });
    const create = key({ key: "t", code: "KeyT" });
    expect(resolveTerminalHotkey(close, true)).toEqual({ kind: "close" });
    expect(resolveTerminalHotkey(create, true)).toEqual({ kind: "new" });
    expect(resolveTerminalHotkey(close, false)).toBeNull();
    expect(resolveTerminalHotkey(create, false)).toBeNull();
    expect(resolveTerminalHotkey({ ...close, shiftKey: true }, true)).toBeNull();
  });

  it("takes Command+T on the same printed letter as the new-chat key it replaces", () => {
    const dvorak = key({ key: "t", code: "KeyK" });
    expect(resolveNewTabShortcut(dvorak, false)).toBe("chat");
    expect(resolveTerminalHotkey(dvorak, true)).toEqual({ kind: "new" });
  });

  it("leaves composition and plain Control letters alone", () => {
    expect(resolveTerminalHotkey(key({ isComposing: true }), true)).toBeNull();
    expect(resolveTerminalHotkey(key({ metaKey: false, ctrlKey: true, key: "w", code: "KeyW" }), true)).toBeNull();
    expect(resolveTerminalHotkey(key({ metaKey: false, key: "w", code: "KeyW" }), true)).toBeNull();
  });
});

describe("matchesClearTerminalHotkey", () => {
  const clear = { ...key({ key: "k", code: "KeyK" }), repeat: false };
  it("takes Command+K on the printed letter, and by position on a layout without one", () => {
    expect(matchesClearTerminalHotkey(clear)).toBe(true);
    expect(matchesClearTerminalHotkey({ ...clear, code: "KeyV" })).toBe(true);
    expect(matchesClearTerminalHotkey({ ...clear, key: "л" })).toBe(true);
  });

  it.each([{ metaKey: false, ctrlKey: true }, { ctrlKey: true }, { altKey: true }, { shiftKey: true }, { repeat: true }, { isComposing: true }, { key: "j", code: "KeyJ" }])(
    "leaves Control+K to the shell, and other chords, held keys and composition alone: %j",
    (change) => expect(matchesClearTerminalHotkey({ ...clear, ...change })).toBe(false),
  );
});

describe("workbenchTerminalTarget", () => {
  it("finds the terminal session or panel tab that owns focus", () => {
    document.body.innerHTML = `
      <div data-terminal-session="pty-1"><div class="xterm"><textarea class="xterm-helper-textarea"></textarea></div></div>
      <div role="tab" data-terminal-id="setup"><button>Close</button></div>
      <div class="xterm"><textarea id="agent"></textarea></div>
      <textarea id="composer"></textarea>`;
    expect(workbenchTerminalTarget(document.querySelector(".xterm-helper-textarea"))).toBe("pty-1");
    expect(workbenchTerminalTarget(document.querySelector("button"))).toBe("setup");
    // A conversation terminal agent keeps ⌘W and ⌘T for its tabs.
    expect(workbenchTerminalTarget(document.getElementById("agent"))).toBeNull();
    expect(workbenchTerminalTarget(document.getElementById("composer"))).toBeNull();
    expect(workbenchTerminalTarget(null)).toBeNull();
  });

  it("is not the find bar over a terminal, so ⌘T opens no terminal and ⌘W closes the bar", () => {
    document.body.innerHTML = `
      <div data-terminal-session="pty-1">
        <div class="xterm"><textarea class="xterm-helper-textarea"></textarea></div>
        <div data-find-bar=""><input /><button>Close find</button></div>
      </div>`;
    for (const selector of ["input", "button"]) {
      const target = workbenchTerminalTarget(document.querySelector(selector));
      expect(target).toBeNull();
      expect(resolveTerminalHotkey(key({ key: "t", code: "KeyT" }), target !== null)).toBeNull();
      expect(resolveTerminalHotkey(key({ key: "w", code: "KeyW" }), target !== null)).toBeNull();
    }
    expect(workbenchTerminalTarget(document.querySelector("textarea"))).toBe("pty-1");
  });
});

describe("terminalPanelStripIds", () => {
  it("lists docked panel tabs in strip order", () => {
    expect(
      terminalPanelStripIds({
        setupId: "setup",
        runIds: ["run:a", "run:b"],
        runAddId: null,
        shellIds: ["pty-1", "pty-2", "pty-3"],
        docked: new Set(["pty-3", "setup", "run:b", "pty-1"]),
      }),
    ).toEqual(["setup", "run:b", "pty-1", "pty-3"]);
    expect(
      terminalPanelStripIds({
        setupId: "setup",
        runIds: [],
        runAddId: "run:add",
        shellIds: ["pty-1"],
        docked: new Set(["run:add", "pty-1"]),
      }),
    ).toEqual(["run:add", "pty-1"]);
  });
});
