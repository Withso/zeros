import { setDrivePlatform } from "./drive-platform";
import { execFileSync } from "node:child_process";
import {
  type Stats,
  existsSync,
  mkdirSync,
  mkdtempSync, realpathSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  linkSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { driveFolders } from "../drive/folders";
import { openDriveStore } from "../drive/store";
import { projectForRoot, upsertRepoByRoot, prepareGithubRemoteIdentities } from "../db/projects";
import { openZerosDb } from "../db/database";
import { setStateRootForTesting } from "../git/state";
import { publish } from "../drive/folder-io";
import { lstatSync } from "node:fs";

let root: string, a: string, b: string, finder: string;
const folder = (path: string) => join(path, ".context/drive");
const note = (base: string) => join(base, "note");
const text = (path: string) => readFileSync(path, "utf8");
const write = (path: string, value: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
};
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
const open = (path: string) => driveFolders()!.open(null, path);
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "drive-folders-")));
  setStateRootForTesting(join(root, "data"));
  mkdirSync(join(root, "data/.appdata"), { recursive: true });
  setDrivePlatform("darwin");
  a = join(root, "one");
  b = join(root, "two");
  finder = join(root, "data/drive/one");
  for (const repoRoot of [a, b]) {
    mkdirSync(repoRoot);
    upsertRepoByRoot({ repoRoot, originUrl: "https://github.com/org/one" });
  }
  git(a, "init", "-q");
  const clock = Date.now;
  vi.spyOn(Date, "now").mockImplementation(() => clock() + 5000);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setStateRootForTesting(null);
  rmSync(root, { recursive: true, force: true });
});

it("exchanges real files between a Git checkout, plain folder and Finder and ignores the Drive before git add", async () => {
  write(note(folder(a)), "first");
  await open(a);
  await open(b);
  expect(text(note(folder(b)))).toBe("first");
  expect(text(note(finder))).toBe("first");
  git(a, "add", "-A");
  expect(git(a, "status", "--porcelain")).toBe("");
  expect(text(join(a, ".git/info/exclude"))).toContain("/.context/drive");
  write(note(finder), "second");
  await driveFolders()!.poll();
  expect(text(note(folder(a)))).toBe("first");
  await open(a);
  await open(b);
  expect(text(note(folder(a)))).toBe("second");
  expect(text(note(folder(b)))).toBe("second");
  renameSync(note(folder(b)), join(folder(b), "new"));
  await driveFolders()!.open(null, b, { end: true });
  expect(existsSync(note(finder))).toBe(false);
  expect(text(join(finder, "new"))).toBe("second");
  await open(a);
  expect(text(join(folder(a), "new"))).toBe("second");
});

