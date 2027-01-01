import { setDrivePlatform } from "./drive-platform";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdtempSync,
  rmSync,
  renameSync,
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
import type { Answer } from "@zeros/protocol/drive/rules";
import { openDriveStore, changesQuery } from "../drive/store";

function accepted(answer: Answer) {
  if (answer.result === "refused" || !answer.newest || !answer.saved) throw new Error("Expected a published save");
  return { ...answer.newest, saved: answer.saved, result: answer.result };
}
let root: string;
const person = { who: "person" } as const;
function project(folder: string, originUrl: string | null = null) {
  const repoRoot = join(root, folder);
  upsertRepoByRoot({ repoRoot, originUrl });
  return projectForRoot(repoRoot)!;
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "zeros-drive-"));
  setDrivePlatform("darwin");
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
  const save = (text: string, base: string | null) =>
    store.save(drive, "MEMORY.md", Buffer.from(text), base, person, randomUUID()).then(accepted);
  const first = await save("start\n", null);
  const [a, b] = await Promise.all([save("start\na\n", first.id), save("start\nb\n", first.id)]);
  expect(b).toMatchObject({ kind: "merged", parent_id: a.id });
  expect(String(await store.read(b.id))).toBe("start\na\nb\n");
  expect(String(await store.read(b.second_parent_id!))).toBe("start\nb\n");
});

it.each(["0", "1", undefined])("opens Personal Drive on Mac despite a legacy switch of %s", async flag => {
  vi.stubEnv("ZEROS_DRIVE_ENABLED", flag);
  expect(openDriveStore()).not.toBeNull();
  expect(process.env.ZEROS_DRIVE_ENABLED).toBe(flag);
});

