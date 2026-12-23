import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync, type PathOrFileDescriptor } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { PrivateFileError, readPrivateFile, writePrivateFile } from "../private-file";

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

// The profile's access list has its own Windows tests.
const deps = { windowsStorage: () => undefined } as never;
const dirs: string[] = [];
afterEach(() => {
  disk.full = false;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it.each([true, false])("leaves the old file and nothing else when the disk fills (exclusive: %s)", exclusive => {
  const root = mkdtempSync(join(tmpdir(), "private-file-"));
  dirs.push(root);
  if (!exclusive) writePrivateFile(root, "record", "old", { exclusive: true }, deps);
  disk.full = true;
  expect(() => writePrivateFile(root, "record", "new", { exclusive }, deps)).toThrow("no space left");
  expect(readdirSync(root)).toEqual(exclusive ? [] : ["record"]);
  disk.full = false;
  expect(writePrivateFile(root, "record", "new", { exclusive }, deps)).toBe("written");
  expect(readdirSync(root)).toEqual(["record"]);
  expect(readPrivateFile(root, "record", 64, deps)).toBe("new");
  expect(readFileSync(join(root, "record"), "utf8")).toBe("new");
});

it("lets the file be replaced or removed while Windows checks who may read it, and then says what is there", () => {
  const root = mkdtempSync(join(tmpdir(), "private-file-"));
  dirs.push(root);
  writePrivateFile(root, "record", "old", { exclusive: true }, deps);
  const next = join(root, "next"), during = (change: () => void) => {
    let checks = 0;
    return readPrivateFile(root, "record", 64, { platform: "win32", pause() {}, windowsStorage: () => { if (!checks++) change(); } });
  };
  // On Windows both fail while anybody has the file open.
  expect(during(() => { writeFileSync(next, "new", { mode: 0o600 }); renameSync(next, join(root, "record")); })).toBe("new");
  expect(during(() => unlinkSync(join(root, "record")))).toBeNull();
});

it("still refuses a file that Windows finds others may read", () => {
  const root = mkdtempSync(join(tmpdir(), "private-file-"));
  dirs.push(root);
  writePrivateFile(root, "record", "old", { exclusive: true }, deps);
  expect(() => readPrivateFile(root, "record", 64, { platform: "win32", windowsStorage: () => { throw new Error("others may read it"); } })).toThrow(PrivateFileError);
});
