import { EventEmitter } from "node:events";
import type { BrowserWindow, Input } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ emitEvent: vi.fn(), tellWindow: vi.fn(), pause: vi.fn() }));
vi.mock("../ipc/events", () => ({ emitEvent: mocks.emitEvent, tellWindow: mocks.tellWindow, getMainWindow: () => null }));
vi.mock("../menu", () => ({ setMenuKeysPaused: mocks.pause }));
vi.mock("../shortcuts-store", async () => {
  const { resolveShortcuts } = await vi.importActual<typeof import("../../shared/shortcut-changes")>("../../shared/shortcut-changes");
  return { shortcutStates: () => resolveShortcuts({}) };
});

import { recordShortcuts } from "../shortcut-recording";
import { guardWindowKeys } from "../window-keys";

function fakeWindow() {
  const ignore = vi.fn();
  const mainFrame = {}, contents = Object.assign(new EventEmitter(), { setIgnoreMenuShortcuts: ignore, mainFrame, focusedFrame: mainFrame as object | null });
  const win = Object.assign(new EventEmitter(), { webContents: contents, isDestroyed: () => false });
  guardWindowKeys(win as unknown as BrowserWindow);
  /** Whether the press was kept from the window. */
  const press = (input: Partial<Input>) => {
    const event = { preventDefault: vi.fn() };
    contents.emit("before-input-event", event, { ...RUN, ...input });
    return event.preventDefault.mock.calls.length > 0;
  };
  return { win: win as unknown as BrowserWindow, contents, ignore, press };
}
const RUN = { type: "keyDown", key: "r", code: "KeyR", meta: true, control: false, alt: false, shift: false, isAutoRepeat: false };
const PRESSED = { key: "r", code: "KeyR", control: false, alt: false, shift: false, meta: true };

beforeEach(() => { vi.spyOn(process, "platform", "get").mockReturnValue("darwin"); });

afterEach(() => {
  recordShortcuts(null);
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe("the window doesn't get", () => {
  it("reload keys: it only hears of ⌘R, which runs", () => {
    const { press } = fakeWindow();
    expect(press({ shift: true })).toBe(true);
    expect(press({ meta: false, control: true, shift: true })).toBe(true);
    expect(press({ control: true })).toBe(true);
    expect(press({ key: "F5", code: "F5", meta: false })).toBe(true);
    expect(mocks.emitEvent).not.toHaveBeenCalled();
    expect(press({})).toBe(true);
    expect(mocks.emitEvent).toHaveBeenCalledExactlyOnceWith("shortcut-pressed", PRESSED);
    expect(press({ meta: false })).toBe(false);
  });

  it("⌃R on a Mac only while the page of a Browser tab has the keyboard: a terminal needs it", () => {
    const { press, contents } = fakeWindow(), search = { meta: false, control: true };
    expect(press(search)).toBe(false);
    expect(press({ ...search, isAutoRepeat: true })).toBe(false);
    contents.focusedFrame = null;
    expect(press(search)).toBe(false);
    contents.focusedFrame = {};
    expect(press(search)).toBe(true);
    expect(mocks.emitEvent).not.toHaveBeenCalled();
  });

  it("⌃R on other systems: it only hears of it, and it runs", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    const { press } = fakeWindow();
    expect(press({ meta: false, control: true })).toBe(true);
    expect(mocks.emitEvent).toHaveBeenCalledExactlyOnceWith("shortcut-pressed", { ...PRESSED, meta: false, control: true });
  });

  it("the repeats of a held side key", () => {
    const { press } = fakeWindow();
    expect(press({ key: "b", code: "KeyB" })).toBe(false);
    expect(press({ key: "b", code: "KeyB", isAutoRepeat: true })).toBe(true);
  });

  it("⇧⌘F while the page of a Browser tab has the keyboard: it hears of it in words", () => {
    const { press, contents } = fakeWindow(), search = { key: "F", code: "KeyF", shift: true };
    expect(press(search)).toBe(false);
    contents.focusedFrame = null;
    expect(press(search)).toBe(false);
    contents.focusedFrame = {};
    // The menu bar runs this one there.
    expect(press({ key: "b", code: "KeyB" })).toBe(false);
    expect(mocks.tellWindow).not.toHaveBeenCalled();
    expect(press(search)).toBe(true);
    expect(press({ ...search, isAutoRepeat: true })).toBe(true);
    expect(press({ key: "f", code: "KeyF" })).toBe(false);
    expect(mocks.tellWindow).toHaveBeenCalledExactlyOnceWith("menu-app-command", { command: "search-text" }, expect.anything());
  });
});

describe("while a row waits for keys", () => {
  it("the menu lets go of its keys, and the window gets the ones Zeros swallows", () => {
    const { win, ignore, press } = fakeWindow();
    recordShortcuts(win);
    expect(ignore).toHaveBeenLastCalledWith(true);
    expect(mocks.pause).toHaveBeenLastCalledWith(true);
    expect(press({})).toBe(true);
    press({ isAutoRepeat: true });
    expect(mocks.emitEvent).toHaveBeenCalledExactlyOnceWith("shortcut-pressed", PRESSED);
    expect(press({ meta: false, control: true })).toBe(true);
    expect(mocks.emitEvent).toHaveBeenLastCalledWith("shortcut-pressed", { ...PRESSED, meta: false, control: true });
    recordShortcuts(null);
    expect(ignore).toHaveBeenLastCalledWith(false);
    expect(mocks.pause).toHaveBeenLastCalledWith(false);
    expect(press({ shift: true })).toBe(true);
    expect(mocks.emitEvent).toHaveBeenCalledTimes(2);
  });

  it.each<[string, (fake: ReturnType<typeof fakeWindow>) => void]>([
    ["another app comes to the front", ({ win }) => (win as unknown as EventEmitter).emit("blur")],
    ["the window closes", ({ win }) => (win as unknown as EventEmitter).emit("closed")],
    ["the page crashes", ({ contents }) => contents.emit("render-process-gone")],
    ["the page reloads", ({ contents }) => contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false })],
  ])("the menu gets its keys back when %s", (_, leave) => {
    const fake = fakeWindow();
    recordShortcuts(fake.win);
    leave(fake);
    expect(mocks.pause).toHaveBeenLastCalledWith(false);
  });

  it("a frame in the page may load", () => {
    const fake = fakeWindow();
    recordShortcuts(fake.win);
    fake.contents.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
    expect(mocks.pause).toHaveBeenLastCalledWith(true);
  });
});
