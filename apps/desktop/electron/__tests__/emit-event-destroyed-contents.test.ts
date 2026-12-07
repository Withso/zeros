import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { beforeEach, expect, it, vi } from "vitest";

/** Electron destroys a window's WebContents before the window reports itself destroyed; `send` throws in between. */
function windowStub() {
  const state = { contentsDestroyed: false };
  const send = vi.fn(() => { if (state.contentsDestroyed) throw new TypeError("Object has been destroyed"); });
  const webContents = Object.assign(new EventEmitter(), { send, isDestroyed: () => state.contentsDestroyed });
  return { state, win: Object.assign(new EventEmitter(), { webContents, isDestroyed: () => false }) };
}

beforeEach(() => { vi.resetModules(); vi.useRealTimers(); });

it("drops an event emitted while the window's WebContents is already destroyed", async () => {
  const events = await import("../ipc/events");
  const { state, win } = windowStub();
  events.setMainWindow(win as unknown as BrowserWindow);
  events.emitEvent("cloud-account-live", {});
  expect(win.webContents.send).toHaveBeenCalledOnce();
  state.contentsDestroyed = true;
  // A WebContents "destroyed" listener (the account stream dropping that window's follow set) emits from here.
  expect(() => events.emitEvent("cloud-account-live", {})).not.toThrow();
  expect(win.webContents.send).toHaveBeenCalledOnce();
});

it("does not flush buffered cold-launch events into a destroyed WebContents", async () => {
  vi.useFakeTimers();
  const events = await import("../ipc/events");
  events.emitEvent("deep-link", "zeros://x");
  const { state, win } = windowStub();
  events.setMainWindow(win as unknown as BrowserWindow);
  win.webContents.emit("did-finish-load");
  state.contentsDestroyed = true;
  expect(() => vi.runAllTimers()).not.toThrow();
  expect(win.webContents.send).not.toHaveBeenCalled();
});
