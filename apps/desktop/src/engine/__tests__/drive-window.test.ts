import { setDrivePlatform } from "./drive-platform";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { openZerosDb, setZerosDbPathForTesting } from "../db/database";
import { projectForRoot, upsertRepoByRoot } from "../db/projects";
import { openDriveStore } from "../drive/store";
import { handleDrive } from "../drive/window";
import { watchDrive } from "../drive/events";

let root: string, repoRoot: string, drive: string;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "drive-window-"));
  repoRoot = join(root, "project");
  mkdirSync(repoRoot);
  vi.stubEnv("ZEROS_DATA_DIR", root);
  setDrivePlatform("darwin");
  setZerosDbPathForTesting(join(root, "zeros.db"));
  upsertRepoByRoot({ repoRoot });
  drive = await openDriveStore()!.project(projectForRoot(repoRoot)!.canonicalId);
});
afterEach(() => {
  vi.useRealTimers();
  setZerosDbPathForTesting(null);
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
const call = (op: string, params: Record<string, unknown> = {}) =>
  handleDrive("drive." + op, { repoRoot, ...params }, true);
const save = (path: string, text = "abc", base: string | null = null) =>
  openDriveStore()!
    .save(drive, path, Buffer.from(text), base, { who: "agent", author: "Ada", chatId: "chat" }, randomUUID())
    .then((a) => a.newest!);
it("checks local authority even with a version id, ownership and the switch", async () => {
  const first = await save("one");
  expect(await handleDrive("drive.read", { versionId: first.id }, false)).toEqual({
    available: false,
    reason: "remote",
  });
  expect(await call("get", { repoRoot: "cloud://foo" })).toEqual({
    available: false,
    reason: "cloud",
  });
  const other = join(root, "org");
  upsertRepoByRoot({ repoRoot: other });
  const org = await openDriveStore()!.project(projectForRoot(other)!.canonicalId, "org");
  const file = await openDriveStore()!.save(org, "file", Buffer.from("abc"), null, { who: "app" }, randomUUID());
  expect(await call("get", { repoRoot: other })).toMatchObject({
    available: false,
    reason: "organization",
  });
  expect(await call("read", { versionId: file.saved!.id })).toMatchObject({
    available: false,
  });
  setDrivePlatform("linux");
  expect(await call("get")).toEqual({ available: false, reason: "off" });
});
it("pages, searches text and names, and delivers counter deltas", async () => {
  for (let i = 0; i < 201; i++) await save("item" + i, i === 9 ? "a\nNeedle" : "abc");
  expect(await call("get")).toMatchObject({
    available: true,
    id: drive,
    files: 201,
    current: 608,
    history: 0,
    bin: 0,
    counter: 201,
  });
  expect(await call("list", { page: 0 })).toMatchObject({
    files: { length: 200 },
    more: true,
  });
  expect(await call("list", { page: 1 })).toMatchObject({
    files: { length: 1 },
    more: false,
  });
  // One answer covers what fits into its slice of time, so a busy computer needs more than one.
  const found: unknown[] = [];
  for (let after: string | null = ""; after !== null; ) {
    const part = await call("search", { search: "needle", after });
    if (!("after" in part) || !("files" in part)) throw Error("search failed");
    found.push(...part.files);
    after = part.after ?? null;
  }
  expect(found).toMatchObject([{ path: "item9", who: "Ada", chatId: "chat", versions: 1, line: 2 }]);
  expect(await call("list", { search: "item200" })).toMatchObject({
    files: [{ path: "item200" }],
  });
  expect(await call("changes", { since: 200 })).toMatchObject({
    files: [{ path: "item200" }],
    next: 201,
    more: false,
  });
});
it("pages history, credits additions and previews or streams the requested version", async () => {
  let first = await save("a");
  const versionId = first.id;
  for (let i = 0; i < 50; i++) first = await save("a", String(i), first.id);
  expect(await call("history", { fileId: first.file_id })).toMatchObject({
    versions: { length: 50 },
    before: 2,
  });
  expect(await call("history", { fileId: first.file_id, before: 2 })).toMatchObject({
    versions: [{ number: 1, versionId }],
  });
  expect(await call("read", { versionId })).toMatchObject({
    kind: "text",
    content: "abc",
  });
  const log = await openDriveStore()!.add(drive, "log", Buffer.from("x"), { who: "person" }, randomUUID());
  expect(await call("history", { fileId: log.saved!.file_id })).toMatchObject({
    versions: [{ contributors: [{ who: "person", bytes: 2 }] }],
  });
  const image = await save("a.png");
  expect(await call("read", { versionId: image.id })).toMatchObject({
    kind: "image",
    media: { mimeType: "image/png" },
  });
  expect(await call("export", { fileId: image.file_id })).toMatchObject({
    versionId: image.id,
    bytes: 3,
  });
  expect(await call("readRange", { versionId: image.id, offset: 1, length: 2 })).toMatchObject({
    bytes: 2,
    base64: "YmM=",
  });
  expect(await call("readRange", { versionId: image.id, offset: 0, length: 4 })).toMatchObject({ available: false });
  expect(await call("restore", { versionId })).toMatchObject({
    available: true,
  });
  expect(String(await openDriveStore()!.read(openDriveStore()!.byPath(drive, "a")!.id))).toBe("abc");
});
it("imports nested files, refuses links and keys, protects replacement and can keep both", async () => {
  const source = join(root, "src");
  mkdirSync(source);
  writeFileSync(join(source, "a"), "new");
  writeFileSync(join(source, ".env"), "secret");
  symlinkSync("a", join(source, "link"));
  const first = await save("dest/src/a");
  const upload = (options = {}) => call("upload", { folder: "dest", sources: [{ source, ...options }] });
  expect(await upload()).toMatchObject({
    results: expect.arrayContaining([
      expect.objectContaining({ code: "taken", versionId: first.id }),
      expect.objectContaining({ path: "dest/src/link", code: "name" }),
      expect.objectContaining({ path: "dest/src/.env", code: "name" }),
    ]),
  });
  const latest = await save(first.path, "later", first.id);
  const retry = (options: object) =>
    call("upload", {
      folder: "dest/src",
      sources: [{ source: join(source, "a"), ...options }],
    });
  expect(await retry({ replace: first.id })).toMatchObject({
    results: [{ code: "taken", versionId: latest.id }],
  });
  expect(await retry({ keepBoth: true })).toMatchObject({
    results: [
      {
        path: expect.not.stringMatching(/^dest\/src\/a$/),
        versionId: expect.any(String),
      },
    ],
  });
  expect(await retry({ replace: latest.id })).toMatchObject({
    results: [{ path: first.path, versionId: expect.any(String) }],
  });
  expect(String(await openDriveStore()!.read(openDriveStore()!.byPath(drive, first.path)!.id))).toBe("new");
});
it("groups only matching heads and undoes that group even after path reuse", async () => {
  const rows = await Promise.all(["a", "b", "c"].map((path) => save(path)));
  await save("b", "later", rows[1].id);
  const result = await call("delete", {
    files: rows.map((r) => ({ fileId: r.file_id, versionId: r.id })),
  });
  expect(result).toMatchObject({ count: 2, skipped: [{ path: "b" }] });
  if (!("groupId" in result)) throw Error("missing group");
  const groupId = result.groupId;
  expect(await call("bin")).toMatchObject({
    files: [{ groupId, until: expect.any(Number) }, { groupId }],
  });
  await save("a");
  expect(await call("changes", { since: 4 })).toMatchObject({
    files: { length: 3 },
  });
  expect(await call("undoDelete", { groupId })).toMatchObject({ count: 2 });
  expect(openDriveStore()!.list(drive)).toHaveLength(4);
});
it("coalesces counter notifications with a trailing edge", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const notify = vi.fn(),
    stop = watchDrive(notify);
  try {
    for (const path of ["a", "b", "c"]) await save(path);
    expect(notify.mock.calls.length).toBeLessThanOrEqual(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(notify).toHaveBeenCalledTimes(1);
    await save("d");
    stop();
    await vi.advanceTimersByTimeAsync(500);
    expect(notify).toHaveBeenCalledTimes(1);
  } finally {
    stop();
  }
});

it("pins root instructions only once, then pages by most recent change and searches by name", async () => {
  await save("AGENTS.md");
  await save("MEMORY.md");
  for (let i = 0; i < 201; i++) await save("file" + i);
  await save("sub/MEMORY.md");
  const page = await call("list");
  expect(page).toMatchObject({
    pinned: [{ path: "MEMORY.md" }, { path: "AGENTS.md" }],
    files: { length: 200, 0: { path: "sub/MEMORY.md" }, 1: { path: "file200" } },
  });
  expect(await call("list", { page: 1 })).toMatchObject({ files: [{ path: "file1" }, { path: "file0" }] });
  expect(await call("list", { search: "memory" })).toMatchObject({
    files: [{ path: "MEMORY.md" }, { path: "sub/MEMORY.md" }],
  });
});
it("counts a bin group across pages", async () => {
  const files = [];
  for (let i = 0; i < 201; i++) {
    const v = await save("file" + i);
    files.push({ fileId: v.file_id, versionId: v.id });
  }
  await call("delete", { files });
  expect(await call("bin", { page: 1 })).toMatchObject({ files: [{ groupCount: 201 }] });
});
it("skips missing targets in folder and window batches, even when first", async () => {
  const h = await save("file");
  const missing = { fileId: "missing", versionId: "unknown" };
  expect(await call("delete", { files: [missing, { fileId: h.file_id, versionId: h.id }] })).toMatchObject({
    count: 1,
    skipped: [{ fileId: "missing" }],
  });
  expect(await openDriveStore()!.deleteMany(drive, [{ file: "missing", base: "unknown" }], { who: "app" })).toBe(0);
});
it("answers names without reading bodies and returns a resumable page of snippets", async () => {
  const h = await save("one", "hello world");
  const store = openDriveStore()!;
  const read = vi.spyOn(store, "read");
  expect(await call("list", { search: "hello" })).toMatchObject({ files: [] });
  expect(read).not.toHaveBeenCalled();
  expect(await call("search", { search: "world" })).toMatchObject({
    files: [{ fileId: h.file_id, line: 1 }],
    after: null,
  });
  expect(read).not.toHaveBeenCalled();
});
it("ignores Finder litter, accepts identical drops, and reuses both streams", async () => {
  const source = join(root, "drop");
  mkdirSync(source);
  writeFileSync(join(source, ".DS_Store"), "x");
  writeFileSync(join(source, "file"), "ordinary");
  for (let i = 0; i < 2; i++) {
    const r = await call("upload", { sources: [{ source }] });
    if (!("results" in r)) throw Error("drop failed");
    expect(r.results).toHaveLength(1);
    expect(r.results[0].code).toBeUndefined();
  }
  const store = openDriveStore()!;
  expect(store.historyCount(store.byPath(drive, "drop/file")!.file_id)).toBe(1);
  const views = [await save("one.png"), await save("two.png")];
  const read = vi.spyOn(store, "read");
  for (const v of [...views, ...views]) await call("readRange", { versionId: v.id, offset: 0, length: 1 });
  expect(read).toHaveBeenCalledTimes(2);
});

it("refuses the whole drop before reading if the names do not fit", async () => {
  openZerosDb()
    .prepare(
      `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<9999)
 INSERT INTO drive_files SELECT 'file'||i,?,'file'||i,'file'||i,'v'||i,i,NULL FROM n`,
    )
    .run(drive);
  const source = join(root, "many");
  mkdirSync(source);
  for (const name of ["one", "two"]) writeFileSync(join(source, name), "ordinary");
  const write = vi.spyOn(openDriveStore()!, "upload");
  expect(await call("upload", { sources: [{ source }] })).toEqual({ available: false, reason: "full" });
  expect(write).not.toHaveBeenCalled();
});

it("pages whole typing stretches across 200 saves, an hour, a ten minute pause and an agent", async () => {
  const first = await save("notes.md");
  const db = openZerosDb();
  const insert =
    db.prepare(`INSERT INTO drive_versions(id,file_id,number,sha256,bytes,kind,who,created_at,change,save_id,machine_id)
    SELECT ?,file_id,?,sha256,bytes,'saved',?,?,?,?,machine_id FROM drive_versions WHERE id=?`);
  db.transaction(() => {
    for (let n = 2; n <= 260; n++)
      insert.run(
        randomUUID(),
        n,
        n <= 54 || n === 256 ? "agent" : "person",
        (n + (n >= 255 ? 9 : 0)) * 60000,
        n,
        randomUUID(),
        first.id,
      );
  })();
  const page = async (before?: number) =>
    (await call("history", { fileId: first.file_id, before })) as {
      versions: { number: number }[];
      before: number | null;
    };
  const latest = await page();
  expect(latest.versions.map((v) => v.number).slice(0, 8)).toEqual([260, 256, 255, 254, 194, 134, 74, 54]);
  expect(latest.versions).toHaveLength(50);
  expect(latest.before).toBe(12);
  const older = await page(12);
  expect(older.versions.map((v) => v.number)).toEqual([11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
  expect(older.before).toBeNull();
  expect(openDriveStore()!.historyCount(first.file_id)).toBe(260);
});
