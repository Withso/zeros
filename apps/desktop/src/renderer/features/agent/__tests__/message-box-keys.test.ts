// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { onShortcut } from "../../../state/shortcuts";
import { listenForMessageBoxKeys } from "../message-box-keys";

const command = { key: "l", code: "KeyL", metaKey: true };
const type = { key: "a", code: "KeyA" };
const focus = vi.fn(() => true);
let owns: boolean;
let stop: () => void;

function press(init: KeyboardEventInit, target: Element = document.body) {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

function pointerDown(id: string) {
  document.getElementById(id)!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
}

function select(id = "answer") {
  pointerDown(id);
  const range = document.createRange();
  range.selectNodeContents(document.getElementById(id)!);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
}

beforeEach(() => {
  document.body.innerHTML = `
    <div data-pane-root>
      <div id="answer" tabindex="0">An answer</div>
      <div id="editor" tabindex="0"></div>
      <div data-find-bar><input id="find"></div>
      <textarea id="reply"></textarea>
    </div>
    <div data-pane-root><div id="other" tabindex="0">Other pane</div></div>
    <div role="tree"><div role="treeitem" id="file-row">file.ts</div></div>
    <div class="cm-content" id="file" tabindex="0"></div>
    <div class="xterm"><textarea id="terminal"></textarea></div>
    <div data-annotate-note><input id="note"></div>
    <div data-zeros-element-chip><textarea id="browser"></textarea></div>
    <div data-design-workspace-surface tabindex="0" id="design"><header id="design-header"></header></div>`;
  owns = true;
  focus.mockClear();
  stop = listenForMessageBoxKeys(document.getElementById("editor")!, () => owns, focus);
});
afterEach(() => {
  stop();
  document.body.replaceChildren();
});

describe("message box keys", () => {
  it("takes an unused ⌘L from a file only, after selection handlers", () => {
    const file = document.getElementById("file")!;
    const add = vi.fn();
    const off = onShortcut("add-selection-to-chat", add, { capture: true });
    try {
      press(command, file);
      expect(add).toHaveBeenCalledOnce();
      expect(focus).not.toHaveBeenCalled();
    } finally {
      off();
    }
    for (const extra of [{ shiftKey: true }, { altKey: true }, { metaKey: false, ctrlKey: true }]) {
      expect(press({ ...command, ...extra }, file).defaultPrevented).toBe(false);
    }
    expect(press(command, file).defaultPrevented).toBe(true);
    expect(focus).toHaveBeenCalledOnce();
  });

  it.each(["terminal", "browser", "note", "design", "find", "reply", "editor"])("leaves %s alone", id => {
    const element = document.getElementById(id)!;
    element.focus();
    press(type, element);
    press(command, element);
    expect(focus).not.toHaveBeenCalled();
  });

  it.each(["dialog", "menu", "listbox"])("leaves an open %s and its selection alone", role => {
    select();
    document.body.insertAdjacentHTML("beforeend", `<div role="${role}" data-state="open"></div>`);
    press(type);
    press(command);
    expect(focus).not.toHaveBeenCalled();
    expect(window.getSelection()!.toString()).toBe("An answer");
  });

  it("ignores another pane, the workbench and a chat that lost ownership to a card or another chat", () => {
    press(type);
    select("other");
    press(type);
    select();
    owns = false;
    press(type);
    press(command);
    owns = true;
    const file = document.getElementById("file")!;
    file.focus();
    press(type, file);
    expect(focus).not.toHaveBeenCalled();
  });

  it.each([
    ["file-row", "se"],
    ["design-header", "t"],
  ])("leaves typing after a press on %s alone even with an answer still selected", (id, keys) => {
    select();
    pointerDown(id);
    expect(document.activeElement).toBe(document.body);
    for (const key of keys) expect(press({ key }).defaultPrevented).toBe(false);
    expect(focus).not.toHaveBeenCalled();
    expect(window.getSelection()!.toString()).toBe("An answer");
  });

  it("uses the last press for body focus and stops on leaving the pane", () => {
    pointerDown("answer");
    press(type);
    expect(focus).toHaveBeenCalledOnce();
    pointerDown("design");
    press(type);
    press(command);
    expect(focus).toHaveBeenCalledOnce();
  });

  it("leaves consumed keys, a hidden chat and a detached listener alone", () => {
    const answer = document.getElementById("answer")!;
    answer.focus();
    answer.addEventListener("keydown", event => event.preventDefault(), { once: true });
    press(type, answer);
    answer.parentElement!.setAttribute("inert", "");
    press(type, answer);
    press(command, answer);
    answer.parentElement!.removeAttribute("inert");
    stop();
    press(type, answer);
    press(command, answer);
    expect(focus).not.toHaveBeenCalled();
  });

  it.each([" ", "ArrowUp", "ArrowDown", "Enter", "Escape"])("leaves %s with the transcript", key => {
    select();
    press({ key });
    press({ key, keyCode: 229 });
    expect(focus).not.toHaveBeenCalled();
  });

  it.each([type, { key: "Dead", altKey: true }, { key: "ø", altKey: true },
    { key: "Process", keyCode: 229 }, { key: "あ", isComposing: true }])("hands $key to native text input exactly once", init => {
    select();
    expect(press(init).defaultPrevented).toBe(false);
    expect(focus).toHaveBeenCalledOnce();
    expect(window.getSelection()!.isCollapsed).toBe(true);
  });
});
