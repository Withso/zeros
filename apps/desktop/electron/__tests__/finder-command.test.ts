import path from "node:path";
import os from "node:os";
import { lstatSync, existsSync, realpathSync, mkdtempSync, readlinkSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";

const shell = vi.hoisted(() => ({
  openPath: vi.fn(async () => ""),
  showItemInFolder: vi.fn(),
}));
const execFile = vi.hoisted(() => vi.fn((
  program: string, _args: string[], _options: unknown,
  callback: (error: null, stdout: string, stderr: string) => void,
) => callback(null, program === "/usr/bin/osascript" ? "false\n" : "", "")));
vi.mock("electron", () => ({ shell }));
vi.mock("node:child_process", () => ({ execFile, spawn: vi.fn() }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    lstatSync: vi.fn(fs.lstatSync),
    readlinkSync: vi.fn(fs.readlinkSync),
    existsSync: vi.fn(fs.existsSync),
    realpathSync: vi.fn(fs.realpathSync),
  };
});

import { revealInFinder } from "../ipc/commands/shell";

it("reveals files and directories in Finder unless explicitly asked to open", async () => {
  const file = fileURLToPath(import.meta.url);
  await revealInFinder({ path: path.dirname(file) }, {} as never);
  await revealInFinder({ path: file }, {} as never);
  expect(execFile).not.toHaveBeenCalled();
  expect(shell.showItemInFolder.mock.calls).toEqual([[path.dirname(file)], [file]]);
});

it("opens an explicitly requested directory in system Finder", async () => {
  const folder = path.dirname(fileURLToPath(import.meta.url));
  await revealInFinder({ path: folder, open: true }, {} as never);
  expect(execFile).toHaveBeenLastCalledWith(
    "/usr/bin/open",
    ["-a", "/System/Library/CoreServices/Finder.app", "--", folder],
    expect.any(Object),
    expect.any(Function),
  );
  expect(shell.openPath).not.toHaveBeenCalled();
});

it("expands home paths when revealing a file or folder", async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), "zeros-finder-test-"));
  const home = vi.spyOn(os, "homedir").mockReturnValue(path.dirname(folder));
  try {
    await revealInFinder({ path: `~/${path.basename(folder)}` }, {} as never);
    expect(shell.showItemInFolder).toHaveBeenLastCalledWith(folder);
  } finally {
    home.mockRestore();
    rmSync(folder, { recursive: true });
  }
});

it.each(["//net/share/a.png", "/Network/share/a.png", "/tmp/../net/a.png", "~/../notes.md"])(
  "rejects network and traversal paths before Finder reveal (%s)", async (path) => {
    shell.showItemInFolder.mockClear();
    vi.mocked(existsSync).mockClear();
    vi.mocked(realpathSync).mockClear();
    await expect(revealInFinder({ path }, {} as never)).rejects.toThrow(/Finder/);
    expect(shell.showItemInFolder).not.toHaveBeenCalled();
    expect(existsSync).not.toHaveBeenCalledWith(path);
    expect(realpathSync).not.toHaveBeenCalledWith(path);
  },
);

const externalFile = "/Volumes/External Disk/worktree/image.png";

it.each([
  ["/net/share/report.txt", false],
  ["/Volumes/Unavailable/report.txt", false],
  ["/net/share/workspace", true],
  ["/Volumes/Unavailable/workspace", true],
])("rejects an unavailable symlink target before following it (%s, open %s)", async (target, open) => {
  const link = "/tmp/zeros-finder-link";
  vi.mocked(lstatSync).mockImplementation((entry) => entry === link
    ? { isSymbolicLink: () => true } as ReturnType<typeof lstatSync>
    : entry === "/tmp" ? { isSymbolicLink: () => false } as ReturnType<typeof lstatSync> : undefined);
  vi.mocked(readlinkSync).mockReturnValue(target);
  vi.mocked(existsSync).mockClear();
  vi.mocked(realpathSync).mockClear();
  try {
    await expect(revealInFinder({ path: link, open }, {} as never)).rejects.toThrow(/automount|mounted volume/);
    expect(existsSync).not.toHaveBeenCalledWith(link);
    expect(realpathSync).not.toHaveBeenCalledWith(link);
  } finally {
    vi.mocked(lstatSync).mockReset();
    vi.mocked(readlinkSync).mockReset();
  }
});

