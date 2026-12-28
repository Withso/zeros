import { createHash } from "node:crypto";
import {
  mkdtempSync,
  rmSync,
  existsSync,
  writeFileSync,
  linkSync,
  mkdirSync,
  symlinkSync,
  statSync,
  utimesSync,
  truncateSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openZerosDb, setZerosDbPathForTesting } from "../db/database";
import { projectForRoot, upsertRepoByRoot, removeRepoByRoot, prepareGithubRemoteIdentities } from "../db/projects";
import { openDriveStore } from "../drive/store";

let root: string;
const person = { who: "person" } as const;
function project(folder: string, originUrl: string | null = null) {
  const repoRoot = join(root, folder);
  upsertRepoByRoot({ repoRoot, originUrl });
  return projectForRoot(repoRoot)!;
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "zeros-drive-"));
  vi.stubEnv("ZEROS_DRIVE_ENABLED", "1");
  vi.stubEnv("ZEROS_DATA_DIR", root);
  setZerosDbPathForTesting(join(root, "zeros.db"));
});
afterEach(() => {
  setZerosDbPathForTesting(null);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

it("keeps both authors' actual saves when two appends race", async () => {
  const store = openDriveStore()!;
  const drive = await store.project(project("one").canonicalId);
  const save = (text: string, base: string | null) => store.save(drive, "MEMORY.md", Buffer.from(text), base, person);
  const first = await save("start\n", null);
  const [a, b] = await Promise.all([save("start\na\n", first.id), save("start\nb\n", first.id)]);
  expect(b).toMatchObject({ kind: "merged", parent_id: a.id });
  expect(String(await store.read(b.id))).toBe("start\na\nb\n");
  expect(String(await store.read(b.second_parent_id!))).toBe("start\nb\n");
});

it.each([
  ["0", undefined],
  ["true", undefined],
  ["1", "host"],
])("does nothing with switch %s and host %s", (flag, host) => {
  vi.stubEnv("ZEROS_DRIVE_ENABLED", flag);
  vi.stubEnv("ZEROS_HOST_PROFILE", host);
  const db = openZerosDb();
  expect(openDriveStore()).toBeNull();
  for (const table of ["drives", "drive_projects", "drive_files", "drive_versions", "drive_copies"])
    expect(
      db
        .prepare("SELECT count(*) FROM " + table)
        .pluck()
        .get(),
    ).toBe(0);
  expect(existsSync(join(root, "drive"))).toBe(false);
});

const agent = { who: "agent", author: "Claude", chatId: "chat", workspaceId: "ws" } as const;
async function setup() {
  const store = openDriveStore()!;
  const drive = await store.project(project("notes").canonicalId);
  const save = (value: string, base: string | null = null, path = "notes.md") =>
    store.save(drive, path, Buffer.from(value), base, agent);
  return { store, drive, save, db: openZerosDb() };
}
const blobPath = (hash: string) => join(root, "drive", "blobs", hash.slice(0, 2), hash);

it("merges independent edits and remembers the unmerged working copy for the next save", async () => {
  const { store, drive, save } = await setup();
  const first = await save("a\nb");
  const left = await save("A\nb", first.id);
  const right = await save("a\nB", first.id);
  const branch = right.saved.id;
  expect(right.second_parent_id).toBe(branch);
  expect(right.parent_id).toBe(left.id);
  expect((await save("a\nB", first.id)).id).toBe(right.id);
  store.recordCopy("workspace", branch, 123.45);
  expect(store.copy("workspace", right.file_id)).toEqual({ version_id: branch, bytes: 3, mtime_ms: 123.45 });
  const next = await save("a\nB2", branch);
  expect(String(await store.read(next.id))).toBe("A\nB2");
  expect(store.list(drive)).toHaveLength(1);
  expect(store.history(first.file_id).map((v) => v.number)).toEqual([6, 5, 4, 3, 2, 1]);
});

it.each([
  ["new", "other"],
  ["\x00PNG", "\x00jpg"],
])("keeps both sides of a conflict, including %j", async (left, right) => {
  const { store, drive, save } = await setup();
  const first = await save("old");
  const current = await save(left, first.id);
  const latest = await save(right, first.id);
  const sibling = store.list(drive).find((item) => item.kind === "beside")!;
  expect(sibling.path).toMatch(/^notes \(from Claude, .*\)\.md$/);
  expect(sibling.parent_id).toBe(current.id);
  expect(String(await store.read(sibling.id))).toBe(left);
  expect(String(await store.read(latest.id))).toBe(right);
  expect((await save(right, null, "NOTES.md")).id).toBe(latest.id);
  await save("unknown", null, "NOTES.md");
  expect(store.list(drive)).toHaveLength(3);
});

it("rejects stale deletion, revives an edit after deletion and restores to a free name", async () => {
  const { store, drive, save } = await setup();
  const a = await save("a"),
    b = await save("b", a.id);
  expect(await store.delete(drive, a.file_id, a.id, person)).toBeNull();
  await store.delete(drive, b.file_id, b.id, person);
  expect(store.list(drive)).toHaveLength(0);
  expect(store.list(drive, true)).toHaveLength(1);
  const c = await save("c", b.id);
  expect(c.file_id).toBe(a.file_id);
  const undo = await store.restore(drive, a.id, person);
  expect(undo.number).toBe(5);
  expect(String(await store.read(undo.id))).toBe("a");
  const gone = await store.delete(drive, a.file_id, undo.id, person);
  const replacement = await save("other");
  const restored = await store.restore(drive, gone!.id, person);
  expect(store.list(drive)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: replacement.id, path: "notes.md" }),
      expect.objectContaining({ id: restored.id, kind: "restored", path: expect.stringContaining("from person") }),
    ]),
  );
  expect(store.list(drive, true)).toHaveLength(0);
});

