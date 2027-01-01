import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import {
  chmodSync,
  mkdtempSync,
  statSync,
  existsSync,
  readFileSync,
  writeFileSync,
  rmSync,
  mkdirSync,
  cpSync,
  renameSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { DriveMachine } from "@zeros/drive-machine";
import { connect, entry, start, ticket, type Harness } from "./harness";

let h: Harness;
const machines: DriveMachine[] = [];
const dir = mkdtempSync(join(tmpdir(), "machine-"));
beforeAll(async () => {
  h = await start();
});
afterEach(async () => {
  await Promise.all(machines.splice(0).map((m) => m.stop()));
});
afterAll(async () => {
  await h?.close();
  rmSync(dir, { recursive: true, force: true });
});
const root = (drive: string, id: string) => join(dir, drive, id, "folder");
async function open(drive: string, id: string, token = ticket(drive, id)) {
  const m = new DriveMachine({
    directory: join(dir, drive, id, "state"),
    origin: await h.url(),
    ticket: token,
    folders: [{ drive, root: root(drive, id) }],
  });
  machines.push(m);
  await m.start();
  return m;
}
const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : undefined);
it("never infers deletion from an unfetched file, even after a rescan, restart and reset", async () => {
  const d = "unfetched",
    path = "video",
    data = Buffer.alloc(1000001, 65);
  const a = await open(d, "a");
  writeFileSync(join(root(d, "a"), path), data);
  await expect.poll(() => a.list(d).length).toBe(1);
  const b = await open(d, "b");
  expect(b.list(d)).toHaveLength(1);
  expect(existsSync(join(root(d, "b"), path))).toBe(false);
  await b.scan();
  await b.stop();
  await h.inspect(d).rotate();
  const c = await open(d, "b");
  await c.scan();
  await delay(6200);
  expect((await h.inspect(d).stats()).counter).toBe(1);
  expect(readFileSync(join(root(d, "a"), path)).equals(data)).toBe(true);
  expect(existsSync(join(root(d, "b"), path))).toBe(false);
  await c.fetch(d, path);
  expect(readFileSync(join(root(d, "b"), path)).equals(data)).toBe(true);
}, 20000);

async function seed(d: string, ...paths: string[]) {
  const c = await connect(h, d, "peer", { person: true });
  c.send("save", { entries: paths.map((p) => entry(p, "initial")) });
  const versions = (await c.next("answers")).answers.map((a) => a.newest);
  return { c, versions };
}

it.each([false, true])("cleans only folders vacated by a remote delete (concurrent writer %s)", async (writer) => {
  const io = await import("@zeros/drive-machine/folder-io");
  const d = writer ? "writing" : "vacated",
    folder = root(d, "reader"),
    reports = join(folder, "reports"),
    daily = join(reports, "daily"),
    file = "reports/daily/note";
  const {
    c,
    versions: [old],
  } = await seed(d, file);
  const m = await open(d, "reader");
  await expect.poll(() => read(join(folder, file))).toBe("initial");
  mkdirSync(join(folder, "unrelated"));
  writeFileSync(join(daily, ".DS_Store"), "metadata");
  const publish = io.publish;
  const race = vi.spyOn(io, "publish").mockImplementation(async (...args) => {
    const result = await publish(...args);
    if (writer && args[1] === file && args[2] === null) writeFileSync(join(daily, "new"), "later");
    return result;
  });
  try {
    c.send("save", {
      entries: [
        {
          operation: "delete",
          fileId: old.file_id,
          base: old.id,
          saveId: crypto.randomUUID(),
        },
      ],
    });
    await c.next("answers");
    await expect.poll(() => existsSync(join(folder, file))).toBe(false);
    if (writer) {
      await expect.poll(() => m.list(d).map((f) => f.path)).toEqual(["reports/daily/new"]);
      expect(read(join(daily, "new"))).toBe("later");
      expect(read(join(daily, ".DS_Store"))).toBe("metadata");
    } else await expect.poll(() => existsSync(reports), { timeout: 2000 }).toBe(false);
    expect(existsSync(join(folder, "unrelated"))).toBe(true);
  } finally {
    race.mockRestore();
    c.close();
  }
});

