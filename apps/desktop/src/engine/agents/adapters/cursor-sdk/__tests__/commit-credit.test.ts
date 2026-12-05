import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { readCursorCommitCredit, writeCursorCommitCredit } from "../commit-credit";

let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), "cursor-credit-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it("reads Cursor's default and writes both credits into a new private config", async () => {
  const env = { CURSOR_CONFIG_DIR: path.join(root, "config") };
  expect(await readCursorCommitCredit(env)).toEqual({ enabled: true });
  expect(await writeCursorCommitCredit(false, env)).toEqual({ enabled: false });
  const file = path.join(root, "config", "cli-config.json");
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ attribution: { attributeCommitsToAgent: false, attributePRsToAgent: false } });
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect(await readCursorCommitCredit(env)).toEqual({ enabled: false });
});

it("keeps other keys and the file's mode, and follows a dotfile symlink", async () => {
  const real = path.join(root, "dotfiles", "cli-config.json");
  await mkdir(path.dirname(real), { recursive: true });
  await writeFile(real, JSON.stringify({ permissions: { allow: ["Read(**)"] } }), { mode: 0o640 });
  await mkdir(path.join(root, "home", ".cursor"), { recursive: true });
  await symlink(real, path.join(root, "home", ".cursor", "cli-config.json"));
  await writeCursorCommitCredit(false, { XDG_CONFIG_HOME: "", HOME: "", CURSOR_CONFIG_DIR: path.join(root, "home", ".cursor") });
  expect(JSON.parse(await readFile(real, "utf8"))).toEqual({
    permissions: { allow: ["Read(**)"] },
    attribution: { attributeCommitsToAgent: false, attributePRsToAgent: false },
  });
  expect((await stat(real)).mode & 0o777).toBe(0o640);
});

it("refuses to replace a config that is not valid JSON", async () => {
  const env = { CURSOR_CONFIG_DIR: root };
  await writeFile(path.join(root, "cli-config.json"), "{ broken");
  await expect(writeCursorCommitCredit(false, env)).rejects.toThrow(SyntaxError);
  expect(await readFile(path.join(root, "cli-config.json"), "utf8")).toBe("{ broken");
});