it("rolls back a failed publication, and retries an acknowledged-on-disk save once", async () => {
  const { store, drive, save, db } = await setup();
  const first = await save("first");
  db.exec("CREATE TEMP TRIGGER crash BEFORE INSERT ON drive_versions BEGIN SELECT raise(ABORT,'crash'); END");
  await expect(save("second", first.id)).rejects.toThrow("crash");
  expect(store.list(drive)[0].id).toBe(first.id);
  db.exec("DROP TRIGGER crash");
  const second = await save("second", first.id);
  setZerosDbPathForTesting(join(root, "zeros.db"));
  const restarted = openDriveStore()!;
  const retry = await restarted.save(drive, "notes.md", Buffer.from("second"), first.id, agent);
  expect(retry.id).toBe(second.id);
  expect(restarted.history(second.file_id)).toHaveLength(2);
  expect(String(await restarted.read(first.id))).toBe("first");
  const blob = blobPath(second.sha256);
  expect(statSync(blob).mode & 0o077).toBe(0);
  writeFileSync(blob, "broken");
  await expect(restarted.read(second.id)).rejects.toThrow(/verification/);
});

it("keeps the folder binding across remote changes, removal and re-add", async () => {
  const { store, drive, save } = await setup();
  const latest = await save("kept");
  const other = await store.project(project("other", "https://git.example.org/o/a").canonicalId);
  expect(other).not.toBe(drive);
  const changed = project("notes", "https://github.com/o/a");
  expect(await store.project(changed.canonicalId)).toBe(drive);
  removeRepoByRoot(changed.repoRoot);
  expect(await store.project(project("notes", "https://github.com/o/b").canonicalId)).toBe(drive);
  expect(store.list(drive)[0].id).toBe(latest.id);
  expect(await store.project(project("third", "git@github.com:O/A.git").canonicalId)).toBe(drive);
});

