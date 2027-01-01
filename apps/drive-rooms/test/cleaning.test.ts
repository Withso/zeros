import { afterEach, beforeEach, expect, it } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { connect, entry, start, ticket, type Harness } from "./harness";

const day = 86400000;
let h: Harness;
beforeEach(async () => {
  h = await start();
});
afterEach(async () => {
  await h.close();
});
type Machine = Awaited<ReturnType<typeof connect>>;
async function save(c: Machine, ...entries: object[]) {
  c.send("save", { entries });
  return (await c.next("answers")).answers;
}
async function read(c: Machine, id: string) {
  c.send("read", { versionId: id });
  const answer = await c.next("read");
  if (!answer.packed) return answer.text;
  const response = await texts(c, [id]);
  expect(response.status).toBe(200);
  return response.text();
}
async function texts(c: Machine, ids: string[], mode = "", token = c.token) {
  return fetch(new URL("/" + c.drive + "/texts", await h.url()), {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "X-Test-Get": mode },
    body: JSON.stringify(ids),
  });
}
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
async function upload(c: Machine, drive: string, path: string, bytes: Buffer, base: string | null = null) {
  const [grant] = await save(c, {
    operation: "save",
    saveId: randomUUID(),
    base,
    path,
    bytes: bytes.length,
    sha256: hash(bytes),
  });
  expect(grant.result).toBe("upload");
  const response = await fetch(new URL("/" + drive + "/upload/" + grant.upload, await h.url()), {
    method: "PUT",
    headers: { Authorization: "Bearer " + ticket(drive) },
    body: new Uint8Array(bytes),
  });
  expect(response.status).toBe(200);
  return (await response.json()).newest;
}

it("packs retained small texts after a day and still sends their bytes after restart", async () => {
  const drive = "packed",
    c = await connect(h, drive, "mac");
  const files = await save(c, entry("one", "hello"), entry("two", "with é"), entry("empty", ""));
  const room = h.inspect(drive),
    bucket = await h.bucket(),
    now = Date.now();
  await room.trigger(now + day - 1000);
  expect((await bucket.list()).objects).toHaveLength(0);
  await room.trigger(now + day + 1000);
  expect((await bucket.list()).objects).toHaveLength(1);
  expect(await room.packed()).toBe(3);
  await h.replace();
  const d = await connect(h, drive, "two");
  const reader = h.inspect(drive);
  const changes = (await d.next("changes")).files;
  expect(changes.every((v) => v.packed && v.text === undefined)).toBe(true);
  d.send("list");
  expect((await d.next("list")).files).toEqual(changes);
  expect(await reader.getCount()).toBe(0);
  const ids = changes.map((v) => v.id);
  const response = await texts(d, ids);
  expect(response.headers.get("X-Test-Gets")).toBe("1");
  expect(response.headers.get("Content-Disposition")).toBe("attachment");
  expect(await response.text()).toBe("hellowith é");
  expect(await (await texts(d, [ids[1], ids[0], ids[1]])).text()).toBe("with éhellowith é");
  expect((await texts(d, ids, "", ticket("foreign"))).status).toBe(404);
  expect((await texts(d, [ids[0], "unknown"])).status).toBe(404);
  expect((await texts(d, Array(257).fill(ids[0]))).status).toBe(404);
  await reader.revoke("two", 1);
  expect((await texts(d, ids)).status).toBe(404);
  const e = await connect(h, drive, "three");
  expect(await read(e, files[1].saved!)).toBe("with é");
  e.close();
  d.close();
});
it("waits beyond the full rollback window and keeps newly reused names", async () => {
  const drive = "orphan",
    c = await connect(h, drive, "mac"),
    room = h.inspect(drive),
    bucket = await h.bucket();
  const data = Buffer.alloc(70000, 33),
    key = drive + "/" + hash(data),
    now = Date.now();
  await bucket.put(key, data, { sha256: hash(data) });
  await room.night(now);
  expect(await bucket.head(key)).not.toBeNull();
  await room.night(now + 7 * day);
  expect(await bucket.head(key)).not.toBeNull();
  const v = await upload(c, drive, "again", data);
  await room.night(now + 9 * day);
  expect(await bucket.head(key)).not.toBeNull();
  expect(v.bytes).toBe(70000);
  c.close();
});

