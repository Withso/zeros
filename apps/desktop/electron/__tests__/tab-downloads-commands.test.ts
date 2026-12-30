import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({
  dialog: { showOpenDialog: vi.fn() },
  shell: { showItemInFolder: vi.fn() },
}));
vi.mock("electron", () => electron);
const table = vi.hoisted(() => new Map<string, (args: Record<string, unknown>, event: unknown) => unknown>());
vi.mock("../ipc/router", () => ({ setCommand: (name: string, handler: never) => table.set(name, handler) }));

import { registerTabDownloadCommands } from "../ipc/tab-downloads";

const contents = Object.assign(new EventEmitter(), { session: {}, mainFrame: {} });
const win = Object.assign(new EventEmitter(), { webContents: contents, isDestroyed: () => false });
const tabs = {
  watchSession: vi.fn(), watchWindow: vi.fn(), open: vi.fn(() => []), answer: vi.fn(() => true), stop: vi.fn(() => true),
  savedPath: vi.fn((id: string) => (id === "download-1" ? "/Users/person/Downloads/report.csv" : null)),
  closeTabs: vi.fn(), closeAll: vi.fn(), awaitWindow: vi.fn(),
};
const setting = {
  read: vi.fn(async () => ({ permission: "ask", folder: "/Users/person/Downloads" })),
  shown: vi.fn(async () => ({ permission: "ask", folder: "Downloads folder" })),
  setPermission: vi.fn(async () => undefined),
  setFolder: vi.fn(async () => undefined),
};
const main = { sender: contents, senderFrame: contents.mainFrame };
const call = (name: string, args: Record<string, unknown> = {}, event: unknown = main) => table.get(name)!(args, event);

beforeEach(() => {
  vi.clearAllMocks();
  table.clear();
  contents.removeAllListeners();
  registerTabDownloadCommands({ mainWindow: win, tabs, setting } as never);
});

describe("the window's commands for downloads", () => {
  it("answer only the app's own frame, never a page in it", async () => {
    expect(table.size).toBe(8);
    for (const name of table.keys()) {
      for (const event of [{ sender: contents, senderFrame: {} }, { sender: {}, senderFrame: {} }, { sender: contents, senderFrame: null }]) {
        expect(() => call(name, { id: "download-1", allow: true, count: 1, permission: "always", frameNames: [] }, event)).toThrow();
      }
    }
    expect(tabs.answer).not.toHaveBeenCalled();
    expect(setting.setPermission).not.toHaveBeenCalled();
    expect(electron.dialog.showOpenDialog).not.toHaveBeenCalled();
  });

  it("take a folder only from the Mac's own dialog", async () => {
    electron.dialog.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] });
    await call("browser:download-folder", { folder: "/etc" });
    expect(setting.setFolder).not.toHaveBeenCalled();
    electron.dialog.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ["/Users/person/exports"] });
    expect(await call("browser:download-folder", { folder: "/etc" })).toEqual({ permission: "ask", folder: "Downloads folder" });
    expect(setting.setFolder).toHaveBeenCalledExactlyOnceWith("/Users/person/exports");
    expect(electron.dialog.showOpenDialog).toHaveBeenLastCalledWith(win, expect.objectContaining({ defaultPath: "/Users/person/Downloads" }));
  });

  it("show a file by its card's id", () => {
    expect(call("browser:download-reveal", { id: "download-1" })).toBe(true);
    expect(call("browser:download-reveal", { id: "/etc/passwd" })).toBe(false);
    expect(electron.shell.showItemInFolder).toHaveBeenCalledExactlyOnceWith("/Users/person/Downloads/report.csv");
  });

  it("refuse what they don't know", async () => {
    expect(call("browser:download-answer", { id: "download-1", allow: "yes", count: 1 })).toBe(false);
    expect(call("browser:download-answer", { id: "download-1", allow: true })).toBe(false);
    expect(call("browser:download-stop", { id: 4 })).toBe(false);
    expect(call("browser:download-tabs-closed", { frameNames: [4] })).toBe(false);
    await expect(call("browser:download-permission", { permission: "sometimes" })).rejects.toThrow();
    expect(tabs.answer).not.toHaveBeenCalled();
    expect(setting.setPermission).not.toHaveBeenCalled();
  });

  it("keep what fails while the window loads anew", () => {
    contents.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
    contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
    expect(tabs.awaitWindow).not.toHaveBeenCalled();
    contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    expect(tabs.awaitWindow).toHaveBeenCalledTimes(1);
  });

  it("watch the window's session and end its questions with it", () => {
    expect(tabs.watchSession).toHaveBeenCalledWith(contents.session);
    expect(tabs.watchWindow).toHaveBeenCalledWith(contents);
    win.emit("closed");
    expect(tabs.closeAll).toHaveBeenCalled();
  });
});