it("combines renamed repositories on learning the id and preserves both histories", async () => {
  const store = openDriveStore()!;
  const a = project("one", "https://github.com/org/a.git"),
    b = project("two", "git@github.com:org/b");
  const old = await store.project(a.canonicalId),
    newer = await store.project(b.canonicalId);
  expect(old).not.toBe(newer);
  for (const drive of [old, newer]) await store.save(drive, "notes.md", Buffer.from(drive), null, person);
  for (const p of [b, a]) {
    expect(
      prepareGithubRemoteIdentities(p, [
        { remote: "origin", url: p.originUrl!, repositoryId: "10", nodeId: "node", owner: "org", repo: "b" },
      ]),
    ).toBe(true);
    await store.project(p.canonicalId);
  }
  expect(await store.project(b.canonicalId)).toBe(old);
  expect(await Promise.all(store.list(old).map(async (x) => String(await store.read(x.id))))).toEqual(
    expect.arrayContaining([old, newer]),
  );
  expect(store.list(newer)).toHaveLength(0);
  const c = project("three", b.originUrl);
  prepareGithubRemoteIdentities(c, [
    { remote: "origin", url: c.originUrl!, repositoryId: "11", nodeId: "other", owner: "org", repo: "b" },
  ]);
  expect(await store.project(c.canonicalId)).not.toBe(old);
});

it("keeps owner totals separate and Finder folder names unique through renames", async () => {
  const { store, drive, save, db } = await setup();
  const two = await store.project(project("NOTES").canonicalId, "org");
  const third = await store.project(project("another").canonicalId, "org");
  const old = await save("one");
  await save("four", old.id);
  await store.save(two, "x", Buffer.from("ab"), null, person);
  await store.save(third, "x", Buffer.from("abc"), null, person);
  expect(store.sizes({ organization: null })).toEqual({ current: 4, history: 3, bin: 0 });
  expect(store.sizes({ organization: "org" })).toEqual({ current: 5, history: 0, bin: 0 });
  const head = store.list(drive)[0];
  await store.delete(drive, head.file_id, head.id, person);
  expect(store.sizes({ drive }).bin).toBe(4);
  const repo = project("notes");
  upsertRepoByRoot({ repoRoot: repo.repoRoot, name: "changed" });
  await store.project(repo.canonicalId);
  expect(store.details(drive)?.name).toBe("changed");
  expect(db.prepare("SELECT finder_name FROM drives ORDER BY rowid").pluck().all()).toEqual([
    "notes",
    "NOTES 2",
    "another",
  ]);
});

it("rejects links, directories, oversize files and key text without reporting their contents", async () => {
  const { store, drive, save } = await setup();
  const source = join(root, "source");
  mkdirSync(source);
  writeFileSync(join(source, "a"), "a");
  symlinkSync(source, join(source, "linked"));
  symlinkSync("a", join(source, "alias"));
  writeFileSync(join(source, "b"), "b");
  linkSync(join(source, "b"), join(source, "hard"));
  mkdirSync(join(source, "folder"));
  writeFileSync(join(source, "large"), "");
  truncateSync(join(source, "large"), 100_000_001);
  for (const name of [
    "linked/a",
    "alias",
    "hard",
    "folder",
    "large",
    "../else",
    ".env",
    "credentials",
    "node_modules/file",
    "COM1.txt",
  ])
    await expect(store.saveFile(drive, source, name, null, person)).rejects.toThrow();
  for (const prefix of ["gh" + "p_", "sk-" + "proj-", "xox" + "b-", "rk_" + "live_"]) {
    const secret = prefix + "a".repeat(40) + "1";
    await expect(save(secret)).rejects.toThrow(/^Remove the private key or access token before saving\.$/);
  }
  expect(store.list(drive)).toHaveLength(0);
});

it("keeps a day, then daily versions, expires bin entries and collects only old unreferenced content", async () => {
  const { store, drive, save } = await setup();
  const day = 86_400_000;
  const start = Date.UTC(2026, 0, 1);
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  const v1 = await save("shared");
  const kept = await save("shared", null, "kept.md");
  const v2 = await save("two", v1.id);
  const v3 = await save("three", v2.id);
  const binned = await save("bin", null, "old.md");
  await store.delete(drive, binned.file_id, binned.id, person);
  const old = new Date(start - 2 * day);
  for (const blob of [v1, v2, v3, binned]) utimesSync(blobPath(blob.sha256), old, old);
  clock.mockReturnValue(start + day);
  const v4 = await save("four", v3.id);
  await store.cleanup();
  expect(store.history(v1.file_id)).toHaveLength(4);
  clock.mockReturnValue(start + 5 * day);
  await store.cleanup();
  expect(store.history(v1.file_id).map((v) => v.id)).toEqual([v4.id, v3.id]);
  expect(existsSync(blobPath(v2.sha256))).toBe(false);
  expect(store.list(drive, true)).toHaveLength(1);
  clock.mockReturnValue(start + 31 * day);
  await store.cleanup();
  expect(store.history(v1.file_id).map((v) => v.id)).toEqual([v4.id]);
  expect(store.list(drive, true)).toHaveLength(0);
  expect(existsSync(blobPath(binned.sha256))).toBe(false);
  expect(String(await store.read(kept.id))).toBe("shared");
});