it("holds replacements through overlapping turns, delivers new paths and records only certain authors", async () => {
  write(note(folder(a)), "a\nb");
  await open(a);
  await open(b);
  const sync = driveFolders()!;
  const finish = await sync.begin(null, a, { chatId: "chat" });
  write(note(folder(b)), "A\nb");
  write(join(folder(b), "new"), "here");
  await open(b);
  expect(text(note(folder(a)))).toBe("a\nb");
  expect(text(join(folder(a), "new"))).toBe("here");
  write(note(folder(a)), "a\nB");
  await sync.pollTurns();
  expect(text(note(folder(a)))).toBe("a\nB");
  expect(text(note(finder))).toBe("A\nB");
  const other = await sync.begin(null, a, { chatId: "other" });
  write(join(folder(a), "new"), "both");
  await other!();
  expect(text(note(folder(a)))).toBe("a\nB");
  await finish!();
  expect(text(note(folder(a)))).toBe("A\nB");
  const store = openDriveStore()!;
  const items = store.list(text(join(folder(a), ".zeros-drive")));
  expect(items.find((row) => row.path === "note")?.chat_id).toBe("chat");
  expect(items.find((row) => row.path === "new")?.chat_id).toBeNull();
});
it("restores mass removal and lost roots but confirms a single deletion only after five seconds", async () => {
  write(note(folder(a)), "a");
  write(join(folder(a), "second"), "b");
  await open(a);
  for (const clear of [
    () => git(a, "clean", "-fdx"),
    () => rmSync(join(a, ".context"), { recursive: true }),
    () => {
      rmSync(note(folder(a)));
      rmSync(join(folder(a), "second"));
    },
  ]) {
    clear();
    await open(a);
    expect(text(note(folder(a)))).toBe("a");
    expect(text(join(folder(a), "second"))).toBe("b");
  }
  const now = Date.now(),
    clock = vi.spyOn(Date, "now").mockReturnValue(now);
  rmSync(note(folder(a)));
  await open(a);
  clock.mockReturnValue(now + 4999);
  await open(a);
  expect(text(note(finder))).toBe("a");
  clock.mockReturnValue(now + 5001);
  await open(a);
  expect(existsSync(note(finder))).toBe(false);
  expect(openZerosDb().prepare("SELECT count(*) FROM drive_copies").pluck().get()).toBe(2);
  rmSync(a, { recursive: true });
  await open(a);
  expect(text(join(finder, "second"))).toBe("b");
});
it("does not touch tracked, linked, disabled or differently marked places", async () => {
  write(note(folder(a)), "tracked");
  git(a, "add", "-f", ".context/drive/note");
  await open(a);
  expect(existsSync(join(folder(a), ".zeros-drive"))).toBe(false);
  mkdirSync(join(b, ".context"));
  symlinkSync(folder(a), folder(b));
  await open(b);
  expect(existsSync(join(folder(a), ".zeros-drive"))).toBe(false);
  rmSync(folder(b));
  write(join(folder(b), ".zeros-drive"), "other");
  const log = vi.spyOn(console, "warn").mockImplementation(() => {});
  await open(b);
  await open(b);
  expect(log).toHaveBeenCalledTimes(1);
  expect(text(join(folder(b), ".zeros-drive"))).toBe("other");
  setDrivePlatform("linux");
  expect(driveFolders()).toBeNull();
});
it("leaves binary and large files at the source, rejects links and nested repositories and catches late edits", async () => {
  const dir = folder(a);
  write(note(dir), "first");
  write(join(dir, "image"), "\0binary");
  write(join(dir, "large"), "a".repeat(1000001));
  write(join(dir, "key.pem"), "private");
  symlinkSync(note(dir), join(dir, "alias"));
  write(join(dir, "link1"), "linked");
  linkSync(join(dir, "link1"), join(dir, "link2"));
  write(join(dir, "repo/file"), "outside");
  git(join(dir, "repo"), "init", "-q");
  write(join(dir, "x/".repeat(17), "deep"), "deep");
  execFileSync("mkfifo", [join(dir, "pipe")]);
  await open(a);
  await open(b);
  expect(text(join(finder, "image"))).toBe("\0binary");
  expect(existsSync(join(folder(b), "image"))).toBe(false);
  expect(existsSync(join(folder(b), "large"))).toBe(false);
  expect(existsSync(join(finder, "repo/file"))).toBe(false);
  const key = "main:" + projectForRoot(a)!.canonicalId;
  expect(
    driveFolders()!
      .refused(key)
      .map((row) => row.path),
  ).toEqual(expect.arrayContaining(["alias", "pipe", "key.pem", "link1", "link2", "repo"]));
  const stat = lstatSync(note(dir));
  write(note(dir), "later");
  utimesSync(note(dir), stat.atime, stat.mtime);
  await expect(publish(dir, "note", Buffer.from("stale"), stat, () => true)).rejects.toThrow();
  await open(a);
  expect(text(note(finder))).toBe("later");
});

