import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IpcMainInvokeEvent } from "electron";
import { expect, it, vi } from "vitest";
import { FILE_MEDIA_CHUNK_BYTES } from "@zeros/protocol/file-media";
import { closeFileMediaSource, downloadWindowFileMedia, openFileMediaSource, replyFileMediaRange } from "../file-media-protocol";

const { showSaveDialog, win } = vi.hoisted(() => ({
  showSaveDialog: vi.fn(),
  win: { webContents: { id: 1, mainFrame: {}, on: vi.fn(), once: vi.fn(), send: vi.fn() } },
}));
vi.mock("electron", () => ({ BrowserWindow: { fromWebContents: () => win }, dialog: { showSaveDialog } }));
const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame } as unknown as IpcMainInvokeEvent;
const save = (url: string) => downloadWindowFileMedia(win as unknown as Electron.BrowserWindow, url, "clip.mp4");

it("counts open save dialogs and refuses a third download with its own code", async () => {
  const sourceId = randomUUID();
  const url = openFileMediaSource({ sourceId, mimeType: "video/mp4", bytes: 10 }, event);
  let cancel!: () => void;
  showSaveDialog.mockReturnValue(new Promise(resolve => { cancel = () => resolve({ canceled: true }); }));
  const first = save(url), second = save(url);
  try {
    await expect(save(url)).rejects.toMatchObject({ code: "downloadLimit" });
    expect(showSaveDialog).toHaveBeenCalledTimes(2);
  } finally {
    cancel();
    expect(await Promise.all([first, second])).toEqual([null, null]);
    closeFileMediaSource({ sourceId }, event);
  }
});

it("removes the hidden partial file on closing a download during the second read", async () => {
  const folder = await mkdtemp(join(tmpdir(), "file-save-"));
  const sourceId = randomUUID();
  const url = openFileMediaSource({ sourceId, mimeType: "video/mp4", bytes: FILE_MEDIA_CHUNK_BYTES + 1 }, event);
  showSaveDialog.mockResolvedValue({ canceled: false, filePath: join(folder, "clip.mp4") });
  win.webContents.send.mockImplementation((_channel, { payload }) => {
    if (payload.offset) closeFileMediaSource({ sourceId }, event);
    replyFileMediaRange({ requestId: payload.requestId, base64: Buffer.alloc(payload.length).toString("base64") }, event);
  });
  try {
    await expect(save(url)).rejects.toThrow("cancelled");
    expect(await readdir(folder)).toEqual([]);
  } finally {
    closeFileMediaSource({ sourceId }, event);
    await rm(folder, { recursive: true, force: true });
  }
});
