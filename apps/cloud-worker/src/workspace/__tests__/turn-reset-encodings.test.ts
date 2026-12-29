import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { turnResetHost } from "../turn-reset";
import { applyTurnReset } from "@zeros/protocol/turns";
import { repositoryFixture } from "./repository-fixture";

const windows1252 = (text: string) => Buffer.from(text, "latin1");
const utf16 = (text: string) => Buffer.from(`\ufeff${text}`, "utf16le");
const utf8 = (text: string) => Buffer.from(text, "utf8");
const BEFORE = "café\nL2\nL3\n", TURN = "café\nL2\nX\n", LATER = "thé\nL2\nX\n", BOTH = "thé\nL2\nL3\n";

async function setup() {
  const fixture = await repositoryFixture(), file = join(fixture.root, "readme.txt");
  const commit = async (bytes: Buffer) => {
    await writeFile(file, bytes);
    await fixture.git("add", "readme.txt");
    await fixture.git("commit", "-q", "-m", "version");
    return (await fixture.git("rev-parse", "HEAD")).trim();
  };
  const reset = (before: string, after: string) =>
    applyTurnReset(turnResetHost(fixture.scope, async () => (await fixture.git("rev-parse", "HEAD")).trim()), ["readme.txt"], before, after);
  return { commit, reset, write: (bytes: Buffer) => writeFile(file, bytes), disk: () => readFile(file) };
}

it.each([
  ["every version is Windows-1252", windows1252, windows1252, windows1252],
  ["every version is UTF-16", utf16, utf16, utf16],
  ["only the file on disk is Windows-1252", utf8, utf8, windows1252],
  ["only the version after the turn is Windows-1252", utf8, windows1252, utf8],
  ["only the version before the turn is Windows-1252", windows1252, utf8, utf8],
])("undoing a turn leaves the file alone when %s", async (_name, before, turn, later) => {
  const f = await setup();
  const pre = await f.commit(before(BEFORE)), post = await f.commit(turn(TURN));
  await f.commit(later(LATER));
  expect(await f.reset(pre, post)).toMatchObject({ applied: [], skipped: [],
    conflicts: [{ path: "readme.txt", result: "conflict", reason: "binary or unreadable; not auto-merged" }] });
  expect(await f.disk()).toEqual(later(LATER));
});

it("undoing a turn puts back the exact bytes when nobody changed the file since", async () => {
  const f = await setup();
  const pre = await f.commit(windows1252(BEFORE)), post = await f.commit(windows1252(TURN));
  expect((await f.reset(pre, post)).applied).toMatchObject([{ path: "readme.txt", result: "restored" }]);
  expect(await f.disk()).toEqual(windows1252(BEFORE));
});

it("undoing a turn still merges UTF-8, with a byte order mark and a � of its own", async () => {
  const f = await setup(), own = (text: string) => utf8(`\ufeff${text}\ufffd 日本 😀\n`);
  const pre = await f.commit(own(BEFORE)), post = await f.commit(own(TURN));
  await f.commit(own(LATER));
  expect((await f.reset(pre, post)).applied).toMatchObject([{ path: "readme.txt", result: "merged" }]);
  expect(await f.disk()).toEqual(own(BOTH));
});