it.each([
  ["linux", undefined],
  ["win32", undefined],
  ["darwin", "host"],
] as const)("keeps Drive closed on %s with host %s despite old settings", (platform, host) => {
  setDrivePlatform(platform);
  vi.stubEnv("ZEROS_DRIVE_ENABLED", "1");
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
    store.save(drive, path, Buffer.from(value), base, agent, randomUUID()).then(accepted);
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
  expect(await store.delete(drive, a.file_id, a.id, person, randomUUID())).toMatchObject({ result: "kept" });
  await store.delete(drive, b.file_id, b.id, person, randomUUID());
  expect(store.list(drive)).toHaveLength(0);
  expect(store.list(drive, true)).toHaveLength(1);
  const c = await save("c", b.id);
  expect(c.file_id).toBe(a.file_id);
  const undo = await store.restore(drive, a.id, person, randomUUID()).then(accepted);
  expect(undo.number).toBe(5);
  expect(String(await store.read(undo.id))).toBe("a");
  const gone = await store.delete(drive, a.file_id, undo.id, person, randomUUID());
  const replacement = await save("other");
  const restored = await store.restore(drive, gone.newest!.id, person, randomUUID()).then(accepted);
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
  const retry = await restarted
    .save(drive, "notes.md", Buffer.from("second"), first.id, agent, randomUUID())
    .then(accepted);
  expect(retry.id).toBe(second.id);
  expect(restarted.history(second.file_id)).toHaveLength(2);
  expect(String(await restarted.read(first.id))).toBe("first");
  const blob = blobPath(second.sha256);
  writeFileSync(blob, "broken");
  expect(statSync(blob).mode & 0o077).toBe(0);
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
  for (const drive of [old, newer])
    await store.save(drive, "notes.md", Buffer.from(drive), null, person, randomUUID()).then(accepted);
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
  expect(store.changes(old, 1, 2).entries.map((row) => row.change)).toEqual([2]);
  expect(store.details(old)?.counter).toBe(2);
  expect(
    store
      .list(old)
      .map((row) => row.change)
      .sort(),
  ).toEqual([1, 2]);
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
  await store.save(two, "x", Buffer.from("ab"), null, person, randomUUID()).then(accepted);
  await store.save(third, "x", Buffer.from("abc"), null, person, randomUUID()).then(accepted);
  expect(store.sizes({ organization: null })).toEqual({ current: 4, history: 3, bin: 0 });
  expect(store.sizes({ organization: "org" })).toEqual({ current: 5, history: 0, bin: 0 });
  const head = store.list(drive)[0];
  await store.delete(drive, head.file_id, head.id, person, randomUUID());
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

const swap = vi.hoisted(() => ({ afterOpen: undefined as (() => void) | undefined }));
vi.mock("node:fs/promises", async (load) => {
  const fs = await load<typeof import("node:fs/promises")>();
  return {
    ...fs,
    async open(...args: Parameters<typeof fs.open>) {
      const file = await fs.open(...args);
      const replace = swap.afterOpen;
      swap.afterOpen = undefined;
      replace?.();
      return file;
    },
  };
});

it("rejects a source replaced after its file descriptor opens", async () => {
  const { store, drive } = await setup();
  const source = join(root, "original");
  const replacement = join(root, "replacement");
  writeFileSync(source, "first");
  writeFileSync(replacement, "second");
  swap.afterOpen = () => {
    renameSync(source, join(root, "moved"));
    renameSync(replacement, source);
  };
  await expect(store.saveFile(drive, root, "original", null, person, randomUUID())).rejects.toThrow(/moved/);
  expect(store.list(drive)).toHaveLength(0);
});

it("rejects links, directories, oversize files and key text without reporting their contents", async () => {
  const { store, drive } = await setup();
  const source = join(root, "source");
  mkdirSync(source);
  writeFileSync(join(source, "a"), "a");
  symlinkSync(source, join(source, "linked"));
  symlinkSync("a", join(source, "alias"));
  writeFileSync(join(source, "b"), "b");
  linkSync(join(source, "b"), join(source, "hard"));
  if (process.platform !== "win32") execFileSync("mkfifo", [join(source, "pipe")]);
  for (const name of ["linked/a", "alias", "hard", ...(process.platform === "win32" ? [] : ["pipe"])])
    await expect(store.saveFile(drive, source, name, null, person, randomUUID())).resolves.toMatchObject({
      result: "refused",
      code: "name",
    });
  mkdirSync(join(source, "folder"));
  writeFileSync(join(source, "large"), "");
  truncateSync(join(source, "large"), 100_000_001);
  for (const name of [
    "folder",
    "large",
    "../else",
    ".env",
    "credentials",
    "node_modules/file",
    "COM1.txt",
  ])
    await expect(store.saveFile(drive, source, name, null, person, randomUUID())).resolves.toMatchObject({
      result: "refused",
    });
  for (const prefix of ["gh" + "p_", "sk-" + "proj-", "xox" + "b-", "rk_" + "live_"]) {
    const secret = prefix + "a".repeat(40) + "1";
    await expect(store.save(drive, "a", Buffer.from(secret), null, person, randomUUID())).resolves.toMatchObject({
      result: "refused",
      code: "key",
    });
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
  await store.delete(drive, binned.file_id, binned.id, person, randomUUID());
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
    const file = db.prepare("INSERT INTO drive_files SELECT ?,drive_id,?,?,?,?,NULL FROM drive_files WHERE id=?");
    const version = db.prepare(
      "INSERT INTO drive_versions SELECT ?,?,1,sha256,bytes,NULL,NULL,kind,who,NULL,NULL,NULL,created_at,NULL,?,?,NULL FROM drive_versions WHERE id=?",
    );
    for (let i = 1; i < 10000; i++) {
      const name = "note" + i;
      file.run(name, name, name, name, i + 1, first.file_id);
      version.run(name, name, i + 1, randomUUID(), first.id);
    }
  })();
  db.prepare("UPDATE drives SET counter=10000 WHERE id=?").run(drive);
  const start = performance.now();
  const list = store.list(drive);
  const listed = performance.now();
  await save("next", first.id);
  const done = performance.now();
  process.stdout.write(`Drive 10k list/save ms ${listed - start} ${done - listed}\n`);
  expect(list).toHaveLength(10000);
  await expect(store.save(drive, "extra", Buffer.from("more"), null, person, randomUUID())).resolves.toMatchObject({
    result: "refused",
    code: "full",
  });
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
  const version = await store.saveFile(drive, root, "memo.md", null, agent, randomUUID()).then(accepted);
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
  INSERT INTO drive_files SELECT n,?,n,n,n,n,NULL FROM seq`,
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
  await expect(
    store.save(
      drive,
      "key",
      Buffer.from(" ".repeat(262140) + "npm_" + "x".repeat(35) + "1"),
      null,
      person,
      randomUUID(),
    ),
  ).resolves.toMatchObject({ result: "refused", code: "key" });
});

it("accepts B from the original A after another writer returned to A", async () => {
  const { save, store, drive } = await setup();
  const a = await save("A");
  const b = await save("B", a.id);
  await save("A", b.id);
  const again = await save("B", a.id);
  expect(String(await store.read(again.id))).toBe("B");
  expect(store.list(drive)).toHaveLength(1);
});

it("pages latest changes including a rename, restore beside a replacement and expired deletes", async () => {
  const { store, drive, save } = await setup();
  const a = await save("a");
  const b = await save("b", a.id);
  const c = await save("c", null, "gone");
  await store.delete(drive, c.file_id, c.id, agent, randomUUID());
  await store.delete(drive, b.file_id, b.id, agent, randomUUID());
  await save("b", null, "renamed.md");
  await save("replacement");
  const restored = accepted(await store.restore(drive, b.id, agent, randomUUID()));
  expect(restored.path).not.toBe("notes.md");
  const first = store.changes(drive, 0, 2);
  expect(first).toMatchObject({
    reset: false,
    next: 6,
    more: true,
    entries: [
      { change: 4, kind: "deleted" },
      { change: 6, path: "renamed.md" },
    ],
  });
  expect(store.changes(drive, first.next, 2)).toMatchObject({
    reset: false,
    next: 8,
    more: false,
    entries: [
      { change: 7, path: "notes.md" },
      { change: 8, path: restored.path },
    ],
  });
  expect(store.changes(drive, 9, 2).reset).toBe(true);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31 * 86400000);
  await store.cleanup();
  expect(store.changes(drive, 3, 2).reset).toBe(true);
  expect(store.changes(drive, 4, 2).reset).toBe(false);
});

it("remembers a UUID across restart, deletion, history pruning and permanent expiry", async () => {
  const { drive, save } = await setup();
  const id = randomUUID();
  const send = (text = "a", path = "notes.md", base: string | null = null) =>
    openDriveStore()!.save(drive, path, Buffer.from(text), base, agent, id);
  const original = await send();
  expect(original.result).toBe("saved");
  const a = original.saved!;
  const b = await save("b", a.id);
  setZerosDbPathForTesting(join(root, "zeros.db"));
  const again = openDriveStore()!;
  expect(await send()).toMatchObject({ result: "saved", saved: { id: a.id }, newest: { id: b.id } });
  for (const answer of [await send("b"), await send("a", "other"), await send("a", "notes.md", b.id)]) {
    expect(answer).toMatchObject({ result: "refused", code: "reused" });
  }
  expect(again.details(drive)?.counter).toBe(2);
  const clock = vi.spyOn(Date, "now").mockReturnValue(a.created_at + 31 * 86400000);
  await again.cleanup();
  expect(await send()).toMatchObject({ result: "saved", saved: null, newest: { id: b.id } });
  const deletion = randomUUID();
  const drop = () => again.delete(drive, a.file_id, b.id, agent, deletion);
  const gone = await drop();
  expect(gone.result).toBe("deleted");
  expect(await drop()).toEqual(gone);
  expect((await send()).newest?.kind).toBe("deleted");
  clock.mockReturnValue(a.created_at + 62 * 86400000);
  await again.cleanup();
  expect(await send()).toEqual({ result: "saved", saved: null, newest: null });
  expect(await drop()).toEqual({ result: "deleted", saved: null, newest: null });
  expect(again.details(drive)?.counter).toBe(3);
});

it("uses one save ID for all versions in a merge or conflict and replays the original answer", async () => {
  const { store, drive, save } = await setup();
  const a = await save("a\nb");
  await save("A\nb", a.id);
  const merged = await save("a\nB", a.id);
  expect(merged.result).toBe("merged");
  expect(merged.save_id).toBe(merged.saved.save_id);
  expect((await save("A\nB", merged.id)).result).toBe("same");
  const both = await save("other", null);
  expect(both.result).toBe("both");
  expect(store.list(drive).every((row) => row.save_id === both.save_id)).toBe(true);
  const id = randomUUID();
  const restore = () => store.restore(drive, a.id, agent, id);
  const restored = await restore();
  expect(await restore()).toEqual(restored);
  expect(await store.save(drive, "notes.md", Buffer.from("other"), null, agent, both.save_id)).toMatchObject({
    result: "both",
    newest: { id: restored.newest!.id },
    saved: { id: both.id },
  });
});

it("reports validation per path and rolls a failed mark back with its version and counter", async () => {
  const { store, drive, db, save } = await setup();
  const id = randomUUID();
  const send = () =>
    store.save(drive, "a", Buffer.from("hello"), null, agent, id, { place: "ws", path: "a", mtimeMs: 1, ctimeMs: 2 });
  db.exec("CREATE TEMP TRIGGER fail_mark BEFORE INSERT ON drive_copies BEGIN SELECT raise(ABORT,'mark failed'); END");
  await expect(send()).rejects.toThrow("mark failed");
  expect(store.details(drive)?.counter).toBe(0);
  expect(store.list(drive)).toEqual([]);
  db.exec("DROP TRIGGER fail_mark");
  const row = accepted(await send());
  expect(store.copy("ws", row.file_id)?.version_id).toBe(row.saved.id);
  expect(row.machine_id).toBeNull();
  for (const [path, code] of [
    ["../bad", "name"],
    ["key.pem", "key"],
    ["a/b", "taken"],
  ]) {
    expect(await store.save(drive, path, Buffer.from("test"), null, agent, randomUUID())).toMatchObject({
      result: "refused",
      code,
    });
  }
  const large = join(root, "huge");
  writeFileSync(large, "");
  truncateSync(large, 100000001);
  expect(await store.saveFile(drive, root, "huge", null, agent, randomUUID())).toMatchObject({
    result: "refused",
    code: "size",
  });
  expect((await save("fine")).result).toBe("saved");
  const plan = (sql: string, ...args: unknown[]) =>
    JSON.stringify(db.prepare("EXPLAIN QUERY PLAN " + sql).all(...args));
  expect(plan(changesQuery, drive, 0, 2)).toContain("drive_changes");
  expect(plan("SELECT * FROM drive_saves WHERE save_id=?", id)).toContain("sqlite_autoindex_drive_saves");
});

it.each([true, false])("serializes 50 concurrent writes without gaps, shared path %s", async (shared) => {
  const { store, drive, save, db } = await setup();
  const writes = await Promise.all(
    Array.from({ length: 50 }, (_, i) => save("value" + i, null, shared ? "same" : "file" + i)),
  );
  const changes = db.prepare("SELECT change FROM drive_versions ORDER BY change").pluck().all();
  expect(changes).toEqual(Array.from({ length: shared ? 99 : 50 }, (_, i) => i + 1));
  expect(store.details(drive)?.counter).toBe(changes.length);
  for (const [i, write] of writes.entries()) expect(String(await store.read(write.saved.id))).toBe("value" + i);
  if (shared) expect(store.history(writes[0].file_id)).toHaveLength(50);
});

it("expires receipts after 90 days and keeps a retry with an expired base beside the current text", async () => {
  const { store, drive, save, db } = await setup();
  const base = await save("start");
  const id = randomUUID();
  const send = () => store.save(drive, "notes.md", Buffer.from("old"), base.id, agent, id);
  const old = accepted(await send());
  const newest = await save("current", old.id);
  const clock = vi.spyOn(Date, "now").mockReturnValue(old.created_at + 90 * 86400000);
  await store.cleanup();
  expect(await send()).toMatchObject({ result: "saved", saved: null, newest: { id: newest.id } });
  clock.mockReturnValue(old.created_at + 91 * 86400000);
  await store.cleanup();
  expect(db.prepare("SELECT count(*) FROM drive_saves").pluck().get()).toBe(0);
  const retry = await send();
  expect(retry).toMatchObject({ result: "both", newest: { id: newest.id } });
  expect(String(await store.read(retry.saved!.id))).toBe("old");
  expect(store.list(drive)).toHaveLength(2);
  expect(store.list(drive).find((row) => row.path === "notes.md")?.id).toBe(newest.id);
  expect(await send()).toEqual(retry);
});

it("distinguishes a missing target and invalid program input", async () => {
  const { store, drive } = await setup();
  await expect(store.save(drive, "a", Buffer.from("x"), null, agent, "1")).rejects.toThrow(/UUID/);
  expect(await store.delete(drive, "missing", "missing", agent, randomUUID())).toMatchObject({
    result: "refused",
    code: "gone",
  });
  expect(await store.restore(drive, "missing", agent, randomUUID())).toMatchObject({ result: "refused", code: "gone" });
});

it("groups 50 simultaneous additions, keeps each prefix addressable and retries once even after restart", async () => {
  const { store, drive, save, db } = await setup();
  const base = await save("start");
  const ids = Array.from({ length: 50 }, () => randomUUID());
  const add = (index: number) =>
    openDriveStore()!
      .add(drive, "notes.md", Buffer.from("line " + index), { ...agent, chatId: "chat" + index }, ids[index])
      .then(accepted);
  const all = await Promise.all(ids.map((_, index) => add(index)));
  const last = all.at(-1)!;
  expect(store.history(base.file_id)).toHaveLength(2);
  expect(last.number).toBe(2);
  expect(last.chat_id).toBe("chat49");
  expect(store.contributors(last)).toHaveLength(50);
  expect(store.contributors(last)[0]).toMatchObject({ chat: "chat0", additions: [{ offset: 5, bytes: 8 }] });
  expect(String(await store.read(all[0].id))).toBe("start\nline 0\n");
  expect(db.prepare("SELECT sum(length(fragment)) FROM drive_additions").pluck().get()).toBe(last.bytes - base.bytes);
  expect(existsSync(blobPath(last.sha256))).toBe(false);
  const expected = "start\n" + ids.map((_, i) => "line " + i + "\n").join("");
  expect(String(await store.read(last.id))).toBe(expected);
  expect((await add(0)).saved.id).toBe(all[0].id);
  const filename = db.name;
  setZerosDbPathForTesting(null);
  setZerosDbPathForTesting(filename);
  expect((await add(0)).saved.id).toBe(all[0].id);
  expect(String(await openDriveStore()!.read(last.id))).toBe(expected);
  expect(openDriveStore()!.details(drive)!.counter).toBe(51);
});
it("combines a mid-file edit from a pinned prefix with later appends", async () => {
  const { store, drive, save } = await setup();
  await save("first\nmiddle\nlast\n");
  const add = (s: string) => store.add(drive, "notes.md", Buffer.from(s), agent, randomUUID()).then(accepted);
  const a = await add("A");
  store.recordCopy("p", a.id, 0);
  await add("B");
  const merged = await save("first\nchanged\nlast\nA\n", a.id);
  expect(String(await store.read(merged.id))).toBe("first\nchanged\nlast\nA\nB\n");
  const old = await store.restore(drive, a.id, person, randomUUID());
  expect(String(await store.read(accepted(old).id))).toBe("first\nmiddle\nlast\nA\n");
});
it("starts a new group after a minute or 256 KB and refuses binary and oversized text", async () => {
  const { store, drive, save } = await setup();
  const add = (s: string) => store.add(drive, "log", Buffer.from(s), agent, randomUUID());
  const first = accepted(await add("a"));
  const now = vi.spyOn(Date, "now").mockReturnValue(first.created_at + 60000);
  expect(accepted(await add("b")).number).toBe(2);
  expect(accepted(await add("c".repeat(256 * 1024 - 3))).number).toBe(2);
  expect(accepted(await add("d")).number).toBe(3);
  expect(await add("e".repeat(800000))).toMatchObject({ result: "refused", code: "size" });
  expect(await add("a\0b")).toMatchObject({ result: "refused" });
  await save("a\0b", null, "binary");
  expect(await store.add(drive, "binary", Buffer.from("x"), agent, randomUUID())).toMatchObject({ result: "refused" });
  now.mockReturnValue(first.created_at + 31 * 86400000);
  await store.cleanup();
  expect(String(await store.read(store.byPath(drive, "log")!.id))).toMatch(/c\nd\n$/);
});
it.each([21, 200, 5000])(
  "recovers a batch of %i after cleanup without displacing recreated paths",
  async (count) => {
    const { store, drive, save, db } = await setup();
    const first = await save("old", null, "file0");
    db.transaction(() => {
      for (let i = 1; i < count; i++) {
        db.prepare("INSERT INTO drive_files SELECT ?,drive_id,?, ?,?,?,deleted_at FROM drive_files WHERE id=?").run(
          "f" + i,
          "file" + i,
          "file" + i,
          "v" + i,
          i + 1,
          first.file_id,
        );
        db.prepare(
          "INSERT INTO drive_versions SELECT ?,?,number,sha256,bytes,parent_id,second_parent_id,kind,who,author,chat_id,workspace_id,created_at,replaced_at,?, ?, machine_id FROM drive_versions WHERE id=?",
        ).run("v" + i, "f" + i, i + 1, randomUUID(), first.id);
      }
      db.prepare("UPDATE drives SET counter=? WHERE id=?").run(count, drive);
    })();
    const before = store.list(drive);
    const start = performance.now();
    await store.deleteMany(
      drive,
      before.map((v) => ({ file: v.file_id, base: v.id })),
      agent,
    );
    const elapsed = performance.now() - start;
    const batch = store.lastDeletion(drive)!;
    expect(batch).toMatchObject({ from: count + 1, to: 2 * count, count });
    const now = vi.spyOn(Date, "now").mockReturnValue(batch.when + 29 * 86400000);
    await store.cleanup();
    expect(store.history(first.file_id)).toHaveLength(2);
    if (count === 200) for (let i = 0; i < 100; i++) await save("new", null, "file" + i);
    const undoStart = performance.now();
    expect(await store.undo(drive, batch.from, batch.to, person)).toBe(count);
    const undo = performance.now() - undoStart;
    process.stdout.write(`Drive ${count} files, delete ${elapsed.toFixed(1)} ms, undo ${undo.toFixed(1)} ms\n`);
    expect(store.list(drive).filter((row) => row.sha256 === first.sha256)).toHaveLength(count);
    if (count === 200) expect(String(await store.read(store.byPath(drive, "file0")!.id))).toBe("new");
    expect(await store.undo(drive, batch.from, batch.to, person)).toBe(0);
    now.mockRestore();
  },
  60000,
);

it("protects a whole deleted group under history pressure for 30 days and only groups more than 20", async () => {
  const { store, drive, save, db } = await setup();
  const remove = () =>
    store.deleteMany(
      drive,
      store.list(drive).map((v) => ({ file: v.file_id, base: v.id })),
      person,
    );
  for (let i = 0; i < 20; i++) await save("x", null, "small" + i);
  await remove();
  expect(store.lastDeletion(drive) ?? null).toBeNull();
  for (let i = 0; i < 21; i++) await save("one", null, "bulk" + i);
  const target = store.byPath(drive, "bulk1")!;
  await save("two", target.id, target.path);
  await remove();
  const batch = store.lastDeletion(drive)!;
  db.prepare("UPDATE drive_versions SET bytes=6000000000 WHERE id=?").run(target.id);
  await store.cleanup();
  expect(store.history(target.file_id)).toHaveLength(3);
  const clock = vi.spyOn(Date, "now").mockReturnValue(batch.when + 30 * 86400000);
  await store.cleanup();
  expect(store.history(target.file_id)).toHaveLength(0);
  expect(store.lastDeletion(drive) ?? null).toBeNull();
  clock.mockRestore();
});

it("keeps a pinned prefix across receipt expiry and releases fragments with the last reference", async () => {
  const { store, drive, save, db } = await setup();
  await save("root");
  const add = (text: string) => store.add(drive, "notes.md", Buffer.from(text), agent, randomUUID()).then(accepted);
  const early = await add("one");
  const late = await add("two");
  store.recordCopy("here", early.id, 0);
  await save("other", late.id);
  vi.spyOn(Date, "now").mockReturnValue(late.created_at + 100 * 86400000);
  await store.cleanup();
  expect(String(await store.read(early.id))).toBe("root\none\n");
  store.forgetCopy("here", early.file_id);
  await store.cleanup();
  expect(db.prepare("SELECT count(*) FROM drive_additions").pluck().get()).toBe(0);
});
