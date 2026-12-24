import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { fileProblem } from "../file-problem";
import { runInternalHost } from "../internal-launch";
import { onWindows } from "./profile-fixtures";

const caught = (work: () => unknown) => { try { work(); } catch (error) { return error; } };
function folder() {
  const at = realpathSync.native(mkdtempSync(join(tmpdir(), "zeros-file-problem-")));
  onTestFinished(() => rmSync(at, { recursive: true, force: true }));
  return at;
}

it("names the file that is where a folder has to be, not the folder that couldn't be made", () => {
  const at = folder(), share = join(at, "share");
  writeFileSync(share, "");
  for (const path of [join(share, "opencode", "log"), share])
    expect(fileProblem(caught(() => mkdirSync(path, { recursive: true })))).toBe(`${share} is a file, and Zeros needs a folder there. Move it away, then try again.`);
});

it("says what a full or read-only disk refused, also as the cause of another error, and nothing about other failures", () => {
  expect(fileProblem(new Error("x", { cause: Object.assign(new Error("y"), { code: "ENOSPC", path: "/p/host.db" }) }))).toBe("There is no space left for /p/host.db.");
  expect(fileProblem(Object.assign(new Error("y"), { code: "EROFS", path: "/p" }))).toBe("/p is on a read-only disk.");
  for (const error of [new Error("wrong phrase"), Object.assign(new Error("y"), { code: "ECONNREFUSED", path: "/p" }), null]) expect(fileProblem(error)).toBeNull();
});

it.skipIf(onWindows || process.getuid?.() === 0)("lets a host that can't start say which folder it may not use", async () => {
  const at = folder(), said: string[] = [], locked = join(at, "locked");
  mkdirSync(locked, { mode: 0o500 });
  onTestFinished(() => chmodSync(locked, 0o700));
  const io = { out: () => {}, err: (line: string) => { said.push(line); } };
  expect(await runInternalHost(["init", "--profile", join(locked, "p")], { io, secret: async () => "a long enough phrase" })).toBe(1);
  expect(said).toEqual([`Zeros may not use ${join(locked, "p")}. Check its owner and permissions, then try again.`]);
});