it("drops oldest history first beyond 5 GB per drive, even within a day", async () => {
  const { store, drive, save, db } = await setup();
  let version = await save("a");
  for (let i = 0; i < 52; i++) version = await save(String(i), version.id);
  db.prepare("UPDATE drive_versions SET bytes=100000000 WHERE id<>?").run(version.id);
  await store.cleanup();
  expect(store.sizes({ drive }).history).toBe(5_000_000_000);
  expect(store.history(version.file_id).at(-1)?.number).toBe(3);
  expect(String(await store.read(version.id))).toBe("51");
});

it("lists 10,000 files and updates one at capacity", async () => {
  const { store, drive, save, db } = await setup();
  const first = await save("shared");
  db.transaction(() => {
    const file = db.prepare("INSERT INTO drive_files SELECT ?,drive_id,?,?,?,NULL FROM drive_files WHERE id=?");
    const version = db.prepare(
      "INSERT INTO drive_versions SELECT ?,?,1,sha256,bytes,NULL,NULL,kind,who,NULL,NULL,NULL,created_at,NULL FROM drive_versions WHERE id=?",
    );
    for (let i = 1; i < 10000; i++) {
      const name = "note" + i;
      file.run(name, name, name, name, first.file_id);
      version.run(name, name, first.id);
    }
  })();
  const start = performance.now();
  const list = store.list(drive);
  const listed = performance.now();
  await save("next", first.id);
  const done = performance.now();
  console.log("Drive 10k list/save ms", listed - start, done - listed);
  expect(list).toHaveLength(10000);
  await expect(save("more", null, "extra")).rejects.toThrow(/10,000/);
});

it("does not rewrite an identical blob and gives orphaned writes an hour", async () => {
  const { store, save, db } = await setup();
  const first = await save("same");
  const path = blobPath(first.sha256);
  const past = new Date(Date.now() - 7200000);
  utimesSync(path, past, past);
  expect((await save("same", first.id)).id).toBe(first.id);
  expect(statSync(path).mtimeMs).toBeCloseTo(past.getTime(), 1);
  db.exec("CREATE TEMP TRIGGER crash BEFORE INSERT ON drive_versions BEGIN SELECT raise(ABORT,'crash'); END");
  await expect(save("unfinished", first.id)).rejects.toThrow("crash");
  const orphan = blobPath(createHash("sha256").update("unfinished").digest("hex"));
  await store.cleanup();
  expect(existsSync(orphan)).toBe(true);
  utimesSync(orphan, past, past);
  await store.cleanup();
  expect(existsSync(orphan)).toBe(false);
  expect(existsSync(path)).toBe(true);
});

it("reads a normal source, records its origin and won't mix organization owners", async () => {
  const { store, drive } = await setup();
  writeFileSync(join(root, "memo.md"), "real file");
  const version = await store.saveFile(drive, root, "memo.md", null, agent);
  expect(String(await store.read(version.id))).toBe("real file");
  expect(version).toMatchObject({ who: "agent", chat_id: "chat", workspace_id: "ws", bytes: 9 });
  await expect(store.project(project("notes").canonicalId, "other")).rejects.toThrow(/owner/);
  expect(store.details(drive)).toMatchObject({ organization_id: null, finder_name: "notes" });
});

