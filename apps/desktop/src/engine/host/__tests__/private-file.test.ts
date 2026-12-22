import { mkdtempSync, readdirSync, readFileSync, rmSync, type PathOrFileDescriptor } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { readPrivateFile, writePrivateFile } from "../private-file";

const disk = vi.hoisted(() => ({ full: false }));
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, writeFileSync: (file: PathOrFileDescriptor, text: string) => {
    if (!disk.full) return fs.writeFileSync(file, text);
    // What a full disk leaves: a short file, then the error.
    fs.writeFileSync(file, text.slice(0, 1));
    throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
  } };
});

const dirs: string[] = [];
afterEach(() => {
  disk.full = false;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it.each([true, false])("leaves the old file and nothing else when the disk fills (exclusive: %s)", exclusive => {
  const root = mkdtempSync(join(tmpdir(), "private-file-"));
  dirs.push(root);
  if (!exclusive) writePrivateFile(root, "record", "old", { exclusive: true });
  disk.full = true;
  expect(() => writePrivateFile(root, "record", "new", { exclusive })).toThrow("no space left");
  expect(readdirSync(root)).toEqual(exclusive ? [] : ["record"]);
  disk.full = false;
  expect(writePrivateFile(root, "record", "new", { exclusive })).toBe("written");
  expect(readdirSync(root)).toEqual(["record"]);
  if (process.platform !== "win32") expect(readPrivateFile(root, "record", 64)).toBe("new");
  expect(readFileSync(join(root, "record"), "utf8")).toBe("new");
});
