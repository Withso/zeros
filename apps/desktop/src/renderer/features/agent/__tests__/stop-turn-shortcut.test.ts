// @vitest-environment jsdom

import { Editor } from "@tiptap/core";
import Document from "@tiptap/extension-document";
import Paragraph from "@tiptap/extension-paragraph";
import Text from "@tiptap/extension-text";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ComposerKeymap } from "../composer-editor/keymap";
import { claimShortcutPriority } from "../shortcut-priority";
import {
  isStopTurnShortcut,
  listenForStopTurnShortcut,
  STOP_TURN_SHORTCUT,
} from "../stop-turn-shortcut";
import { SHORTCUT_CATEGORIES } from "../../../../../shared/shortcut-table";

const chord = { key: "Backspace", shiftKey: true, metaKey: true, ctrlKey: false, altKey: false, isComposing: false };

describe("isStopTurnShortcut", () => {
  it("matches Shift+Command+Backspace and the Control alias", () => {
    expect(isStopTurnShortcut(chord)).toBe(true);
    expect(isStopTurnShortcut({ ...chord, metaKey: false, ctrlKey: true })).toBe(true);
  });

  it.each([
    ["plain Backspace", { shiftKey: false, metaKey: false }],
    ["Command+Backspace (delete to line start)", { shiftKey: false }],
    ["Shift+Backspace", { metaKey: false }],
    ["Option added", { altKey: true }],
    ["Command and Control together", { ctrlKey: true }],
    ["forward Delete", { key: "Delete" }],
    ["IME composition", { isComposing: true }],
  ])("ignores %s", (_name, patch) => {
    expect(isStopTurnShortcut({ ...chord, ...patch })).toBe(false);
  });
});

describe("listenForStopTurnShortcut", () => {
  let pane: HTMLElement;
  let editor: Editor;
  let onDeleteKey: ReturnType<typeof vi.fn<() => boolean>>;
  let stop: ReturnType<typeof vi.fn<() => void>>;
  let running: boolean;
  let release: () => void;

  beforeEach(() => {
    document.body.innerHTML = `
      <div data-pane-root data-pane-focused="true">
        <div class="zeros-agent-surface">
          <div id="transcript" tabindex="-1">Transcript</div>
          <div id="composer"></div>
          <div role="menu"><button id="menu-item">Item</button></div>
        </div>
      </div>
      <aside><input id="elsewhere" /></aside>`;
    pane = document.querySelector("[data-pane-root]")!;
    onDeleteKey = vi.fn(() => false);
    editor = new Editor({
      element: document.getElementById("composer")!,
      extensions: [Document, Paragraph, Text, ComposerKeymap.configure({ onSubmit: () => {}, onDeleteKey })],
      content: "<p>draft</p>",
    });
    running = true;
    stop = vi.fn();
    release = listenForStopTurnShortcut({
      owner: () => pane,
      canStop: () => running,
      stop,
    });
  });

  afterEach(() => {
    release();
    editor.destroy();
    document.body.innerHTML = "";
  });

  function press(target: EventTarget, init: Partial<KeyboardEventInit> = {}): KeyboardEvent {
    const event = new KeyboardEvent("keydown", { ...chord, bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
    return event;
  }

  it("stops a running turn from the composer before the editor sees the key", () => {
    const editorSaw = vi.fn();
    editor.view.dom.addEventListener("keydown", editorSaw);
    const event = press(editor.view.dom);
    expect(stop).toHaveBeenCalledOnce();
    expect(event.defaultPrevented).toBe(true);
    expect(editorSaw).not.toHaveBeenCalled();
    expect(onDeleteKey).not.toHaveBeenCalled();
    expect(editor.getText()).toBe("draft");
  });

  it("stops from the composer while Ask agent shows it on the Design canvas", () => {
    const slot = document.createElement("div");
    const field = document.createElement("input");
    slot.append(field);
    document.querySelector("aside")!.append(slot);
    press(field);
    expect(stop).not.toHaveBeenCalled();
    release();
    release = listenForStopTurnShortcut({ owner: () => pane, also: () => slot, canStop: () => running, stop });
    press(field);
    expect(stop).toHaveBeenCalledOnce();
    press(document.getElementById("elsewhere")!);
    expect(stop).toHaveBeenCalledOnce();
  });

  it("stops from the chat surface and from the body", () => {
    press(document.getElementById("transcript")!);
    press(document.body);
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it("leaves the key to the editor when no turn is running", () => {
    running = false;
    const editorSaw = vi.fn();
    editor.view.dom.addEventListener("keydown", editorSaw);
    const event = press(editor.view.dom);
    expect(stop).not.toHaveBeenCalled();
    expect(editorSaw).toHaveBeenCalledOnce();
    expect(event.defaultPrevented).toBe(false);
  });

  it("swallows auto-repeat without stopping twice", () => {
    press(editor.view.dom);
    const repeat = press(editor.view.dom, { repeat: true });
    expect(stop).toHaveBeenCalledOnce();
    expect(repeat.defaultPrevented).toBe(true);
  });

  it("ignores other chords, other surfaces, menus and claimed overlays", () => {
    press(editor.view.dom, { shiftKey: false });
    press(document.getElementById("elsewhere")!);
    press(document.getElementById("menu-item")!);
    const releaseClaim = claimShortcutPriority();
    press(editor.view.dom);
    releaseClaim();
    expect(stop).not.toHaveBeenCalled();
  });

  it("stands down in an unfocused pane or a retained inert layer", () => {
    pane.setAttribute("data-pane-focused", "false");
    press(editor.view.dom);
    pane.setAttribute("data-pane-focused", "true");
    pane.setAttribute("inert", "");
    press(document.body);
    expect(stop).not.toHaveBeenCalled();
  });

  it("detaches on release", () => {
    release();
    press(editor.view.dom);
    expect(stop).not.toHaveBeenCalled();
  });
});

describe("Stop shortcut discovery", () => {
  it("lists the chord in the shortcuts palette", () => {
    const entry = SHORTCUT_CATEGORIES.find(category => category.id === "chats")
      ?.shortcuts.find(shortcut => shortcut.id === "stop-agent");
    expect(STOP_TURN_SHORTCUT).toBe("⇧⌘⌫");
    expect(entry).toMatchObject({ label: "Stop agent", keys: [STOP_TURN_SHORTCUT] });
  });
});
