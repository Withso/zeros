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
  vi.useRealTimers();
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
/** With Bun, a Mac tells nothing when the folder itself is removed. Its look, every 30 seconds, comes at once here. */
const fakeLook = () => vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
function removeRoot(folder: string) {
  rmSync(folder, { recursive: true });
  if (process.platform === "darwin") vi.advanceTimersByTime(30000);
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

it("answers a throttled rename immediately and sends the next agent save within two seconds", async () => {
  const d = "rename-throttle";
  const { c } = await seed(d, "old/note");
  const m = await open(d, "desktop-mac");
  const room = h.inspect(d);
  await room.exhaustMoves();
  const move = { folder: true as const, path: "old", name: "new", saveId: crypto.randomUUID() };
  const start = performance.now();
  expect(await m.rename(d, move)).toMatchObject({ result: "refused", code: "slow" });
  expect(performance.now() - start).toBeLessThan(1000);
  expect(m.pending).toBe(0);
  const sent = performance.now();
  writeFileSync(join(root(d, "desktop-mac"), "agent"), "after the refusal");
  await m.scan();
  await expect.poll(async () => (await room.stats()).counter, { interval: 25, timeout: 2000 }).toBe(2);
  expect(performance.now() - sent).toBeLessThan(2000);
  await room.setTime(Date.now() + 3600001);
  expect(await m.rename(d, move)).toMatchObject({ result: "same" });
  await expect.poll(() => read(join(root(d, "desktop-mac"), "new/note"))).toBe("initial");
  c.close();
}, 10000);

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
// Node can't clone a file on a Mac, so nothing tells there of its deletion. The app runs on Bun.
const told = process.platform !== "darwin" || !!process.versions.bun;
it.runIf(told)(
  "restores a removed root, but sends a deliberate single-file deletion",
  async () => {
    fakeLook();
    const d = "root",
      folder = root(d, "reader");
    const { c } = await seed(d, "one", "two");
    const a = await open(d, "reader");
    await expect.poll(() => read(join(folder, "two"))).toBe("initial");
    removeRoot(folder);
    await expect.poll(() => read(join(folder, "one"))).toBe("initial");
    await expect.poll(() => read(join(folder, "two"))).toBe("initial");
    rmSync(join(folder, "one"));
    await expect.poll(() => a.list(d).map((f) => f.path)).toEqual(["two"]);
    expect((await h.inspect(d).stats()).counter).toBe(3);
    c.close();
  },
  20000,
);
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
  fakeLook();
  const d = "lost-with-queue",
    folder = root(d, "a");
  const a = await open(d, "a");
  writeFileSync(join(folder, "fresh"), "queued");
  await expect.poll(() => a.pending).toBe(1);
  removeRoot(folder);
  await expect.poll(() => read(join(folder, "fresh")), { timeout: 3500 }).toBe("queued");
  await expect.poll(() => a.pending, { timeout: 3500 }).toBe(0);
  expect(read(join(folder, "fresh"))).toBe("queued");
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

it("fetches a large file only into the workspace that asked for it", async () => {
  const d = "one-copy",
    a = await open(d, "source");
  const bytes = Buffer.alloc(1_000_001, 65);
  writeFileSync(join(root(d, "source"), "video"), bytes);
  await expect.poll(() => a.list(d).length, { timeout: 8000 }).toBe(1);
  const m = new DriveMachine({
    directory: join(dir, d, "state"),
    origin: await h.url(),
    ticket: ticket(d, "reader"),
    folders: ["left", "right"].map((key) => ({ drive: d, key, root: root(d, key) })),
  });
  machines.push(m);
  await m.start();
  await m.fetch(d, "video", "right");
  expect(readFileSync(join(root(d, "right"), "video")).equals(bytes)).toBe(true);
  expect(existsSync(join(root(d, "left"), "video"))).toBe(false);
});

it("puts the starting turn first and keeps each folder's copy proof independent", async () => {
  const io = await import("@zeros/drive-machine/folder-io");
  const d = "priority",
    { c } = await seed(d, "one", "two", "three");
  const m = new DriveMachine({
    directory: join(dir, d, "state"),
    origin: await h.url(),
    ticket: ticket(d, "reader"),
    folders: ["first", "second", "turn"].map((key) => ({ drive: d, key, root: root(d, key) })),
  });
  machines.push(m);
  const writes: string[] = [];
  const publish = io.publish;
  const spy = vi.spyOn(io, "publish").mockImplementation(async (...args) => {
    if (!args[1].startsWith(".")) writes.push(args[0]);
    return publish(...args);
  });
  try {
    m.prioritize(d, "turn");
    await m.start();
    await m.drain(AbortSignal.timeout(8000));
    expect(writes.slice(0, 3)).toEqual(Array(3).fill(root(d, "turn")));
    expect(new Set(["first", "second", "turn"].map((id) => statSync(join(root(d, id), "one")).ino)).size).toBe(3);
  } finally {
    spy.mockRestore();
    c.close();
  }
});

it("lets independent first copies through while one write stalls and preserves a competing local file", async () => {
  const io = await import("@zeros/drive-machine/folder-io");
  const d = "turn-start",
    dirName = root(d, "turn");
  const { c } = await seed(d, "one", "two", "three");
  const machine = new DriveMachine({
    directory: join(dir, d, "state"),
    origin: await h.url(),
    ticket: ticket(d, "reader"),
    folders: [{ drive: d, key: "turn", root: dirName }],
  });
  machines.push(machine);
  const publish = io.publish;
  let release!: () => void,
    held = "";
  const blocked = new Promise<void>((done) => {
    release = done;
  });
  const spy = vi.spyOn(io, "publish").mockImplementation(async (...args) => {
    if (!held && !args[1].startsWith(".")) {
      held = args[1];
      await blocked;
    }
    return publish(...args);
  });
  try {
    machine.prioritize(d, "turn");
    await machine.start();
    await expect
      .poll(() => ["one", "two", "three"].filter((n) => read(join(dirName, n)) === "initial").length, { timeout: 1500 })
      .toBe(2);
    writeFileSync(join(dirName, held), "mine");
    release();
    await machine.drain(AbortSignal.timeout(7000));
    expect(read(join(dirName, held))).toBe("mine");
  } finally {
    release();
    spy.mockRestore();
    c.close();
  }
}, 12000);

it("takes newest files first in Finder, shares the Mac limit, and never infers deletion from the rest", async () => {
  const { FinderSpace } = await import("@zeros/drive-machine");
  const a = "newest",
    b = "also",
    c = "low";
  const seeds = await Promise.all([seed(a, "a", "b", "c"), seed(b, "d", "e", "f"), seed(c, "g")]);
  let free = 11e9;
  const finder = new FinderSpace({ perDrive: 14, total: 21, available: () => free });
  const openFinder = async (d: string) => {
    const m = new DriveMachine({
      directory: join(dir, d, "s"),
      origin: await h.url(),
      ticket: ticket(d, "reader"),
      folders: [{ drive: d, key: "finder", root: root(d, "finder"), finder }],
    });
    machines.push(m);
    await m.start();
    await m.drain(AbortSignal.timeout(8000));
    return m;
  };
  const aMac = await openFinder(a);
  expect(read(join(root(a, "finder"), "c"))).toBe("initial");
  expect(read(join(root(a, "finder"), "b"))).toBe("initial");
  expect(read(join(root(a, "finder"), "a"))).toBeUndefined();
  const bMac = await openFinder(b);
  expect(read(join(root(b, "finder"), "f"))).toBe("initial");
  expect(read(join(root(b, "finder"), "e"))).toBeUndefined();
  expect(bMac.list(b)).toHaveLength(3);
  expect(aMac.pending + bMac.pending).toBe(0);
  await aMac.fetch(a, "a", "finder");
  await aMac.drain(AbortSignal.timeout(8000));
  expect(read(join(root(a, "finder"), "a"))).toBe("initial");
  expect(read(join(root(a, "finder"), "b"))).toBe("initial");
  free = 9_999_999_999;
  const other = new FinderSpace({ available: () => free });
  const low = new DriveMachine({
    directory: join(dir, c, "s"),
    origin: await h.url(),
    ticket: ticket(c, "reader"),
    folders: [{ drive: c, root: root(c, "finder"), finder: other }],
  });
  machines.push(low);
  await low.start();
  await low.drain(AbortSignal.timeout(8000));
  expect(read(join(root(c, "finder"), "g"))).toBeUndefined();
  expect(low.pending).toBe(0);
  for (const { c } of seeds) c.close();
});

it("keeps an evicted Finder video out after restart without deleting it from the room", async () => {
  const { FinderSpace } = await import("@zeros/drive-machine");
  const drive = "finder-video",
    a = await open(drive, "source"),
    folder = root(drive, "finder");
  const data = Buffer.alloc(1_000_001, 65);
  writeFileSync(join(root(drive, "source"), "video"), data);
  await expect.poll(() => a.list(drive).length, { timeout: 8000 }).toBe(1);
  const reader = async () => {
    const m = new DriveMachine({
      directory: join(dir, drive, "state"),
      origin: await h.url(),
      ticket: ticket(drive, "finder"),
      folders: [{ drive, key: "finder", root: folder, finder: new FinderSpace({ available: () => 15e9 }) }],
    });
    machines.push(m);
    await m.start();
    return m;
  };
  const first = await reader();
  await expect.poll(() => existsSync(join(folder, "video")), { timeout: 5000 }).toBe(true);
  rmSync(join(folder, "video"));
  await first.drain(AbortSignal.timeout(5000));
  await first.stop();
  const next = await reader();
  await next.drain(AbortSignal.timeout(5000));
  expect(existsSync(join(folder, "video"))).toBe(false);
  expect(next.list(drive)).toHaveLength(1);
  expect(next.pending).toBe(0);
  await next.fetch(drive, "video", "finder");
  expect(readFileSync(join(folder, "video")).equals(data)).toBe(true);
});

it("starts from an existing list without a ticket and sends the offline edit only after renewal", async () => {
  const drive = "offline-mac",
    { c } = await seed(drive, "note"),
    folder = root(drive, "mac");
  const original = await open(drive, "mac");
  await expect.poll(() => read(join(folder, "note"))).toBe("initial");
  await original.stop();
  const offline = new DriveMachine({
    directory: join(dir, drive, "mac", "state"),
    origin: await h.url(),
    ticket: "",
    keepOffline: true,
    folders: [{ drive, root: folder }],
  });
  machines.push(offline);
  await offline.start();
  writeFileSync(join(folder, "note"), "offline");
  const status = () => offline.command(drive, ["drive", "status"], { workspace: folder });
  await expect.poll(status, { timeout: 3000 }).toMatchObject({ pending: 1 });
  expect((await h.inspect(drive).stats()).counter).toBe(1);
  await offline.renew(ticket(drive, "mac"));
  await expect.poll(status, { timeout: 5000 }).toMatchObject({ pending: 0 });
  c.send("read", { path: "note" });
  expect((await c.next("read")).text).toBe("offline");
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
