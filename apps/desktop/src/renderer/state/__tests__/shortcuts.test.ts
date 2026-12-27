import { afterEach, describe, expect, it, vi } from "vitest";

import { shortcutAccelerator, shortcutAria } from "../../../../shared/shortcut-keys";
import { SHORTCUT_CATEGORIES, type ShortcutId, type ShortcutSlotId } from "../../../../shared/shortcut-table";
import { GIT_SHORTCUTS } from "../../shell/pr/git-shortcuts";
import { handleShortcut, isShortcut, shortcutText } from "../shortcuts";

afterEach(() => vi.unstubAllGlobals());

type Press = Parameters<typeof isShortcut>[0];
const COMMAND = { metaKey: true, ctrlKey: false, altKey: false, shiftKey: false };
const CONTROL = { ...COMMAND, metaKey: false, ctrlKey: true };
const press = (key: string, code: string, modifiers: Partial<Press> = {}): Press => ({ key, code, ...COMMAND, ...modifiers });
const on = (platform: string) => vi.stubGlobal("navigator", { platform });

const SHIFT = { shiftKey: true };
const OPTION = { altKey: true };

/** Each command's own press, as a US keyboard sends it. How Option hides a letter is covered below. */
const PRESSES: [ShortcutSlotId, Press][] = [
  ["command-palette", press("k", "KeyK")],
  ["search-files", press("p", "KeyP")],
  ["search-text", press("F", "KeyF", SHIFT)],
  ["show-shortcuts", press("÷", "Slash", { altKey: true })],
  ["open-settings", press(",", "Comma")],
  ["open-folder", press("O", "KeyO", { shiftKey: true })],
  ["close-window", press("W", "KeyW", { shiftKey: true })],
  ["previous-side-tab", press("ArrowLeft", "ArrowLeft", { altKey: true })],
  ["next-side-tab", press("ArrowRight", "ArrowRight", { altKey: true })],
  ["toggle-sidebar", press("b", "KeyB")],
  ["toggle-both-sides", press(".", "Period")],
  ["open-browser", press("B", "KeyB", { shiftKey: true })],
  ["browser-design-mode", press("D", "KeyD", { shiftKey: true })],
  ["focus-terminal", press("`", "Backquote", CONTROL)],
  ["toggle-terminal-panel", press("j", "KeyJ")],
  ["new-chat", press("t", "KeyT")],
  ["new-terminal-agent", press("T", "KeyT", SHIFT)],
  ["add-child-session", press("t", "KeyT", OPTION)],
  ["copy-chat", press("c", "KeyC", OPTION)],
  ["fork-chat", press("Enter", "Enter", OPTION)],
  ["cycle-chat-tabs", press("{", "BracketLeft", SHIFT)],
  ["cycle-chat-tabs.2", press("}", "BracketRight", SHIFT)],
  ["parent-session", press("[", "BracketLeft")],
  ["parent-session.2", press("]", "BracketRight")],
  ["next-chat-needs-you", press("U", "KeyU", SHIFT)],
  ["add-selection-to-chat", press("l", "KeyL")],
  ["find", press("f", "KeyF")],
  ["open-model-picker", press("/", "Slash")],
  ["cycle-model-effort", press("?", "Slash", SHIFT)],
  ["toggle-model-fast", press("E", "KeyE", SHIFT)],
  ["attach-files", press("u", "KeyU")],
  ["scroll-agent-panel-top", press("ArrowUp", "ArrowUp", SHIFT)],
  ["scroll-agent-panel-bottom", press("ArrowDown", "ArrowDown", SHIFT)],
  ["toggle-all-steps", press("o", "KeyO", CONTROL)],
  ["stop-agent", press("Backspace", "Backspace", SHIFT)],
  ["go-home", press("H", "KeyH", SHIFT)],
  ["create-workspace", press("n", "KeyN")],
  ["create-workspace-from-source", press("N", "KeyN", SHIFT)],
  ["close-tab", press("w", "KeyW")],
  ["next-tab", press("Tab", "Tab", CONTROL)],
  ["next-tab.2", press("Tab", "Tab", { ...CONTROL, ...SHIFT })],
  ["previous-workspace", press("ArrowUp", "ArrowUp", OPTION)],
  ["next-workspace", press("ArrowDown", "ArrowDown", OPTION)],
  ["run", press("r", "KeyR")],
  ["open-worktree", press("o", "KeyO")],
  ["copy-link", press("c", "KeyC", { ctrlKey: true })],
  ["toggle-file-viewed", press("v", "KeyV", OPTION)],
  ["previous-review-comment", press("k", "KeyK", OPTION)],
  ["next-review-comment", press("j", "KeyJ", OPTION)],
  ["toggle-file-preview", press("e", "KeyE")],
  ["git-show-uncommitted", press("C", "KeyC", SHIFT)],
  ["git-create-pr", press("P", "KeyP", SHIFT)],
  ["git-commit-and-push", press("K", "KeyK", SHIFT)],
  ["git-pull", press("l", "KeyL", OPTION)],
  ["git-merge", press("M", "KeyM", SHIFT)],
  ["git-fix-checks", press("X", "KeyX", SHIFT)],
  ["git-open-on-github", press("G", "KeyG", SHIFT)],
];

