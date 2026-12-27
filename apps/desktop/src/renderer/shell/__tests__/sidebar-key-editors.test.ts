// @vitest-environment jsdom
// ⌘B from the app's own writing boxes. They have no bold text, but their editor library keeps the key for it.
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Editor } from "@tiptap/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The library asks for the platform once, when it loads.
vi.hoisted(() => { Object.defineProperty(Navigator.prototype, "platform", { configurable: true, get: () => "MacIntel" }); });
vi.mock("@/renderer/state/workspace-store", () => ({ useBrowserPickerSelection: () => null }));
let suggestions: SuggestionStore;
vi.mock("../../features/agent/composer-editor/suggestion-popup", () => ({
  ComposerSuggestionPopup: ({ store }: { store: SuggestionStore }) => { suggestions = store; return null; },
}));
vi.mock("../../platform/git", async original => ({ ...(await original<object>()), listWorkspaceMentionPaths: vi.fn(async () => []) }));

import { useComposerEditor } from "../../features/agent/composer-editor/use-composer-editor";
import type { SuggestionStore } from "../../features/agent/composer-editor/suggestion";
import { AnnotateNoteEditor } from "../../features/browser/annotate-note-editor";
import { ShellFrame } from "../shell-frame";
import { resetSidebarCollapsedForTests, setSidebarCollapsed, sidebarCollapsed } from "../sidebar-collapsed";
import { resetSidebarPeekForTests } from "../sidebar-peek";

function MessageBox({ cwd }: { cwd: string }) {
  const api = useComposerEditor({
    agentId: "claude", agentName: "Claude", agentSupportsImage: true, modelId: null, cwd, originUrl: null, availableCommands: [],
    placeholder: "Message", onSubmit: () => {}, discoverSkills: false, stageIntoContextGraph: false,
  });
  return createElement("div", null, api.editorContent, api.suggestionPopup);
}
const nothing = () => {};
const box = (cwd: string) => createElement(MessageBox, { cwd });
const boxes: Record<string, ReactNode> = {
  "the message box on This Mac": box("/code/app"),
  "the message box in the cloud": box("cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"),
  "the message box on another computer": box("remote://33333333-3333-4333-8333-333333333333/app"),
  "a note on a web page": createElement(AnnotateNoteEditor, {
    initialSegments: [], items: [], placeholder: "Note", label: "Note", litItemId: null,
    onChange: nothing, onSubmit: nothing, onEscape: nothing, onArrow: nothing, onItemsRemoved: nothing, onLightItem: nothing,
  }),
};

let host: HTMLDivElement, root: Root;
const field = () => host.querySelector<HTMLElement & { editor: Editor }>("[role=textbox]")!;
const press = (change: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key: "b", code: "KeyB", keyCode: 66, metaKey: true, bubbles: true, cancelable: true, ...change });
  act(() => { field().dispatchEvent(event); });
  return event;
};
const state = () => { const { editor } = field(); return { html: editor.getHTML(), selection: editor.state.selection.toJSON(), focused: field().contains(document.activeElement) }; };
async function show(content: ReactNode) {
  act(() => root.render(createElement(ShellFrame, { sidebar: null, sidebarNavActive: false, children: content })));
  await act(async () => {});
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.defineProperties(Range.prototype, {
    getClientRects: { configurable: true, value: () => [] },
    getBoundingClientRect: { configurable: true, value: () => new DOMRect() },
  });
  resetSidebarPeekForTests();
  resetSidebarCollapsedForTests();
  setSidebarCollapsed(false);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe.each(Object.entries(boxes))("⌘B in %s", (_, content) => {
  it("hides and shows the sidebar once each, and leaves the text, the cursor and the selection", async () => {
    await show(content);
    press();
    expect(sidebarCollapsed()).toBe(true);
    press();
    expect(sidebarCollapsed()).toBe(false);
    act(() => { field().focus(); field().editor.chain().insertContent("Fix the menu").setTextSelection({ from: 2, to: 5 }).run(); });
    const before = state();
    press();
    expect([sidebarCollapsed(), state()]).toEqual([true, before]);
  });

  it("never turns text bold, also where nothing takes the key", async () => {
    await show(content);
    act(() => { field().editor.chain().insertContent("Fix the menu").selectAll().run(); });
    const bold = new InputEvent("beforeinput", { inputType: "formatBold", bubbles: true, cancelable: true });
    act(() => { field().dispatchEvent(bold); });
    expect(bold.defaultPrevented).toBe(true);
  });
});

it("leaves an open list of suggestions as it is", async () => {
  await show(boxes["the message box on This Mac"]);
  await act(async () => { field().focus(); field().editor.commands.insertContent("@"); });
  const before = suggestions.getSnapshot();
  expect(before.open).toBe(true);
  press();
  expect([sidebarCollapsed(), suggestions.getSnapshot()]).toEqual([true, before]);
});

it("keeps the library's hold on the other keys", async () => {
  await show(boxes["the message box on This Mac"]);
  expect(press({ key: "i", code: "KeyI", keyCode: 73 }).defaultPrevented).toBe(true);
  expect(sidebarCollapsed()).toBe(false);
});