it("recovers a joined Finder folder and sleeping workspace marks after restart", async () => {
  upsertRepoByRoot({ repoRoot: b, originUrl: "https://github.com/org/two" });
  write(note(folder(a)), "one");
  write(note(folder(b)), "two");
  await open(a);
  await open(b);
  const old = join(root, "data/drive/two");
  write(join(old, ".DS_Store"), "Finder");
  write(join(old, "waiting"), "finder");
  const mark = text(join(folder(a), ".zeros-drive"));
  for (const repo of [a, b]) {
    const p = projectForRoot(repo)!;
    prepareGithubRemoteIdentities(p, [
      { remote: "origin", url: p.originUrl!, repositoryId: "123", nodeId: "node", owner: "org", repo: "one" },
    ]);
    await openDriveStore()!.project(p.canonicalId);
  }
  setStateRootForTesting(join(root, "data"));
  mkdirSync(join(root, "data/.appdata"), { recursive: true });
  await open(b);
  await open(a);
  expect(text(join(folder(b), ".zeros-drive"))).toBe(mark);
  expect(text(join(finder, "waiting"))).toBe("finder");
  expect(existsSync(old)).toBe(false);
  const store = openDriveStore()!;
  expect(await Promise.all(store.list(mark).map(async (row) => String(await store.read(row.id))))).toEqual(
    expect.arrayContaining(["one", "two", "finder"]),
  );
});

it("starts a turn while a different folder is still stalled", async () => {
  const sync = driveFolders()!;
  await open(a);
  await open(b);
  const { Reconciler } = await import("../drive/reconcile");
  const original = Reconciler.prototype.sync;
  let release!: () => void, started!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    started = resolve;
  });
  vi.spyOn(Reconciler.prototype, "sync").mockImplementation(async function (
    this: InstanceType<typeof Reconciler>,
    place,
    options,
  ) {
    if (place.root === folder(a)) {
      started();
      await blocked;
    }
    return original.call(this, place, options);
  });
  const slow = open(a);
  await waiting;
  const start = performance.now();
  const finish = await sync.begin(null, b, { chatId: "fast" });
  const elapsed = performance.now() - start;
  release();
  await slow;
  await finish!();
  console.log("turn with a blocked peer ms", elapsed);
  expect(elapsed).toBeLessThan(1000);
});

const fault = vi.hoisted(() => ({ skip: "", link: "", once: false }));
vi.mock("node:fs/promises", async (load) => {
  const fs = await load<typeof import("node:fs/promises")>();
  return {
    ...fs,
    lstat: async (path: string, ...args: []) => {
      if (fault.skip && String(path).endsWith(fault.skip)) throw Object.assign(new Error("gone"), { code: "ENOENT" });
      return fs.lstat(path, ...args);
    },
    readdir: async (path: string, ...args: []) => {
      if (fault.once) {
        fault.once = false;
        throw Object.assign(new Error("try again"), { code: "EIO" });
      }
      return fs.readdir(path, ...args);
    },
  };
});
vi.mock("node:fs", async (load) => {
  const fs = await load<typeof import("node:fs")>();
  return {
    ...fs,
    linkSync: (from: string, to: string) => {
      if (fault.link && to.endsWith("/note")) throw Object.assign(new Error("busy"), { code: fault.link });
      return fs.linkSync(from, to);
    },
  };
});
afterEach(() => {
  fault.skip = "";
  fault.link = "";
  fault.once = false;
});