const remove = (v: { id: string; file_id: string }) => ({
  operation: "delete",
  fileId: v.file_id,
  base: v.id,
  saveId: randomUUID(),
});
const restore = (id: string) => ({ operation: "restore", versionId: id, saveId: randomUUID() });
const add = (text: string) => ({ ...entry("log", text), operation: "add" });

it("checks every byte before freeing local texts and retries after a failed PUT, GET or verification", async () => {
  const drive = "failed",
    c = await connect(h, drive, "mac"),
    room = h.inspect(drive);
  await room.setPressure(true);
  const [v] = await save(c, entry("one", "one"));
  const now = Date.now();
  expect((await room.stats()).alarm).toBeLessThan(now + day);
  for (const [i, stage] of ["put", "get", "corrupt"].entries()) {
    await room.inject(stage);
    await room.trigger(now + [70000, 140000, 270000][i]);
    expect(await room.packed()).toBe(0);
  }
  await room.inject("");
  await room.trigger(now + 520000);
  expect(await room.packed()).toBe(1);
  await room.inject("get");
  c.send("read", { versionId: v.saved });
  expect((await c.next("read")).packed).toBe(true);
  expect((await texts(c, [v.saved!], "fail")).status).toBe(503);
  const [next] = await save(c, entry("still", "works"));
  expect(await read(c, next.saved!)).toBe("works");
  await room.inject("");
  expect(await read(c, v.saved!)).toBe("one");
  c.close();
});
it("merges two packed edits, restores a packed copy, and appends across both sides of a pack boundary", async () => {
  const drive = "edits",
    c = await connect(h, drive, "mac"),
    room = h.inspect(drive);
  const now = Date.now();
  const [v, log] = await save(c, entry("note", "a\nb\nc\n"), add("first"));
  const [w] = await save(c, entry("note", "A\nb\nc\n", v.saved));
  await room.night(now + day + 100);
  const [merged, next] = await save(c, entry("note", "a\nb\nC\n", v.saved), add("second"));
  expect(merged.result).toBe("merged");
  expect(await read(c, merged.newest.id)).toBe("A\nb\nC\n");
  expect(await read(c, w.saved!)).toBe("A\nb\nc\n");
  expect(next.newest.number).toBe(log.newest.number);
  expect(await read(c, next.saved!)).toBe("first\nsecond\n");
  const [copy] = await save(c, restore(w.saved!));
  expect((await save(c, remove(copy.newest)))[0].result).toBe("deleted");
  const [back] = await save(c, restore(w.saved!));
  expect(await read(c, back.newest.id)).toBe("A\nb\nc\n");
  await room.setTime(now + 10000);
  const [third] = await save(c, add("third"));
  await room.night(now + day + 1000);
  const [fourth] = await save(c, add("fourth"));
  expect(await read(c, third.saved!)).toBe("first\nsecond\nthird\n");
  expect(await read(c, fourth.saved!)).toBe("first\nsecond\nthird\nfourth\n");
  await room.night(now + 2 * day);
  await room.checkAll();
  c.close();
});
it("finishes a page against a moving head and leaves new saves local", async () => {
  const drive = "moving",
    c = await connect(h, drive, "mac"),
    room = h.inspect(drive);
  const [v] = await save(c, add("first"));
  await room.inject("pause-get");
  const pass = room.night(Date.now() + 2 * day);
  await expect.poll(() => room.waiting()).toBe(true);
  const [w] = await save(c, add("second"));
  await room.unblock();
  await pass;
  expect(await room.packed()).toBe(1);
  expect(await read(c, v.saved!)).toBe("first\n");
  expect(await read(c, w.saved!)).toBe("first\nsecond\n");
  c.close();
});
it("reclaims abandoned uploads only after a second count, even across a restart", async () => {
  const drive = "gone",
    c = await connect(h, drive, "mac"),
    room = h.inspect(drive),
    bucket = await h.bucket();
  const now = Date.now(),
    bytes = Buffer.alloc(70000, 45),
    key = drive + "/" + hash(bytes);
  const [grant] = await save(c, {
    operation: "save",
    saveId: randomUUID(),
    path: "file",
    base: null,
    bytes: bytes.length,
    sha256: hash(bytes),
  });
  expect(grant.result).toBe("upload");
  await bucket.put(key, bytes);
  await room.night(now);
  await room.trigger(now + day + 5000);
  await h.replace();
  const next = h.inspect(drive),
    objects = await h.bucket();
  await next.night(now + 8 * day + 5000);
  expect(await objects.head(key)).not.toBeNull();
  await next.inject("list");
  await expect(next.night(now + 9 * day)).rejects.toThrow();
  expect(await objects.head(key)).not.toBeNull();
  await next.inject("delete");
  await expect(next.night(now + 9 * day)).rejects.toThrow();
  expect(await objects.head(key)).not.toBeNull();
  await next.inject("");
  await next.night(now + 10 * day);
  expect(await objects.head(key)).toBeNull();
});
it("refuses a new reservation during deletion, then lets the file be sent again", async () => {
  const drive = "fenced",
    c = await connect(h, drive, "mac"),
    room = h.inspect(drive),
    bucket = await h.bucket();
  const now = Date.now(),
    bytes = Buffer.alloc(70000, 46),
    key = drive + "/" + hash(bytes);
  await bucket.put(key, bytes);
  await room.night(now);
  await room.inject("pause-delete");
  const deleting = room.night(now + 8 * day);
  await expect.poll(() => room.waiting()).toBe(true);
  const [grant] = await save(c, {
    operation: "save",
    saveId: randomUUID(),
    path: "file",
    base: null,
    bytes: bytes.length,
    sha256: hash(bytes),
  });
  await room.unblock();
  await deleting;
  expect(grant.code).toBe("unavailable");
  await upload(c, drive, "file", bytes);
  expect(await room.checkAll()).toBe(1);
  c.close();
});