it("replays one queue on two machines with the same save id and immutable bytes", async () => {
  const d = "copies",
    a = await open(d, "original");
  const file = join(root(d, "original"), "note");
  writeFileSync(file, "one");
  await expect.poll(() => a.pending).toBe(1);
  await a.stop();
  cpSync(join(dir, d, "original"), join(dir, d, "clone"), { recursive: true });
  chmodSync(join(dir, d, "clone", "state"), 0o700); // Node 22's copy drops the private mode
  writeFileSync(file, "two");
  const [left, right] = await Promise.all([open(d, "original"), open(d, "clone")]);
  await expect.poll(() => read(join(root(d, "clone"), "note"))).toBe("two");
  expect(read(file)).toBe("two");
  expect(left.pending + right.pending).toBe(0);
  expect((await h.inspect(d).stats()).counter).toBe(2);
});
it("restores a removed root, but sends a deliberate single-file deletion", async () => {
  const d = "root",
    folder = root(d, "reader");
  const { c } = await seed(d, "one", "two");
  const a = await open(d, "reader");
  await expect.poll(() => read(join(folder, "two"))).toBe("initial");
  rmSync(folder, { recursive: true });
  await expect.poll(() => read(join(folder, "one"))).toBe("initial");
  await expect.poll(() => read(join(folder, "two"))).toBe("initial");
  rmSync(join(folder, "one"));
  await expect.poll(() => a.list(d).map((f) => f.path)).toEqual(["two"]);
  expect((await h.inspect(d).stats()).counter).toBe(3);
  c.close();
}, 20000);
it("keeps links, repositories and secrets out, and restores shared rules with a reason", async () => {
  const d = "protected",
    folder = root(d, "reader");
  const { c } = await seed(d, "AGENTS.md");
  const a = await open(d, "reader", ticket(d, "reader", { organization: true }));
  writeFileSync(join(folder, "AGENTS.md"), "no");
  writeFileSync(join(folder, "note"), "token=" + "t5".repeat(15));
  symlinkSync(join(folder, "AGENTS.md"), join(folder, "link"));
  mkdirSync(join(folder, "repo/.git"), { recursive: true });
  writeFileSync(join(folder, "repo/x"), "x");
  await expect.poll(() => read(join(folder, "AGENTS.md"))).toBe("initial");
  await expect
    .poll(() => a.refused(d))
    .toEqual(
      expect.arrayContaining([
        { path: "AGENTS.md", reason: "rights" },
        { path: "note", reason: "key" },
      ]),
    );
  await a.scan();
  await delay(1250);
  expect(a.pending).toBe(0);
  expect((await h.inspect(d).stats()).counter).toBe(1);
  c.close();
});
it("does not lose a just-edited local line when an incoming edit is delivered", async () => {
  const d = "races",
    folder = root(d, "a");
  const {
    c,
    versions: [v],
  } = await seed(d, "note");
  await open(d, "a");
  await expect.poll(() => read(join(folder, "note"))).toBe("initial");
  writeFileSync(join(folder, "note"), "local");
  c.send("save", { entries: [entry("note", "remote", v.id)] });
  await c.next("answers");
  await expect
    .poll(() => h.inspect(d).audit())
    .toEqual(expect.arrayContaining([expect.stringContaining(" local"), expect.stringContaining(" remote")]));
  c.close();
});
it("does not resurrect a deletion on reconnect with the clock 25 hours ahead", async () => {
  const d = "sleep",
    folder = root(d, "a");
  const {
    c,
    versions: [v],
  } = await seed(d, "gone");
  const a = await open(d, "a");
  await expect.poll(() => read(join(folder, "gone"))).toBe("initial");
  await a.stop();
  await h.inspect(d).setTime(Date.now() + 90000000);
  c.send("save", {
    entries: [
      { operation: "delete", fileId: v.file_id, base: v.id, saveId: crypto.randomUUID() },
      entry("new", "awake"),
    ],
  });
  await c.next("answers");
  await open(d, "a");
  await expect.poll(() => read(join(folder, "new"))).toBe("awake");
  await expect.poll(() => existsSync(join(folder, "gone"))).toBe(false);
  await delay(1200);
  expect((await h.inspect(d).stats()).counter).toBe(3);
  c.close();
});
it("keeps reading inline changes while packed texts are unavailable", async () => {
  const d = "packs",
    folder = root(d, "a");
  const { c } = await seed(d, "packed");
  await h.inspect(d).night(Date.now() + 2 * 86400000);
  expect(await h.inspect(d).packed()).toBe(1);
  const real = globalThis.fetch;
  let failed = 0;
  globalThis.fetch = (url, init) => {
    if (String(url).endsWith("/texts")) {
      failed++;
      return real(url, { ...init, headers: { ...init?.headers, "X-Test-Get": "fail" } });
    }
    return real(url, init);
  };
  try {
    await open(d, "a");
    await expect.poll(() => failed).toBeGreaterThan(0);
    c.send("save", { entries: [entry("live", "working")] });
    await c.next("answers");
    await expect.poll(() => read(join(folder, "live"))).toBe("working");
    expect(read(join(folder, "packed"))).toBeUndefined();
  } finally {
    globalThis.fetch = real;
    c.close();
  }
  await expect.poll(() => read(join(folder, "packed"))).toBe("initial");
});
it.each(["renew", "remove"])("stops without touching files after %s", async (mode) => {
  const d = "lost-" + mode,
    folder = root(d, "a");
  const { c } = await seed(d, "old");
  const a = await open(d, "a");
  await expect.poll(() => read(join(folder, "old"))).toBe("initial");
  if (mode === "renew") await a.renew(null);
  else await h.inspect(d).revoke("a", 1);
  await delay(100);
  writeFileSync(join(folder, "mine"), "mine");
  await delay(1400);
  expect(read(join(folder, "old"))).toBe("initial");
  expect((await h.inspect(d).stats()).counter).toBe(1);
  c.close();
});
it("reconciles folder spelling without leaving two Linux folders", async () => {
  const d = "letters",
    folder = root(d, "a");
  const { c } = await seed(d, "Dir/x");
  await open(d, "a");
  await expect.poll(() => read(join(folder, "Dir/x"))).toBe("initial");
  renameSync(join(folder, "Dir"), join(folder, "dir"));
  await expect.poll(() => read(join(folder, "Dir/x"))).toBe("initial");
  if (process.platform === "linux") expect(existsSync(join(folder, "dir"))).toBe(false);
  c.close();
});

