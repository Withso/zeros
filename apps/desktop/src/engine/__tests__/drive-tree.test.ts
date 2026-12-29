import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { openZerosDb } from "../db/database";
import { projectForRoot, upsertRepoByRoot } from "../db/projects";
import { setStateRootForTesting } from "../git/state";
import { openDriveStore } from "../drive/store";
import { driveFolders } from "../drive/folders";
import { handleDrive } from "../drive/window";
import type { DriveOperations, DriveReply } from "../../shared/drive";

let root: string, a: string, b: string, finder: string;
const ask = async <K extends keyof DriveOperations>(op: K, p: DriveOperations[K][0]) => {
  const result = (await handleDrive("drive." + op, p, true)) as DriveReply<DriveOperations[K][1]>;
  if (!result.available) throw Error(op + " " + result.reason);
  return result;
};
const list = async () => (await ask("drives", {})).drives;
const fail = (op: string, p: Record<string, unknown>) => handleDrive("drive." + op, p, true);
const project = (name: string, originUrl?: string) => {
  const repoRoot = join(root, name);
  mkdirSync(repoRoot);
  upsertRepoByRoot({ repoRoot, originUrl });
  return repoRoot;
};
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "drive-tree-"));
  setStateRootForTesting(join(root, "data"));
  mkdirSync(join(root, "data/.appdata"), { recursive: true });
  vi.stubEnv("ZEROS_DRIVE_ENABLED", "1");
  vi.stubEnv("HOME", root);
  a = project("one", "https://github.com/org/one");
  b = project("two", "git@github.com:org/one.git");
  finder = join(root, "data/drive/one");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setStateRootForTesting(null);
  rmSync(root, { recursive: true, force: true });
});

