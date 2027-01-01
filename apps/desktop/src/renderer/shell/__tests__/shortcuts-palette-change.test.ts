// @vitest-environment jsdom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { patchShortcutChanges, type ShortcutChanges, type ShortcutPatch } from "../../../../shared/shortcut-changes";
import { loadShortcuts, useShortcut } from "../../state/shortcuts";
import { ShortcutsPalette } from "../shortcuts-palette";
import { useShortcutsHotkey } from "../use-shortcuts-hotkey";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
Element.prototype.scrollIntoView ??= () => {};
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;

let root: Root;
let saved: ShortcutChanges;
let recording: boolean[];
let fails: boolean;
let damaged: boolean;
let repaired: boolean;
let settingsOpened: number;
let swallowed: (press: unknown) => void;
const searchFiles = vi.fn();

function App() {
  const [open, setOpen] = useState(true);
  useShortcutsHotkey(() => setOpen((value) => !value));
  useShortcut("search-files", searchFiles, { capture: true });
  return createElement("div", null, createElement("main"), createElement(ShortcutsPalette, { open, onOpenChange: setOpen }));
}

async function open(changes: ShortcutChanges = {}) {
  saved = changes;
  await loadShortcuts();
  await act(async () => { root.render(createElement(App)); });
}

beforeEach(() => {
  recording = [];
  fails = false;
  damaged = false;
  repaired = false;
  settingsOpened = 0;
  searchFiles.mockClear();
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  Object.assign(window, {
    __ZEROS_NATIVE__: {
      isElectron: true,
      on: (_event: string, handler: typeof swallowed) => { swallowed = handler; return () => {}; },
      invoke: async (command: string, args?: { patch?: ShortcutPatch; on?: boolean; again?: boolean }) => {
        if (command === "shortcuts_record") return void recording.push(args!.on!);
        if (command === "shortcuts_save") {
          if (fails) throw new Error("disk full");
          saved = patchShortcutChanges(saved, args!.patch!);
          damaged = false;
        }
        if (command === "shortcuts_get" && args?.again) damaged = !repaired;
        if (command === "shortcuts_open_settings" && (settingsOpened += 1) > 1) throw new Error("no such pane");
        return { changes: damaged ? {} : saved, damaged };
      },
    },
  });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const list = () => document.querySelector("[role=dialog]");
const search = () => document.querySelector<HTMLInputElement>("[aria-label='Search shortcuts']")!;
const row = (id: string) => document.querySelector<HTMLElement>(`[data-shortcut-row='${id}']`)!;
const item = (id: string) => row(id).querySelector<HTMLElement>("[cmdk-item]")!;
/** The quiet words after a row's name. */
const words = (id: string) => item(id).firstElementChild!.children[1]?.textContent ?? "";
/** What a row shows after its name. */
const end = (id: string) => [...item(id).lastElementChild!.childNodes].map((node) => node.textContent).filter(Boolean).join(" | ");
const message = (id: string) => row(id).querySelector("[role=alert]")?.textContent ?? null;
const button = (name: string) => [...list()!.querySelectorAll("button")].find((candidate) => candidate.textContent === name)!;
const lit = () => [...document.querySelectorAll("[cmdk-item][data-selected=true]")].map((node) => node.closest("[data-shortcut-row]")!.getAttribute("data-shortcut-row"));
const click = (target: Element) => act(async () => { (target as HTMLElement).click(); });
async function press(key: string, code: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, code, bubbles: true, cancelable: true, ...init });
  await act(async () => { (document.activeElement ?? document.body).dispatchEvent(event); });
  return event;
}
const point = (id: string) => act(async () => { item(id).dispatchEvent(new Event("pointermove", { bubbles: true })); });
const type = (text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search(), text);
  search().dispatchEvent(new Event("input", { bubbles: true }));
});
const P = ["p", "KeyP", { metaKey: true, ctrlKey: true }] as const;
const O = ["O", "KeyO", { metaKey: true, shiftKey: true }] as const;