it("takes the rest when a name vanishes between listing and stat", async () => {
  write(note(folder(a)), "survives");
  write(join(folder(a), "temp"), "gone");
  fault.skip = "/temp";
  await driveFolders()!.open(null, a, { end: true });
  expect(text(note(finder))).toBe("survives");
});
it("tries the last scan again after a listing error", async () => {
  await open(a);
  write(note(folder(a)), "last");
  fault.once = true;
  await driveFolders()!.open(null, a, { archive: true, removing: true });
  expect(text(note(finder))).toBe("last");
});
it("waits for writes to settle except at final intake", async () => {
  vi.mocked(Date.now).mockRestore();
  write(note(folder(a)), "half");
  await open(a);
  expect(existsSync(note(finder))).toBe(false);
  write(note(folder(a)), "complete");
  await driveFolders()!.open(null, a, { end: true });
  expect(text(note(finder))).toBe("complete");
});
it("ignores operating system metadata and removes only expired staging files", async () => {
  const stale = ".zeros-" + crypto.randomUUID(),
    fresh = ".zeros-" + crypto.randomUUID();
  for (const name of [
    ".DS_Store",
    ".localized",
    "._name",
    "Icon\r",
    "Thumbs.db",
    "desktop.ini",
    "~$test",
    "a.swp",
    ".zeros-other",
    stale,
    fresh,
  ])
    write(join(folder(a), name), "hidden");
  utimesSync(join(folder(a), stale), 1, 1);
  await open(a);
  expect(driveFolders()!.refused("main:" + projectForRoot(a)!.canonicalId)).toEqual([]);
  expect(existsSync(join(folder(a), stale))).toBe(false);
  expect(existsSync(join(folder(a), fresh))).toBe(true);
  expect(existsSync(join(finder, "a.swp"))).toBe(false);
});
it.each(["", "EOPNOTSUPP"])("publishes a new file exclusively (hard links: %s)", async (error) => {
  fault.link = error;
  const staged: Stats[] = [];
  const put = await publish(b, "note", Buffer.from("first"), undefined, () => true, (stat) => staged.push(stat));
  // What is recorded for a crash is the file that's really there.
  expect(staged.at(-1)!.ino).toBe(put!.ino);
  expect(put).toMatchObject({ nlink: 1, size: 5 });
  await expect(publish(b, "note", Buffer.from("second"), undefined, () => true)).rejects.toThrow();
  expect(text(note(b))).toBe("first");
});
it("never reports a transient publication error as a refusal", async () => {
  write(note(folder(a)), "ok");
  fault.link = "EEXIST";
  await driveFolders()!.open(null, a, { end: true });
  const id = text(join(folder(a), ".zeros-drive"));
  expect(driveFolders()!.refused("finder:" + id)).toEqual([]);
  fault.link = "";
  await driveFolders()!.poll();
  expect(text(note(finder))).toBe("ok");
});

it("watches a nested Finder edit and only wakes a workspace with a running turn", async () => {
  vi.mocked(Date.now).mockRestore();
  await open(a);
  await open(b);
  const folders = driveFolders()!;
  const stop = folders.start();
  try {
    const end = await folders.begin(null, b, { chatId: "busy" });
    await new Promise((done) => setTimeout(done, 400));
    write(join(finder, "inner", "from-finder"), "picked up");
    await vi.waitFor(() => expect(existsSync(join(folder(b), "inner", "from-finder"))).toBe(true), {
      timeout: 6000,
      interval: 100,
    });
    expect(existsSync(join(folder(a), "inner", "from-finder"))).toBe(false);
    await end!();
    await open(a);
    expect(text(join(folder(a), "inner", "from-finder"))).toBe("picked up");
  } finally {
    await stop();
  }
}, 10000);

it("keeps every complete save through concurrent intake and Finder changes", async () => {
  const sync = driveFolders()!;
  await open(a);
  await open(b);
  const left = await sync.begin(null, a, { chatId: "left" });
  const right = await sync.begin(null, b, { chatId: "right" });
  const expected = new Set<string>();
  for (let i = 0; i < 20; i++) {
    write(join(finder, "change" + i), "start" + i);
    expected.add("start" + i);
  }
  await sync.poll();
  for (let batch = 0; batch < 4; batch++) {
    for (let j = 0; j < 50; j++) {
      const i = batch * 50 + j;
      for (const [base, prefix] of [
        [a, "left"],
        [b, "right"],
      ]) {
        write(join(folder(base), prefix + i), prefix + i);
        expected.add(prefix + i);
      }
      if (j < 5) {
        const n = batch * 5 + j;
        write(join(finder, "change" + n), "edit" + n);
        expected.add("edit" + n);
      }
    }
    await Promise.all([sync.pollTurns(), sync.poll()]);
  }
  await Promise.all([left!(), right!()]);
  await open(a);
  await open(b);
  const drive = text(join(finder, ".zeros-drive")),
    store = openDriveStore()!;
  const rows = store.list(drive);
  expect(rows).toHaveLength(420);
  for (const row of rows) {
    const content = String(await store.read(row.id));
    for (const dir of [folder(a), folder(b), finder]) expect(text(join(dir, row.path))).toBe(content);
    for (const v of store.history(row.file_id)) expected.delete(String(await store.read(v.id)));
  }
  expect(expected.size).toBe(0);
}, 40000);

