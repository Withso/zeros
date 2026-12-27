// @vitest-environment jsdom
import { describe, expect, it } from "vitest";

import {
  clearsFocusedTerminal,
  inWorkbenchTerminal,
  terminalPanelStripIds,
  terminalPanelTabIndex,
  workbenchTerminalTarget,
} from "../terminal-hotkeys";

describe("terminalPanelTabIndex", () => {
  const key = { code: "Digit1", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true, isComposing: false };
  it("maps Shift+Command+1–9 to a panel tab by physical digit", () => {
    expect(terminalPanelTabIndex(key)).toBe(0);
    expect(terminalPanelTabIndex({ ...key, code: "Digit9" })).toBe(8);
    for (const other of [{ code: "Digit0" }, { shiftKey: false }, { ctrlKey: true }, { altKey: true }, { metaKey: false }, { isComposing: true }]) {
      expect(terminalPanelTabIndex({ ...key, ...other })).toBeNull();
    }
  });
});

describe("clearsFocusedTerminal", () => {
  const clears = (init: KeyboardEventInit, html = '<div data-clearable-terminal=""><textarea></textarea></div>') => {
    document.body.innerHTML = html;
    let answer = false;
    const read = (event: KeyboardEvent) => { answer = clearsFocusedTerminal(event); };
    window.addEventListener("keydown", read);
    document.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "k", code: "KeyK", metaKey: true, bubbles: true, ...init }));
    window.removeEventListener("keydown", read);
    return answer;
  };
  it("takes Command+K on the printed letter, and by position on a layout without one", () => {
    expect(clears({})).toBe(true);
    expect(clears({ code: "KeyV" })).toBe(true);
    expect(clears({ key: "л" })).toBe(true);
  });

  it.each([{ metaKey: false, ctrlKey: true }, { ctrlKey: true }, { altKey: true }, { shiftKey: true }, { key: "j", code: "KeyJ" }])(
    "leaves Control+K to the shell, and other chords alone: %j",
    (change) => expect(clears(change)).toBe(false),
  );

  it("leaves Command+K alone in a terminal that can't be cleared", () => {
    expect(clears({}, '<div data-terminal-session="pty-1"><textarea></textarea></div>')).toBe(false);
  });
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
      expect(workbenchTerminalTarget(document.querySelector(selector))).toBeNull();
    }
    expect(workbenchTerminalTarget(document.querySelector("textarea"))).toBe("pty-1");
  });
});

describe("inWorkbenchTerminal", () => {
  it("is where ⌘W and ⌘T are the terminal's: in it and on its tab, not beside it or in a dialog", () => {
    document.body.innerHTML = `
      <div data-terminal-session="pty-1"><textarea id="shell"></textarea></div>
      <div role="tab" data-terminal-id="setup"><button id="tab"></button></div>
      <div role="dialog"><div data-terminal-session="pty-2"><textarea id="dialog"></textarea></div></div>
      <textarea id="composer"></textarea>`;
    const at = (id: string) => inWorkbenchTerminal({ target: document.getElementById(id) });
    expect(["shell", "tab", "dialog", "composer"].map(at)).toEqual([true, true, false, false]);
    expect(inWorkbenchTerminal({ target: document.body })).toBe(false);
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