it("does not undo a save between the receipt and its changes page", async () => {
  const d = "receipt",
    a = await open(d, "a"),
    file = join(root(d, "a"), "x");
  writeFileSync(file, "mine");
  await expect.poll(() => a.pending).toBe(1);
  await expect.poll(() => a.pending, { interval: 5 }).toBe(0);
  await a.scan();
  await delay(65);
  expect(read(file)).toBe("mine");
});
it("keeps a refused new file queued while edits still travel, warning once", async () => {
  const d = "quota-machine",
    folder = root(d, "a"),
    reports: string[] = [];
  const a = new DriveMachine({
    directory: join(dir, d, "state"),
    origin: await h.url(),
    ticket: ticket(d, "a", { limit: 100, org: d }),
    folders: [{ drive: d, root: folder }],
    report: (_, why) => reports.push(why),
  });
  machines.push(a);
  await a.start();
  writeFileSync(join(folder, "note"), "a".repeat(100));
  await expect.poll(() => a.list(d).length).toBe(1);
  writeFileSync(join(folder, "new"), "x");
  writeFileSync(join(folder, "other"), "y");
  await expect.poll(() => reports).toEqual(["full"]);
  writeFileSync(join(folder, "note"), "y".repeat(103));
  await expect.poll(() => a.list(d)[0].bytes).toBe(103);
  expect(reports).toEqual(["full"]);
  expect(a.pending).toBe(2);
  expect(read(join(folder, "new"))).toBe("x");
});
it("uses a private queue and keeps pending work when a ticket disappears", async () => {
  const d = "queue",
    a = await open(d, "a");
  writeFileSync(join(root(d, "a"), "mine"), "text");
  await expect.poll(() => a.pending).toBe(1);
  await a.renew(null);
  await delay(1200);
  expect(a.pending).toBe(1);
  expect((await h.inspect(d).stats()).counter).toBe(0);
  expect(statSync(join(dir, d, "a/state")).mode & 0o077).toBe(0);
});
it("recovers a local save newer than the room snapshot without reintroducing an old deletion", async () => {
  const d = "rollback",
    folder = root(d, "a"),
    room = h.inspect(d);
  const {
    c,
    versions: [old],
  } = await seed(d, "gone");
  const a = await open(d, "a");
  await expect.poll(() => read(join(folder, "gone"))).toBe("initial");
  c.send("save", {
    entries: [{ operation: "delete", fileId: old.file_id, base: old.id, saveId: crypto.randomUUID() }],
  });
  await c.next("answers");
  await room.snapshot(false);
  await expect.poll(() => existsSync(join(folder, "gone"))).toBe(false);
  writeFileSync(join(folder, "new"), "after");
  await expect.poll(() => a.list(d).map((f) => f.path)).toEqual(["new"]);
  await a.stop();
  await room.snapshot(true);
  const b = await open(d, "a");
  await expect.poll(() => b.list(d).map((f) => f.path), { timeout: 4000 }).toEqual(["new"]);
  expect(read(join(folder, "new"))).toBe("after");
  expect((await room.stats()).counter).toBe(3);
  c.close();
});
it("uses one connection for two places and notices changes in a newly published subfolder", async () => {
  const d = "places",
    first = root(d, "left"),
    second = root(d, "right");
  const a = new DriveMachine({
    directory: join(dir, d, "state"),
    origin: await h.url(),
    ticket: ticket(d),
    folders: [
      { drive: d, key: "left", root: first },
      { drive: d, key: "right", root: second },
    ],
  });
  machines.push(a);
  await a.start();
  mkdirSync(join(first, "nested/child"), { recursive: true });
  writeFileSync(join(first, "nested/child/pic"), Buffer.from([255, 1, 33]));
  await expect.poll(() => existsSync(join(second, "nested/child/pic"))).toBe(true);
  expect([...readFileSync(join(second, "nested/child/pic"))]).toEqual([255, 1, 33]);
  writeFileSync(join(second, "nested/child/pic"), "updated");
  await expect.poll(() => read(join(first, "nested/child/pic"))).toBe("updated");
  expect((await h.inspect(d).stats()).counter).toBe(2);
});

