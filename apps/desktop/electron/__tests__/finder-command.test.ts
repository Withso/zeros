import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";

const shell = vi.hoisted(() => ({
  openPath: vi.fn(async () => ""),
  showItemInFolder: vi.fn(),
}));
vi.mock("electron", () => ({ shell }));

import { revealInFinder } from "../ipc/commands/shell";

it("opens directories in Finder and still reveals individual files", async () => {
  const file = fileURLToPath(import.meta.url);
  await revealInFinder({ path: path.dirname(file) }, {} as never);
  expect(shell.openPath).toHaveBeenCalledExactlyOnceWith(path.dirname(file));
  await revealInFinder({ path: file }, {} as never);
  expect(shell.showItemInFolder).toHaveBeenCalledExactlyOnceWith(file);
});