it("never promotes restored old contents after history expiry, including on a later scan", async () => {
  write(note(folder(a)), "newest");
  await open(a);
  write(note(folder(b)), "uncaptured");
  await driveFolders()!.open(null, b, { restore: true });
  await open(b);
  expect(text(note(folder(b)))).toBe("newest");
  const store = openDriveStore()!;
  const entries = store.list(text(join(folder(b), ".zeros-drive")));
  expect(entries).toHaveLength(2);
  const other = entries.find((row) => row.path !== "note")!;
  expect(String(await store.read(other.id))).toBe("uncaptured");
});

it("keeps organization Drives out of the Local Finder sweep", async () => {
  const store = openDriveStore()!;
  const id = await store.project(projectForRoot(a)!.canonicalId, "org");
  await driveFolders()!.poll();
  expect(existsSync(join(root, "data/drive", store.details(id)!.finder_name))).toBe(false);
});

it("checks Git only on first use, changes to exclusions, a lost mark or reopening", async () => {
  const probes = vi.spyOn(await import("../git/git-exec"), "runGitProbeSync");
  const sync = driveFolders()!;
  await open(a);
  const finish = await sync.begin(null, a, { chatId: "a" });
  for (let i = 0; i < 20; i++) await sync.pollTurns();
  expect(probes).toHaveBeenCalledTimes(3);
  write(join(a, ".git/info/exclude"), "# changed");
  await sync.pollTurns();
  expect(text(join(a, ".git/info/exclude"))).toContain("/.context/drive");
  expect(probes).toHaveBeenCalledTimes(6);
  rmSync(join(folder(a), ".zeros-drive"));
  await sync.pollTurns();
  expect(probes).toHaveBeenCalledTimes(9);
  await finish!();
  write(note(folder(a)), "tracked");
  git(a, "add", "-f", ".context/drive/note");
  await open(a);
  expect(existsSync(note(finder))).toBe(false);
});

it("retains both independent shell appends from the same initial copy", async () => {
  write(note(folder(a)), "start\n");
  await open(a);
  await open(b);
  const endA = await driveFolders()!.begin(null, a, { chatId: "left" });
  const endB = await driveFolders()!.begin(null, b, { chatId: "right" });
  writeFileSync(note(folder(a)), "one\n", { flag: "a" });
  writeFileSync(note(folder(b)), "two\n", { flag: "a" });
  await endA!();
  await endB!();
  await open(a);
  expect(text(note(folder(a)))).toBe("start\none\ntwo\n");
});
it("records a single undo range for a scan with 21 missing files and a surviving file", async () => {
  for (let i = 0; i < 22; i++) write(join(folder(a), "file" + i), "x");
  await open(a);
  for (let i = 0; i < 21; i++) rmSync(join(folder(a), "file" + i));
  await driveFolders()!.open(null, a, { end: true });
  const drive = text(join(folder(a), ".zeros-drive"));
  const store = openDriveStore()!;
  expect(store.lastDeletion(drive)).toMatchObject({ count: 21 });
  expect(store.list(drive)).toHaveLength(1);
});

it("takes in a local file when its receipt references neither a version nor an addition", async () => {
  write(note(folder(a)), "my local text");
  await open(a);
  const store = openDriveStore()!;
  const drive = text(join(folder(a), ".zeros-drive"));
  const first = store.byPath(drive, "note")!;
  await store.save(drive, "note", Buffer.from("new shared text"), first.id, { who: "person" }, crypto.randomUUID());
  // The receipt's size and timestamps match, but only the working copy still
  // contains the old bytes. The missing version must invalidate the receipt.
  expect(openZerosDb().prepare("DELETE FROM drive_versions WHERE id=?").run(first.id).changes).toBe(1);
  await open(a);
  expect(text(note(folder(a)))).toBe("my local text");
  const contents = await Promise.all(store.list(drive).map(async (v) => String(await store.read(v.id))));
  expect(contents.sort()).toEqual(["my local text", "new shared text"]);
});

