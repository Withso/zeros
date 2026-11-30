import path from "node:path";
import os from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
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

it.each(["/Volumes/test/a.png", "//net/share/a.png", "/tmp/../net/a.png", "~/../notes.md"])(
  "rejects network and traversal paths before Finder reveal (%s)", async (path) => {
    shell.showItemInFolder.mockClear();
    await expect(revealInFinder({ path }, {} as never)).rejects.toThrow(/Finder/);
    expect(shell.showItemInFolder).not.toHaveBeenCalled();
  },
);

it("refuses package directories and relative paths on the open path", async () => {
  const folder = path.dirname(fileURLToPath(import.meta.url));
  execFile.mockImplementationOnce((_program, _args, _options, callback) => callback(null, "true\n", ""));
  await expect(revealInFinder({ path: folder, open: true }, {} as never)).rejects.toThrow(/package/i);
  await expect(revealInFinder({ path: ".", open: true }, {} as never)).rejects.toThrow(/absolute/i);
});