it("separates different verified ids at the same name, and independent non-GitHub folders", async () => {
  const store = openDriveStore()!;
  const url = "https://github.com/org/repo";
  const ids = [];
  for (const id of ["1", "2"]) {
    const p = project(id, url);
    prepareGithubRemoteIdentities(p, [
      { remote: "origin", url, repositoryId: id, nodeId: "node" + id, owner: "org", repo: "repo" },
    ]);
    ids.push(await store.project(p.canonicalId));
  }
  expect(ids[0]).not.toBe(ids[1]);
  expect(await store.project(project("other", url).canonicalId)).toBe(ids[0]);
  const remote = "https://git.example.org/org/repo";
  expect(await store.project(project("a", remote).canonicalId)).not.toBe(
    await store.project(project("b", remote).canonicalId),
  );
});

it("ages daily versions from replacement even after forty idle days", async () => {
  const { store, save } = await setup();
  const day = 86400000,
    start = Date.UTC(2026, 0, 1);
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  const a = await save("good");
  clock.mockReturnValue(start + 40 * day);
  await save("mistake", a.id);
  for (const days of [40, 45, 69, 70]) {
    clock.mockReturnValue(start + days * day);
    await store.cleanup();
    expect(store.history(a.file_id)).toHaveLength(days === 70 ? 1 : 2);
  }
});

it("protects resting places under age and size pressure", async () => {
  const { store, save, db } = await setup();
  const a = await save("pinned");
  store.recordCopy("resting", a.id, 1);
  const b = await save("old", a.id);
  await save("new", b.id);
  db.prepare("UPDATE drive_versions SET bytes=5000000000 WHERE id=?").run(b.id);
  await store.cleanup();
  expect(store.history(a.file_id).map((v) => v.number)).toEqual([3, 1]);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 86400000 * 40);
  await store.cleanup();
  expect(String(await store.read(a.id))).toBe("pinned");
});

it.each(["head", "start"])("saves beside a damaged %s", async (which) => {
  const { store, drive, save } = await setup();
  const a = await save("a\nb");
  const b = await save("A\nb", a.id);
  rmSync(blobPath(which === "head" ? b.sha256 : a.sha256));
  const next = await save("a\nB", a.id);
  expect(String(await store.read(next.id))).toBe("a\nB");
  expect(store.list(drive)).toHaveLength(2);
});

it("leaves both bound drives usable when the combined drive would overflow", async () => {
  const { store, drive, save, db } = await setup();
  const other = await store.project(project("other", "https://github.com/o/a").canonicalId);
  await save("x");
  db.prepare(
    `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<10000)
  INSERT INTO drive_files SELECT n,?,n,n,n,NULL FROM seq`,
  ).run(other);
  expect(await store.project(project("notes", "https://github.com/o/a").canonicalId)).toBe(drive);
  expect(store.details(other)).toBeDefined();
});

it("replays an earlier accepted save after another change without conflicting", async () => {
  const { store, drive, save } = await setup();
  const a = await save("a");
  const b = await save("b", a.id);
  const c = await save("c", b.id);
  const retry = await save("b", a.id);
  expect(retry.id).toBe(c.id);
  expect(retry).toMatchObject({ path: "notes.md", saved: { id: b.id } });
  expect(store.list(drive)).toHaveLength(1);
});

it("evicts by replacement order across different files", async () => {
  const { store, save, db } = await setup();
  const clock = vi.spyOn(Date, "now").mockReturnValue(1);
  const older = await save("a");
  const later = await save("b", null, "other");
  await save("B", later.id, "other");
  clock.mockReturnValue(2);
  await save("A", older.id);
  db.exec("UPDATE drive_versions SET bytes=3000000000 WHERE number=1");
  await store.cleanup();
  expect(store.history(older.file_id)).toHaveLength(2);
  expect(store.history(later.file_id)).toHaveLength(1);
});

it("keeps large edits beside one another and checks tokens across scan blocks", async () => {
  const { store, drive, save } = await setup();
  const initial = await save("a\nb");
  await save("A\nb", initial.id);
  await save("a\n" + "B".repeat(1_000_000), initial.id);
  expect(store.list(drive)).toHaveLength(2);
  await expect(save(" ".repeat(262140) + "npm_" + "x".repeat(35) + "1")).rejects.toThrow(/access token/);
});
