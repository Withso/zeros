import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { buildFromTemplate, popup, downloadWindowFileMedia, writeText, openExternal } = vi.hoisted(() => ({
  buildFromTemplate: vi.fn(),
  popup: vi.fn(),
  downloadWindowFileMedia: vi.fn(async () => true),
  writeText: vi.fn(),
  openExternal: vi.fn(async () => {}),
}));
vi.mock("electron", () => ({ Menu: { buildFromTemplate }, clipboard: { writeText }, shell: { openExternal } }));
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

const send = vi.fn();

const openElsewhere = vi.fn(() => true);
function openLinkMenu(params: Record<string, unknown>, isAppUrl = (url: string) => url.startsWith("file:///app/index.html"), elsewhere = (_frame: unknown, _url: string) => false) {
  buildFromTemplate.mockReset().mockReturnValue({ popup });
  const webContents = Object.assign(new EventEmitter(), {
    session: new EventEmitter(),
    mainFrame: {},
    send,
    isDevToolsOpened: () => false,
    copyImageAt: vi.fn(),
  });
  const win = { webContents, isDestroyed: () => false } as unknown as BrowserWindow;
  setupContextMenu(win, { isAppUrl, openElsewhere: elsewhere });
  webContents.emit("context-menu", {}, { frame: webContents.mainFrame, linkURL: "", selectionText: "", mediaType: "none", x: 4, y: 8, ...params });
  return (buildFromTemplate.mock.calls[0]?.[0] ?? []) as { label?: string; role?: string; type?: string; click?: () => void }[];
}

describe("native context menu over links", () => {
  beforeEach(() => vi.clearAllMocks());

  it("opens and copies a web link", () => {
    const items = openLinkMenu({ linkURL: "https://example.test/pull/1?tab=files#top" });
    expect(items.map(item => item.label)).toEqual(["Open link", "Copy link"]);
    items[0]!.click!();
    items[1]!.click!();
    expect(openExternal).toHaveBeenCalledExactlyOnceWith("https://example.test/pull/1?tab=files#top");
    expect(writeText).toHaveBeenCalledExactlyOnceWith("https://example.test/pull/1?tab=files#top");
  });

  it.each(["http://[::1]:5173/page", "http://[::]:8000/", "http://[::ffff:7f00:1]:8000/"])("returns Open link to the owning document for %s and keeps Copy link native", url => {
    const items = openLinkMenu({ linkURL: url });
    expect(items.map(item => item.label)).toEqual(["Open link", "Copy link"]);
    items[1]!.click!();
    expect(writeText).toHaveBeenCalledExactlyOnceWith(url);
    expect(send).not.toHaveBeenCalled();
    items[0]!.click!();
    expect(openExternal).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledExactlyOnceWith("zeros:event", { name: "open-loopback-link", payload: url });
  });

  it("keeps the menu in preview frames separate from app links", () => {
    const url = "http://localhost:5173/";
    openLinkMenu({ linkURL: url, frame: {} })[0]!.click!();
    expect(openExternal).toHaveBeenCalledExactlyOnceWith(url);
    expect(send).not.toHaveBeenCalled();
  });

  it("leaves a link of a page whose workspace runs elsewhere to its tab", () => {
    const frame = {}, url = "http://localhost:5173/";
    openLinkMenu({ linkURL: url, frame }, undefined, openElsewhere)[0]!.click!();
    expect(openElsewhere).toHaveBeenCalledExactlyOnceWith(frame, url);
    expect([openExternal, send].map(call => call.mock.calls.length)).toEqual([0, 0]);
  });

  it("keeps Copy for selected text inside a link", () => {
    const items = openLinkMenu({ linkURL: "https://example.test/", selectionText: "example" });
    expect(items.map(item => item.role ?? item.type ?? item.label)).toEqual(["copy", "separator", "Open link", "Copy link"]);
  });

  it("copies an email link without offering to open it", () => {
    const items = openLinkMenu({ linkURL: "mailto:team@example.test" });
    expect(items.map(item => item.label)).toEqual(["Copy link"]);
    items[0]!.click!();
    expect(writeText).toHaveBeenCalledExactlyOnceWith("mailto:team@example.test");
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("keeps image actions on a linked image", () => {
    const items = openLinkMenu({
      linkURL: "https://example.test/full.png",
      mediaType: "image", hasImageContents: true, srcURL: "https://example.test/thumb.png",
    });
    expect(items.map(item => item.type ?? item.label)).toEqual(["Open link", "Copy link", "separator", "Copy image", "Save image…"]);
  });

  it.each([
    "file:///app/index.html#heading",
    "file:///app/docs/guide.md",
    "javascript:alert(1)",
    "zeros-media://file/fixture",
  ])("offers no link actions for an in-app or unsupported link (%s)", (linkURL) => {
    expect(openLinkMenu({ linkURL })).toEqual([]);
    expect(buildFromTemplate).not.toHaveBeenCalled();
  });

  it("treats a link resolved against the app's dev origin as in-app", () => {
    expect(openLinkMenu({ linkURL: "http://localhost:5193/docs/guide.md" }, url => url.startsWith("http://localhost:5193/"))).toEqual([]);
  });
});