describe("pointing and choosing", () => {
  it("lights nothing until the person points or presses an arrow", async () => {
    await open();
    expect(lit()).toEqual([]);
    expect(end("search-files")).toBe("⌘P");
    await point("command-palette");
    expect(lit()).toEqual(["command-palette"]);
    expect(end("command-palette")).toBe("Change | ⌘K");
    await press("ArrowDown", "ArrowDown");
    expect(lit()).toEqual(["search-files"]);
  });

  it("lights nothing again after another tab, then the row under the pointer", async () => {
    await open();
    await point("command-palette");
    await click(button("View"));
    expect(lit()).toEqual([]);
    await point("previous-side-tab");
    expect(lit()).toEqual(["previous-side-tab"]);
  });

  it("lights the first result of a search, so that Return works at once", async () => {
    await open();
    await type("files");
    expect(lit()).toEqual(["search-files"]);
    await press("Enter", "Enter");
    expect(end("search-files")).toBe("Turn offCancel | Press new keys");
    await press("Escape", "Escape");
    await type("");
    expect(lit()).toEqual([]);
  });

  it("says why a shortcut can't be changed, and doesn't start", async () => {
    await open();
    await point("quit");
    expect(end("quit")).toBe("Mac apps always quit with ⌘Q | ⌘Q");
    await click(item("quit"));
    expect(recording).toEqual([]);
    expect(item("quit").getAttribute("aria-label")).toBe("Quit Zeros, Command Q. Mac apps always quit with ⌘Q.");
  });
});

