import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { moveToFreeName, renamePatiently } from "../move-folder";
import { onWindows, windowsOnly } from "./profile-fixtures";

function finished() {
  const parent = realpathSync.native(mkdtempSync(join(tmpdir(), "zeros-move-"))), from = join(parent, "draft"), to = join(parent, "web");
  onTestFinished(() => rmSync(parent, { recursive: true, force: true, maxRetries: 10 }));
  mkdirSync(from);
  writeFileSync(join(from, "a"), "new");
  return { parent, from, to };
}
const refused = (code: string) => () => { throw Object.assign(new Error(code), { code }); };

// Windows' way works on every system, the other one doesn't work on Windows.
describe.each([["Windows", true], ["Mac and Linux", false]].slice(0, onWindows ? 1 : 2) as Array<[string, boolean]>)("a finished folder on %s", (_, windows) => {
  it("takes a free name, and none that is there, not even an empty folder's", () => {
    const { parent, from, to } = finished();
    mkdirSync(to);
    expect(() => moveToFreeName(from, to, windows)).toThrow(expect.objectContaining({ code: "EEXIST", path: to }));
    expect([readdirSync(parent).sort(), readdirSync(to)]).toEqual([["draft", "web"], []]);
    rmSync(to, { recursive: true });
    moveToFreeName(from, to, windows);
    expect([readdirSync(parent), readdirSync(to)]).toEqual([["web"], ["a"]]);
  });

  it("leaves nothing under the new name where it can't be moved", () => {
    const { parent, from, to } = finished();
    expect(() => moveToFreeName(from, to, windows, refused("EIO"))).toThrow("EIO");
    expect(readdirSync(parent)).toEqual(["draft"]);
  });
});

it("tries again on Windows while a program holds one of its files, and says so in the end", () => {
  const { from, to } = finished();
  let left = 3;
  renamePatiently(from, to, true, (a, b) => { if (left--) refused("EPERM")(); renameSync(a, b); });
  expect([left, existsSync(to)]).toEqual([-1, true]);
  let asked = 0;
  expect(() => renamePatiently(to, from, true, () => { asked += 1; refused("EACCES")(); })).toThrow(expect.objectContaining({ code: "EBUSY", path: from }));
  expect(asked).toBe(7);
  expect(() => renamePatiently(to, from, false, refused("EACCES"))).toThrow(expect.objectContaining({ code: "EACCES" }));
});

it("knows a name that is taken meanwhile from a folder that is held", () => {
  const { from, to } = finished();
  expect(() => moveToFreeName(from, to, true, () => { mkdirSync(to); refused("EPERM")(); })).toThrow(expect.objectContaining({ code: "EEXIST" }));
});

windowsOnly("waits for a program that really has a file in it open", async () => {
  const { from, to } = finished();
  const child = spawn(process.execPath, ["-e", "require('fs').openSync(process.argv[1], 'r'); console.log('open'); setTimeout(() => {}, 700)", join(from, "a")], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise(done => child.stdout.once("data", done));
  expect(() => renameSync(from, to)).toThrow(/EPERM|EACCES|EBUSY/);
  renamePatiently(from, to);
  expect(readdirSync(to)).toEqual(["a"]);
});
