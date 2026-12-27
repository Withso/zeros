import { describe, expect, it } from "vitest";

import {
  SHORTCUT_CATEGORIES,
  shortcutSearchValue,
} from "../../../../shared/shortcut-table";
import { PALETTE_ACTION_SHORTCUTS } from "../../shell/command-palette-model";
import { shortcutCategories } from "../../shell/shortcut-categories";

/** Every chord a catalog entry stands for: ⌘1–9 is nine of them, and the order
 *  the modifiers are written in makes no difference. */
function pressedChords(text: string): string[] {
  const [, written, key] = /^([⌃⌥⇧⌘]*)(.+)$/.exec(text)!;
  const modifiers = [..."⌃⌥⇧⌘"].filter((glyph) => written.includes(glyph)).join("");
  const range = /^(\d)–(\d)$/.exec(key);
  if (!range) return [modifiers + key.toUpperCase()];
  return Array.from({ length: Number(range[2]) - Number(range[1]) + 1 }, (_, index) => modifiers + (Number(range[1]) + index));
}

describe("SHORTCUT_CATEGORIES", () => {
  it("exposes the four review categories in order", () => {
    expect(SHORTCUT_CATEGORIES.map((c) => c.label)).toEqual([
      "General",
      "View",
      "Chats",
      "Workspace",
    ]);
  });

  it("has a unique id for every category and shortcut", () => {
    const categoryIds = SHORTCUT_CATEGORIES.map((c) => c.id);
    expect(new Set(categoryIds).size).toBe(categoryIds.length);

    const shortcutIds = SHORTCUT_CATEGORIES.flatMap((c) =>
      c.shortcuts.map((s) => s.id),
    );
    expect(new Set(shortcutIds).size).toBe(shortcutIds.length);
  });

  it("lists the message box's keys as they are for the chosen send key", () => {
    const keys = (sendKey: "enter" | "mod-enter") => Object.fromEntries(shortcutCategories(sendKey).flatMap((c) => c.shortcuts).map((s) => [s.id, s.keys]));
    const enter = keys("enter"), mod = keys("mod-enter");
    expect([enter["send-message"], enter["send-now"], enter["insert-line-break"]]).toEqual([["↵"], ["⌘↵"], ["⇧↵"]]);
    expect([mod["send-message"], mod["send-now"], mod["insert-line-break"]]).toEqual([["Ctrl ↵"], ["Ctrl ↵"], ["↵", "⇧↵"]]);
    const own = new Set(["send-message", "send-now", "insert-line-break"]);
    const others = (all: typeof enter) => Object.entries(all).filter(([id]) => !own.has(id));
    expect(others(mod)).toEqual(others(enter));
  });

  it("shows Command+Option+/ as the shortcut for opening the panel", () => {
    const shortcut = SHORTCUT_CATEGORIES.flatMap(
      (category) => category.shortcuts,
    ).find((entry) => entry.id === "show-shortcuts");
    expect(shortcut?.keys).toEqual(["⌥⌘/"]);
  });

  it("reserves Command+K for the command palette and, in a terminal, for clearing it", () => {
    const matches = SHORTCUT_CATEGORIES.flatMap(category => category.shortcuts)
      .filter(shortcut => shortcut.keys.includes("⌘K"));
    expect(matches.map(shortcut => shortcut.id)).toEqual(["command-palette", "clear-terminal"]);
  });

  it("lists Command+E as the file viewer's preview and code switch", () => {
    const matches = SHORTCUT_CATEGORIES.flatMap(category => category.shortcuts)
      .filter(shortcut => shortcut.keys.includes("⌘E"));
    expect(matches.map(shortcut => shortcut.id)).toEqual(["toggle-file-preview"]);
  });

  it("reserves Command+P for file search", () => {
    const matches = SHORTCUT_CATEGORIES.flatMap(category => category.shortcuts)
      .filter(shortcut => shortcut.keys.includes("⌘P"));
    expect(matches.map(shortcut => shortcut.id)).toEqual(["search-files"]);
  });

  it("documents workspace positions, both tab strips, Create and user-message navigation", () => {
    const shortcuts = new Map(SHORTCUT_CATEGORIES.flatMap(category => category.shortcuts).map(shortcut => [shortcut.id, shortcut]));
    for (const [id, keys] of [
      ["go-home", ["⇧⌘H"]],
      ["create-workspace", ["⌘N"]],
      ["create-workspace-from-source", ["⇧⌘N"]],
      ["workspace-by-number", ["⌘1–9"]],
      ["close-tab", ["⌘W"]],
      ["close-window", ["⇧⌘W"]],
      ["next-tab", ["⌃Tab", "⌃⇧Tab"]],
      ["toggle-sidebar", ["⌘B"]],
      ["move-sidebar-group", ["⌥↑", "⌥↓"]],
      ["previous-workspace", ["⌥⌘↑"]],
      ["next-workspace", ["⌥⌘↓"]],
      ["archive-workspace", ["⇧⌘A"]],
      ["previous-chat", ["⌘←"]],
      ["next-chat", ["⌘→"]],
      ["cycle-chat-tabs", ["⇧⌘[", "⇧⌘]"]],
      ["next-chat-needs-you", ["⇧⌘U"]],
      ["previous-side-tab", ["⌥⌘←"]],
      ["next-side-tab", ["⌥⌘→"]],
      ["scroll-agent-panel-top", ["⇧⌘↑"]],
      ["scroll-agent-panel-bottom", ["⇧⌘↓"]],
      ["scroll-agent-panel-page", ["Page Up", "Page Down"]],
      ["copy-chat", ["⌥⌘C"]],
      ["fork-chat", ["⌥⌘↵"]],
      ["copy-link", ["⌃⌘C"]],
      ["git-show-uncommitted", ["⇧⌘C"]],
    ] as const) expect(shortcuts.get(id)?.keys).toEqual(keys);
    for (const id of ["previous-message", "next-message"]) {
      expect(shortcuts.get(id)?.label).toContain("user message (when the message box is empty)");
    }
    expect(shortcuts.get("scroll-agent-panel-top")?.label).toBe("Scroll agent panel to top (when the message box is empty)");
    expect(shortcuts.get("scroll-agent-panel-bottom")?.label).toBe("Scroll agent panel to bottom (when the message box is empty)");
    expect(shortcuts.has("first-message")).toBe(false);
    expect(shortcuts.has("last-message")).toBe(false);
    // Workspace tabs (decision 7): ⌘1–⌘8 by position, ⌘9 the last tab.
    expect(shortcuts.get("workspace-by-number")?.label).toBe("Go to tab 1–8, ⌘9 for the last");
  });

  it("keeps Control+Tab on workspace tabs and gives chat tabs Shift+Command+[/]", () => {
    const owners = (chord: string) => SHORTCUT_CATEGORIES.flatMap(category => category.shortcuts)
      .filter(shortcut => shortcut.keys.includes(chord)).map(shortcut => shortcut.id);
    expect(owners("⌃Tab")).toEqual(["next-tab"]);
    expect(owners("⇧⌘[")).toEqual(["cycle-chat-tabs"]);
    expect(owners("⇧⌘]")).toEqual(["cycle-chat-tabs"]);
  });

  it("documents the terminal keys", () => {
    const shortcuts = new Map(SHORTCUT_CATEGORIES.flatMap(category => category.shortcuts).map(shortcut => [shortcut.id, shortcut]));
    for (const [id, keys] of [
      ["focus-terminal", ["⌃`"]],
      ["toggle-terminal-panel", ["⌘J"]],
      ["terminal-tab-by-number", ["⇧⌘1–9"]],
      ["close-terminal", ["⌘W"]],
      ["new-terminal", ["⌘T"]],
      ["clear-terminal", ["⌘K"]],
    ] as const) expect(shortcuts.get(id)?.keys).toEqual(keys);
    expect(shortcuts.get("close-terminal")?.label).toBe("Close terminal (in a terminal)");
    expect(shortcuts.get("new-terminal")?.label).toBe("New terminal (in a terminal)");
    expect(shortcuts.get("clear-terminal")?.label).toBe("Clear terminal (in a terminal)");
  });

  it("lists the arrows that bring earlier prompts back, beside the caret's own", () => {
    const shortcut = SHORTCUT_CATEGORIES.find(category => category.id === "chats")!.shortcuts.find(entry => entry.id === "recall-prompts");
    expect(shortcut).toMatchObject({ label: "Bring back earlier prompts (in empty composer)", keys: ["↑", "↓"] });
  });

  it("lists every chord the command palette shows", () => {
    const listed = new Set(SHORTCUT_CATEGORIES.flatMap((category) => category.shortcuts.flatMap((shortcut) => shortcut.keys)));
    expect(PALETTE_ACTION_SHORTCUTS.length).toBeGreaterThan(0);
    expect(PALETTE_ACTION_SHORTCUTS.filter((chord) => !listed.has(chord))).toEqual([]);
  });

  it("lists Settings, parent sessions, Add to chat, Design Mode and Save", () => {
    const shortcuts = new Map(SHORTCUT_CATEGORIES.flatMap(category => category.shortcuts).map(shortcut => [shortcut.id, shortcut]));
    for (const [id, keys] of [
      ["open-settings", ["⌘,"]],
      ["parent-session", ["⌘[", "⌘]"]],
      ["add-selection-to-chat", ["⌘L"]],
      ["browser-design-mode", ["⇧⌘D"]],
      ["save-file", ["⌘S"]],
      ["toggle-right-panel", ["⌥⌘B"]],
    ] as const) expect(shortcuts.get(id)?.keys).toEqual(keys);
  });

  it("never gives two shortcuts the same keys in the same place", () => {
    const owners = new Map<string, string[]>();
    for (const { id, keys } of SHORTCUT_CATEGORIES.flatMap((category) => category.shortcuts)) {
      for (const chord of new Set(keys.flatMap(pressedChords))) owners.set(chord, [...(owners.get(chord) ?? []), id]);
    }
    const shared = Object.fromEntries([...owners].filter(([, ids]) => ids.length > 1));
    // Each pair is told apart by where the keyboard is: a terminal takes ⌘T and
    // ⌘W, the composer takes the arrows, ⌥ with an arrow moves the focused
    // header or message, and an open find bar takes ⇧⌘G. Add a pair only with
    // such a place.
    expect(shared).toEqual({
      "⌘K": ["command-palette", "clear-terminal"],
      "⌘T": ["new-chat", "new-terminal"],
      "⌘W": ["close-tab", "close-terminal"],
      "⌘←": ["previous-chat", "composer-line-boundary"],
      "⌘→": ["next-chat", "composer-line-boundary"],
      "⌘↑": ["previous-message", "composer-document-boundary"],
      "⌘↓": ["next-message", "composer-document-boundary"],
      "⌥↑": ["move-sidebar-group", "move-queued-message"],
      "⌥↓": ["move-sidebar-group", "move-queued-message"],
      "⇧⌘G": ["find-step", "git-open-on-github"],
    });
  });

  it("gives every shortcut a label and non-empty key chords", () => {
    for (const category of SHORTCUT_CATEGORIES) {
      expect(category.shortcuts.length).toBeGreaterThan(0);
      for (const shortcut of category.shortcuts) {
        expect(shortcut.label.length).toBeGreaterThan(0);
        expect(shortcut.keys.length).toBeGreaterThan(0);
        expect(shortcut.keys.every((chord) => chord.length > 0)).toBe(true);
      }
    }
  });
});

describe("shortcutSearchValue", () => {
  it("folds label, chords, and category into the filter blob", () => {
    const [general] = SHORTCUT_CATEGORIES;
    const first = general.shortcuts[0];
    const value = shortcutSearchValue(first, general).toLowerCase();

    expect(value).toContain(first.label.toLowerCase());
    expect(value).toContain(first.keys[0].toLowerCase());
    expect(value).toContain("general");
  });
});
