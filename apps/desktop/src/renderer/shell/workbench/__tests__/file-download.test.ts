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
  toast: Object.assign(vi.fn(), { error: vi.fn(), dismiss: vi.fn() }),
  workspace: vi.fn(),
}));
vi.mock("@/renderer/shared/ui/primitives/elements", () => ({ toast: platform.toast }));
vi.mock("@/renderer/state/cloud-workspace-catalog", () => ({ cloudWorkspaceDocument: platform.workspace }));
vi.mock("@/renderer/platform/files", () => ({ readWorkspaceFile: platform.read }));
vi.mock("@/renderer/platform/file-media", () => ({ openWorkspaceMedia: platform.open }));
vi.mock("@/renderer/platform/runtime", () => ({
  isNativeRuntime: () => platform.native,
  nativeInvoke: platform.invoke,
}));
vi.mock("@/renderer/platform/app", () => ({
  canOpenPathLocally: (path: string) => platform.native && !path.startsWith("cloud://"),
}));

import { downloadWorkspaceFile, openWorkspaceFile, saveWorkspaceFile } from "../file-download";
import { FileNoPreviewActions } from "../tabs/file-no-preview-actions";

const LOCAL = "/Users/someone/projects/app";
const CLOUD = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const media = { mimeType: "application/octet-stream", version: "1:2:3:4:5" };

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
beforeEach(() => { platform.native = true; vi.clearAllMocks(); });
afterEach(() => {
  vi.useRealTimers();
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
    if (cwd === LOCAL) expect(lease.download).toHaveBeenCalledWith("build.zip");
    else expect(lease.download).toHaveBeenCalledWith("build.zip", expect.objectContaining({ onProgress: expect.any(Function) }));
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

describe("streamed download notices", () => {
  async function start() {
    vi.useFakeTimers();
    let resolve!: (path: string | null) => void, reject!: (error: Error) => void;
    const pending = new Promise<string | null>((accept, fail) => { resolve = accept; reject = fail; });
    const download = vi.fn((_name: string, _options: { signal: AbortSignal; onProgress(bytes: number): void }) => pending);
    platform.read.mockResolvedValue({ kind: "video", bytes: 148_000_000, media });
    platform.open.mockResolvedValue({ download, release: vi.fn() });
    const done = saveWorkspaceFile(CLOUD, "out/clip.mp4");
    await vi.advanceTimersByTimeAsync(0);
    return { resolve, reject, done, ...download.mock.calls[0][1] };
  }

  it("waits a second from the first range, updates at whole percents and stays hidden after ×", async () => {
    const task = await start();
    vi.advanceTimersByTime(5000);
    task.onProgress(64_000_000);
    vi.advanceTimersByTime(999);
    expect(platform.toast).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    const [title, options] = platform.toast.mock.calls[0];
    expect(title).toBe("Downloading clip.mp4");
    expect(options.duration).toBe(Infinity);
    root = createRoot(document.body.appendChild(document.createElement("div")));
    flushSync(() => root!.render(options.description));
    expect(document.body.textContent).toBe("64 MB of 148 MB");
    expect(document.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("43");
    task.onProgress(64_000_001);
    expect(platform.toast).toHaveBeenCalledTimes(1);
    task.onProgress(75_000_000);
    expect(platform.toast.mock.calls[1][1].id).toBe(options.id);
    options.onDismiss();
    task.onProgress(100_000_000);
    expect(platform.toast).toHaveBeenCalledTimes(2);
    expect(task.signal.aborted).toBe(false);
    task.resolve("/saved");
    await task.done;
    expect(platform.toast.error).not.toHaveBeenCalled();
  });

  it("cancels only the selected save, removes its notice and reports the other failure once", async () => {
    const first = await start(), second = await start();
    first.onProgress(1);
    second.onProgress(1);
    vi.advanceTimersByTime(1000);
    const [, a] = platform.toast.mock.calls[0], [, b] = platform.toast.mock.calls[1];
    expect(a.id).not.toBe(b.id);
    root = createRoot(document.body.appendChild(document.createElement("div")));
    flushSync(() => root!.render(a.actions));
    const button = document.querySelector("button")!;
    expect(button.textContent).toBe("Cancel");
    button.click();
    expect(first.signal.aborted).toBe(true);
    expect(second.signal.aborted).toBe(false);
    expect(platform.toast.dismiss).toHaveBeenCalledWith(a.id);
    first.resolve(null);
    second.reject(new Error("lost"));
    await Promise.all([first.done, second.done]);
    expect(platform.toast.error).toHaveBeenCalledExactlyOnceWith("Couldn't download this file.", expect.objectContaining({ description: "clip.mp4" }));
  });

  it("never flashes progress for a cancelled picker or quick save", async () => {
    const picker = await start();
    picker.resolve(null);
    await picker.done;
    const quick = await start();
    quick.onProgress(148_000_000);
    quick.resolve("/saved");
    await quick.done;
    vi.advanceTimersByTime(2000);
    expect(platform.toast).not.toHaveBeenCalled();
    expect(platform.toast.error).not.toHaveBeenCalled();
  });

  it("distinguishes the native limit from a sleeping workspace", async () => {
    const third = await start();
    third.reject(Object.assign(new Error("Two downloads are already running. Try again when one finishes."), { code: "downloadLimit" }));
    await third.done;
    expect(platform.toast.error.mock.calls[0][0]).toBe("Two downloads are already running. Try again when one finishes.");
    const task = await start();
    task.onProgress(1);
    vi.advanceTimersByTime(1000);
    platform.workspace.mockReturnValueOnce({ status: "stopped" });
    task.reject(new Error("closed"));
    await task.done;
    expect(platform.toast.error.mock.calls[1][0]).toContain("sleeping");
    expect(platform.toast.error.mock.calls[1][1].description).toBe("clip.mp4");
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
