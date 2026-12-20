// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { annotateKeyDownAction, annotateKeyUpAction } from "../annotate-keys";

afterEach(() => {
  document.body.innerHTML = "";
});

function layout() {
  document.body.innerHTML = `
    <div data-workbench-frame="browser" id="tab">
      <div data-workbench-toolbar>
        <input id="address" />
        <button id="leave">Leave</button>
        <div role="menu" id="menu"><div role="menuitem" id="item">Row</div></div>
        <span id="hint">Hold Space</span>
      </div>
      <div id="page" tabindex="-1"></div>
      <div id="note" contenteditable="true"></div>
    </div>
    <div id="chat"><div id="chat-area" tabindex="-1"></div></div>
  `;
  const $ = (id: string) => document.getElementById(id)!;
  return { tab: $("tab"), $ };
}

const press = (key: string, target: EventTarget, extra: Record<string, unknown> = {}) => ({
  key,
  target,
  defaultPrevented: false,
  isComposing: false,
  shiftKey: false,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  ...extra,
});

describe("annotateKeyDownAction", () => {
  it("holds the page with Space from the tab or from nothing", () => {
    const { tab, $ } = layout();
    expect(annotateKeyDownAction(press(" ", $("page")), tab)).toEqual({ type: "space", held: true });
    expect(annotateKeyDownAction(press(" ", $("hint")), tab)).toEqual({ type: "space", held: true });
    expect(annotateKeyDownAction(press(" ", document.body), tab)).toEqual({ type: "space", held: true });
  });

  it("leaves Space to buttons and menu rows, which it clicks", () => {
    const { tab, $ } = layout();
    expect(annotateKeyDownAction(press(" ", $("leave")), tab)).toBeNull();
    expect(annotateKeyDownAction(press(" ", $("item")), tab)).toBeNull();
  });

  it("moves the pick with ↑/↓ and adds with ⇧↑/⇧↓, buttons included", () => {
    const { tab, $ } = layout();
    expect(annotateKeyDownAction(press("ArrowUp", $("leave")), tab)).toEqual({
      type: "move",
      direction: "up",
      add: false,
    });
    expect(annotateKeyDownAction(press("ArrowDown", $("page"), { shiftKey: true }), tab)).toEqual({
      type: "move",
      direction: "down",
      add: true,
    });
    expect(annotateKeyDownAction(press("ArrowDown", $("item")), tab)).toBeNull();
  });

  it("never acts while typing, composing, or with a modifier (D13)", () => {
    const { tab, $ } = layout();
    expect(annotateKeyDownAction(press(" ", $("address")), tab)).toBeNull();
    expect(annotateKeyDownAction(press("ArrowUp", $("address")), tab)).toBeNull();
    expect(annotateKeyDownAction(press(" ", $("note")), tab)).toBeNull();
    expect(annotateKeyDownAction(press(" ", $("page"), { isComposing: true }), tab)).toBeNull();
    expect(annotateKeyDownAction(press(" ", $("page"), { keyCode: 229 }), tab)).toBeNull();
    expect(annotateKeyDownAction(press("ArrowUp", $("page"), { metaKey: true }), tab)).toBeNull();
    expect(annotateKeyDownAction(press("ArrowUp", $("page"), { altKey: true }), tab)).toBeNull();
    expect(annotateKeyDownAction(press(" ", $("page"), { defaultPrevented: true }), tab)).toBeNull();
  });

  it("ignores keys from other panes and other keys", () => {
    const { tab, $ } = layout();
    expect(annotateKeyDownAction(press(" ", $("chat-area")), tab)).toBeNull();
    expect(annotateKeyDownAction(press("ArrowUp", $("chat-area")), tab)).toBeNull();
    expect(annotateKeyDownAction(press("Enter", $("page")), tab)).toBeNull();
    expect(annotateKeyDownAction(press(" ", $("page")), null)).toBeNull();
  });
});

describe("annotateKeyDownAction with regions", () => {
  const regions = { regions: true };

  it("picks a drawing tool with P O R A while a region is on the page", () => {
    const { tab, $ } = layout();
    expect(annotateKeyDownAction(press("p", $("page")), tab, regions)).toEqual({ type: "tool", tool: "pen" });
    expect(annotateKeyDownAction(press("O", $("hint")), tab, regions)).toEqual({ type: "tool", tool: "ellipse" });
    expect(annotateKeyDownAction(press("r", document.body), tab, regions)).toEqual({ type: "tool", tool: "rect" });
    expect(annotateKeyDownAction(press("a", $("leave")), tab, regions)).toEqual({ type: "tool", tool: "arrow" });
    expect(annotateKeyDownAction(press("p", $("page")), tab)).toBeNull();
  });

  it("takes back a mark with ⌘Z or Ctrl+Z, not ⇧⌘Z", () => {
    const { tab, $ } = layout();
    expect(annotateKeyDownAction(press("z", $("page"), { metaKey: true }), tab, regions)).toEqual({ type: "undo" });
    expect(annotateKeyDownAction(press("z", $("page"), { ctrlKey: true }), tab, regions)).toEqual({ type: "undo" });
    expect(annotateKeyDownAction(press("z", $("page"), { metaKey: true, shiftKey: true }), tab, regions)).toBeNull();
    expect(annotateKeyDownAction(press("z", $("page"), { metaKey: true }), tab)).toBeNull();
  });

  it("leaves tool keys to text fields, held modifiers, repeats and the chat", () => {
    const { tab, $ } = layout();
    expect(annotateKeyDownAction(press("p", $("note")), tab, regions)).toBeNull();
    expect(annotateKeyDownAction(press("z", $("note"), { metaKey: true }), tab, regions)).toBeNull();
    expect(annotateKeyDownAction(press("p", $("address")), tab, regions)).toBeNull();
    expect(annotateKeyDownAction(press("p", $("page"), { metaKey: true }), tab, regions)).toBeNull();
    expect(annotateKeyDownAction(press("p", $("page"), { shiftKey: true }), tab, regions)).toBeNull();
    expect(annotateKeyDownAction(press("p", $("page"), { repeat: true }), tab, regions)).toBeNull();
    expect(annotateKeyDownAction(press("p", $("chat-area")), tab, regions)).toBeNull();
  });
});

describe("annotateKeyUpAction", () => {
  it("always releases a held Space, wherever focus is", () => {
    expect(annotateKeyUpAction({ key: " " })).toEqual({ type: "space", held: false });
    expect(annotateKeyUpAction({ key: "ArrowUp" })).toBeNull();
  });
});
