import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { buildFromTemplate, popup, downloadWindowFileMedia } = vi.hoisted(() => ({
  buildFromTemplate: vi.fn(),
  popup: vi.fn(),
  downloadWindowFileMedia: vi.fn(async () => true),
}));
vi.mock("electron", () => ({ Menu: { buildFromTemplate } }));
vi.mock("../edit-history", () => ({ editHistoryItem: vi.fn() }));
vi.mock("../file-media-protocol", () => ({ downloadWindowFileMedia }));

import { setupContextMenu } from "../context-menu";

function openImageMenu(srcURL: string, hasImageContents = true, mainFrame = true) {
  buildFromTemplate.mockReset().mockReturnValue({ popup });
  const webContents = Object.assign(new EventEmitter(), {
    session: new EventEmitter(),
    mainFrame: {},
    send: vi.fn(),
    isDevToolsOpened: () => false,
    copyImageAt: vi.fn(),
    downloadURL: vi.fn(),
  });
  const win = { webContents, isDestroyed: () => false } as unknown as BrowserWindow;
  setupContextMenu(win);
  webContents.emit("context-menu", {}, {
    frame: mainFrame ? webContents.mainFrame : {},
    mediaType: "image", hasImageContents, srcURL, altText: "shots/sample.png", x: 16, y: 42,
  });
  return webContents;
}

function downloadItem(url: string) {
  return Object.assign(new EventEmitter(), { getURL: () => url, setSaveDialogOptions: vi.fn() });
}

describe("native context menu over images", () => {
  beforeEach(() => vi.clearAllMocks());
  it.each([
    "data:image/png;base64,AA==",
    "blob:http://localhost:6217/1aa88f6b",
    "https://example.test/render.png",
  ])("copies the rendered image and saves its source (%s)", (url) => {
    const webContents = openImageMenu(url);
    const [copy, save] = buildFromTemplate.mock.calls[0]?.[0] ?? [];
    expect(copy?.label).toBe("Copy image");
    expect(save?.label).toBe("Save image…");
    copy.click();
    save.click();
    expect(webContents.copyImageAt).toHaveBeenCalledExactlyOnceWith(16, 42);
    expect(webContents.downloadURL).toHaveBeenCalledExactlyOnceWith(url);
  });

  it("leaves a broken image without copy or save actions", () => {
    openImageMenu("https://example.test/missing.png", false);
    expect(buildFromTemplate).not.toHaveBeenCalled();
  });

  it("omits image actions in subframes", () => {
    openImageMenu("https://example.test/sample.png", true, false);
    expect(buildFromTemplate).not.toHaveBeenCalled();
  });

  it("sends a renderer notification when a streamed image cannot be saved", async () => {
    downloadWindowFileMedia.mockRejectedValueOnce(new Error("save failed"));
    const webContents = openImageMenu("zeros-media://file/fixture");
    buildFromTemplate.mock.calls[0][0][1].click();
    await vi.waitFor(() => expect(webContents.send).toHaveBeenCalledWith(
      "zeros:event", { name: "image-save-failed" },
    ));
  });

  it.each(["interrupted", "cancelled", "completed"])(
    "only reports failure for an interrupted inline download (%s)", (state) => {
      const url = "data:image/png;base64,AA==";
      const webContents = openImageMenu(url);
      buildFromTemplate.mock.calls[0][0][1].click();
      const item = downloadItem(url);
      webContents.session.emit("will-download", {}, item, webContents);
      item.emit("done", {}, state);
      expect(webContents.send.mock.calls).toEqual(
        state === "interrupted" ? [["zeros:event", { name: "image-save-failed" }]] : [],
      );
    },
  );

  it("suggests the workspace image filename only for its own download", () => {
    const source = "data:image/png;base64,AA==";
    const url = `${source}#zeros-filename=My%20sample.png`;
    const webContents = openImageMenu(url);
    const [, save] = buildFromTemplate.mock.calls[0][0];
    save.click();
    const item = downloadItem(source);
    webContents.session.emit("will-download", {}, item, {});
    webContents.session.emit("will-download", {}, { ...item, getURL: () => "data:image/png;base64,AQ==" }, webContents);
    expect(item.setSaveDialogOptions).not.toHaveBeenCalled();
    webContents.session.emit("will-download", {}, item, webContents);
    expect(item.setSaveDialogOptions).toHaveBeenCalledExactlyOnceWith({ defaultPath: "My sample.png" });
    expect(webContents.session.listenerCount("will-download")).toBe(0);
    expect(webContents.downloadURL).toHaveBeenCalledExactlyOnceWith(source);
  });

  it.each(["%2Ftmp%2Fsample.png", "script.command", "sample%00.png"])(
    "ignores an invalid filename suggestion (%s)", (name) => {
      const url = `data:image/png;base64,AA==#zeros-filename=${name}`;
      const webContents = openImageMenu(url);
      const [, save] = buildFromTemplate.mock.calls[0][0];
      save.click();
      const item = downloadItem(url);
      webContents.session.emit("will-download", {}, item, webContents);
      expect(item.setSaveDialogOptions).not.toHaveBeenCalled();
      expect(webContents.downloadURL).toHaveBeenCalledExactlyOnceWith(url);
    },
  );

  it("uses the existing save dialog and workspace stream for Files previews", () => {
    const url = "zeros-media://file/fixture";
    const webContents = openImageMenu(url);
    const [, save] = buildFromTemplate.mock.calls[0][0];
    save.click();
    expect(downloadWindowFileMedia).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ webContents }), url, "shots/sample.png");
    expect(webContents.downloadURL).not.toHaveBeenCalled();
  });
});
