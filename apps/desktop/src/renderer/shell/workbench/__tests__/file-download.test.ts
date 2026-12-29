// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const platform = vi.hoisted(() => ({
  read: vi.fn(),
  open: vi.fn(),
  invoke: vi.fn(async () => undefined),
  native: true,
}));
vi.mock("@/renderer/platform/files", () => ({ readWorkspaceFile: platform.read }));
vi.mock("@/renderer/platform/file-media", () => ({ openWorkspaceMedia: platform.open }));
vi.mock("@/renderer/platform/runtime", () => ({
  isNativeRuntime: () => platform.native,
  nativeInvoke: platform.invoke,
}));
vi.mock("@/renderer/platform/app", () => ({
  canOpenPathLocally: (path: string) => platform.native && !path.startsWith("cloud://"),
}));

import { downloadWorkspaceFile, openWorkspaceFile } from "../file-download";
import { FileNoPreviewActions } from "../tabs/file-no-preview-actions";

const LOCAL = "/Users/someone/projects/app";
const CLOUD = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const media = { mimeType: "application/octet-stream", version: "1:2:3:4:5" };

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
beforeEach(() => { platform.native = true; vi.clearAllMocks(); });
afterEach(() => {
  if (root) flushSync(() => root!.unmount());
  root = undefined;
  document.body.innerHTML = "";
});

describe("downloadWorkspaceFile", () => {
  it.each([["Local", LOCAL], ["cloud", CLOUD]])("streams a file with no preview from the %s runtime", async (_placement, cwd) => {
    const lease = { download: vi.fn(async () => "/tmp/build.zip" as string | null), release: vi.fn() };
    platform.read.mockResolvedValue({ kind: "binary", path: "out/build.zip", bytes: 8, media });
    platform.open.mockResolvedValue(lease);
    await expect(downloadWorkspaceFile(cwd, "out/build.zip")).resolves.toBe(true);
    expect(platform.read).toHaveBeenCalledWith(cwd, "out/build.zip", { includeVideo: true, streamMedia: true });
    expect(platform.open).toHaveBeenCalledWith({ cwd, path: "out/build.zip", bytes: 8, media });
    expect(lease.download).toHaveBeenCalledWith("build.zip");
    expect(lease.release).toHaveBeenCalledTimes(1);
  });

  it("saves text it already read, and refuses what an older runtime cannot stream", async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    Object.assign(URL, { createObjectURL: vi.fn(() => "blob:text"), revokeObjectURL: vi.fn() });
    platform.read.mockResolvedValueOnce({ kind: "text", path: "notes.txt", bytes: 3, content: "hey" });
    await expect(downloadWorkspaceFile(LOCAL, "notes.txt")).resolves.toBe(true);
    expect(click).toHaveBeenCalledTimes(1);
    platform.read.mockResolvedValueOnce({ kind: "binary", path: "build.zip", bytes: 8 });
    await expect(downloadWorkspaceFile(CLOUD, "build.zip")).rejects.toThrow("can't be downloaded");
    expect(platform.open).not.toHaveBeenCalled();
  });

  it.each([["Local", LOCAL], ["cloud", CLOUD]])("saves the bytes of a %s text file that isn't UTF-8, not its text", async (_placement, cwd) => {
    const lease = { download: vi.fn(async () => "/tmp/a.csv"), release: vi.fn() };
    const createObjectURL = vi.fn(() => "blob:text");
    Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() });
    platform.open.mockResolvedValue(lease);
    for (const encoding of ["utf-16le", "windows-1252", "unknown"]) {
      platform.read.mockResolvedValueOnce({ kind: "text", path: "a.csv", bytes: 8, content: "gr\ufffd", encoding, media });
      await expect(downloadWorkspaceFile(cwd, "a.csv")).resolves.toBe(true);
      expect(platform.open).toHaveBeenLastCalledWith({ cwd, path: "a.csv", bytes: 8, media });
      // An older runtime has no bytes to give.
      platform.read.mockResolvedValueOnce({ kind: "text", path: "a.csv", bytes: 8, content: "gr\ufffd", encoding });
      await expect(downloadWorkspaceFile(cwd, "a.csv")).rejects.toThrow("can't be downloaded");
    }
    expect(createObjectURL).not.toHaveBeenCalled();
    // This is UTF-8 that really holds the character.
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    platform.read.mockResolvedValueOnce({ kind: "text", path: "a.csv", bytes: 5, content: "gr\ufffd", encoding: "utf-8" });
    await expect(downloadWorkspaceFile(cwd, "a.csv")).resolves.toBe(true);
    expect(createObjectURL).toHaveBeenCalledTimes(1);
  });

  it("opens a Local file through the native default-app command", async () => {
    await openWorkspaceFile(LOCAL, "out/build.zip");
    expect(platform.invoke).toHaveBeenCalledWith("open_item_default", { root: { kind: "local", folder: LOCAL }, path: "out/build.zip" });
  });
});

describe("FileNoPreviewActions", () => {
  const render = (cwd: string) => {
    root ??= createRoot(document.body.appendChild(document.createElement("div")));
    flushSync(() => root!.render(h(FileNoPreviewActions, { cwd, path: "out/build.zip" })));
    return [...document.querySelectorAll("button")].map((button) => button.textContent);
  };

  it("offers Download and Open for Local, Download only for cloud", () => {
    expect(render(LOCAL)).toEqual(["Download", "Open"]);
    expect(render(CLOUD)).toEqual(["Download"]);
  });

  it("offers nothing outside the desktop app", () => {
    platform.native = false;
    expect(render(LOCAL)).toEqual([]);
  });

  it("shows Download busy until the save finishes", async () => {
    let finish!: (saved: string | null) => void;
    platform.read.mockResolvedValue({ kind: "binary", path: "out/build.zip", bytes: 8, media });
    platform.open.mockResolvedValue({ download: () => new Promise<string | null>((resolve) => { finish = resolve; }), release: vi.fn() });
    render(CLOUD);
    const button = document.querySelector("button")!;
    await act(async () => button.click());
    expect(button.getAttribute("aria-busy")).toBe("true");
    await act(async () => finish("/tmp/data.bin"));
    expect(button.hasAttribute("aria-busy")).toBe(false);
  });
});