it("catches Finder up with direct store writes when opening a workspace", async () => {
  await open(a);
  const store = openDriveStore()!;
  const drive = text(join(folder(a), ".zeros-drive"));
  await store.save(drive, "note", Buffer.from("direct"), null, { who: "person" }, crypto.randomUUID());
  await open(a);
  expect(text(note(folder(a)))).toBe("direct");
  expect(text(note(finder))).toBe("direct");
});

it("leaves a folder alone when its mark is a link or a pipe", async () => {
  write(join(root, "elsewhere"), "not ours");
  for (const [workspace, make] of [
    [a, (file: string) => symlinkSync(join(root, "elsewhere"), file)],
    [b, (file: string) => execFileSync("mkfifo", [file])],
  ] as const) {
    write(note(folder(workspace)), "mine");
    make(join(folder(workspace), ".zeros-drive"));
    await open(workspace);
  }
  expect(text(join(root, "elsewhere"))).toBe("not ours");
  for (const workspace of [a, b]) expect(text(note(folder(workspace)))).toBe("mine");
  expect(existsSync(note(finder))).toBe(false);
});

it("attributes the end scan after a retry, even with another prompt queued, and remembers both turns", async () => {
  const { handleDrive } = await import("../drive/window");
  const { Reconciler } = await import("../drive/reconcile");
  const turns = driveFolders()!;
  await open(a);
  const finish = await turns.begin(null, a, { chatId: "chat", turnId: "first" });
  write(join(folder(a), "MEMORY.md"), "one\n");
  const original = Reconciler.prototype.sync;
  let failed = false;
  const sync = vi.spyOn(Reconciler.prototype, "sync").mockImplementation(function (
    this: InstanceType<typeof Reconciler>,
    place,
    options,
  ) {
    if (options.end && !failed) {
      failed = true;
      return Promise.reject(Error("retry"));
    }
    return original.call(this, place, options);
  });
  const closing = finish!();
  const next = await turns.begin(null, a, { chatId: "chat", turnId: "second" });
  await closing;
  expect(failed).toBe(true);
  sync.mockRestore();
  write(join(folder(a), "MEMORY.md"), "one\ntwo\n");
  await next!();
  const ask = (turnId?: string) => handleDrive("drive.chatChanges", { chatId: "chat", turnId }, true);
  expect(await ask("first")).toMatchObject({ changes: [{ turnId: "first", kind: "added", path: "MEMORY.md" }] });
  expect(await ask("second")).toMatchObject({ changes: [{ turnId: "second", kind: "changed" }] });
  expect(await ask()).toMatchObject({ changes: [{ turnId: "first" }, { turnId: "second" }] });
});

it.each(["same", "different", "interleaved", "unterminated", "terminated"])("keeps additions separate by answer (%s)", async (scenario) => {
  const { handleDrive } = await import("../drive/window");
  const { randomUUID } = await import("node:crypto");
  const folders = driveFolders()!;
  await open(a);
  await open(b);
  const store = openDriveStore()!,
    drive = await store.project(projectForRoot(a)!.canonicalId);
  const add = async (chatId: string, line: string) =>
    (await store.add(drive, "log.md", Buffer.from(line), { who: "agent", chatId }, randomUUID())).saved!;
  const start = scenario === "unterminated" ? "start" : scenario === "terminated" ? "start\n" : "";
  const before = start
    ? (await store.save(drive, "log.md", Buffer.from(start), null, { who: "person" }, randomUUID())).saved!.id
    : null;
  const q = scenario === "same" ? "p" : "q";
  const endP = await folders.begin(null, a, { chatId: "p", turnId: "one" });
  const first = await add("p", "first");
  if (q === "p") await endP!();
  const endQ = await folders.begin(null, q === "p" ? a : b, { chatId: q, turnId: "two" });
  const second = await add(q, "second");
  if (scenario === "interleaved") await add("p", "third");
  await endQ!();
  if (q !== "p") await endP!();
  const ask = async (chatId: string, turnId: string) => {
    const r = await handleDrive("drive.chatChanges", { chatId, turnId }, true);
    if (!("changes" in r)) throw Error("missing changes");
    return r.changes;
  };
  const one = await ask("p", "one"),
    two = await ask(q, "two");
  expect(two).toMatchObject([{ before: first.id, after: second.id }]);
  if (scenario === "interleaved") {
    expect(one).toEqual([]);
    return;
  }
  expect(one).toMatchObject([{ before, after: first.id }]);
  expect(await handleDrive("drive.undoChange", { ...one[0] }, true)).toMatchObject({ available: true });
  expect(String(await store.read(store.byPath(drive, "log.md")!.id))).toBe(start ? "start\nsecond\n" : "second\n");
});

