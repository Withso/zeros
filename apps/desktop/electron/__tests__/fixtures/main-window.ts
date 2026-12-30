import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { vi } from "vitest";
import { LISTENING_CHANNEL } from "../../ipc/window-requests";

let pages = 0;

/** A window as events.ts sees it. `page()` is a page that loaded: it returns what its preload says it listens for. */
export function windowStub() {
  let loading = false;
  const mainFrame = {};
  const contents = Object.assign(new EventEmitter(), {
    send: vi.fn(), focus: vi.fn(), isDestroyed: () => false, isLoadingMainFrame: () => loading, mainFrame,
  });
  const page = (senderFrame: object = mainFrame) => {
    const id = ++pages;
    return (on: string[], off: string[] = []) => contents.emit("ipc-message", { senderFrame }, LISTENING_CHANNEL, { page: id, on, off });
  };
  const screen = { isDestroyed: vi.fn(() => false), isVisible: vi.fn(() => true), isMinimized: vi.fn(() => false), focus: vi.fn() };
  const win = Object.assign(new EventEmitter(), { webContents: contents, ...screen });
  const leave = () => {
    loading = true;
    contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  };
  /** The app stops the page from leaving. While a frame still loads, no event says so. */
  const blockedLeave = () => { leave(); loading = false; };
  const sent = () => contents.send.mock.calls.map(([, envelope]) => envelope as { name: string; payload: unknown });
  return { win: win as unknown as BrowserWindow, screen, contents, page, leave, blockedLeave, sent, close: () => win.emit("closed") };
}