it("reclaims ordinary batches above five percent without pausing", async () => {
  const drive = "threshold",
    c = await connect(h, drive, "mac"),
    room = h.inspect(drive),
    bucket = await h.bucket(),
    now = Date.now();
  const bytes = Array.from({ length: 20 }, (_, i) => Buffer.alloc(66000, 63 + i));
  const key = (i: number) => drive + "/" + hash(bytes[i]);
  for (let i = 0; i < 18; i++) await upload(c, drive, "text" + i, bytes[i]);
  for (const i of [18, 19]) await bucket.put(key(i), bytes[i], { sha256: hash(bytes[i]) });
  await room.night(now);
  await room.night(now + 8 * day);
  expect((await bucket.list()).objects.length).toBe(18);
  await upload(c, drive, "text18", bytes[18]);
  await room.night(now + 9 * day);
  expect(await bucket.head(key(19))).toBeNull();
  expect(await room.checkAll()).toBe(19);
  c.close();
}, 30000);
it("restores a seven-day-old SQLite snapshot without rewinding R2, including expired bin contents", async () => {
  const drive = "rollback",
    c = await connect(h, drive, "mac"),
    room = h.inspect(drive),
    bucket = await h.bucket();
  const now = Date.now() + 31 * day,
    bytes = Buffer.alloc(70123, 57);
  await room.setTime(now - 31 * day);
  const [small] = await save(c, entry("short", "keep me"));
  const large = await upload(c, drive, "long", bytes);
  await room.setTime(now - 30 * day);
  await save(c, remove(small.newest), remove(large));
  await room.night(now - 100);
  expect(await room.packed()).toBe(2);
  await room.snapshot(false);
  await room.cleanup(now);
  expect(await room.checkAll()).toBe(0);
  await room.night(now);
  await room.night(now + 7 * day);
  expect((await bucket.list()).objects).toHaveLength(2);
  await room.snapshot(true);
  const after = await connect(h, drive, "mac");
  expect(await read(after, small.saved!)).toBe("keep me");
  const result = await fetch(new URL("/" + drive + "/content/" + large.id, await h.url()), {
    headers: { Authorization: "Bearer " + ticket(drive) },
  });
  expect(Buffer.from(await result.arrayBuffer()).equals(bytes)).toBe(true);
  expect(await room.checkAll()).toBe(4);
  await room.cleanup(now + 7 * day);
  await room.night(now + 8 * day);
  expect((await bucket.list()).objects).toHaveLength(2);
  await room.night(now + 16 * day);
  expect((await bucket.list()).objects).toHaveLength(0);
  after.close();
});
it("starts a fresh week when an orphan is used and released between counts", async () => {
  const drive = "reuse",
    c = await connect(h, drive, "mac"),
    room = h.inspect(drive),
    bucket = await h.bucket();
  const now = Date.now(),
    bytes = Buffer.alloc(71000, 61),
    key = drive + "/" + hash(bytes);
  await bucket.put(key, bytes, { sha256: hash(bytes) });
  await room.night(now);
  const [grant] = await save(c, {
    operation: "save",
    saveId: randomUUID(),
    base: null,
    path: "orphan",
    bytes: bytes.length,
    sha256: hash(bytes),
  });
  expect(grant.result).toBe("upload");
  await room.trigger(now + 700000);
  await room.night(now + 8 * day);
  expect(await bucket.head(key)).not.toBeNull();
  await room.night(now + 16 * day);
  expect(await bucket.head(key)).toBeNull();
});
it("resumes packing after hibernation without crossing the Drive prefix", async () => {
  const drive = "pages",
    c = await connect(h, drive, "mac"),
    room = h.inspect(drive),
    bucket = await h.bucket(),
    now = Date.now();
  const foreign = drive + "-other/" + hash(Buffer.from("other"));
  await bucket.put(foreign, "other");
  const files = Array.from({ length: 150 }, (_, i) => entry("note" + i, "🌱" + i));
  await save(c, ...files);
  await room.trigger(now + 2 * day);
  await room.trigger(now + 2 * day + 200);
  expect(await room.packed()).toBe(128);
  await h.replace();
  const after = h.inspect(drive);
  await after.trigger(now + 2 * day + 500);
  expect(await after.packed()).toBe(150);
  await after.night(now + 11 * day);
  expect(await (await h.bucket()).head(foreign)).not.toBeNull();
  expect(await after.checkAll()).toBe(150);
});
it("keeps every retained digest readable through 1,000 mixed operations with outages and rewinds", async () => {
  const drive = "random",
    room = h.inspect(drive);
  let c = await connect(h, drive, "mac"),
    seed = 12944;
  const draw = (n: number) => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return Math.floor((n * seed) / 2 ** 32);
  };
  let now = Date.now();
  let failures = 0,
    rewinds = 0,
    checks = 0,
    archived = 0;
  const list = async (bin = false) => {
    c.send("list", { bin });
    return (await c.next("list")).files;
  };
  for (let step = 0; step < 1000; step++) {
    if (step % 24 === 0) await room.snapshot(false);
    now += day / 4;
    await room.setTime(now);
    const choice = draw(100);
    if (choice < 4) {
      await room.snapshot(true);
      await c.closed;
      c = await connect(h, drive, "mac");
      if (c.welcome.compare) {
        await list();
        c.send("hello", { sign: c.welcome.sign, counter: c.welcome.counter });
        expect((await c.next("welcome")).compare).toBe(false);
      } else if (c.welcome.counter) await c.next("changes");
      rewinds++;
    } else if (choice < 20) {
      await room.cleanup(now);
      const fault = ["get", "put", "list", "delete", "corrupt", "", "", ""][draw(8)];
      await room.inject(fault);
      try {
        await room.night(now);
      } catch (error) {
        if (!fault || !/unavailable|object/.test(String(error))) throw error;
        failures++;
      }
      await room.inject("");
      archived = Math.max(archived, await room.packed());
    } else {
      const rows = await list(choice < 30);
      const v = rows[draw(rows.length)];
      if (v && choice < 30) await save(c, restore(v.id));
      else if (v && choice < 45) await save(c, remove(v));
      else if (choice < 52) await save(c, add("line " + step));
      else if (choice < 55) await upload(c, drive, "large" + step, Buffer.alloc(65537 + step, 48 + draw(10)));
      else {
        const prior = v && choice < 87 ? v : undefined;
        const text = "step " + step + " 🍏";
        const [answer] = await save(c, entry(prior?.path ?? "file" + step, text, prior?.id));
        expect(await read(c, answer.newest.id)).toBe(text);
      }
      continue;
    }
    // Hash the actual bytes of every surviving version, including the bin,
    // append prefixes and parents that never became heads.
    checks += await room.checkAll();
  }
  expect(Math.min(failures, rewinds, archived)).toBeGreaterThan(10);
  expect(checks).toBeGreaterThan(1000);
  await room.checkAll();
  c.close();
}, 180000);
it("checks every page before deleting and rechecks a reused key from the first page", async () => {
  const drive = "count",
    c = await connect(h, drive, "mac"),
    room = h.inspect(drive),
    bucket = await h.bucket(),
    now = Date.now();
  const values = Array.from({ length: 130 }, (_, i) => {
    const bytes = Buffer.alloc(65537, 33);
    bytes.writeUInt32BE(i);
    return { bytes, sha256: hash(bytes) };
  }).sort((a, b) => a.sha256.localeCompare(b.sha256));
  const key = (n: number) => drive + "/" + values[n].sha256;
  const requests = values.map(({ sha256, bytes }, i) => ({
    operation: "save",
    path: "pending" + i,
    saveId: randomUUID(),
    base: null,
    bytes: bytes.length,
    sha256,
  }));
  for (let i = 0; i < 130; i += 10)
    await Promise.all(
      values.slice(i, i + 10).map(({ bytes, sha256 }) => bucket.put(drive + "/" + sha256, bytes, { sha256 })),
    );
  const grants = await save(c, ...requests.slice(2));
  expect(grants.every((g) => g.result === "upload")).toBe(true);
  await room.night(now);
  expect(await room.nextPage(now + 8 * day)).toBeNull();
  expect(await bucket.head(key(1))).not.toBeNull();
  await save(c, requests[0]);
  await room.night(now + 8 * day);
  expect(await bucket.head(key(0))).not.toBeNull();
  expect(await bucket.head(key(1))).toBeNull();
  c.close();
}, 30000);

