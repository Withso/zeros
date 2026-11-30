import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { describe, expect, it, vi } from "vitest";

const { buildFromTemplate, popup, downloadWindowFileMedia } = vi.hoisted(() => ({
  buildFromTemplate: vi.fn(),
  popup: vi.fn(),
  downloadWindowFileMedia: vi.fn(async () => true),
}));
vi.mock("electron", () => ({ Menu: { buildFromTemplate } }));
vi.mock("../edit-history", () => ({ editHistoryItem: vi.fn() }));
vi.mock("../file-media-protocol", () => ({ downloadWindowFileMedia }));

import { setupContextMenu } from "../context-menu";

function openImageMenu(srcURL: string, hasImageContents = true) {
  buildFromTemplate.mockReset().mockReturnValue({ popup });
  const webContents = Object.assign(new EventEmitter(), {
    isDevToolsOpened: () => false,
    copyImageAt: vi.fn(),
    downloadURL: vi.fn(),
  });
  const win = { webContents, isDestroyed: () => false } as unknown as BrowserWindow;
  setupContextMenu(win);
  webContents.emit("context-menu", {}, {
    mediaType: "image", hasImageContents, srcURL, altText: "shots/sample.png", x: 16, y: 42,
  });
  return webContents;
}

describe("native context menu over images", () => {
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

  it("uses the existing save dialog and workspace stream for Files previews", () => {
    const url = "zeros-media://file/fixture";
    const webContents = openImageMenu(url);
    const [, save] = buildFromTemplate.mock.calls[0][0];
    save.click();
    expect(downloadWindowFileMedia).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ webContents }), url, "shots/sample.png");
    expect(webContents.downloadURL).not.toHaveBeenCalled();
  });
});
