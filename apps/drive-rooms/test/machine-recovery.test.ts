import { createHash } from "node:crypto";
import { afterEach, afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, connect as dial, type Socket } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { DriveMachine } from "@zeros/drive-machine";
import { connect, entry, start, ticket, type Harness } from "./harness";

afterEach(async () => {
  await Promise.all(machines.splice(0).map((m) => m.stop()));
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
let h: Harness;
const dir = mkdtempSync(join(tmpdir(), "mine-machine-"));
const machines: DriveMachine[] = [];
beforeAll(async () => {
  h = await start();
});
afterAll(async () => {
  await Promise.all(machines.map((m) => m.stop()));
  await h?.close();
  rmSync(dir, { recursive: true, force: true });
});
const root = (d: string, id: string) => join(dir, d, id, "folder");
const read = (f: string) => (existsSync(f) ? readFileSync(f, "utf8") : undefined);
async function open(
  d: string,
  id: string,
  token = ticket(d, id),
  origin?: string,
  report?: (d: string, e: string) => void,
) {
  const m = new DriveMachine({
    directory: join(dir, d, id, "state"),
    origin: origin ?? (await h.url()),
    ticket: token,
    folders: [{ drive: d, root: root(d, id) }],
    report,
  });
  machines.push(m);
  await m.start();
  return m;
}
async function until(fn: () => unknown, ms: number) {
  const t = performance.now();
  while (performance.now() - t < ms) {
    if (await fn()) return Math.round(performance.now() - t);
    await delay(20);
  }
  return null;
}
async function versions(d: string) {
  const c = await connect(h, d, "look" + Math.random().toString(36).slice(2), { person: true });
  c.send("list", { after: 0 });
  const files = (await c.next("list")).files;
  const out: Record<string, number> = {};
  for (const f of files) {
    c.send("history", { fileId: f.file_id });
    out[f.path] = (await c.next("history")).versions.length;
  }
  c.send("list", { after: 0, bin: true });
  const bin = (await c.next("list")).files.map((f) => f.path);
  c.close();
  return { files: out, bin };
}

// An editor writes beside the file and renames over it.
it("cancels unsent temporary files after an atomic rename", async () => {
  const d = "atomic",
    a = await open(d, "a");
  await open(d, "b");
  const f = root(d, "a");
  for (const [i, wait] of [0, 2, 20, 100].entries()) {
    const t = join(f, "note" + i + ".md.tmp.4711." + i);
    writeFileSync(t, "text " + i);
    if (wait) await delay(wait);
    renameSync(t, join(f, "note" + i + ".md"));
    await delay(400);
  }
  await expect.poll(() => a.list(d).length).toBe(4);
  expect(a.pending).toBe(0);
  expect(await versions(d)).toEqual({
    files: Object.fromEntries([0, 1, 2, 3].map((i) => ["note" + i + ".md", 1])),
    bin: [],
  });
  expect((await h.inspect(d).stats()).counter).toBe(4);
});

// A program adds a line to one file 20 times a second.
it("keeps at most two saves and publishes the end of a stream within three seconds", async () => {
  const d = "stream",
    a = await open(d, "a");
  await open(d, "b");
  const f = join(root(d, "a"), "log.md");
  let text = "";
  for (let i = 0; i < 200; i++) {
    text += "line " + i + "\n";
    writeFileSync(f, text);
    await delay(50);
  }
  expect(a.pending).toBeLessThanOrEqual(2);
  await expect.poll(() => read(join(root(d, "b"), "log.md")), { timeout: 3000 }).toBe(text);
});

// The ticket ran out during sleep; the owner brings a new one.
it("resumes with a fresh ticket after the old one expired", async () => {
  const d = "expired",
    said: string[] = [];
  const a = await open(d, "a", ticket(d, "a", { expires: Date.now() + 3000 }), undefined, (_, e) => said.push(e));
  await delay(4500);
  writeFileSync(join(root(d, "a"), "after"), "written after the ticket ran out");
  await delay(300);
  await a.renew(ticket(d, "a", { revision: 1 }));
  const ms = await until(async () => (await h.inspect(d).stats()).counter === 1, 8000);
  expect(ms).not.toBeNull();
  expect(said).toContain("expired");
}, 30000);

// Line goes dead without a goodbye (sleep, changed network).
it("reconnects a dead socket without waiting for a local edit", async () => {
  const d = "dead",
    target = new URL(await h.url());
  let dead = false;
  const pairs: Socket[] = [];
  const server = createServer((s) => {
    const t = dial(Number(target.port), target.hostname);
    pairs.push(s, t);
    const born = dead;
    s.on("data", (x) => {
      if (!dead || born) t.write(x);
    });
    t.on("data", (x) => {
      if (!dead || born) s.write(x);
    });
    s.on("error", () => {});
    t.on("error", () => {});
    s.on("close", () => {
      if (born) t.destroy();
    });
    t.on("close", () => {
      if (born || !dead) s.destroy();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  await open(d, "a", ticket(d, "a"), "http://127.0.0.1:" + (server.address() as { port: number }).port);
  const c = await connect(h, d, "peer");
  c.send("save", { entries: [entry("one", "1")] });
  await c.next("answers");
  expect(await until(() => read(join(root(d, "a"), "one")), 5000)).not.toBeNull();
  dead = true; // connections from now on work, the old one is silent
  c.send("save", { entries: [entry("two", "2")] });
  await c.next("answers");
  const arrived = await until(() => read(join(root(d, "a"), "two")), 47000);
  c.close();
  for (const s of pairs) s.destroy();
  server.close();
  expect(arrived).not.toBeNull();
}, 60000);

// One text that can't be fetched must not hold up the others.
it("isolates a missing pack from other texts", async () => {
  const d = "badpack",
    c = await connect(h, d, "peer", { person: true });
  c.send("save", { entries: Array.from({ length: 20 }, (_, i) => entry("t" + i, "text " + i)) });
  await c.next("answers");
  await h.inspect(d).night(Date.now() + 2 * 86400000);
  const first = await h.inspect(d).packed();
  c.send("save", { entries: Array.from({ length: 20 }, (_, i) => entry("u" + i, "other " + i)) });
  await c.next("answers");
  await h.inspect(d).night(Date.now() + 4 * 86400000);
  const bucket = await h.bucket();
  const list = await bucket.list();
  expect(first).toBe(20);
  expect(await h.inspect(d).packed()).toBe(40);
  await bucket.delete(list.objects[0].key);
  await open(d, "a");
  const n = () => readdirSync(root(d, "a")).filter((x) => /^[tu]\d/.test(x)).length;
  await until(() => n() === 20, 7000);
  expect(n()).toBe(20);
  c.close();
});

// Rewriting a big file while the room can't be reached.
it("returns disk space after repeated large offline edits", async () => {
  const d = "disk",
    a = await open(d, "a"),
    f = join(root(d, "a"), "data.bin");
  writeFileSync(f, Buffer.alloc(5_000_000, 1));
  await expect.poll(() => a.list(d).length).toBe(1);
  vi.stubGlobal("fetch", async () => {
    throw Error("offline");
  });
  for (let i = 0; i < 40; i++) {
    writeFileSync(f, Buffer.alloc(5_000_000, i + 2));
    await delay(250);
  }
  const state = join(dir, d, "a", "state");
  const size = () => readdirSync(state).reduce((n, x) => n + statSync(join(state, x)).size, 0);
  vi.unstubAllGlobals();
  expect(a.pending).toBeLessThanOrEqual(2);
  await expect
    .poll(() => a.list(d)[0]?.sha256, { timeout: 14000 })
    .toBe(createHash("sha256").update(Buffer.alloc(5_000_000, 41)).digest("hex"));
  await expect.poll(size).toBeLessThan(3000000);
}, 40000);

// A machine without the right to write.
it("backs off after a refusal and retries with a new ticket", async () => {
  const d = "readonly",
    a = await open(d, "a", ticket(d, "a", { write: false }));
  const send = vi.spyOn(WebSocket.prototype, "send");

  for (let i = 0; i < 5; i++) writeFileSync(join(root(d, "a"), "n" + i), "x" + i);
  await delay(12500);
  expect(a.pending).toBe(5);
  expect(send.mock.calls.length).toBeLessThanOrEqual(2);
  await a.renew(ticket(d, "a"));
  await expect.poll(() => a.pending).toBe(0);
});

// The large file somebody works with is replaced by somebody else.
it("updates a fetched large file when another machine replaces it", async () => {
  const d = "replaced",
    a = await open(d, "a"),
    b = await open(d, "b");
  writeFileSync(join(root(d, "a"), "film"), Buffer.alloc(2_000_000, 1));
  await until(() => b.list(d).length === 1, 10000);
  await b.fetch(d, "film");
  const was = existsSync(join(root(d, "b"), "film"));
  writeFileSync(join(root(d, "a"), "film"), Buffer.alloc(2_000_100, 2));
  await until(() => b.list(d)[0].bytes === 2_000_100, 10000);
  await delay(1500);
  expect(was).toBe(true);
  await expect
    .poll(() => existsSync(join(root(d, "b"), "film")) && statSync(join(root(d, "b"), "film")).size)
    .toBe(2_000_100);
  expect(a.pending).toBe(0);
});

// A slow rm -rf: the mark goes last.
it("restores a root removed slowly without deleting anything from the room", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const d = "slowrm",
    a = await open(d, "a"),
    f = root(d, "a");
  for (let i = 0; i < 40; i++) writeFileSync(join(f, "n" + i), "text " + i);
  await until(() => a.pending === 0 && a.list(d).length === 40, 10000);
  for (let i = 0; i < 40; i++) {
    rmSync(join(f, "n" + i));
    await delay(200);
  }
  rmSync(f, { recursive: true, force: true });
  // With Bun, a Mac tells nothing when the folder itself is removed. Its look finds it.
  if (process.platform === "darwin") vi.advanceTimersByTime(30000);
  await delay(9000);
  expect(a.list(d)).toHaveLength(40);
  expect(readdirSync(f)).toHaveLength(41);
}, 30000);

it.each(["removed", "replaced"])("reports %s and stops even after renewal", async (reason) => {
  const d = "terminal-" + reason,
    reports: string[] = [];
  const a = await open(d, "a", ticket(d, "a"), undefined, (_, e) => reports.push(e));
  if (reason === "removed") await h.inspect(d).revoke("a", 1);
  else await open(d, "second", ticket(d, "a"));
  await expect.poll(() => reports).toEqual([reason]);
  await a.renew(ticket(d, "a", { revision: 2 }));
  writeFileSync(join(root(d, "a"), "later"), "text");
  await delay(1300);
  expect((await h.inspect(d).stats()).counter).toBe(0);
});

it("replaces or cancels a refused new file when space runs out", async () => {
  const d = "fullfix",
    f = root(d, "a"),
    said: string[] = [];
  const a = await open(d, "a", ticket(d, "a", { limit: 100, org: d }), undefined, (_, e) => said.push(e));
  writeFileSync(join(f, "report"), "x".repeat(400));
  writeFileSync(join(f, "gone"), "y".repeat(300));
  await expect.poll(() => said).toEqual(["full"]);
  writeFileSync(join(f, "report"), "short");
  rmSync(join(f, "gone"));
  await expect.poll(() => a.pending, { timeout: 5000 }).toBe(0);
  await expect.poll(() => a.list(d)).toMatchObject([{ path: "report", bytes: 5 }]);
});

it("pauses before connecting with an expired ticket and resumes with a fresh one", async () => {
  const d = "late",
    said: string[] = [];
  const a = await open(d, "a", ticket(d, "a", { expires: Date.now() - 60000 }), undefined, (_, e) => said.push(e));
  expect(said).toEqual(["expired"]);
  const c = await connect(h, d, "peer");
  c.send("save", { entries: [entry("x", "1")] });
  await c.next("answers");
  c.close();
  await a.renew(ticket(d, "a"));
  await expect.poll(() => read(join(root(d, "a"), "x"))).toBe("1");
});

it("recognizes room expiry even with a slow local clock", async () => {
  const d = "slowclock",
    said: string[] = [];
  const now = Date.now();
  const token = ticket(d, "a", { expires: now - 60000 });
  const clock = vi.spyOn(Date, "now").mockReturnValue(now - 90000);
  const a = await open(d, "a", token, undefined, (_, e) => said.push(e));
  clock.mockRestore();
  expect(said).toEqual(["expired"]);
  await a.renew(ticket(d, "a"));
  expect(existsSync(join(root(d, "a"), ".zeros-drive"))).toBe(true);
});

// Node can't clone a file on a Mac, so nothing tells there of its deletion. The app runs on Bun.
const told = process.platform !== "darwin" || !!process.versions.bun;
it.runIf(told)("bounds the quiet period for each deletion even when other files keep disappearing", async () => {
  const d = "locks",
    a = await open(d, "a"),
    f = root(d, "a");
  const c = await connect(h, d, "peer");
  const paths = ["old", "lock", "keep"];
  c.send("save", { entries: paths.map((path) => entry(path, "v")) });
  await c.next("answers");
  c.close();
  await expect.poll(() => paths.every((p) => read(join(f, p)) === "v")).toBe(true);
  // Advance the monotonic clock between events, as if the worker were
  // suspended, without running the timer for the first disappearance.
  let now = performance.now();
  vi.spyOn(performance, "now").mockImplementation(() => now);
  rmSync(join(f, "old"));
  await delay(150);
  now += 29000;
  rmSync(join(f, "lock"));
  await delay(150);
  now += 1500;
  await a.scan();
  await expect.poll(() => a.list(d).some((r) => r.path === "old"), { timeout: 2500 }).toBe(false);
  expect(a.list(d).some((r) => r.path === "lock")).toBe(true);
});

it("keeps the sent bytes through a restart until a definite refusal releases the next edit", async () => {
  const { Journal } = await import("../../../packages/drive-machine/src/journal");
  const state = join(dir, "in-flight");
  let db = new Journal(state, "room");
  try {
    db.enqueue("a", "note", undefined, Buffer.from("first"), "old");
    const [first] = db.batch();
    db.sending([first]);
    db.enqueue("a", "note", undefined, Buffer.from("second"), "new");
    db.close();
    db = new Journal(state, "room");
    expect(db.batch()).toEqual([first]);
    expect(db.pending).toBe(2);
    expect(db.refused(first)).toBe(true);
    expect(db.pending).toBe(1);
    expect(db.bytes(db.batch()[0]).toString()).toBe("second");
  } finally {
    db.close();
  }
});

it("stores identical originals once and keeps them until the last proof goes", async () => {
  const { Journal } = await import("../../../packages/drive-machine/src/journal");
  const { createRequire } = await import("node:module");
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
    DatabaseSync: new (
      path: string,
      options: { readOnly: boolean },
    ) => { prepare(query: string): { get(): { n: number } }; close(): void };
  };
  const state = join(dir, "shared-bytes");
  const db = new Journal(state, "drive", 3);
  const original = Buffer.from("one");
  const file = join(state, readdirSync(state).find((p) => p.endsWith(".sqlite"))!);
  const reader = new DatabaseSync(file, { readOnly: true });
  try {
    for (const place of ["a", "b", "c"]) db.remember(place, "n", "n", "v", "file", "hash", 3, original);
    expect(reader.prepare("SELECT count(*) n FROM originals").get()?.n).toBe(1);
    db.forget("b", "n");
    db.lost("a");
    expect(db.cached("n", "v")).toEqual(original);
    expect(db.copy("b", "n")).toBeUndefined();
    expect(Buffer.from(db.copy("c", "n")!.original!)).toEqual(original);
    db.forget("c", "n");
    expect(reader.prepare("SELECT count(*) n FROM originals").get()?.n).toBe(0);
  } finally {
    reader.close();
    db.close();
  }
});

it("sends a second queued edit to the moved file and freezes the request path across a restart", async () => {
  const { Journal } = await import("../../../packages/drive-machine/src/journal");
  const { batch } = await import("../../../packages/drive-machine/src/connection");
  const state = join(dir, "old-name"),
    drive = "queued-move";
  const c = await connect(h, drive, "writer");
  let db = new Journal(state, drive);
  try {
    c.send("save", { entries: [entry("old", "one")] });
    const original = (await c.next("answers")).answers[0].newest;
    db.receive([original]);
    db.remember("a", "old", "old", original.id, original.file_id, original.sha256, 3, Buffer.from("one"));
    const enqueue = (text: string) =>
      db.enqueue("a", "old", db.copy("a", "old"), Buffer.from(text), entry("old", text).sha256);
    enqueue("two");
    const [first] = db.batch(),
      entries = batch(db, [first]);
    db.sending([first]);
    enqueue("three");
    const rename = (path: string, name: string) => ({
      operation: "rename",
      fileId: original.file_id,
      path,
      name,
      saveId: crypto.randomUUID(),
    });
    c.send("save", { entries: [rename("old", "new"), ...entries] });
    const accepted = (await c.next("answers")).answers[1];
    db.receive([accepted.newest]);
    db.finish(first, accepted.saved!);
    const [second] = db.batch(),
      next = batch(db, [second]);
    db.sending([second]);
    c.send("save", { entries: next });
    const saved = (await c.next("answers")).answers[0];
    expect(saved.newest).toMatchObject({ path: "new", file_id: original.file_id, number: 3 });
    c.send("save", { entries: [rename("new", "last")] });
    await c.next("answers");
    c.send("list", { after: 0 });
    db.receive((await c.next("list")).files);
    db.close();
    db = new Journal(state, drive);
    expect(batch(db, db.batch())).toEqual(next);
  } finally {
    db.close();
    c.close();
  }
});