it("groups sparse edits across old pages into a single new pack", async () => {
  const drive = "sparse",
    c = await connect(h, drive, "mac"),
    room = h.inspect(drive),
    now = Date.now();
  const rows = await save(c, ...Array.from({ length: 150 }, (_, i) => entry("n" + i, "note" + i)));
  await room.night(now + day * 2);
  const heads = rows.map((r) => r.newest).sort((a, b) => a.file_id.localeCompare(b.file_id));
  const bucket = await h.bucket();
  expect((await bucket.list()).objects).toHaveLength(2);
  await save(c, ...[heads[0], heads.at(-1)!].map((v) => entry(v.path, "changed " + v.path, v.id)));
  expect(await room.nextPage(now + day * 3)).toBeNull();
  await room.inject("list");
  await expect(room.night(now + day * 3)).rejects.toThrow();
  await room.inject("");
  await room.night(now + day * 3);
  expect((await bucket.list()).objects).toHaveLength(3);
  expect(await room.checkAll()).toBe(152);
  c.close();
});

it("reads each pack only once when files from several packs interleave in a page", async () => {
  const drive = "mixed",
    c = await connect(h, drive, "mac"),
    room = h.inspect(drive);
  // The combined packs exceed a page's memory budget. Include large bodies
  // before the requested cursor so that the remaining entries fit in one frame.
  const large = Array.from({ length: 36 }, (_, i) => entry("old" + i, ".".repeat(64000) + i));
  for (let i = 0; i < large.length; i += 10) await save(c, ...large.slice(i, i + 10));
  const small = Array.from({ length: 120 }, (_, i) => entry("small" + i, "line" + i));
  await save(c, ...small);
  await c.next("changes");
  await room.night(Date.now() + 2 * day);
  const packs = (await (await h.bucket()).list()).objects.length;
  expect(packs).toBeGreaterThan(1);
  const count = await room.getCount();
  c.send("list", { after: 36 });
  const page = (await c.next("list")).files;
  const response = await texts(
    c,
    page.map((v) => v.id),
  );
  expect(await response.text()).toBe(small.map((v) => v.text).join(""));
  expect(Number(response.headers.get("X-Test-Gets"))).toBeLessThanOrEqual(packs);
  expect(await room.getCount()).toBe(count);
  c.close();
}, 30000);