describe("pressing new keys", () => {
  it("shows what is held, then saves, says so and gives the keyboard back", async () => {
    await open();
    await click(item("search-files"));
    expect(recording).toEqual([true]);
    expect(document.activeElement).not.toBe(search());
    await press("Control", "ControlLeft", { ctrlKey: true });
    await press("Meta", "MetaLeft", { ctrlKey: true, metaKey: true });
    expect(end("search-files")).toBe("Turn offCancel | ⌃⌘");
    await press(...P);
    expect(saved).toEqual({ "search-files": { keys: "⌃⌘P", code: "KeyP" } });
    expect(end("search-files")).toBe("Was ⌘P | Reset | Change | ⌃⌘P");
    expect(list()!.querySelector("[role=status]")!.textContent).toBe("Search files by name is now Control Command P.");
    expect(document.activeElement).toBe(search());
    expect(recording).toEqual([true, false]);
    expect(lit()).toEqual(["search-files"]);
  });

  it("does nothing more while the keys that ended it are held", async () => {
    await open();
    await click(item("search-files"));
    await press(...P);
    expect(end("search-files")).toContain("⌃⌘P");
    await press("p", "KeyP", { metaKey: true, ctrlKey: true, repeat: true });
    expect(search().value).toBe("");
    await click(item("search-files"));
    await press("Escape", "Escape");
    await press("Escape", "Escape", { repeat: true });
    expect(list()).not.toBeNull();
    await click(item("search-files"));
    await press(...O);
    await click(button("Replace"));
    await press("Enter", "Enter", { repeat: true });
    expect(document.querySelector("[data-shortcut-waiting]")).toBeNull();
  });

  it("finds a row by the keys a person gave it, wherever they sit, also a function key", async () => {
    Object.assign(navigator, { keyboard: { getLayoutMap: async () => new Map([["Semicolon", "ö"]]) } });
    try {
      await open({ "search-files": { keys: "⇧⌘Ö", code: "Semicolon" }, "open-folder": { keys: "F6", code: "F6" } });
      await press("Ö", "Semicolon", { metaKey: true, shiftKey: true });
      expect(search().value).toBe("⇧⌘Ö");
      expect(lit()).toEqual(["search-files"]);
      await press("F6", "F6");
      expect(search().value).toBe("F6");
      expect(lit()).toEqual(["open-folder"]);
      // A standard sign goes by its place, and this keyboard has another sign there.
      await press("!", "Slash", { metaKey: true });
      expect(lit()).toEqual(["open-model-picker"]);
    } finally {
      Reflect.deleteProperty(navigator, "keyboard");
    }
  });

  it("keeps a row that was found by its keys when it gets others or none, until the search changes", async () => {
    await open();
    await press("p", "KeyP", { metaKey: true });
    expect(lit()).toEqual(["search-files"]);
    await press("Enter", "Enter");
    await press(...P);
    expect(end("search-files")).toContain("Was ⌘P | Reset");
    await click(button("Reset"));
    expect(end("search-files")).toBe("Change | General | ⌘P");
    await press("Enter", "Enter");
    await press("Backspace", "Backspace");
    expect(end("search-files")).toContain("Turn on");
    await press("o", "KeyO", { metaKey: true });
    await press("p", "KeyP", { metaKey: true });
    expect(list()!.textContent).toContain("Nothing uses ⌘P.");
  });

  it("runs no shortcut while it waits", async () => {
    await open();
    await click(item("open-settings"));
    await press("p", "KeyP", { metaKey: true });
    expect(searchFiles).not.toHaveBeenCalled();
    expect(message("open-settings")).toBe("Already used by Search files by name. Replace turns that one off.");
    await press("÷", "Slash", { metaKey: true, altKey: true });
    expect(message("open-settings")).toBe("Already used by Show all shortcuts. Replace turns that one off.");
    expect(list()).not.toBeNull();
  });

  it("takes keys that only the main process sees", async () => {
    await open();
    await click(item("search-files"));
    await act(async () => { swallowed({ key: "r", code: "KeyR", meta: true, shift: true, alt: false, control: false }); });
    expect(message("search-files")).toBe("Zeros can't use ⇧⌘R. Press other keys.");
    await act(async () => { swallowed({ key: "r", code: "KeyR", meta: true, shift: false, alt: false, control: false }); });
    expect(message("search-files")).toBe("Already used by Run. Replace turns that one off.");
  });

  it.each([
    ["p", "KeyP", {}, "P types a letter. Add ⌘ or ⌃."],
    ["P", "KeyP", { shiftKey: true }, "⇧P types a letter. Add ⌘ or ⌃."],
    ["5", "Digit5", {}, "5 types a number. Add ⌘ or ⌃."],
    [";", "Semicolon", {}, "; types a sign. Add ⌘ or ⌃."],
    ["π", "KeyP", { altKey: true }, "⌥P types π. Add ⌘ or ⌃."],
    ["Dead", "KeyE", { altKey: true }, "⌥E starts an accent. Add ⌘ or ⌃."],
    ["ArrowUp", "ArrowUp", {}, "↑ is used in text. Add ⌘ or ⌃."],
    ["F5", "F5", {}, "Zeros can't use F5. Press other keys."],
    ["q", "KeyQ", { metaKey: true }, "⌘Q always quits Zeros. Press other keys."],
    ["Enter", "Enter", { metaKey: true, shiftKey: true }, "⇧⌘↵ always allows for the whole project. Press other keys."],
    ["ArrowLeft", "ArrowLeft", { metaKey: true }, "⌘← moves the text cursor. Press other keys."],
    ["3", "Digit3", { metaKey: true }, "Already used by Go to tab 1–8. It can't be changed yet."],
    ["=", "Equal", { metaKey: true }, "Already used by Zoom in. It can't be changed yet."],
  ])("refuses %s (%s, %j) and goes on listening", async (key, code, init, text) => {
    await open();
    await click(item("search-files"));
    await press(key, code, init);
    expect(message("search-files")).toBe(text);
    expect([...row("search-files").querySelectorAll("button")].map((node) => node.textContent)).toEqual(["Cancel"]);
    await press(...P);
    expect(message("search-files")).toBeNull();
    expect(saved).toHaveProperty("search-files.keys", "⌃⌘P");
  });

  it("takes a function key, and says where a Control key doesn't work", async () => {
    await open();
    await click(item("search-files"));
    await press("F6", "F6");
    expect(end("search-files")).toBe("Was ⌘P | Reset | Change | F6");
    await click(item("search-files"));
    await press("g", "KeyG", { ctrlKey: true });
    expect(item("search-files").textContent).toContain("Search files by nameNot in a terminal");
    await click(item("search-files"));
    await press("k", "KeyK", { ctrlKey: true });
    expect(item("search-files").textContent).toContain("Search files by nameNot while typing or in a terminal");
    expect(item("search-files").getAttribute("aria-label")).toBe("Change keys for Search files by name, Control K. Not while typing or in a terminal.");
    // The menu bar runs this one's standard keys, also over a page.
    await click(item("open-settings"));
    await press("F7", "F7");
    expect(item("open-settings").textContent).toContain("Open SettingsNot in a web page");
  });

  it("changes nothing for the keys it has, and forgets a change back to the standard ones", async () => {
    await open({ "search-files": { keys: "⌃⌘P", code: "KeyP" } });
    await click(item("search-files"));
    await press(...P);
    expect(end("search-files")).toBe("Was ⌘P | Reset | Change | ⌃⌘P");
    await click(item("search-files"));
    await press("p", "KeyP", { metaKey: true });
    expect(saved).toEqual({});
    expect(end("search-files")).toBe("Change | ⌘P");
  });

  it("says so when it can't save, and keeps the old keys", async () => {
    await open();
    await click(item("open-folder"));
    await press("Backspace", "Backspace");
    expect(list()!.querySelector("[role=status]")!.textContent).toBe("Open folder, off");
    fails = true;
    await click(item("search-files"));
    await press(...P);
    expect(list()!.querySelector("[role=status]")!.textContent!.trim()).toBe("Couldn't save the shortcut.");
    expect(end("search-files")).toBe("Change | ⌘P");
  });
});

