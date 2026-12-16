import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  handle: vi.fn(),
  contents: { mainFrame: {} },
}));
vi.mock("electron", () => ({ ipcMain: { handle: mocks.handle } }));
vi.mock("../ipc/events", () => ({
  getMainWindow: () => ({ webContents: mocks.contents }),
}));

import { registerProjectFolderIpc } from "../ipc/project-folders";

let dir: string;
let folder: string;
let file: string;
beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "zeros-project-folders-"));
  folder = path.join(dir, "repo");
  file = path.join(dir, "notes.txt");
  mkdirSync(folder);
  writeFileSync(file, "notes");
  registerProjectFolderIpc();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const handler = (channel: string) =>
  mocks.handle.mock.calls.find((call) => call[0] === channel)![1] as (
    event: unknown,
    input: unknown,
  ) => Promise<unknown>;
const main = { sender: mocks.contents, senderFrame: mocks.contents.mainFrame };

it("returns a dropped item's path only when it is a folder", async () => {
  const dropped = handler("zeros:dropped-folder");
  await expect(dropped(main, folder)).resolves.toBe(folder);
  await expect(dropped(main, file)).resolves.toBeNull();
  await expect(dropped(main, path.join(dir, "missing"))).resolves.toBeNull();
  await expect(dropped(main, "repo")).resolves.toBeNull();
  await expect(dropped(main, 7)).resolves.toBeNull();
  await expect(dropped({ sender: {}, senderFrame: {} }, folder)).rejects.toThrow(/main renderer/);
});

it("keeps only recent paths that are still folders", async () => {
  const existing = handler("zeros:existing-folders");
  await expect(existing(main, [path.join(dir, "missing"), folder, file, "relative"]))
    .resolves.toEqual([folder]);
  await expect(existing(main, "not-a-list")).resolves.toEqual([]);
  await expect(existing(main, Array.from({ length: 20 }, () => folder)))
    .resolves.toHaveLength(12);
  await expect(existing({ sender: mocks.contents, senderFrame: {} }, [folder])).rejects.toThrow(/main renderer/);
});