function mockVolume(dev: number) {
  vi.mocked(lstatSync).mockImplementation((entry) =>
    ({ dev: entry === "/Volumes" ? 10 : dev, isDirectory: () => true, isSymbolicLink: () => false }) as ReturnType<typeof lstatSync>);
}

it("reveals a file on an already mounted volume", async () => {
  mockVolume(20);
  try {
    await revealInFinder({ path: externalFile }, {} as never);
    expect(lstatSync).toHaveBeenCalledWith("/Volumes/External Disk", { throwIfNoEntry: false });
    expect(shell.showItemInFolder).toHaveBeenLastCalledWith(externalFile);
  } finally {
    vi.mocked(lstatSync).mockReset();
  }
});

it("opens a workspace through the startup disk alias", async () => {
  const folder = path.dirname(fileURLToPath(import.meta.url));
  const mount = "/Volumes/Macintosh HD";
  const alias = `${mount}${folder}`;
  const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");
  vi.mocked(lstatSync).mockImplementation((entry, options) => {
    if (entry === mount)
      return { isDirectory: () => false, isSymbolicLink: () => true } as ReturnType<typeof lstatSync>;
    if (entry === "/Volumes") return actualFs.lstatSync("/");
    return actualFs.lstatSync(entry, options);
  });
  vi.mocked(readlinkSync).mockImplementation((entry, options) =>
    entry === mount ? "/" : actualFs.readlinkSync(entry, options));
  vi.mocked(realpathSync).mockImplementation((entry, options) =>
    actualFs.realpathSync(entry === alias ? folder : entry, options));
  try {
    await revealInFinder({ path: alias, open: true }, {} as never);
    expect(execFile).toHaveBeenLastCalledWith(
      "/usr/bin/open",
      ["-a", "/System/Library/CoreServices/Finder.app", "--", actualFs.realpathSync(folder)],
      expect.any(Object),
      expect.any(Function),
    );
  } finally {
    vi.mocked(lstatSync).mockReset();
    vi.mocked(readlinkSync).mockReset();
    vi.mocked(realpathSync).mockReset();
  }
});

it.each(["missing", "unmounted", "symlink"])("refuses a %s volume before probing the file", async (state) => {
  shell.showItemInFolder.mockClear();
  vi.mocked(existsSync).mockClear();
  vi.mocked(realpathSync).mockClear();
  if (state === "missing") vi.mocked(lstatSync).mockReturnValueOnce(undefined);
  else if (state === "symlink")
    vi.mocked(lstatSync).mockReturnValueOnce({
      isDirectory: () => false,
      isSymbolicLink: () => true,
    } as ReturnType<typeof lstatSync>);
  else mockVolume(10);
  if (state === "symlink") vi.mocked(readlinkSync).mockReturnValueOnce("/net/unavailable");
  try {
    await expect(revealInFinder({ path: externalFile }, {} as never)).rejects.toThrow(/mounted volume/i);
    expect(existsSync).not.toHaveBeenCalledWith(externalFile);
    expect(realpathSync).not.toHaveBeenCalledWith(externalFile);
    expect(shell.showItemInFolder).not.toHaveBeenCalled();
  } finally {
    vi.mocked(lstatSync).mockReset();
    vi.mocked(readlinkSync).mockReset();
  }
});

it("refuses package directories and relative paths on the open path", async () => {
  const folder = path.dirname(fileURLToPath(import.meta.url));
  execFile.mockImplementationOnce((_program, _args, _options, callback) => callback(null, "true\n", ""));
  await expect(revealInFinder({ path: folder, open: true }, {} as never)).rejects.toThrow(/package/i);
  await expect(revealInFinder({ path: ".", open: true }, {} as never)).rejects.toThrow(/absolute/i);
});
