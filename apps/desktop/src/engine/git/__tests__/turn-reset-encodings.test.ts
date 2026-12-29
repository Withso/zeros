// Undoing a turn merges text only when every version of the file is UTF-8. A
// merge of anything else would put � where its letters were.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { applyTurnReset, undoTurnReset } from "../turns-git";

const exec = promisify(execFile);
const windows1252 = (text: string) => Buffer.from(text, "latin1");
const utf16 = (text: string) => Buffer.from(`\ufeff${text}`, "utf16le");
const utf8 = (text: string) => Buffer.from(text, "utf8");

const BEFORE = "café\nL2\nL3\n", TURN = "café\nL2\nX\n", LATER = "thé\nL2\nX\n", BOTH = "thé\nL2\nL3\n";
const refused = { applied: [], conflicts: [{ path: "a.txt", result: "conflict", reason: "binary or unreadable; not auto-merged" }], skipped: [] };

describe("undoing a turn in a file that isn't UTF-8", () => {
  let root: string;
  const git = async (...args: string[]) => (await exec("git", args, { cwd: root })).stdout.trim();
  const write = (bytes: Buffer) => writeFile(path.join(root, "a.txt"), bytes);
  const disk = () => readFile(path.join(root, "a.txt"));
  const commit = async (bytes: Buffer) => {
    await write(bytes);
    await git("add", "a.txt");
    await git("commit", "-q", "-m", "version");
    return git("rev-parse", "HEAD");
  };
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "zeros-turn-encodings-"));
    await git("init", "-q", "-b", "main");
    await git("config", "user.email", "t@t");
    await git("config", "user.name", "t");
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it.each([
    ["every version is Windows-1252", windows1252, windows1252, windows1252],
    ["every version is UTF-16", utf16, utf16, utf16],
    ["only the file on disk is Windows-1252", utf8, utf8, windows1252],
    ["only the version after the turn is Windows-1252", utf8, windows1252, utf8],
    ["only the version before the turn is Windows-1252", windows1252, utf8, utf8],
  ])("leaves the file alone when %s", async (_name, before, turn, later) => {
    const pre = await commit(before(BEFORE)), post = await commit(turn(TURN));
    await write(later(LATER));
    expect(await applyTurnReset(root, "chat", ["a.txt"], pre, post)).toMatchObject(refused);
    expect(await disk()).toEqual(later(LATER));
  });

  it("puts back the exact bytes when nobody changed the file since, and again on undo", async () => {
    const pre = await commit(windows1252(BEFORE)), post = await commit(windows1252(TURN));
    const reset = await applyTurnReset(root, "chat", ["a.txt"], pre, post);
    expect(reset.applied).toMatchObject([{ path: "a.txt", result: "restored" }]);
    expect(await disk()).toEqual(windows1252(BEFORE));
    expect(await undoTurnReset(root, reset.preResetSnapshot!, ["a.txt"], reset.postResetSnapshot)).toMatchObject([{ result: "restored" }]);
    expect(await disk()).toEqual(windows1252(TURN));
  });

  it("still merges UTF-8, with a byte order mark and a � of its own", async () => {
    const own = (text: string) => utf8(`\ufeff${text}\ufffd 日本 😀\n`);
    const pre = await commit(own(BEFORE)), post = await commit(own(TURN));
    await write(own(LATER));
    expect((await applyTurnReset(root, "chat", ["a.txt"], pre, post)).applied).toMatchObject([{ path: "a.txt", result: "merged" }]);
    expect(await disk()).toEqual(own(BOTH));
  });
});