describe("stopping", () => {
  it("ends only the change on the first Escape, and closes the list on the next", async () => {
    await open();
    await click(item("search-files"));
    await press("Escape", "Escape");
    expect(list()).not.toBeNull();
    expect(end("search-files")).toBe("Change | ⌘P");
    expect(document.activeElement).toBe(search());
    await press("Escape", "Escape");
    expect(list()).toBeNull();
  });

  it("ends only the change on a click beside the list", async () => {
    await open();
    await click(item("search-files"));
    const beside = () => act(async () => { document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 })); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve)); });
    await beside();
    expect(list()).not.toBeNull();
    expect(recording).toEqual([true, false]);
    await beside();
    expect(list()).toBeNull();
  });

  it("ends it with Tab, a click elsewhere in the list, and another app in front", async () => {
    await open();
    for (const leave of [
      () => press("Tab", "Tab"),
      () => click(button("General")),
      () => act(async () => { window.dispatchEvent(new Event("blur")); }),
    ]) {
      await click(item("search-files"));
      expect(recording.at(-1)).toBe(true);
      await leave();
      expect(recording.at(-1)).toBe(false);
      expect(list()).not.toBeNull();
    }
    expect(saved).toEqual({});
  });

  it("ends it when a dialog opens over the list, which keeps the keyboard", async () => {
    await open();
    await click(item("search-files"));
    const field = document.body.appendChild(document.createElement("input"));
    // Not through the list's own focus trap: a dialog over it pauses that.
    await act(async () => { field.dispatchEvent(new FocusEvent("focusin", { bubbles: true })); });
    expect(recording).toEqual([true, false]);
    expect(end("search-files")).toBe("Change | ⌘P");
    expect(document.activeElement).not.toBe(search());
  });

  it("moves on to another row that is clicked", async () => {
    await open();
    await click(item("search-files"));
    await click(item("open-settings"));
    expect(end("open-settings")).toContain("Press new keys");
    expect(end("search-files")).toBe("⌘P");
  });
});

describe("keys that are taken", () => {
  it("asks, and Replace turns the other one off, with Undo", async () => {
    await open({ "search-files": { off: true } });
    await click(item("search-files"));
    await press(...O);
    expect(message("search-files")).toBe("Already used by Open folder. Replace turns that one off.");
    expect(saved).toEqual({ "search-files": { off: true } });
    await click(button("Replace"));
    expect(saved).toEqual({ "search-files": { keys: "⇧⌘O", code: "KeyO" }, "open-folder": { off: true } });
    expect(end("open-folder")).toBe("Was ⇧⌘O | Turn on | Off");
    expect(words("open-folder")).toBe("");
    expect(list()!.textContent).toContain("Open folder has no keys now.");
    await click(button("Undo"));
    expect(saved).toEqual({ "search-files": { off: true } });
    expect(end("open-folder")).toBe("⇧⌘O");
    expect(list()!.textContent).not.toContain("has no keys now");
  });

  it("leaves Tab and Return to the buttons of the question, and other keys to the row", async () => {
    await open();
    await click(item("search-files"));
    await press(...O);
    expect((await press("Tab", "Tab")).defaultPrevented).toBe(false);
    await act(async () => { button("Replace").focus(); });
    expect((await press("Enter", "Enter")).defaultPrevented).toBe(false);
    expect(message("search-files")).not.toBeNull();
    await press(...P);
    expect(saved).toEqual({ "search-files": { keys: "⌃⌘P", code: "KeyP" } });
  });

  it("asks nothing about a smaller place", async () => {
    await open();
    await click(item("search-files"));
    await press("u", "KeyU", { metaKey: true });
    expect(saved).toEqual({ "search-files": { keys: "⌘U", code: "KeyU" } });
  });
});

describe("off and back", () => {
  it("turns off with the button or Delete, and on again with the keys it had", async () => {
    await open({ "search-files": { keys: "⌃⌘P", code: "KeyP" } });
    await click(item("search-files"));
    await press("Backspace", "Backspace");
    expect(end("search-files")).toBe("Was ⌃⌘P | Turn on | Change | Off");
    expect(item("search-files").getAttribute("aria-label")).toBe("Change keys for Search files by name, off");
    await click(button("Turn on"));
    expect(saved).toEqual({ "search-files": { keys: "⌃⌘P", code: "KeyP" } });
    await click(item("search-files"));
    await click(button("Turn off"));
    expect(saved).toEqual({ "search-files": { keys: "⌃⌘P", code: "KeyP", off: true } });
  });

  it.each(["focus-message-box", "add-selection-to-chat"])("resets %s without replacing the other standard action", async (id) => {
    await open();
    await type("⌘L");
    await click(item(id));
    await press(...P);
    expect(saved[id]?.keys).toBe("⌃⌘P");
    await click(button("Reset"));
    expect(message(id)).toBeNull();
    expect(saved).toEqual({});
    expect(end("add-selection-to-chat")).toContain("⌘L");
    expect(end("focus-message-box")).toContain("⌘L");
  });

  it("resets at once, or asks when the standard keys are taken", async () => {
    await open({ "search-files": { keys: "⌃⌘P", code: "KeyP" }, "open-folder": { keys: "⌘P", code: "KeyP" } });
    await click(button("Reset"));
    expect(message("search-files")).toBe("Already used by Open folder. Replace turns that one off.");
    await click(button("Replace"));
    expect(saved).toEqual({ "open-folder": { keys: "⌘P", code: "KeyP", off: true } });
    expect(end("open-folder")).toBe("Was ⌘P | Turn on | Off");
    await click(row("open-folder").querySelector("button")!);
    await press("Escape", "Escape");
    expect(saved).toHaveProperty("open-folder.off", true);
  });
});