describe("isShortcut", () => {
  it.each(PRESSES)("knows the keys of %s, and no other command answers to them", (id, own) => {
    for (const platform of ["MacIntel", "Win32"]) {
      on(platform);
      expect(PRESSES.map(([other]) => other).filter((other) => isShortcut(own, other))).toEqual([id]);
    }
  });

  it.each(PRESSES)("leaves %s alone with one modifier more or less", (id, own) => {
    on("MacIntel");
    for (const modifier of ["metaKey", "ctrlKey", "altKey", "shiftKey"] as const) {
      // ⌥⇧⌘/ opens the list too: some keyboards need Shift for the slash.
      if (id === "show-shortcuts" && modifier === "shiftKey") continue;
      expect(isShortcut({ ...own, [modifier]: !own[modifier] }, id)).toBe(false);
    }
  });

  it("gives a terminal its own ⌘W and ⌘T", () => {
    expect(isShortcut(press("w", "KeyW"), "close-terminal")).toBe(true);
    expect(isShortcut(press("t", "KeyT"), "new-terminal")).toBe(true);
    expect(isShortcut(press("w", "KeyW", SHIFT), "close-terminal")).toBe(false);
    expect(isShortcut(press("w", "KeyW", CONTROL), "close-terminal")).toBe(false);
  });

  it("takes Control for Command with the commands that always did, some only off a Mac", () => {
    const withControl = () => PRESSES
      .filter(([id, own]) => own.metaKey && !own.ctrlKey && isShortcut({ ...own, metaKey: false, ctrlKey: true }, id))
      .map(([id]) => id);
    const everywhere = ["show-shortcuts", "toggle-sidebar", "open-browser", "browser-design-mode", "add-selection-to-chat", "stop-agent", "go-home"];
    on("MacIntel");
    expect(withControl()).toEqual(everywhere);
    on("Win32");
    expect(withControl().filter((id) => !everywhere.includes(id))).toEqual(["command-palette", "toggle-both-sides", "run"]);
  });

  it("follows the letter the layout types, else the key's place", () => {
    expect(isShortcut(press("k", "KeyV"), "command-palette")).toBe(true);
    expect(isShortcut(press("t", "KeyK"), "command-palette")).toBe(false);
    for (const letter of ["л", "ל"]) expect(isShortcut(press(letter, "KeyK"), "command-palette")).toBe(true);
    for (const letter of ["И", "נ"]) expect(isShortcut(press(letter, "KeyB", { shiftKey: true }), "open-browser")).toBe(true);
    // Dvorak prints T on the K key: ⌘T opens a chat, or a terminal inside one.
    for (const id of ["new-chat", "new-terminal"] as const) {
      expect(isShortcut(press("t", "KeyK"), id)).toBe(true);
      expect(isShortcut(press("y", "KeyT"), id)).toBe(false);
    }
  });

  it("follows the full stop the layout types, else the key's place", () => {
    expect(isShortcut(press(".", "KeyE"), "toggle-both-sides")).toBe(true);
    expect(isShortcut(press("ю", "Period"), "toggle-both-sides")).toBe(true);
    expect(isShortcut(press("v", "Period"), "toggle-both-sides")).toBe(false);
  });
});

