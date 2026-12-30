import { EventEmitter } from "node:events";
import type { BrowserWindow, Input } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ emitEvent: vi.fn(), waits: false, changes: {} as Record<string, unknown>, field: false as unknown }));
vi.mock("electron", () => ({ webFrameMain: { fromId: () => null } }));
vi.mock("../ipc/events", () => ({ emitEvent: mocks.emitEvent }));
vi.mock("../shortcut-recording", () => ({ waitsForShortcut: () => mocks.waits, watchShortcutRecording: () => {} }));
vi.mock("../window-command", () => ({ runWindowCommand: () => {} }));
vi.mock("../shortcuts-store", async () => {
  const { resolveShortcuts } = await vi.importActual<typeof import("../../shared/shortcut-changes")>("../../shared/shortcut-changes");
  return { shortcutStates: () => resolveShortcuts(mocks.changes as never) };
});

import { htmlFrameName } from "../../shared/html-frame-name";
import { guardHtmlFrames } from "../html-frames";
import { listenForAnnotateKey } from "../html-frame-keys";
import { guardWindowKeys } from "../window-keys";

const CARD = htmlFrameName("card", "b2"), FILE = htmlFrameName("file", "a1");
interface Frame { name: string; frameTreeNodeId: number; parent: Frame | null; framesInSubtree: Frame[]; executeJavaScript: (script: string) => Promise<unknown> }
let id = 0;
const frame = (name: string, parent: Frame | null): Frame => ({ name, parent, frameTreeNodeId: ++id, framesInSubtree: [], executeJavaScript: async () => mocks.field });

function app() {
  const mainFrame = frame("", null);
  const contents = Object.assign(new EventEmitter(), { mainFrame, focusedFrame: mainFrame as Frame | null });
  const win = { webContents: contents } as unknown as BrowserWindow;
  guardHtmlFrames(contents as never, () => {});
  listenForAnnotateKey(win);
  const add = (name: string, parent = mainFrame) => {
    const made = frame(name, parent);
    mainFrame.framesInSubtree.push(made);
    contents.emit("frame-created", {}, { frame: made });
    return made;
  };
  /** The frames that heard of this press. */
  const press = async (at: Frame | null, input: Partial<Input> = {}) => {
    contents.focusedFrame = at;
    mocks.emitEvent.mockClear();
    const preventDefault = vi.fn();
    contents.emit("before-input-event", { preventDefault }, { type: "keyDown", key: "D", code: "KeyD", meta: true, control: false, alt: false, shift: true, isAutoRepeat: false, isComposing: false, ...input });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(preventDefault).not.toHaveBeenCalled();
    return mocks.emitEvent.mock.calls.map(([event, payload]) => { expect(event).toBe("html-frame-toggle-annotate"); return (payload as { frameName: string }).frameName; });
  };
  return { mainFrame, add, press, contents, win };
}

afterEach(() => { Object.assign(mocks, { waits: false, changes: {}, field: false }); });