describe("a row with two sets of keys", () => {
  const chips = () => [...row("parent-session").querySelectorAll("button[aria-label^='Change keys']")];
  const tabs = async () => {
    await open();
    await click(button("Chats"));
    await point("parent-session");
  };

  it("changes the set that is clicked, also while the other one waits, and the first with Return", async () => {
    await tabs();
    expect(chips().map((chip) => chip.getAttribute("aria-label"))).toEqual([
      "Change keys for Previous or next parent session, Command [", "Change keys for Previous or next parent session, Command ]",
    ]);
    await click(chips()[1]!);
    expect(end("parent-session")).toBe("Turn offCancel | ⌘[ | Press new keys");
    await click(chips()[0]!);
    expect(end("parent-session")).toBe("Turn offCancel | Press new keys | ⌘]");
    expect(document.activeElement?.getAttribute("role")).toBe("group");
    await click(chips()[0]!);
    await press(...P);
    expect(saved).toEqual({ "parent-session.2": { keys: "⌃⌘P", code: "KeyP" } });
    expect(end("parent-session")).toBe("Was ⌘] | Reset | Change | ⌘[⌃⌘P");
    await press("Enter", "Enter");
    expect(end("parent-session")).toBe("Turn offCancel | Press new keys | ⌃⌘P");
  });

  it("asks about its other set, and names the keys that go", async () => {
    await tabs();
    await click(chips()[0]!);
    await press("]", "BracketRight", { metaKey: true });
    expect(message("parent-session")).toBe("Already used by Previous or next parent session. Replace turns those keys off.");
    expect(button("Replace").getAttribute("aria-label")).toBe("Replace. Previous or next parent session will no longer have Command ].");
    await click(button("Replace"));
    expect(saved).toEqual({ "parent-session": { keys: "⌘]", code: "BracketRight" }, "parent-session.2": { off: true } });
    expect(list()!.textContent).toContain("Previous or next parent session no longer has ⌘].");
    await click(button("Undo"));
    expect(saved).toEqual({});
  });

  it("turns one set off and says which", async () => {
    await tabs();
    await click(chips()[1]!);
    await click(button("Turn off"));
    expect(saved).toEqual({ "parent-session.2": { off: true } });
    expect(end("parent-session")).toBe("Was ⌘] | Turn on | Change | ⌘[Off");
    expect(list()!.querySelector("[role=status]")!.textContent).toBe("Previous or next parent session, Command ], off");
  });
});

describe("a shortcut of one place", () => {
  it.each<[string, string, Parameters<typeof press>, string]>([
    ["Workspace", "close-terminal", ["r", "KeyR", { ctrlKey: true }], "Zeros can't use ⌃R. Press other keys."],
    ["Workspace", "close-terminal", ["g", "KeyG", { ctrlKey: true }], "A terminal uses ⌃G itself. Press other keys."],
    ["Chats", "attach-files", ["e", "KeyE", { ctrlKey: true }], "⌃E edits text. Press other keys."],
    // The menu bar is everywhere.
    ["Chats", "attach-files", ["W", "KeyW", { metaKey: true, shiftKey: true }], "Already used by Close window. Replace turns that one off."],
  ])("refuses or asks about keys that wouldn't reach it: %s, %s, %j", async (tab, id, keys, text) => {
    await open();
    await click(button(tab));
    await click(item(id));
    await press(...keys);
    expect(message(id)).toBe(text);
  });

  it("may have the keys of one that works everywhere", async () => {
    await open();
    await click(button("Chats"));
    await click(item("attach-files"));
    await press("p", "KeyP", { metaKey: true });
    expect(saved).toEqual({ "attach-files": { keys: "⌘P", code: "KeyP" } });
  });
});