it("opens and excludes the Drive when a parent of the checkout is a link", async () => {
  const parent = join(root, "real");
  mkdirSync(parent);
  symlinkSync(parent, join(root, "alias"), "dir");
  const repoRoot = join(root, "alias", "checkout");
  mkdirSync(repoRoot);
  git(repoRoot, "init", "-q");
  upsertRepoByRoot({ repoRoot, originUrl: "https://github.com/org/one" });
  write(note(folder(repoRoot)), "from alias");
  await open(repoRoot);
  expect(existsSync(join(folder(repoRoot), ".zeros-drive"))).toBe(true);
  await open(b);
  expect(text(note(folder(b)))).toBe("from alias");
  expect(git(repoRoot, "check-ignore", ".context/drive/note").trim()).toBe(".context/drive/note");
});

it("does not follow a linked .context", async () => {
  symlinkSync(b, join(a, ".context"), "dir");
  await open(a);
  expect(existsSync(join(b, "drive"))).toBe(false);
});

it.each(["Finder", "agent"])("keeps a case-only rename from %s and the same history everywhere", async (source) => {
  const old = "readme.md",
    next = "README.md";
  write(join(folder(a), old), "first");
  await open(a);
  write(join(folder(a), old), "second");
  await open(a);
  await open(b);
  const id = text(join(folder(a), ".zeros-drive")).trim(),
    store = openDriveStore()!;
  const file = store.byPath(id, old)!;
  const history = store.history(file.file_id);
  expect(history).toHaveLength(2);
  const dir = source === "Finder" ? finder : folder(b);
  renameSync(join(dir, old), join(dir, next));
  if (source === "Finder") await driveFolders()!.poll();
  else await driveFolders()!.open(null, b, { end: true });
  for (let i = 0; i < 2; i++) {
    await open(a);
    await open(b);
    await driveFolders()!.poll();
  }
  expect(store.byPath(id, next)).toMatchObject({ file_id: file.file_id, path: next });
  expect(store.history(file.file_id)).toEqual(history);
  for (const place of [finder, folder(a), folder(b)]) {
    expect(readdirSync(place)).toContain(next);
    expect(readdirSync(place)).not.toContain(old);
    expect(text(join(place, next))).toBe("second");
  }
});

it("leaves both spellings untouched on a case-sensitive disk", async ({ skip }) => {
  const first = join(folder(a), "readme.md"),
    other = join(folder(a), "README.md");
  write(first, "first");
  if (existsSync(other)) return skip();
  await open(a);
  write(other, "different");
  await open(a);
  await open(a);
  expect(text(first)).toBe("first");
  expect(text(other)).toBe("different");
  expect(text(join(finder, "readme.md"))).toBe("first");
});

it("keeps the edit that accompanies a case-only rename", async () => {
  write(join(folder(a), "notes/plan.md"), "before");
  await open(a);
  await open(b);
  const store = openDriveStore()!,
    id = text(join(folder(a), ".zeros-drive")).trim();
  const original = store.byPath(id, "notes/plan.md")!;
  renameSync(join(folder(b), "notes/plan.md"), join(folder(b), "notes/Plan.md"));
  write(join(folder(b), "notes/Plan.md"), "after");
  await driveFolders()!.open(null, b, { end: true });
  await open(a);
  expect(store.byPath(id, "notes/Plan.md")).toMatchObject({ file_id: original.file_id, path: "notes/Plan.md" });
  expect(store.history(original.file_id)).toHaveLength(2);
  expect(text(join(folder(a), "notes/Plan.md"))).toBe("after");
  expect(text(join(finder, "notes/Plan.md"))).toBe("after");
});
