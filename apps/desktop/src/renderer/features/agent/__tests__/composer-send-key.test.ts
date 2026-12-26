// @vitest-environment jsdom
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentTextMessage } from "@zeros/protocol/agent-messages";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { setSendKey } from "../../settings/send-key";
import { messageToEditorContent, useComposerEditor, type ComposerEditorApi } from "../composer-editor";
import type { SuggestionStore } from "../composer-editor/suggestion";
import { QueuedMessagesCard } from "../queued-messages-card";
import { useQueuedEdit, useQueueRows } from "../use-queued-edit";

vi.mock("@/renderer/state/workspace-store", () => ({ useBrowserPickerSelection: () => null }));
vi.mock("../composer-editor/suggestion-popup", () => ({
  ComposerSuggestionPopup: ({ store }: { store: SuggestionStore }) => { menu = store; return null; },
}));
vi.mock("../../../platform/git", async original => ({ ...await original<object>(), listWorkspaceMentionPaths: vi.fn(async () => ["src/app.ts"]) }));

let menu: SuggestionStore, root: Root, host: HTMLDivElement, api: ComposerEditorApi, queued: AgentTextMessage[] = [];
const did: string[] = [];

/** A chat's message box with its waiting messages, wired as the chat wires it. */
function Box() {
  const rows = useQueueRows(), { keysRef } = rows;
  api = useComposerEditor({
    agentId: "claude", agentName: "Claude", agentSupportsImage: true, modelId: null, cwd: "/repo", originUrl: null, placeholder: "Message",
    availableCommands: [{ name: "review", description: "Review" }], discoverSkills: false, stageIntoContextGraph: false,
    onSubmit: () => { if (!edit.enter()) did.push(`send ${api.serialize()!.displayText}`); },
    onOpenRow: () => keysRef.current.openRow(), onModEnter: () => keysRef.current.modEnter(),
    onAltEnter: () => { did.push("hold"); return true; },
    onArrowUp: () => keysRef.current.arrowUp(),
  });
  const edit = useQueuedEdit({
    state: rows, editor: api, interactive: true, onDraft: () => {}, onLeave: () => {}, onOtherSend: () => did.push(`other way ${api.serialize()!.displayText}`),
    queue: {
      rows: queued, messages: queued, content: id => messageToEditorContent(queued.find(row => row.id === id)!), remove: () => true,
      save: id => async draft => { did.push(`save ${id} ${draft.displayText}`); return true; },
      sendNow: id => { did.push(`send now ${id}`); return null; },
    },
  });
  return createElement(TooltipProvider, null, createElement(Fragment, null,
    createElement(QueuedMessagesCard, {
      messages: queued, selectedId: rows.selectedId, editingId: rows.editingId, collapsed: false, onToggleCollapsed: () => {}, onSelect: rows.setSelectedId,
      onEdit: edit.startQueuedEdit, onSaveEdit: () => {}, saveDisabled: false, onDelete: () => {}, onSendNow: () => {}, steeringSupported: true, streaming: true, agentName: "Claude",
    }),
    api.editorContent, api.suggestionPopup));
}
const press = async (init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init });
  await act(async () => { api.editor!.view.dom.dispatchEvent(event); });
};
// jsdom has no platform, so the editor's own modifier is Ctrl.
const MOD = { ctrlKey: true };
const type = (text: string) => act(async () => { api.editor!.commands.insertContent({ type: "text", text }); });
const text = () => api.serialize()!.displayText;
const hints = () => [...host.querySelectorAll('[data-slot="kbd"]')].map(key => key.parentElement!.textContent);
const show = (rows: AgentTextMessage[] = []) => { queued = rows; return act(async () => root.render(createElement(Box))); };
const waits: AgentTextMessage[] = [{ id: "q", kind: "text", role: "user", text: "Waits", createdAt: 1, queued: true }];

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperties(Range.prototype, {
    getClientRects: { configurable: true, value: () => [] }, getBoundingClientRect: { configurable: true, value: () => new DOMRect() },
  });
  did.length = 0;
  setSendKey("mod-enter");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await show();
});
afterEach(() => { act(() => root.unmount()); host.remove(); setSendKey("enter"); });

describe("the message box while ⌘Enter sends", () => {
  it("adds a line on Enter and on ⇧Enter, and sends all of it with ⌘Enter", async () => {
    await type("One");
    await press();
    await type("Two");
    await press({ shiftKey: true });
    await type("Three");
    expect([did, text()]).toEqual([[], "One\nTwo\nThree"]);
    await press(MOD);
    expect(did).toEqual(["send One\nTwo\nThree"]);
  });

  it("leaves ⌥Enter to its own action", async () => {
    await press({ altKey: true });
    expect([did, text()]).toEqual([["hold"], ""]);
  });

  it("follows a change of the setting at once", async () => {
    await type("Go");
    await act(async () => setSendKey("enter"));
    await press();
    await press(MOD);
    expect([did, text()]).toEqual([["send Go", "other way Go"], "Go"]);
  });

  it("still picks from an open menu with Enter, and sends nothing", async () => {
    await type("/rev");
    expect(menu.isOpen).toBe(true);
    await press();
    expect([did, text().trim(), menu.isOpen]).toEqual([[], "/review", false]);
  });

  it("lets the Enter that ends a composition through to the input method", async () => {
    await type("にほん");
    await press({ keyCode: 229, isComposing: true });
    expect([did, text()]).toEqual([[], "にほん"]);
  });

  it("opens a chosen waiting message with Enter, adds a line in it, and saves it with ⌘Enter", async () => {
    await show(waits);
    await act(async () => { api.editor!.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true })); });
    expect(hints()).toEqual(expect.arrayContaining(["↵ edit", "⌘↵ send now"]));
    await press();
    expect(text()).toBe("Waits");
    expect(hints()).toContain("Ctrl ↵ save");
    await act(async () => { api.editor!.commands.focus("end"); });
    await press();
    await type("longer");
    expect(did).toEqual([]);
    await press(MOD);
    expect(did).toEqual(["save q Waits\nlonger"]);
  });

  it("sends a chosen waiting message now with ⌘Enter", async () => {
    await show(waits);
    await act(async () => { api.editor!.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true })); });
    await press(MOD);
    expect(did).toEqual(["send now q"]);
  });
});