describe("the words after a name", () => {
  it("say what its keys do in a terminal and in Design, for a screen reader too", async () => {
    await open();
    await click(button("Chats"));
    expect(words("new-chat")).toBe("In a terminal: New terminal");
    expect(item("new-chat").getAttribute("aria-label")).toBe("Change keys for New chat, Command T. In a terminal: New terminal.");
    expect(words("attach-files")).toBe("");
    await click(button("View"));
    expect(words("toggle-sidebar")).toBe("In Design: Bold");
    expect(words("toggle-both-sides")).toBe("In Design: Show only the canvas");
  });

  it("follow the keys", async () => {
    await open({ "search-files": { keys: "⌘U", code: "KeyU" }, "toggle-sidebar": { off: true }, "command-palette": { keys: "⌘D", code: "KeyD" }, "parent-session": { keys: "⌘G", code: "KeyG" } });
    expect(words("search-files")).toBe("In the composer: Attach files");
    expect(words("command-palette")).toBe("In Design: Duplicate");
    await click(button("Chats"));
    expect(words("parent-session")).toBe("In Design: Group · In the find bar: Next or previous match");
    await click(button("View"));
    expect(words("toggle-sidebar")).toBe("");
  });

  it("say whose the keys are that an update would have given it, also to the menu bar", async () => {
    const own = { keys: "⌃⌘P", code: "KeyP" };
    await open({ "attach-files": { keys: "⌘,", code: "Comma" }, "search-files": own, "open-folder": own });
    expect([end("open-settings"), words("open-settings")]).toEqual(["Was ⌘, | Turn on | Off", "⌘, is yours for Attach files"]);
    expect([end("open-folder"), words("open-folder")]).toEqual(["Was ⌃⌘P | Turn on | Off", "⌃⌘P is yours for Search files by name"]);
  });
});

async function modifiers(...down: ("Shift" | "Meta")[]) {
  const held = new Set<string>();
  const send = (type: string, key: string) => act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent(type, {
      key, code: `${key}Left`, metaKey: held.has("Meta"), shiftKey: held.has("Shift"), bubbles: true, cancelable: true,
    }));
  });
  for (const key of down) { held.add(key); await send("keydown", key); }
  for (const key of down) { held.delete(key); await send("keyup", key); }
}

describe("keys that never arrive", () => {
  const ONLY = "Zeros got only ⇧⌘. macOS or another app may use the rest.";

  it("says so once the modifiers are up again, goes on waiting, and leads to the settings of the Mac", async () => {
    await open();
    await click(item("search-files"));
    await modifiers("Shift", "Meta");
    expect(message("search-files")).toBe(ONLY);
    expect(end("search-files")).toBe("Press new keys");
    await click(button("Open System Settings"));
    expect(settingsOpened).toBe(1);
    await click(button("Open System Settings"));
    expect(list()!.textContent).toContain("Couldn't open System Settings.");
    await press(...P);
    expect(saved).toEqual({ "search-files": { keys: "⌃⌘P", code: "KeyP" } });
  });

  it("names what went down last, also when the other app comes to the front", async () => {
    await open();
    await click(item("search-files"));
    const send = (type: string, key: string, init: KeyboardEventInit) =>
      act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent(type, { key, code: `${key}Left`, bubbles: true, ...init })); });
    await send("keydown", "Control", { ctrlKey: true });
    await send("keydown", "Alt", { ctrlKey: true, altKey: true });
    await send("keyup", "Alt", { ctrlKey: true });
    await send("keydown", "Meta", { ctrlKey: true, metaKey: true });
    await send("keyup", "Control", { metaKey: true });
    await send("keyup", "Meta", {});
    expect(message("search-files")).toBe("Zeros got only ⌃⌘. macOS or another app may use the rest.");
    // Shift and Tab go from button to button.
    await send("keydown", "Shift", { shiftKey: true });
    await press("Tab", "Tab", { shiftKey: true });
    await send("keyup", "Shift", {});
    expect(message("search-files")).toContain("only ⌃⌘.");
    await send("keydown", "Meta", { metaKey: true });
    await act(async () => { window.dispatchEvent(new Event("blur")); });
    expect(message("search-files")).toBeNull();
    expect(list()!.querySelector("[role=status]")!.textContent).toBe("Zeros got only ⌘. macOS or another app may use the rest.");
    await click(button("Open System Settings"));
    expect(settingsOpened).toBe(1);
  });

  it("says nothing after a press that did arrive, or over an open question", async () => {
    await open();
    await click(item("search-files"));
    await press("Meta", "MetaLeft", { metaKey: true });
    await press("m", "KeyM", { metaKey: true });
    const refused = message("search-files");
    expect(refused).toContain("⌘M");
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keyup", { key: "Meta", code: "MetaLeft", bubbles: true })); });
    expect(message("search-files")).toBe(refused);
    await press(...O);
    // The first time still belongs to that press.
    await modifiers("Meta");
    await modifiers("Meta");
    expect(message("search-files")).toBe("Already used by Open folder. Replace turns that one off.");
  });
});