it("does not auto-download a large replacement of an ordinary file", async () => {
  const d = "grows",
    { c } = await seed(d, "pic");
  const a = await open(d, "a"),
    b = await open(d, "b");
  const file = join(root(d, "b"), "pic");
  await expect.poll(() => read(file)).toBe("initial");
  await expect.poll(() => read(join(root(d, "a"), "pic"))).toBe("initial");
  writeFileSync(join(root(d, "a"), "pic"), Buffer.alloc(1000001, 93));
  await expect.poll(() => b.list(d)[0].bytes).toBe(1000001);
  await expect.poll(() => existsSync(file), { timeout: 2000 }).toBe(false);
  expect(a.pending).toBe(0);
  expect(statSync(join(root(d, "a"), "pic")).size).toBe(1000001);
  c.close();
});
it("never sends the contents of an existing folder that becomes a repository", async () => {
  const d = "nested-repo",
    folder = root(d, "a");
  const a = await open(d, "a");
  mkdirSync(join(folder, ".git"));
  writeFileSync(join(folder, "private"), "no");
  await delay(1600);
  expect(a.pending).toBe(0);
  expect((await h.inspect(d).stats()).counter).toBe(0);
});

it("restores the root even when its first save was still in flight", async () => {
  const d = "lost-with-queue",
    folder = root(d, "a");
  const a = await open(d, "a");
  writeFileSync(join(folder, "fresh"), "queued");
  await expect.poll(() => a.pending).toBe(1);
  rmSync(folder, { recursive: true });
  await expect.poll(() => read(join(folder, "fresh")), { timeout: 3500 }).toBe("queued");
  expect((await h.inspect(d).stats()).counter).toBe(1);
});
it("avoids capturing the empty intermediate state of a truncate then write", async () => {
  const d = "truncated",
    folder = root(d, "a");
  const { c } = await seed(d, "note");
  const a = await open(d, "a");
  await expect.poll(() => read(join(folder, "note"))).toBe("initial");
  writeFileSync(join(folder, "note"), "");
  await delay(55);
  writeFileSync(join(folder, "note"), "done");
  await expect.poll(() => a.list(d)[0].bytes).toBe(4);
  expect((await h.inspect(d).stats()).counter).toBe(2);
  writeFileSync(join(folder, "note"), "");
  await expect.poll(() => a.list(d)[0].bytes).toBe(0);
  c.close();
});