describe("handleShortcut", () => {
  const keydown = (init: Press) => Object.assign(new Event("keydown", { cancelable: true }), init) as KeyboardEvent;
  const layout = (letters: Record<string, string>) => {
    const map = Promise.resolve(new Map(Object.entries(letters)));
    vi.stubGlobal("navigator", { platform: "MacIntel", keyboard: { getLayoutMap: () => map } });
    vi.stubGlobal("document", { activeElement: {} });
    return map;
  };

  it("claims the press and runs the command once", () => {
    const action = vi.fn();
    const event = keydown(press("b", "KeyB"));
    expect(handleShortcut(event, "toggle-sidebar", action)).toBe(true);
    expect(event.defaultPrevented).toBe(true);
    expect(handleShortcut(event, "toggle-sidebar", action)).toBe(false);
    expect(action).toHaveBeenCalledOnce();
  });

  it("leaves a press that is taken, composing or another command's", () => {
    const action = vi.fn();
    const taken = keydown(press("b", "KeyB"));
    taken.preventDefault();
    const composing = Object.assign(keydown(press("b", "KeyB")), { isComposing: true });
    const other = keydown(press("j", "KeyJ"));
    for (const event of [taken, composing, other]) expect(handleShortcut(event, "toggle-sidebar", action)).toBe(false);
    expect(other.defaultPrevented).toBe(false);
    expect(action).not.toHaveBeenCalled();
  });

  it("asks the keyboard layout which letter Option hides, for every listener of the press", async () => {
    const map = layout({ KeyB: "b", KeyF: "f" });
    const actions = { panel: vi.fn(), feedback: vi.fn(), theme: vi.fn() };
    const event = keydown(press("∫", "KeyB", { altKey: true }));
    handleShortcut(event, "send-feedback", actions.feedback);
    handleShortcut(event, "toggle-theme", actions.theme);
    expect(handleShortcut(event, "toggle-right-panel", actions.panel)).toBe(false);
    expect(event.defaultPrevented).toBe(true);
    await map;
    expect(actions.panel).toHaveBeenCalledOnce();
    expect(actions.feedback).not.toHaveBeenCalled();
    expect(actions.theme).not.toHaveBeenCalled();
  });

  it.each<[ShortcutId, Press]>([
    ["send-feedback", press("ƒ", "KeyF", { altKey: true })],
    ["toggle-theme", press("ˇ", "KeyT", { altKey: true, shiftKey: true })],
  ])("runs %s with Command, and with Control in its place", async (id, own) => {
    const map = layout({ KeyF: "f", KeyT: "t" });
    const action = vi.fn();
    handleShortcut(keydown(own), id, action);
    handleShortcut(keydown({ ...own, metaKey: false, ctrlKey: true }), id, action);
    await map;
    expect(action).toHaveBeenCalledTimes(2);
  });

  it("drops a press whose listener went away before the layout answered", async () => {
    const map = layout({ KeyF: "f" });
    const action = vi.fn();
    const controller = new AbortController();
    handleShortcut(keydown(press("ƒ", "KeyF", { altKey: true })), "send-feedback", action, controller.signal);
    controller.abort();
    await map;
    expect(action).not.toHaveBeenCalled();
  });
});

describe("the keys as text", () => {
  it("are written for tooltips, the Mac menu and assistive technology", () => {
    expect(shortcutText("toggle-right-panel")).toBe("⌥⌘B");
    expect(shortcutAria("⌘K")).toBe("Meta+K");
    expect(shortcutAria("⌥⌘←")).toBe("Alt+Meta+ArrowLeft");
    expect(shortcutAria("⌃`")).toBe("Control+`");
    expect(shortcutAccelerator("⇧⌘O")).toBe("Shift+CmdOrCtrl+O");
    expect(shortcutAccelerator("⌘=")).toBe("CmdOrCtrl+=");
  });

  it("are typed nowhere else", async () => {
    const { readFile, readdir } = await import("node:fs/promises");
    const root = new URL("../../../..", import.meta.url);
    const keys = SHORTCUT_CATEGORIES.flatMap(({ shortcuts }) => shortcuts.filter(({ fixed }) => !fixed).flatMap((shortcut) => shortcut.keys));
    // These stay on their keys: Design asks the agent, the browser reloads its page, the find bar steps back.
    const own = (file: string, key: string) => (key === "⌘L" && file.includes("design-workspace/")) ||
      (key === "⌘R" && file.endsWith("annotate-ui.tsx")) || (key === "⇧⌘G" && file.endsWith("ui/find-bar.tsx"));
    const typed: string[] = [];
    for (const folder of ["src/renderer", "electron"]) {
      for (const file of await readdir(new URL(`${folder}/`, root), { recursive: true })) {
        // Design's own commands have their own keys, some of them the same.
        if (!/\.tsx?$/.test(file) || /__tests__|harnesses|design-palette\.ts/.test(file)) continue;
        const code = (await readFile(new URL(`${folder}/${file}`, root), "utf8")).replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/.*$/gm, "");
        for (const key of keys.filter((key) => !own(file, key))) {
          if (new RegExp(`(?<![⌃⌥⇧⌘])${key.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}(?![A-Za-z0-9])`).test(code)) typed.push(`${folder}/${file}: ${key}`);
        }
      }
    }
    expect(typed).toEqual([]);
  });

  it("run something for every shortcut that can be changed", async () => {
    const { readFile, readdir } = await import("node:fs/promises");
    const root = new URL("../../", import.meta.url);
    const files = (await readdir(root, { recursive: true })).filter((file) => /\.tsx?$/.test(file) && !/__tests__|harnesses/.test(file));
    const source = (await Promise.all(files.map((file) => readFile(new URL(file, root), "utf8")))).join("");
    const ids = SHORTCUT_CATEGORIES.flatMap(({ shortcuts }) => shortcuts.filter(({ fixed }) => !fixed).map(({ id }) => id));
    expect(ids).toHaveLength(61);
    const git = Object.keys(GIT_SHORTCUTS).map((kind) => `git-${kind}`);
    expect(ids.filter((id) => !git.includes(id) && !new RegExp(`(use|on)Shortcut\\("${id}"`).test(source))).toEqual([]);
  });
});