describe("changes that can't be read", () => {
  const LINE = "Your shortcuts couldn't be read. The standard ones are on.";
  const line = () => list()!.querySelector("[role=alert]")?.textContent;
  const own: ShortcutChanges = { "search-files": { keys: "⌃⌘P", code: "KeyP" } };

  it("are said under the tabs, and read again on demand", async () => {
    damaged = true;
    await open(own);
    expect(line()).toBe(LINE);
    expect(end("search-files")).toBe("⌘P");
    await click(button("Try again"));
    expect(line()).toBe(LINE);
    expect(list()!.querySelector("[role=status]")!.textContent).toBe("They still couldn't be read.");
    repaired = true;
    await act(async () => { button("Try again").focus(); });
    await click(button("Try again"));
    expect(line()).toBeUndefined();
    expect(end("search-files")).toBe("Was ⌘P | Reset | ⌃⌘P");
    expect(list()!.querySelector("[role=status]")!.textContent).toBe("Your shortcuts can be read again.");
    expect(document.activeElement).toBe(search());
  });

  it("give way to a fresh start, or to the first change", async () => {
    damaged = true;
    await open();
    await click(button("Start over"));
    expect(line()).toBeUndefined();
    expect(list()!.textContent).toContain("Started over. The old file was kept.");
    // One that was repaired meanwhile is no longer something to start over from.
    damaged = repaired = true;
    saved = own;
    await act(async () => { await loadShortcuts(); });
    await click(button("Start over"));
    expect(saved).toEqual(own);
    expect(end("search-files")).toContain("⌃⌘P");
    expect(list()!.textContent).not.toContain("Started over");
    repaired = false;
    damaged = true;
    await act(async () => { await loadShortcuts(); });
    expect(line()).toBe(LINE);
    await click(item("search-files"));
    await press(...P);
    expect(line()).toBeUndefined();
    expect(end("search-files")).toContain("⌃⌘P");
  });
});