it("recovers a publication interrupted between the rename and recording the copy", async () => {
  const { Journal } = await import("../../../packages/drive-machine/src/journal");
  const d = "published",
    folder = root(d, "a");
  const {
    c,
    versions: [before],
  } = await seed(d, "note");
  const block = vi.spyOn(Journal.prototype, "remember").mockImplementation(() => {
    throw Error("interrupted");
  });
  try {
    const a = await open(d, "a");
    await expect.poll(() => read(join(folder, "note"))).toBe("initial");
    await expect.poll(() => block.mock.calls.length).toBeGreaterThan(0);
    await a.stop();
  } finally {
    block.mockRestore();
  }
  c.send("save", {
    entries: [{ operation: "delete", fileId: before.file_id, base: before.id, saveId: crypto.randomUUID() }],
  });
  await c.next("answers");
  const b = await open(d, "a");
  await expect.poll(() => read(join(folder, "note")), { timeout: 3000 }).toBeUndefined();
  expect(b.pending).toBe(0);
  expect((await h.inspect(d).stats()).counter).toBe(2);
  c.close();
});

it("keeps sending small edits during a stalled upload", async () => {
  const d = "upload-offline",
    folder = root(d, "a"),
    a = await open(d, "a");
  const real = globalThis.fetch;
  let release!: () => void,
    started = false;
  const blocked = new Promise<void>((r) => {
    release = r;
  });
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("/upload/")) {
      started = true;
      await blocked;
    }
    return real(url, init);
  };
  try {
    writeFileSync(join(folder, "large"), Buffer.alloc(90000, 7));
    await expect.poll(() => started).toBe(true);
    writeFileSync(join(folder, "note"), "independent");
    await expect.poll(() => a.list(d).map((f) => f.path), { timeout: 3500 }).toEqual(["note"]);
  } finally {
    globalThis.fetch = real;
    release();
  }
  await expect.poll(() => a.list(d).length).toBe(2);
});
it("coalesces unsent edits while disconnected and delivers the latest on reconnect", async () => {
  const d = "disconnected",
    folder = root(d, "a"),
    a = await open(d, "a");
  await h.inspect(d).rotate();
  await delay(100);
  writeFileSync(join(folder, "note"), "offline-1");
  await expect.poll(() => a.pending, { timeout: 650 }).toBe(1);
  writeFileSync(join(folder, "note"), "offline-2");
  await delay(100);
  expect(a.pending).toBe(1);
  await expect.poll(() => a.pending).toBe(0);
  expect((await h.inspect(d).audit()).map((line) => line.split(" ")[1])).toEqual(["offline-2"]);
});
it("skips unchanged old copies after a stable comparison", async () => {
  const blobs = await import("@zeros/drive-machine/blobs");
  const d = "stable",
    a = await open(d, "a"),
    path = join(root(d, "a"), "file");
  writeFileSync(path, "test");
  await expect.poll(() => a.list(d).length).toBe(1);
  await delay(2100);
  await a.scan();
  await delay(300);
  const spy = vi.spyOn(blobs, "readSource");
  try {
    await a.scan();
    await delay(300);
    expect(spy).not.toHaveBeenCalled();
    writeFileSync(path, "edit");
    await expect.poll(() => spy.mock.calls.length).toBeGreaterThan(0);
  } finally {
    spy.mockRestore();
  }
});
it("waits for large writes to settle before journaling", async () => {
  const d = "steady",
    a = await open(d, "a"),
    path = join(root(d, "a"), "file");
  for (let i = 0; i < 4; i++) {
    writeFileSync(path, Buffer.alloc(75000, i));
    await delay(300);
  }
  expect(a.pending).toBe(0);
  await expect.poll(() => a.list(d).length).toBe(1);
  expect((await h.inspect(d).stats()).counter).toBe(1);
});