it("holds an uncertain deletion across a restart until its ten minutes have passed", async () => {
  const drive = "uncertain",
    c = await connect(h, drive, "mac"),
    room = h.inspect(drive),
    bucket = await h.bucket();
  const bytes = Buffer.alloc(70000, 81),
    key = drive + "/" + hash(bytes),
    now = Date.now();
  await bucket.put(key, bytes, { sha256: hash(bytes) });
  await room.night(now - 8 * day);
  await room.inject("delete");
  await expect(room.night(now)).rejects.toThrow();
  c.close();
  await h.replace();
  const d = await connect(h, drive, "mac");
  const request = {
    operation: "save",
    saveId: randomUUID(),
    path: "file",
    base: null,
    bytes: bytes.length,
    sha256: hash(bytes),
  };
  expect((await save(d, request))[0].code).toBe("unavailable");
  await (await h.bucket()).delete(key);
  await h.inspect(drive).setTime(now + 601000);
  await upload(d, drive, "file", bytes);
  expect(await h.inspect(drive).checkAll()).toBe(1);
  d.close();
});
it("keeps about forty contents after eighty daily versions", async () => {
  const drive = "daily",
    room = h.inspect(drive),
    start = Date.now(),
    c = await connect(h, drive, "mac");
  let base: string | null = null;
  for (let dayIndex = 0; dayIndex < 80; dayIndex++) {
    const now = start + dayIndex * day;
    await room.setTime(now);
    base = (await upload(c, drive, "report", Buffer.alloc(66000 + dayIndex, 65), base)).id;
    await room.cleanup(now + 1000);
    await room.night(now + 1000);
  }
  expect(await room.checkAll()).toBe(31);
  expect((await (await h.bucket()).list()).objects).toHaveLength(39);
  c.close();
}, 60000);
it("pauses old deletions for one week after a sudden loss, then resumes at twenty a night", async () => {
  const drive = "alarm-stop",
    room = h.inspect(drive),
    c = await connect(h, drive, "mac"),
    bucket = await h.bucket(),
    now = Date.now();
  const put = (i: number) => bucket.put(drive + "/" + hash(Buffer.from(String(i))), String(i));
  await put(0);
  await room.night(now - 9 * day);
  await Promise.all(Array.from({ length: 39 }, (_, i) => put(i + 1)));
  await room.night(now);
  await room.night(now + 7 * day - 1);
  expect((await bucket.list()).objects).toHaveLength(40);
  await room.night(now + 8 * day);
  expect((await bucket.list()).objects).toHaveLength(20);
  await room.night(now + 8 * day + 3000);
  expect((await bucket.list()).objects).toHaveLength(20);
  await room.night(now + 9 * day);
  expect((await bucket.list()).objects).toHaveLength(0);
  c.close();
});
it("backs off failed object work independently of local history and limits pressure sweeps", async () => {
  const drive = "retry",
    room = h.inspect(drive),
    c = await connect(h, drive, "mac"),
    now = Date.now();
  await room.setPressure(true);
  const [v] = await save(c, entry("file", "original"));
  await save(c, entry("file", "edited", v.saved));
  await room.inject("put");
  c.close();
  await c.closed;
  let alarm = now + 100000;
  for (const delay of [1, 2, 4, 8, 16, 32, 60, 60]) {
    await room.trigger(alarm);
    expect((await room.stats()).alarm).toBe(alarm + delay * 60000);
    alarm += delay * 60000;
  }
  await room.trigger(now + 32 * day);
  expect(await room.checkAll()).toBe(1);
  await room.inject("");
  await room.trigger(now + 33 * day);
  expect(await room.packed()).toBe(1);
});
it("does not scan every minute when SQLite stays above the pressure threshold", async () => {
  const drive = "pressure",
    room = h.inspect(drive),
    c = await connect(h, drive, "mac");
  await room.setPressure(true);
  await save(c, entry("one", "x"));
  const now = Date.now();
  await room.trigger(now + 70000);
  await save(c, entry("two", "y"));
  await room.trigger(now + 140000);
  expect(await room.packed()).toBe(1);
  c.close();
});
it("lists, catches up and saves fresh text with the bucket offline", async () => {
  const drive = "offline",
    room = h.inspect(drive),
    c = await connect(h, drive, "mac");
  const [old] = await save(c, entry("old", "from yesterday"));
  await room.night(Date.now() + 2 * day);
  const [today] = await save(c, entry("new", "today"));
  await room.inject("get");
  const before = await room.getCount();
  const d = await connect(h, drive, "newcomer");
  d.send("list");
  const answer = await d.next("list");
  expect(answer.files).toMatchObject([
    { id: old.saved, packed: true },
    { id: today.saved, text: "today" },
  ]);
  const changes = await d.next("changes");
  expect(changes.files).toEqual(answer.files);
  expect(await read(d, today.saved!)).toBe("today");
  expect((await save(d, entry("further", "also fresh")))[0].result).toBe("saved");
  expect(await room.getCount()).toBe(before);
  c.close();
  d.close();
});