describe("Changed and Reset all", () => {
  const listed = () => [...document.querySelectorAll("[data-shortcut-row]")].map((node) => node.getAttribute("data-shortcut-row"));
  const tabs = () => [...list()!.querySelectorAll("button[aria-pressed]")].map(({ textContent }) => textContent);
  const status = () => list()!.querySelector("[role=status]")!.textContent!.trim();

  it("starts empty, with nothing to reset", async () => {
    await open();
    expect(tabs()).toEqual(["General", "View", "Chats", "Workspace", "Changed"]);
    expect(button("Reset all").disabled).toBe(true);
    await click(button("Changed"));
    expect(list()!.querySelector("[cmdk-empty]")!.textContent).toBe("Nothing changed yet.");
    await type("xyzxyz");
    expect(list()!.querySelector("[cmdk-empty]")!.textContent).toBe("No shortcuts found.");
  });

  it("lists what has other keys, is off, or lost its keys to an update, with its group", async () => {
    await open({
      "toggle-sidebar": { keys: "⌃⌘S", code: "KeyS" },
      "send-feedback": { off: true },
      "parent-session": { off: true },
      "parent-session.2": { keys: "⌘.", code: "Period" },
      // The standard keys, since an update.
      "search-files": { keys: "⌘P", code: "KeyP" },
    });
    await click(button("Changed 4"));
    expect(listed()).toEqual(["send-feedback", "toggle-sidebar", "toggle-both-sides", "parent-session"]);
    expect(end("toggle-sidebar")).toBe("Was ⌘B | Reset | View | ⌃⌘S");
    // An update gave it the keys that the person already had on another one.
    expect(end("toggle-both-sides")).toBe("Was ⌘. | Turn on | View | Off");
    expect(words("toggle-both-sides")).toBe("⌘. is yours for Previous or next parent session");
    expect(words("send-feedback")).toBe("");
    expect(end("parent-session")).toBe("Was ⌘[ | Turn on | Was ⌘] | Reset | Chats | Off⌘.");
    await click(row("toggle-sidebar").querySelector("button")!);
    expect(listed()).toEqual(["send-feedback", "toggle-both-sides", "parent-session"]);
    expect(tabs()).toContain("Changed 3");
    await click(button("General"));
    expect(end("search-files")).toBe("⌘P");
  });

  it("resets everything at once, and Undo brings it back", async () => {
    // Each has the other's keys: one by one they would ask.
    const own: ShortcutChanges = {
      "search-files": { keys: "⇧⌘O", code: "KeyO" },
      "open-folder": { keys: "⌘P", code: "KeyP" },
      "send-feedback": { keys: "⌃⌘F", code: "KeyF", off: true },
    };
    await open(own);
    await click(button("Reset all"));
    expect(saved).toEqual({});
    expect(end("search-files")).toBe("⌘P");
    expect(list()!.textContent).toContain("3 shortcuts reset");
    expect(status()).toBe("3 shortcuts reset");
    expect(button("Reset all").disabled).toBe(true);
    expect(document.activeElement).toBe(search());
    // It can still be undone after a look at another row, at another app, and when saving it fails once.
    await click(item("search-files"));
    await press(...O);
    expect(message("search-files")).toContain("Open folder");
    await press("Escape", "Escape");
    await click(item("search-files"));
    await press("Meta", "MetaLeft", { metaKey: true });
    await act(async () => { window.dispatchEvent(new Event("blur")); });
    expect(status()).toContain("Zeros got only ⌘.");
    expect(list()!.textContent).toContain("3 shortcuts reset");
    fails = true;
    await click(button("Undo"));
    expect(status()).toBe("Couldn't save the shortcuts.");
    fails = false;
    await click(button("Undo"));
    expect(saved).toEqual(own);
    expect(status()).toBe("Undone.");
    expect(tabs()).toContain("Changed 3");
    expect(button("Undo")).toBeUndefined();
  });

  it("counts a row with two sets of keys once", async () => {
    await open({ "parent-session": { off: true }, "parent-session.2": { off: true } });
    await click(button("Changed 1"));
    await click(button("Reset all"));
    expect(status()).toBe("1 shortcut reset");
  });

  it("takes a double-click as one click, and gives the arrow keys and Return back to the rows", async () => {
    await open({ "search-files": { off: true }, "open-folder": { off: true } });
    await click(button("Changed 2"));
    for (const target of [row(listed()[0]!).querySelector("button")!, item(listed()[0]!)]) {
      await act(async () => { target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 })); });
    }
    expect(tabs()).toContain("Changed 2");
    expect(document.querySelector("[data-shortcut-waiting]")).toBeNull();
    await act(async () => { button("Reset all").focus(); });
    await press("ArrowDown", "ArrowDown");
    expect(document.activeElement).toBe(search());
    expect(lit()).toHaveLength(1);
  });

  it("ends a change that waits, and keeps everything when it can't save", async () => {
    await open({ "search-files": { off: true } });
    await click(item("open-folder"));
    fails = true;
    await click(button("Reset all"));
    expect(document.querySelector("[data-shortcut-waiting]")).toBeNull();
    expect(list()!.textContent).toContain("Couldn't save the shortcut.");
    expect(tabs()).toContain("Changed 1");
    fails = false;
    await click(button("Reset all"));
    expect(list()!.textContent).toContain("1 shortcut reset");
  });

  it("lights the row that takes the place of one that was reset", async () => {
    await open({ "search-files": { off: true }, "open-folder": { off: true }, "send-feedback": { off: true } });
    await click(button("Changed 3"));
    const [, second, third] = listed();
    await point(second!);
    await click(row(second!).querySelector("button")!);
    expect(lit()).toEqual([third]);
    await click(row(third!).querySelector("button")!);
    expect(lit()).toEqual([listed()[0]]);
  });

  it("steps aside while searching", async () => {
    await open({ "search-files": { off: true } });
    await type("files");
    expect(button("Reset all")).toBeUndefined();
    expect(tabs()).toEqual([]);
  });
});

it("finds a shortcut by the keys it has now", async () => {
  await open({ "search-files": { keys: "⌃⌘P", code: "KeyP" } });
  await press(...P);
  expect(search().value).toBe("⌃⌘P");
  expect(document.querySelectorAll("[cmdk-item]")).toHaveLength(1);
  await press("p", "KeyP", { metaKey: true });
  expect(list()!.textContent).toContain("Nothing uses ⌘P.");
});

it("is only read outside the Mac app", async () => {
  Object.assign(window, { __ZEROS_NATIVE__: undefined });
  await act(async () => { root.render(createElement(App)); });
  await point("search-files");
  await click(item("search-files"));
  expect(end("search-files")).not.toContain("Change");
  expect(end("quit")).toBe("⌘Q");
  expect(document.querySelector("[data-shortcut-waiting]")).toBeNull();
  expect(button("Changed")).toBeUndefined();
  expect(button("Reset all")).toBeUndefined();
});