it("removes the old copy when several remote renames arrive together", async () => {
  const d = "moves",
    folder = root(d, "reader");
  const {
    c,
    versions: [v],
  } = await seed(d, "old");
  const m = await open(d, "reader");
  await expect.poll(() => read(join(folder, "old"))).toBe("initial");
  const rename = (path: string, name: string) => ({
    operation: "rename",
    fileId: v.file_id,
    saveId: crypto.randomUUID(),
    path,
    name,
  });
  c.send("save", { entries: [rename("old", "middle"), rename("middle", "new")] });
  expect((await c.next("answers")).counter).toBe(3);
  await expect.poll(() => read(join(folder, "new"))).toBe("initial");
  await expect.poll(() => existsSync(join(folder, "old"))).toBe(false);
  expect(m.list(d).map((x) => x.path)).toEqual(["new"]);
  c.close();
});

it("moves a large file on the writer, a reader and a sleeping reader without fetching it elsewhere", async () => {
  const d = "large-move",
    data = Buffer.alloc(1000001, 65);
  const writer = await open(d, "writer");
  mkdirSync(join(root(d, "writer"), "old"));
  writeFileSync(join(root(d, "writer"), "old/film"), data);
  await expect.poll(() => writer.list(d).length, { timeout: 9000 }).toBe(1);
  for (const id of ["awake", "away", "changed", "absent"]) {
    const m = await open(d, id);
    if (id !== "absent") await m.fetch(d, "old/film");
    if (id === "away" || id === "changed") await m.stop();
  }
  const changed = Buffer.alloc(data.length, 66);
  writeFileSync(join(root(d, "changed"), "old/film"), changed);
  const c = await connect(h, d, "tab");
  c.send("save", {
    entries: [{ operation: "rename", path: "old", name: "new", folder: true, saveId: crypto.randomUUID() }],
  });
  expect((await c.next("answers")).counter).toBe(2);
  await open(d, "away");
  for (const id of ["writer", "awake", "away"]) {
    const folder = root(d, id);
    await expect
      .poll(() => existsSync(join(folder, "new/film")) && !existsSync(join(folder, "old/film")), { timeout: 6000 })
      .toBe(true);
    expect(readFileSync(join(folder, "new/film")).equals(data)).toBe(true);
  }
  expect(existsSync(join(root(d, "absent"), "new/film"))).toBe(false);
  expect((await h.inspect(d).stats()).counter).toBe(2);
  await open(d, "changed");
  await expect
    .poll(() => read(join(root(d, "changed"), "new/film")) === changed.toString(), { timeout: 10000 })
    .toBe(true);
  c.close();
}, 30000);
