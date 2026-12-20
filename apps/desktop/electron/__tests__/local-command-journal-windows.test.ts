import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

// Every open the journal makes, passed through to the real one. A real Windows
// computer cannot open a folder, so there the POSIX half's folder flush is a stand-in.
const opened = vi.hoisted(() => [] as { path: string; flags: unknown }[]);
const windows = vi.hoisted(() => process.platform === "win32");
vi.mock("node:fs/promises", async load => {
  const real = await load<typeof import("node:fs/promises")>();
  return {
    ...real,
    open: (path: string, flags?: string | number, mode?: number) => {
      opened.push({ path: String(path), flags });
      if (windows && flags === "r") return Promise.resolve({ sync: async () => {}, close: async () => {} });
      return real.open(path, flags, mode);
    },
  };
});
const { LocalCommandJournal } = await import("../local-commands/journal");

const platform = process.platform, directories: string[] = [];
afterEach(async () => {
  Object.defineProperty(process, "platform", { value: platform });
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
  opened.length = 0;
});

it("flushes the journal file on Windows but never opens its folder, which Windows cannot flush", async () => {
  const root = await mkdtemp(join(tmpdir(), "local-command-journal-win-")); directories.push(root);
  const journal = await LocalCommandJournal.open(root, "55555555-5555-4555-8555-555555555555");
  // Each half names its platform, so the test means the same on a Windows computer.
  Object.defineProperty(process, "platform", { value: "linux" });
  await journal.begin("r-posix");
  expect(opened.map(entry => entry.flags)).toEqual(["wx", "r"]);
  opened.length = 0;
  Object.defineProperty(process, "platform", { value: "win32" });
  await journal.begin("r-windows");
  expect(opened.map(entry => entry.flags)).toEqual(["wx"]);
  expect(opened[0]!.path).toMatch(/\.tmp$/);
  const reopened = await LocalCommandJournal.open(root, "55555555-5555-4555-8555-555555555555");
  expect(reopened.state("r-windows")).toBe("prompted");
});
