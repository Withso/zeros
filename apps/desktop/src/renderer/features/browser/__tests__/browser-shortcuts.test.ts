// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
  browserEscapeExitsDesignMode,
  browserShortcutAllowed,
} from "../browser-shortcuts";

afterEach(() => {
  document.body.innerHTML = "";
});

function layout() {
  document.body.innerHTML = `
    <div data-workbench-frame="browser" id="tab">
      <div data-workbench-toolbar><input id="address" /><button id="design">Design</button></div>
      <div id="page"></div>
    </div>
    <div id="chat"><textarea id="composer"></textarea><button id="send">Send</button></div>
    
  `;
  const $ = (id: string) => document.getElementById(id)!;
  return { tab: $("tab"), $ };
}
const key = (target: EventTarget, extra: Partial<KeyboardEvent> = {}) => ({
  key: "Escape",
  target,
  defaultPrevented: false,
  isComposing: false,
  ...extra,
});

describe("browserShortcutAllowed", () => {
  it("ignores ⇧⌘D and ⌘\\ while focus is in a text field", () => {
    const { $ } = layout();
    expect(browserShortcutAllowed(key($("address")))).toBe(false);
    expect(browserShortcutAllowed(key($("composer")))).toBe(false);
  });

  it("runs from buttons and the page", () => {
    const { $ } = layout();
    expect(browserShortcutAllowed(key($("design")))).toBe(true);
    expect(browserShortcutAllowed(key(document.body))).toBe(true);
  });

  it("stands down when something else handled the key or an IME is composing", () => {
    const { $ } = layout();
    expect(browserShortcutAllowed(key($("design"), { defaultPrevented: true }))).toBe(false);
    expect(browserShortcutAllowed(key($("design"), { isComposing: true }))).toBe(false);
  });
});

describe("browserEscapeExitsDesignMode", () => {
  it("exits from the Browser tab or with nothing focused", () => {
    const { tab, $ } = layout();
    expect(browserEscapeExitsDesignMode(key($("design")), tab)).toBe(true);
    expect(browserEscapeExitsDesignMode(key($("page")), tab)).toBe(true);
    expect(browserEscapeExitsDesignMode(key(document.body), tab)).toBe(true);
  });

  it("ignores Esc in a text field, even the address bar", () => {
    const { tab, $ } = layout();
    expect(browserEscapeExitsDesignMode(key($("address")), tab)).toBe(false);
    expect(browserEscapeExitsDesignMode(key($("composer")), tab)).toBe(false);
  });

  it("ignores Esc from another pane and Esc that closed a menu", () => {
    const { tab, $ } = layout();
    expect(browserEscapeExitsDesignMode(key($("send")), tab)).toBe(false);
    expect(browserEscapeExitsDesignMode(key($("design"), { defaultPrevented: true }), tab)).toBe(false);
  });

  it("only answers Escape", () => {
    const { tab, $ } = layout();
    expect(browserEscapeExitsDesignMode(key($("design"), { key: "Enter" }), tab)).toBe(false);
    expect(browserEscapeExitsDesignMode(key(document.body), null)).toBe(false);
  });
});
