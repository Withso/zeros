import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserWindow } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { openPath } = vi.hoisted(() => ({ openPath: vi.fn(async () => "") }));
vi.mock("electron", () => ({ shell: { openPath } }));

import { installMediaSaveNotices, openMediaFile, openSavedMedia, recordSavedMedia } from "../media-saves";

function appWindow() {
  const webContents = Object.assign(new EventEmitter(), { session: new EventEmitter(), send: vi.fn() });
  const win = { webContents, isDestroyed: () => false } as unknown as BrowserWindow;
  return { win, webContents };
}

function download(savePath: string) {
  return Object.assign(new EventEmitter(), { getSavePath: () => savePath });
}

const folder = mkdtempSync(join(tmpdir(), "zeros-media-saves-"));
const image = join(folder, "shot.png");
const script = join(folder, "run.command");
writeFileSync(image, "png");
writeFileSync(script, "echo");

describe("saved media notices", () => {
  beforeEach(() => vi.clearAllMocks());

  it("reports only the app window's completed downloads", () => {
    const { win, webContents } = appWindow();
    const app = {}, tab = {};
    installMediaSaveNotices(win, (_item, _contents, frame) => frame === app);
    for (const [sender, frame, state] of [
      [webContents, app, "completed"], [webContents, app, "cancelled"], [{}, app, "completed"],
      // A page in a Browser tab has a card of its own.
      [webContents, tab, "completed"],
    ] as const) {
      const item = download(image);
      webContents.session.emit("will-download", {}, item, sender, frame);
      item.emit("done", {}, state);
    }
    expect(webContents.send.mock.calls).toEqual([["zeros:event", { name: "media-saved", payload: { path: image } }]]);
    webContents.emit("destroyed");
    expect(webContents.session.listenerCount("will-download")).toBe(0);
  });

  it("opens a saved copy only after this window saved it", async () => {
    const other = join(folder, "other.png");
    writeFileSync(other, "png");
    await expect(openSavedMedia(other)).rejects.toThrow("Save this file first.");
    await expect(openSavedMedia(undefined)).rejects.toThrow();
    recordSavedMedia(appWindow().win, other);
    await openSavedMedia(other);
    expect(openPath).toHaveBeenCalledExactlyOnceWith(other);
  });

  it("opens images and videos, never other files", async () => {
    await openMediaFile(image);
    expect(openPath).toHaveBeenCalledExactlyOnceWith(image);
    await expect(openMediaFile(script)).rejects.toThrow("Only images and videos open here.");
    await expect(openMediaFile(folder)).rejects.toThrow();
    expect(openPath).toHaveBeenCalledTimes(1);
  });
});