it("lists empty projects once per repository and opens them without registering or creating anything", async () => {
  const db = openZerosDb();
  const entries = await list();
  expect(entries).toMatchObject([{ kind: "project", name: "one", files: 0, bytes: 0, changed: null }]);
  const id = entries[0].id;
  expect(await ask("folder", { id, folder: "" })).toMatchObject({ folders: [], files: [], after: null });
  expect(await ask("bin", { id })).toMatchObject({ files: [] });
  expect(await ask("find", { search: "a" })).toMatchObject({ hits: [], more: false });
  expect(db.prepare("SELECT * FROM drives").all()).toEqual([]);
  expect(existsSync(finder)).toBe(false);
  expect(await handleDrive("drive.drives", {}, false)).toMatchObject({ reason: "remote" });
  const org = project("private");
  await openDriveStore()!.project(projectForRoot(org)!.canonicalId, "org");
  expect(await list()).toHaveLength(1);
  expect(await fail("create", { id: projectForRoot(org)!.canonicalId, path: "bad", kind: "file" })).toMatchObject({
    available: false,
  });
  expect(await fail("folder", { id: "cloud://test", folder: "" })).toMatchObject({ available: false });
  vi.stubEnv("ZEROS_DRIVE_ENABLED", "0");
  expect(await fail("drives", {})).toMatchObject({ reason: "off" });
});
it("preserves empty Finder folders, downloads under a free name, and removes a tree including empty children", async () => {
  const [{ id }] = await list();
  await ask("create", { id, path: "drafts", kind: "folder" });
  await ask("create", { id, path: "drafts/empty", kind: "folder" });
  expect(existsSync(join(finder, "drafts/empty"))).toBe(true);
  expect(await ask("find", { search: "empty" })).toMatchObject({
    hits: [{ id, path: "drafts/empty", kind: "folder" }],
  });
  expect((await ask("folder", { id, folder: "drafts" })).folders).toEqual([{ path: "drafts/empty", files: 0 }]);
  const { file } = await ask("create", { id, path: "drafts/a.md", kind: "file" });
  expect(file!.bytes).toBe(0);
  await ask("save", { id, base: file!.versionId, text: "hello" });
  await ask("rename", { id, path: "drafts", kind: "folder", name: "notes" });
  expect((await ask("folder", { id, folder: "" })).folders).toEqual([{ path: "notes", files: 1 }]);
  expect(existsSync(join(finder, "notes/empty"))).toBe(true);
  expect(await list()).toMatchObject([{ id, files: 1, bytes: 5, changed: expect.any(Number) }]);
  mkdirSync(join(root, "Downloads/notes"), { recursive: true });
  const { saved } = await ask("downloadFolder", { id, folder: "notes" });
  expect(saved).not.toBe(join(root, "Downloads/notes"));
  expect(readFileSync(join(saved, "a.md"), "utf8")).toBe("hello");
  expect(existsSync(join(saved, "empty"))).toBe(true);
  const deleted = await ask("deleteFolder", { id, folder: "notes" });
  expect(deleted.count).toBe(1);
  expect(existsSync(join(finder, "notes"))).toBe(false);
  expect(await list()).toMatchObject([{ files: 0, bytes: 0 }]);
  await ask("undoDelete", { groupId: deleted.groupId! });
  expect(await list()).toMatchObject([{ files: 1, bytes: 5 }]);
});
it("renames by identity during a save from another checkout and keeps the whole history", async () => {
  const [{ id }] = await list();
  const { file } = await ask("create", { id, path: "readme", kind: "file" });
  const store = openDriveStore()!;
  const drive = await store.project(projectForRoot(b)!.canonicalId);
  await ask("rename", { id, path: "readme", kind: "file", name: "README" });
  expect(store.details(drive)?.counter).toBe(2);
  expect(store.byPath(drive, "readme")).toMatchObject({ path: "README", id: file!.versionId });
  await Promise.all([
    ask("rename", { id, path: "README", kind: "file", name: "about" }),
    store.save(drive, "README", Buffer.from("changed"), file!.versionId, { who: "agent" }, randomUUID()),
  ]);
  expect(store.list(drive)).toMatchObject([{ path: "about", file_id: file!.fileId, bytes: 7 }]);
  expect(store.history(file!.fileId)).toHaveLength(2);
  await ask("create", { id, path: "new", kind: "file" });
  expect(await fail("rename", { id, path: "about", kind: "file", name: "NEW" })).toMatchObject({ reason: "taken" });
  for (const path of ["AGENTS.md", "MEMORY.md"]) {
    await ask("create", { id, path, kind: "file" });
    expect(await fail("rename", { id, path, kind: "file", name: "away" })).toMatchObject({ available: false });
  }
  expect((await ask("find", { search: "BOU" })).hits).toMatchObject([{ id, path: "about" }]);
});
it("merges editor and agent changes from their actual bases and refuses unsafe paths", async () => {
  const [{ id }] = await list();
  const { file } = await ask("create", { id, path: "a", kind: "file" });
  const v = await ask("save", { id, base: file!.versionId, text: "one\ntwo\n" });
  await ask("save", { id, base: v.file.versionId, text: "first\ntwo\n" });
  const r = await ask("save", { id, base: v.file.versionId, text: "one\nsecond\n" });
  expect(await ask("read", { versionId: r.file.versionId })).toMatchObject({ content: "first\nsecond\n" });
  await ask("create", { id, path: "dir", kind: "folder" });
  symlinkSync(root, join(finder, "outside"));
  expect(await fail("create", { id, path: "outside/escaped", kind: "folder" })).toMatchObject({ available: false });
  expect(existsSync(join(root, "escaped"))).toBe(false);
  for (const path of ["../other", ".env", "dir", "a", "a/b"])
    expect(await fail("create", { id, path, kind: "file" })).toMatchObject({ available: false });
});
it("takes in edits at the former name from a second checkout without resurrecting that name", async () => {
  const [{ id }] = await list(),
    folders = driveFolders()!;
  const { file } = await ask("create", { id, path: "old", kind: "file" });
  const open = () => folders.open(null, b, { end: true });
  await open();
  const dir = join(b, ".context/drive");
  await ask("rename", { id, path: "old", name: "new", kind: "file" });
  writeFileSync(join(dir, "old"), "from agent");
  await open();
  await open();
  expect(existsSync(join(dir, "old"))).toBe(false);
  expect(readFileSync(join(dir, "new"), "utf8")).toBe("from agent");
  expect((await ask("folder", { id, folder: "" })).files).toMatchObject([{ path: "new", fileId: file!.fileId }]);
});
it("pages 10,000 files, caps name hits, and renames 5,000 files in one transaction", async () => {
  const count = process.env.DRIVE_SCALE === "1" ? 50 : 1;
  const db = openZerosDb(),
    store = openDriveStore()!;
  const drives = [];
  for (let i = 0; i < count; i++) {
    const repo = i === 0 ? a : project("test" + i);
    const drive = await store.project(projectForRoot(repo)!.canonicalId);
    drives.push(drive);
    const first = (await store.save(drive, "first", Buffer.from("x"), null, { who: "agent" }, randomUUID())).newest!;
    db.transaction(() => {
      const file = db.prepare("INSERT INTO drive_files VALUES(?,?,?,?,?,?,NULL)");
      const version = db.prepare(
        "INSERT INTO drive_versions SELECT ?,?,1,sha256,bytes,NULL,NULL,kind,who,NULL,NULL,NULL,created_at,NULL,?,?,NULL FROM drive_versions WHERE id=?",
      );
      for (let j = 1; j < 10000; j++) {
        const name = (j <= 5000 ? "folder/" : "") + "item" + j;
        const key = i + "-" + j;
        file.run(key, drive, name, name, key, j + 1);
        version.run(key, key, j + 1, key, first.id);
      }
      db.prepare("UPDATE drives SET counter=10000 WHERE id=?").run(drive);
    })();
    await store.save(drive, "first", Buffer.from("xx"), first.id, { who: "agent" }, randomUUID());
  }
  const start = performance.now();
  const entries = await list();
  const listed = performance.now();
  const [{ id }] = entries;
  const page = await ask("folder", { id, folder: "" });
  const done = performance.now();
  expect(entries).toHaveLength(count);
  expect(entries.every((e) => e.bytes === 10001 && e.files === 10000)).toBe(true);
  expect(page.folders).toEqual([{ path: "folder", files: 5000 }]);
  expect(page.files).toHaveLength(499);
  const seen = new Set(page.files.map((row) => row.fileId));
  let after = page.after;
  while (after) {
    const next = await ask("folder", { id, folder: "", after });
    for (const row of next.files) seen.add(row.fileId);
    after = next.after;
  }
  expect(seen.size).toBe(5000);
  expect(await ask("find", { search: "ITEM" })).toMatchObject({ hits: { length: 200 }, more: true });
  expect(await fail("rename", { id, path: "folder", name: "first", kind: "folder" })).toMatchObject({
    reason: "taken",
  });
  db.exec(
    "CREATE TEMP TRIGGER stop_move BEFORE UPDATE OF path ON drive_files WHEN NEW.id='0-2500' BEGIN SELECT raise(ABORT,'fail'); END",
  );
  expect(await fail("rename", { id, path: "folder", name: "shift", kind: "folder" })).toMatchObject({
    available: false,
  });
  expect(store.details(drives[0])!.counter).toBe(10001);
  expect(
    db.prepare("SELECT count(*) n FROM drive_files WHERE drive_id=? AND path LIKE 'folder/%'").get(drives[0]),
  ).toEqual({ n: 5000 });
  db.exec("DROP TRIGGER stop_move");
  const now = performance.now();
  const moved = await ask("rename", { id, path: "folder", name: "shift", kind: "folder" });
  const elapsed = performance.now() - now;
  expect(moved.count).toBe(5000);
  expect(store.details(drives[0])!.counter).toBe(15001);
  expect((await ask("folder", { id, folder: "shift" })).files.length).toBe(500);
  process.stdout.write(
    `Drive scale ${count} x 10k, list ${listed - start} ms, folder ${done - listed} ms, rename ${elapsed} ms\n`,
  );
}, 120000);

it("rejects a previously visible project when its workspace belongs to an organization or runs in cloud", async () => {
  const repo = project("moved");
  const id = projectForRoot(repo)!.canonicalId;
  const { file } = await ask("create", { id, path: "doc", kind: "file" });
  const db = openZerosDb();
  db.prepare(
    `INSERT INTO workspaces (id,repo_slug,repo_root,branch,base_branch,path,status,created_at,organization_id,placement)
 VALUES('ws','moved',?,'a','main',?,'active',1,'organization','local')`,
  ).run(repo, repo);
  for (const placement of ["local", "cloud"]) {
    db.prepare("UPDATE workspaces SET placement=? WHERE id='ws'").run(placement);
    expect((await list()).some((item) => item.id === id)).toBe(false);
    expect(await fail("read", { versionId: file!.versionId })).toMatchObject({ available: false });
    expect(await fail("save", { id, base: file!.versionId, text: "no" })).toMatchObject({
      available: false,
      message: expect.any(String),
    });
    expect((await ask("find", { search: "doc" })).hits).toEqual([]);
  }
});
