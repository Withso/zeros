import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { acquireExclusiveLock, leftByPowerCut, lockOwnerState, writtenBeforeBoot } from "../exclusive-file-lock.mjs";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function fixture(content?: string, writtenMsBeforeBoot?: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-lock-"));
  dirs.push(dir);
  const file = path.join(dir, "install.lock");
  if (content !== undefined) fs.writeFileSync(file, content);
  if (writtenMsBeforeBoot !== undefined) {
    const at = new Date(Date.now() - os.uptime() * 1000 - writtenMsBeforeBoot);
    fs.utimesSync(file, at, at);
  }
  const classify = vi.fn(() => { throw new Error("not a lock this program wrote"); });
  return { dir, file, classify, acquire: () => acquireExclusiveLock({ file, classify: classify as never }) };
}

it.each(["", "\0\0\0\0"])("recovers a lock a power cut emptied before this boot (%j)", content => {
  const { dir, file, classify, acquire } = fixture(content, 60_000);
  expect(leftByPowerCut(file)).toBe(true);
  expect(lockOwnerState(file)).toBe("absent");
  const release = acquire();
  expect(classify).not.toHaveBeenCalled();
  expect(lockOwnerState(file)).toBe("live");
  release();
  expect(fs.readdirSync(dir)).toEqual([]);
});

it.each([
  ["an empty lock written since this boot", "", undefined],
  ["an empty lock from around the boot", "", 1_000],
  ["a damaged lock from before this boot", "{\"pid\":", 60_000],
])("never takes over %s", (_name, content, before) => {
  const { file, acquire } = fixture(content, before);
  expect(leftByPowerCut(file)).toBe(false);
  expect(lockOwnerState(file)).toBe("unknown");
  expect(acquire).toThrow("not a lock this program wrote");
  expect(fs.readFileSync(file, "utf8")).toBe(content);
});

it("tells a file of an earlier boot apart", () => {
  expect(writtenBeforeBoot(fixture("{}", 60_000).file)).toBe(true);
  expect(writtenBeforeBoot(fixture("{}").file)).toBe(false);
  expect(writtenBeforeBoot(path.join(fixture().dir, "missing"))).toBe(false);
});

it("puts a lock's content on the disk before its name", () => {
  const { acquire } = fixture();
  const order: string[] = [];
  const sync = fs.fsyncSync, link = fs.linkSync;
  vi.spyOn(fs, "fsyncSync").mockImplementation(fd => { order.push("sync"); sync(fd); });
  vi.spyOn(fs, "linkSync").mockImplementation((from, to) => { order.push("link"); link(from, to); });
  acquire()();
  expect(order).toEqual(["sync", "link"]);
});

it.each(["writeFileSync", "fsyncSync"] as const)("leaves nothing behind when the disk is full at %s", step => {
  const { dir, acquire } = fixture();
  vi.spyOn(fs, step).mockImplementationOnce(() => { throw Object.assign(new Error("no space left"), { code: "ENOSPC" }); });
  expect(acquire).toThrow("no space left");
  expect(fs.readdirSync(dir)).toEqual([]);
  acquire()();
});

it.each([undefined, "EPERM", "EACCES"])("takes an ended owner's place, leaving no gap where the system allows it (%s)", refused => {
  const { dir, file } = fixture(JSON.stringify({ pid: 1, token: "ended" }));
  // Another start that found no lock here would never learn which owner it follows.
  const held: boolean[] = [];
  const sync = fs.fsyncSync;
  vi.spyOn(fs, "fsyncSync").mockImplementation(fd => { held.push(fs.existsSync(file)); sync(fd); });
  if (refused) vi.spyOn(fs, "renameSync").mockImplementationOnce(() => { throw Object.assign(new Error("in use"), { code: refused }); });
  const release = acquireExclusiveLock({ file, classify: () => "stale" });
  if (!refused) expect(held).toEqual([true, true]);
  expect(lockOwnerState(file)).toBe("live");
  release();
  expect(fs.readdirSync(dir)).toEqual([]);
});