describe("⇧⌘D in the page of an HTML file or artifact", () => {
  it("is told to the app with the name the app gave the frame, also from a frame inside it", async () => {
    const { add, press } = app(), card = add(CARD), file = add(FILE);
    expect(await press(card)).toEqual([CARD]);
    expect(await press(file)).toEqual([FILE]);
    expect(await press(add("", card))).toEqual([CARD]);
    // A page can rename itself.
    card.name = FILE;
    expect(await press(card)).toEqual([CARD]);
  });

  it("is nobody else's: the app reads its own, and a page of the Browser says so itself", async () => {
    const { add, press, mainFrame } = app();
    add(CARD);
    expect(await press(mainFrame)).toEqual([]);
    expect(await press(null)).toEqual([]);
    expect(await press(add("zeros-browser-tab-1"))).toEqual([]);
    // Nor of a page that calls itself one.
    expect(await press(add(CARD, add("zeros-browser-tab-2")))).toEqual([]);
  });

  it("counts once, with ⌘ or Control, and only this press", async () => {
    const { add, press } = app(), card = add(CARD);
    expect(await press(card, { meta: false, control: true })).toEqual([CARD]);
    for (const other of [{ type: "keyUp" }, { isAutoRepeat: true }, { isComposing: true }, { shift: false }, { alt: true }, { meta: false }, { key: "E", code: "KeyE" }] as const)
      expect(await press(card, other), JSON.stringify(other)).toEqual([]);
    expect(await press(card, { key: "В", code: "KeyD" })).toEqual([CARD]);
  });

  it("goes by the keys the person chose, or none, and waits while they choose", async () => {
    const { add, press } = app(), card = add(CARD);
    mocks.changes = { "browser-design-mode": { keys: "⌥⌘J", code: "KeyJ" } };
    expect(await press(card)).toEqual([]);
    expect(await press(card, { key: "∆", code: "KeyJ", alt: true, shift: false })).toEqual([CARD]);
    expect(await press(card, { key: "∆", code: "KeyJ", alt: true, shift: false, meta: false, control: true })).toEqual([]);
    mocks.changes = { "browser-design-mode": { off: true } };
    expect(await press(card)).toEqual([]);
    mocks.changes = {};
    mocks.waits = true;
    expect(await press(card)).toEqual([]);
  });

  it.each([["darwin", { meta: true, control: false }], ["linux", { meta: false, control: true }]] as const)("on %s, is told once when it is a key that the window is told of itself", async (platform, held) => {
    const before = process.platform;
    Object.defineProperty(process, "platform", { value: platform });
    try {
      const { contents, win, add } = app(), card = add(CARD);
      guardWindowKeys(win);
      contents.focusedFrame = card;
      const told = async (keys: string, input: Partial<Input> = {}) => {
        mocks.changes = { "browser-design-mode": { keys, code: "KeyR" } };
        mocks.emitEvent.mockClear();
        contents.emit("before-input-event", { preventDefault: () => {} }, { type: "keyDown", key: "r", code: "KeyR", alt: false, shift: false, isAutoRepeat: false, isComposing: false, ...held, ...input });
        await new Promise(resolve => setTimeout(resolve, 0));
        return mocks.emitEvent.mock.calls.map(([event]) => event);
      };
      const [plain, shifted] = platform === "darwin" ? ["⌘R", "⇧⌘R"] : ["⌃R", "⌃⇧R"];
      expect(await told(plain)).toEqual(["shortcut-pressed"]);
      // This one it only keeps from the page.
      expect(await told(shifted, { key: "R", shift: true })).toEqual(["html-frame-toggle-annotate"]);
    } finally {
      Object.defineProperty(process, "platform", { value: before });
    }
  });

  it("counts only if that page still has the keyboard when it has answered, and nobody chooses keys", async () => {
    const { add, press, contents, mainFrame } = app(), card = add(CARD), inside = add("", card);
    /** What happens while the page looks for its field. */
    const during = (happens: () => void) => { card.executeJavaScript = async () => { await Promise.resolve(); happens(); return false; }; };
    during(() => { contents.focusedFrame = mainFrame; });
    expect(await press(card)).toEqual([]);
    during(() => { contents.focusedFrame = add(FILE); });
    expect(await press(card)).toEqual([]);
    during(() => { mocks.waits = true; });
    expect(await press(card)).toEqual([]);
    mocks.waits = false;
    during(() => { contents.focusedFrame = inside; });
    expect(await press(card)).toEqual([CARD]);
  });

  it("stays with a text field of the page, and a page that answers anything else can't stop or start it", async () => {
    const { add, press } = app(), card = add(CARD);
    mocks.field = true;
    expect(await press(card)).toEqual([]);
    mocks.field = { then: "anything" };
    expect(await press(card)).toEqual([CARD]);
    card.executeJavaScript = async () => { throw new Error("gone"); };
    expect(await press(card)).toEqual([]);
  });
});