it("reads 1,000 files in list order with one front fetch per pack", async () => {
  const drive = "ordered",
    room = h.inspect(drive),
    writer = await connect(h, drive, "mac");
  for (let i = 0; i < 10; i++)
    await save(
      writer,
      ...Array.from({ length: 100 }, (_, j) => entry("f" + i + "-" + j, "text " + i + " " + j + "\n")),
    );
  await room.night(Date.now() + 2 * day);
  const reader = await connect(h, drive, "reader");
  let after = 0,
    gets = 0,
    total = 0;
  for (;;) {
    reader.send("list", { after });
    const page = await reader.next("list");
    if (!page.files.length) break;
    const response = await texts(
      reader,
      page.files.map((f) => f.id),
    );
    expect(response.status).toBe(200);
    gets += Number(response.headers.get("X-Test-Gets"));
    const bytes = Buffer.from(await response.arrayBuffer());
    let offset = 0;
    for (const f of page.files) {
      expect(hash(bytes.subarray(offset, offset + f.bytes))).toBe(f.sha256);
      offset += f.bytes;
      total++;
    }
    after = page.next!;
  }
  expect(total).toBe(1000);
  expect(gets).toBe(8);
  reader.close();
  writer.close();
}, 30000);
it("raises the nightly allowance to five percent above 400 objects", async () => {
  const drive = "proportional",
    c = await connect(h, drive, "mac"),
    bucket = await h.bucket(),
    room = h.inspect(drive),
    now = Date.now();
  for (let i = 0; i < 440; i += 10)
    await Promise.all(
      Array.from({ length: 10 }, (_, j) => {
        const data = String(i + j);
        return bucket.put(drive + "/" + hash(Buffer.from(data)), data);
      }),
    );
  await room.night(now);
  await room.night(now + 8 * day);
  expect((await bucket.list()).objects.length).toBe(418);
  await room.night(now + 8 * day + 1);
  expect((await bucket.list()).objects.length).toBe(418);
  c.close();
}, 30000);
it("fences a late delete when the room dies before getting any reply", async () => {
  const drive = "crash",
    c = await connect(h, drive, "mac"),
    room = h.inspect(drive),
    bucket = await h.bucket();
  const bytes = Buffer.alloc(66666, 90),
    key = drive + "/" + hash(bytes);
  await bucket.put(key, bytes, { sha256: hash(bytes) });
  await room.night(Date.now() - 8 * day);
  await room.inject("pause-delete");
  const result = room.night(Date.now()).then(
    () => false,
    () => true,
  );
  await expect.poll(() => room.waiting()).toBe(true);
  await room.crash().catch(() => {});
  expect(await result).toBe(true);
  c.close();
  const d = await connect(h, drive, "second");
  const [answer] = await save(d, {
    operation: "save",
    path: "a",
    saveId: randomUUID(),
    base: null,
    sha256: hash(bytes),
    bytes: bytes.length,
  });
  expect(answer.code).toBe("unavailable");
  await bucket.delete(key);
  expect((await h.inspect(drive).stats()).counter).toBe(0);
  d.close();
}, 15000);
it("invalidates a shared bin page when an older tombstone expires behind the high water mark", async () => {
  const drive = "bin-cache",
    room = h.inspect(drive),
    c = await connect(h, drive, "mac"),
    now = Date.now();
  const [a, b] = await save(c, entry("a", "a"), entry("b", "b"));
  await room.setTime(now + day);
  await save(c, remove(a.newest));
  await room.setTime(now);
  await save(c, remove(b.newest));
  await room.cleanup(now + 30 * day);
  c.send("list", { bin: true });
  expect((await c.next("list")).files.map((f) => f.path)).toEqual(["a"]);
  await room.cleanup(now + 31 * day);
  c.send("list", { bin: true });
  expect((await c.next("list")).files).toHaveLength(0);
  c.close();
});

it("packs a renamed log by its list cursor and keeps the original version and pieces", async () => {
  const drive = "renamed",
    c = await connect(h, drive, "mac");
  const [a, b] = await save(c, ...["first", "second"].map((text) => ({ ...entry("old", text), operation: "add" })));
  await save(c, { operation: "rename", path: "old", name: "new", fileId: a.newest.file_id, saveId: randomUUID() });
  await h.inspect(drive).night(Date.now() + day + 1000);
  c.send("list", { after: 2 });
  expect((await c.next("list")).files).toMatchObject([{ id: b.saved, change: 3, path: "new", packed: true }]);
  expect(await read(c, b.saved!)).toBe("first\nsecond\n");
  c.send("contributors", { versionId: b.saved });
  expect(await c.next("contributors")).toMatchObject({ pieces: [{ bytes: 7 }, { bytes: 6 }] });
  c.close();
});
