// @vitest-environment jsdom

import { act, createElement, Fragment, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionMode } from "@zeros/protocol/agent-events";
import { useComposerEditor, type ComposerEditorApi } from "../composer-editor/use-composer-editor";
import type { SuggestionStore } from "../composer-editor/suggestion";
import { PERMISSION_MODE_CYCLE_SHORTCUT, PermissionToggle } from "../composer-pills";
import { clearMentionFilesCache } from "../mention-files-cache";
import { SHORTCUT_CATEGORIES } from "../../../../../shared/shortcut-table";

vi.mock("@/renderer/state/workspace-store", () => ({ useBrowserPickerSelection: () => null }));
vi.mock("../composer-editor/suggestion-popup", () => ({
  ComposerSuggestionPopup: ({ store }: { store: SuggestionStore }) => { suggestions = store; return null; },
}));
vi.mock("../../../platform/git", async importOriginal => ({
  ...await importOriginal<typeof import("../../../platform/git")>(),
  listWorkspaceMentionPaths: vi.fn(async () => []),
}));

let root: Root;
let host: HTMLDivElement;
let api: ComposerEditorApi;
let suggestions: SuggestionStore;
const selected: string[] = [];

function Composer({ cwd, initialMode, availableModes }: {
  cwd: string;
  initialMode: string;
  availableModes?: readonly SessionMode[];
}) {
  const [modeId, setModeId] = useState(initialMode);
  const cycleRef = useRef<(() => boolean) | null>(null);
  api = useComposerEditor({
    agentId: "claude", agentName: "Claude", agentSupportsImage: true, modelId: null, cwd,
    originUrl: null, availableCommands: [], placeholder: "Message", onSubmit: () => {},
    discoverSkills: false, stageIntoContextGraph: false,
    onShiftTab: () => cycleRef.current?.() ?? false,
  });
  return createElement(Fragment, null,
    api.editorContent,
    api.suggestionPopup,
    createElement("button", { type: "button", "data-testid": "other" }, "Other"),
    createElement(PermissionToggle, {
      agentId: "claude",
      model: null,
      availableModes,
      currentModeId: modeId,
      cycleRef,
      onSelectMode: (next: string) => { selected.push(next); setModeId(next); },
    }),
  );
}

const shiftTab = (target: Element) => {
  const event = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true });
  act(() => { target.dispatchEvent(event); });
  return event;
};
const modeLabel = () => host.querySelector("button[aria-label^='Permission mode:']")?.getAttribute("aria-label");
const feedback = () => host.querySelector("[data-permission-mode-feedback]")?.textContent;

beforeEach(() => {
  clearMentionFilesCache();
  selected.length = 0;
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperties(Range.prototype, {
    getClientRects: { configurable: true, value: () => [] },
    getBoundingClientRect: { configurable: true, value: () => new DOMRect() },
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

// The cloud worker's Claude modes (cloudSessionModes in @zeros/protocol).
const CLOUD_CLAUDE_MODES: SessionMode[] = [
  { id: "plan", name: "Plan", description: "Plan before making changes." },
  { id: "bypass", name: "Full access", description: "Run tools with full permissions in this workspace." },
];
const CLOUD = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const cases = [
  { name: "Local Personal", cwd: "/personal/a", initialMode: "default", availableModes: undefined, steps: ["accept-edits", "plan"], label: "Plan" },
  { name: "organization-local", cwd: "/organization/a", initialMode: "default", availableModes: undefined, steps: ["accept-edits", "plan"], label: "Plan" },
  { name: "cloud", cwd: CLOUD, initialMode: "bypass", availableModes: CLOUD_CLAUDE_MODES, steps: ["plan", "bypass"], label: "Full access" },
];

describe.each(cases)("Shift+Tab in the $name composer", ({ cwd, initialMode, availableModes, steps, label }) => {
  it("cycles the permission mode like a click on the mode icon, with the name shown", async () => {
    await act(async () => root.render(createElement(Composer, { cwd, initialMode, availableModes })));
    const editor = api.editor!.view.dom;
    for (const _ of steps) expect(shiftTab(editor).defaultPrevented).toBe(true);
    expect(selected).toEqual(steps);
    expect(modeLabel()).toBe(`Permission mode: ${label}`);
    expect(feedback()).toBe(label);
  });

  it("leaves Shift+Tab to the open suggestion menu", async () => {
    await act(async () => root.render(createElement(Composer, { cwd, initialMode, availableModes })));
    await act(async () => { api.editor!.commands.insertContent("/"); });
    expect(suggestions.getSnapshot().open).toBe(true);
    shiftTab(api.editor!.view.dom);
    expect(selected).toEqual([]);
  });

  it("keeps Shift+Tab as focus movement outside the editor", async () => {
    await act(async () => root.render(createElement(Composer, { cwd, initialMode, availableModes })));
    expect(shiftTab(host.querySelector("[data-testid='other']")!).defaultPrevented).toBe(false);
    expect(selected).toEqual([]);
  });
});

it("falls back to focus movement when the composer shows no mode toggle", async () => {
  await act(async () => root.render(createElement(Composer, { cwd: CLOUD, initialMode: "plan", availableModes: [] })));
  expect(shiftTab(api.editor!.view.dom).defaultPrevented).toBe(false);
  expect(selected).toEqual([]);
});

it("lists the mode cycle key in the shortcuts list", () => {
  const entry = SHORTCUT_CATEGORIES.flatMap(category => category.shortcuts).find(shortcut => shortcut.id === "cycle-permission-mode");
  expect(entry?.keys).toEqual([PERMISSION_MODE_CYCLE_SHORTCUT]);
});
