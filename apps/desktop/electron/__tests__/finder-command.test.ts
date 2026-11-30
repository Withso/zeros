import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";

const shell = vi.hoisted(() => ({
  openPath: vi.fn(async () => ""),
  showItemInFolder: vi.fn(),
}));
const execFile = vi.hoisted(() => vi.fn((
  _program: string, _args: string[], _options: unknown, callback: (error: null) => void,
) => callback(null)));
vi.mock("electron", () => ({ shell }));
vi.mock("node:child_process", () => ({ execFile, spawn: vi.fn() }));

import { revealInFinder } from "../ipc/commands/shell";

it("opens directories in Finder and still reveals individual files", async () => {
  const file = fileURLToPath(import.meta.url);
  await revealInFinder({ path: path.dirname(file) }, {} as never);
  expect(execFile).toHaveBeenCalledExactlyOnceWith(
    "/usr/bin/open",
    ["-a", "/System/Library/CoreServices/Finder.app", "--", path.dirname(file)],
    expect.any(Object),
    expect.any(Function),
  );
  expect(shell.openPath).not.toHaveBeenCalled();
  await revealInFinder({ path: file }, {} as never);
  expect(shell.showItemInFolder).toHaveBeenCalledExactlyOnceWith(file);
});
