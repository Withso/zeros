import { afterAll, beforeAll, expect, it } from "vitest";
import { driveExamples } from "@zeros/protocol/drive/examples";
import { start, ticket, connect, entry, type Harness } from "./harness";

let h: Harness;
beforeAll(async () => {
  h = await start();
});
afterAll(async () => {
  await h?.close();
});
const cases: string[] = [];
driveExamples(
  (name) => cases.push(name),
  () => {
    throw Error("runs inside workerd");
  },
);
it.each(cases)(
  "shared Drive rules — %s",
  async (name) => {
    await h.inspect(crypto.randomUUID()).example(name);
  },
  60000,
);

it("requires a signed ticket at both boundaries, including renewals", async () => {
  const empty = await start(false);
  try {
    expect((await empty.upgrade("a", ticket("a"))).status).toBe(403);
    expect((await h.upgrade("a", ticket("b"))).status).toBe(403);
    expect((await h.upgrade("a", "bad")).status).toBe(403);
    expect((await h.upgrade("a", ticket("a", "late", { expires: Date.now() - 60000 }))).status).toBe(401);
  } finally {
    await empty.close();
  }
  const c = await connect(h, "a", "mac");
  c.send("renew", { ticket: ticket("a", "other") });
  await c.closed;
});
it("checks rights per entry, ignores extra fields and refuses oversized text", async () => {
  const c = await connect(h, "rights", "mac", { organization: true });
  const ok = entry("hello", "note");
  c.send("save", { entries: [entry("AGENTS.md", "no"), entry("test", "x".repeat(65537)), {}, { ...ok, extra: 1 }] });
  expect((await c.next("answers")).answers).toMatchObject([
    { code: "rights" },
    { code: "large" },
    { code: "invalid" },
    { result: "saved" },
  ]);
  c.send("save", { entries: [ok] });
  expect((await c.next("answers")).counter).toBe(1);
  c.send("save", { v: 7, entries: [] });
  await c.next("update");
  const reader = await connect(h, "rights", "read", { write: false, organization: true });
  reader.send("save", { entries: [ok] });
  expect((await reader.next("answers")).answers).toMatchObject([{ code: "rights" }]);
  c.close();
  reader.close();
});
it("sends a single outstanding page and resumes from the acknowledged counter", async () => {
  const a = await connect(h, "sync", "a"),
    b = await connect(h, "sync", "b");
  a.send("save", { entries: [entry("a", "first")] });
  await a.next("answers");
  const page = await b.next("changes");
  expect(page.files[0].text).toBe("first");
  a.send("save", { entries: [entry("b", "next")] });
  await a.next("answers");
  await new Promise((r) => setTimeout(r, 330));
  expect(b.queue).toHaveLength(0);
  b.send("got", { counter: page.counter });
  expect((await b.next("changes")).files[0].text).toBe("next");
  a.close();
  b.close();
});
it("measures SQL writes including history and receipt expiry", async () => {
  const id = "cost";
  const room = h.inspect(id);
  let c = await connect(h, id, "cost");
  let bases: (string | null)[] = Array(100).fill(null);
  const start = (await room.stats()).writes;
  for (let i = 0; i < 20; i++) {
    if (i === 10) {
      c.close();
      c = await connect(h, id, "second");
    }
    c.send("save", { entries: bases.map((base, j) => entry("item" + j, "revision " + i, base)) });
    const answer = await c.next("answers");
    bases = answer.answers.map((a) => a.newest.id);
  }
  const saved = await room.stats();
  await room.cleanup(Date.now() + 31 * 86400000);
  const end = await room.stats();
  const cost = (end.writes - start) / end.counter;
  console.log("Room SQL writes per version", cost, "before collection", (saved.writes - start) / end.counter);
  expect(end.counter).toBe(2000);
  expect(cost).toBeLessThanOrEqual(5);
  c.close();
}, 30000);
it("retires a base, asks for it, and merges a retried save without replaying a collected receipt", async () => {
  const id = "sleep",
    c = await connect(h, id, "a"),
    room = h.inspect(id);
  const first = entry("note", "a\nb\n");
  c.send("save", { entries: [first] });
  const base = (await c.next("answers")).answers[0].newest;
  c.send("save", { entries: [entry("note", "A\nb\n", base.id)] });
  await c.next("answers");
  await room.cleanup(Date.now() + 25 * 3600000);
  const incoming = entry("note", "a\nB\n", base.id);
  c.send("save", { entries: [first, incoming] });
  const result = await c.next("answers");
  expect(result.counter).toBe(2);
  expect(result.answers[1].result).toBe("need");
  c.send("start", { entries: [{ ...incoming, start: first }] });
  const merged = (await c.next("answers")).answers[0];
  expect(merged.result).toBe("merged");
  c.send("read", { versionId: merged.newest.id });
  expect((await c.next("read")).text).toBe("A\nB\n");
  c.close();
});
it("responds to automatic pings, renews and expires a connection", async () => {
  const id = "expires",
    c = await connect(h, id, "a", { expires: Date.now() + 1000 });
  c.socket.send("ping");
  await c.next("pong");
  c.send("renew", { ticket: ticket(id, "a", { expires: Date.now() + 200 }) });
  await c.next("renewed");
  await c.closed;
}, 5000);
it("rotates the sign on rollback but retains it over an ordinary restart", async () => {
  const id = "epoch",
    a = await connect(h, id, "a");
  const { sign } = a.welcome;
  await h.inspect(id).restart();
  await a.closed;
  const b = await connect(h, id, "a", {}, 0, sign);
  expect(b.welcome.compare).toBe(false);
  await h.inspect(id).rotate();
  await b.closed;
  const c = await connect(h, id, "a", {}, 0, sign);
  expect(c.welcome.compare).toBe(true);
  c.close();
});
it("reports refusal sizes using the refusing store's limits", async () => {
  const { explanation } = await import("@zeros/protocol/drive/names");
  expect(explanation("full", { files: 100000, bytes: 65536 })).toContain("100,000");
  expect(explanation("large", { files: 100000, bytes: 65536 })).toContain("64 KB");
  expect(explanation("size")).toContain("100 MB");
});
it("limits individual senders, signals the room brake, and caps batches", async () => {
  const clients = await Promise.all(Array.from({ length: 7 }, (_, i) => connect(h, "brake", "m" + i)));
  const write = entry("one", "once");
  const entries = Array(200).fill(write);
  const first = clients[0];
  first.send("save", { entries: Array(257).fill(write) });
  expect((await first.next("error")).code).toBe("size");
  for (const c of clients.slice(0, 5)) {
    for (let i = 0; i < 6; i++) {
      c.send("save", { entries });
      expect((await c.next("answers")).gatherMs).toBe(1000);
    }
  }
  first.send("save", { entries: [write] });
  await first.next("slow");
  clients[5].send("save", { entries: [entry("two", "other")] });
  expect(await clients[5].next("answers")).toMatchObject({ gatherMs: 10000, counter: 2 });
  clients[6].send("save", { entries: [entry("big", "x".repeat(1000000))] });
  await clients[6].closed;
  for (const c of clients.slice(0, 6)) c.close();
}, 30000);
it("keeps history and the bin readable but protects the instructions after a rename of case", async () => {
  const id = "bin";
  const person = await connect(h, id, "person", { person: true, organization: true });
  person.send("save", { entries: [entry("Agents.md", "guide")] });
  const v = (await person.next("answers")).answers[0].newest;
  const m = await connect(h, id, "machine", { organization: true });
  const del = { operation: "delete", fileId: v.file_id, base: v.id, saveId: crypto.randomUUID() };
  m.send("save", { entries: [del, { operation: "purge" }, { operation: "deleteDrive" }] });
  expect((await m.next("answers")).answers).toMatchObject([
    { code: "rights" },
    { code: "invalid" },
    { code: "invalid" },
  ]);
  person.send("save", { entries: [del] });
  await person.next("answers");
  person.send("list", { bin: true });
  expect((await person.next("list")).files[0].kind).toBe("deleted");
  m.send("save", { entries: [{ operation: "restore", versionId: v.id, saveId: crypto.randomUUID() }] });
  expect((await m.next("answers")).answers[0].code).toBe("rights");
  person.send("history", { fileId: v.file_id });
  expect((await person.next("history")).versions.map((row) => row.kind)).toEqual(["deleted", "saved"]);
  person.close();
  m.close();
});
it("wakes for cleanup, preserves receipts on a restart, and goes fully idle after expiry", async () => {
  const id = "alarm",
    room = h.inspect(id);
  const c = await connect(h, id, "a");
  const write = entry("text", "line");
  c.send("save", { entries: [{ ...write, operation: "add" }] });
  await c.next("answers");
  await room.restart();
  await c.closed;
  const d = await connect(h, id, "b");
  d.send("save", { entries: [{ ...write, operation: "add" }] });
  expect((await d.next("answers")).counter).toBe(1);
  d.close();
  await d.closed;
  await new Promise((r) => setTimeout(r, 250));
  await room.trigger(Date.now() + 31 * 86400000);
  expect(await room.stats()).toMatchObject({ timed: false, alarm: null });
});
it("protects bulk history and trims the oldest ordinary history to the byte budget", async () => {
  const id = "bulk",
    c = await connect(h, id, "mac"),
    room = h.inspect(id);
  c.send("save", { entries: Array.from({ length: 22 }, (_, i) => entry("sample" + i, "one")) });
  const a = (await c.next("answers")).answers;
  c.send("save", { entries: a.map((v, i) => entry("sample" + i, "two", v.newest.id)) });
  const b = (await c.next("answers")).answers;
  c.send("save", {
    entries: b
      .slice(1)
      .map((v) => ({ operation: "delete", fileId: v.newest.file_id, base: v.newest.id, saveId: crypto.randomUUID() })),
  });
  await c.next("answers");
  while ((await room.trim(1)).more) {
    /* continue */
  }
  c.send("history", { fileId: a[0].newest.file_id });
  expect((await c.next("history")).versions.length).toBe(1);
  await room.cleanup(Date.now() + 2 * 86400000);
  c.send("history", { fileId: a[1].newest.file_id });
  expect((await c.next("history")).versions.length).toBe(3);
  c.close();
});
it("recovers the counter and replays receipts after replacing the entire runtime", async () => {
  const local = await start();
  try {
    const room = "cold";
    const c = await connect(local, room, "first");
    const save = { ...entry("log", "line"), operation: "add" };
    c.send("save", { entries: [save] });
    await c.next("answers");
    c.close();
    await c.closed;
    await local.replace();
    const d = await connect(local, room, "first", {}, 1, c.welcome.sign);
    expect(d.welcome).toMatchObject({ counter: 1, compare: false });
    d.send("save", { entries: [save] });
    expect((await d.next("answers")).counter).toBe(1);
    d.close();
  } finally {
    await local.close();
  }
});

it("packs receipts below 60 bytes and seeks a full UUID even after restart and a bogus cursor", async () => {
  const id = "receipts",
    room = h.inspect(id);
  const c = await connect(h, id, "writer");
  const first = entry("note", "a", null, "12345678-0000-4000-8000-000000000001");
  c.send("save", { entries: [first] });
  const v = (await c.next("answers")).answers[0].newest;
  const retry = { ...first, knownCounter: Number.MAX_SAFE_INTEGER };
  const size = (await room.stats()).size;
  let active: Awaited<ReturnType<typeof connect>> | undefined;
  for (let i = 0; i < 80; i++) {
    const client = i % 10 === 0 ? await connect(h, id, "m" + i) : undefined;
    if (client) {
      active?.close();
      active = client;
    }
    active!.send("save", {
      entries: Array.from({ length: 100 }, (_, j) => ({
        ...first,
        saveId: "12345678-0000-4000-8000-" + String(2 + i * 100 + j).padStart(12, "0"),
      })),
    });
    const response = await active!.next("answers");
    expect(response.answers.every((a) => a.result === "same")).toBe(true);
  }
  active!.close();
  expect(((await room.stats()).size - size) / 8000).toBeLessThanOrEqual(60);
  await room.restart();
  await c.closed;
  const d = await connect(h, id, "other", {}, 1, c.welcome.sign);
  const reads = (await room.stats()).reads;
  d.send("save", { entries: [retry, entry("note", "b", v.id)] });
  const answer = await d.next("answers");
  expect(answer.counter).toBe(2);
  expect(answer.answers[0].saved).toBe(v.id);
  expect((await room.stats()).reads - reads).toBeLessThan(32);
  d.close();
}, 30000);

it("reads only the edits after a save's base, independent of file age", async () => {
  const id = "old",
    room = h.inspect(id);
  await room.seed(8);
  await room.many("note5", 4000);
  const c = await connect(h, id, "a");
  c.send("list");
  const v = (await c.next("list")).files.find((f) => f.path === "note5")!;
  const reads = (await room.stats()).reads;
  c.send("save", { entries: [entry("note5", "new", v.id)] });
  const result = (await c.next("answers")).answers[0];
  expect(result.result).toBe("saved");
  expect((await room.stats()).reads - reads).toBeLessThan(20);
  c.close();
});
it("bounds a cleanup and a budget step even in a single long history", async () => {
  const room = h.inspect("trim");
  await room.seed(6);
  await room.many("note6", 4000);
  const phases = new Set<string>();
  for (;;) {
    const step = await room.trim(1);
    phases.add(step.phase);
    expect(step.reads).toBeLessThan(320);
    if (!step.more) break;
  }
  expect(phases.size).toBe(2);
});
it("allows five minutes of ticket skew and still checks the expiry ceiling", async () => {
  const expires = Date.now() + 65 * 60000;
  const c = await connect(h, "skew", "fast", { expires });
  expect((await h.upgrade("skew", ticket("skew", "faster", { expires: expires + 60000 }))).status).toBe(403);
  c.close();
});
it("bounds combined read traffic per machine without stopping saves or peers", async () => {
  const c = await connect(h, "limit", "busy");
  for (let i = 0; i < 1200; i++) c.send("list");
  for (let i = 0; i < 1200; i++) await c.next("list");
  for (const type of ["list", "history", "read"]) {
    c.send(type, { fileId: "a", path: "b" });
    await c.next("slow");
  }
  c.send("save", { entries: [entry("b", "one")] });
  expect((await c.next("answers")).counter).toBe(1);
  const d = await connect(h, "limit", "other");
  d.send("read", { path: "b" });
  expect((await d.next("read")).text).toBe("one");
  c.close();
  d.close();
}, 15000);

it("closes old grants, allows an immediate rejoin and ignores delayed removal on a newer grant", async () => {
  const id = "return";
  const room = h.inspect(id);
  const old = await connect(h, id, "mac", { revision: 10 });
  await room.revoke("mac", 10);
  await old.closed;
  expect((await h.upgrade(id, ticket(id, "mac", { revision: 10 }))).status).toBe(403);
  const fresh = await connect(h, id, "mac", { revision: 11 });
  await room.revoke("mac", 10);
  fresh.send("renew", { ticket: ticket(id, "mac", { revision: 11 }) });
  await fresh.next("renewed");
  fresh.send("renew", { ticket: ticket(id, "mac", { revision: 10 }) });
  await fresh.closed;
});

it("records only the signed account on each version, including its agent and a shared machine", async () => {
  const drive = crypto.randomUUID(),
    account = crypto.randomUUID(),
    other = crypto.randomUUID();
  const a = await connect(h, drive, "a", { account });
  const b = await connect(h, drive, "b", { account: other, person: true });
  const shared = await connect(h, drive, "shared");
  try {
    let base: string | null = null;
    for (const client of [a, b, shared]) {
      client.send("save", {
        entries: [
          {
            ...entry("note", crypto.randomUUID(), base),
            author: "untrusted",
            person: true,
            account: other,
          },
        ],
      });
      base = (await client.next("answers")).answers[0].newest.id;
    }
    shared.send("history", { fileId: base!.split(":")[0] });
    expect((await shared.next("history")).versions).toMatchObject([
      { person: null, who: "agent", author: null },
      { person: other, who: "person", author: null },
      { person: account, who: "agent", author: null },
    ]);
  } finally {
    a.close();
    b.close();
    shared.close();
  }
});

it("keeps every contributor of an addition group, even in a single minute", async () => {
  const drive = crypto.randomUUID(),
    account = crypto.randomUUID();
  const first = await connect(h, drive, "mac", { account });
  const second = await connect(h, drive, "shared");
  for (const c of [first, second]) {
    c.send("save", { entries: [{ ...entry("log", "message"), operation: "add", author: "Claude" }] });
    await c.next("answers");
  }
  second.send("list");
  const [file] = (await second.next("list")).files;
  second.send("contributors", { versionId: file.id });
  expect(await second.next("contributors")).toMatchObject({
    pieces: [
      { person: null, author: "Claude" },
      { person: account, author: "Claude" },
    ],
  });
  first.close();
  second.close();
});

it("moves a folder atomically, preserving ids, replay and offline edits across restart", async () => {
  const drive = crypto.randomUUID();
  let c = await connect(h, drive, "a");
  c.send("save", { entries: [entry("dir/a", "original"), entry("dir/sub/b", "b"), entry("busy", "x")] });
  const [a, b] = (await c.next("answers")).answers.map((x) => x.newest);
  const rename = { operation: "rename", path: "dir", name: "Notes", folder: true, saveId: crypto.randomUUID() };
  c.send("save", { entries: [{ ...rename, name: "BUSY" }, rename] });
  expect((await c.next("answers")).answers).toMatchObject([{ code: "taken" }, { result: "same" }]);
  await h.inspect(drive).restart();
  await c.closed;
  c = await connect(h, drive, "a");
  c.send("list", { after: 3 });
  expect((await c.next("list")).files).toMatchObject([
    { id: a.id, path: "Notes/a", change: 4, text: "original" },
    { id: b.id, path: "Notes/sub/b", change: 5, text: "b" },
  ]);
  c.send("save", {
    entries: [entry("dir/a", "replacement"), rename, { ...rename, name: "other" }, entry("dir/a", "edited", a.id)],
  });
  expect((await c.next("answers")).answers).toMatchObject([
    { result: "saved" },
    { result: "same" },
    { code: "reused" },
    { newest: { file_id: a.file_id, path: "Notes/a", number: 2 } },
  ]);
  c.send("read", { path: "dir/a" });
  expect((await c.next("read")).text).toBe("replacement");
  c.send("history", { fileId: a.file_id });
  expect((await c.next("history")).versions).toMatchObject([{ parent_id: a.id }, { id: a.id }]);
  c.close();
});

it("checks a single rename against the file identity and protected paths", async () => {
  const c = await connect(h, crypto.randomUUID(), "a", { organization: true });
  c.send("save", { entries: [entry("note", "body")] });
  const file = (await c.next("answers")).answers[0].newest;
  const rename = { operation: "rename", path: "note", name: "Note", fileId: file.file_id, saveId: crypto.randomUUID() };
  c.send("save", { entries: [{ ...rename, fileId: crypto.randomUUID() }, { ...rename, name: "aGENTS.md" }, rename] });
  expect((await c.next("answers")).answers).toMatchObject([
    { code: "gone" },
    { code: "rights" },
    { newest: { path: "Note", id: file.id } },
  ]);
  c.close();
});

it("undoes one deletion group across batches without replacing newer files", async () => {
  const drive = crypto.randomUUID(),
    groupId = crypto.randomUUID();
  const c = await connect(h, drive, "a");
  c.send("save", { entries: ["a", "b", "c"].map((name) => entry("dir/" + name, name)) });
  const files = (await c.next("answers")).answers.map((x) => x.newest);
  const deletions = files.map((f) => ({
    operation: "delete",
    saveId: crypto.randomUUID(),
    groupId,
    groupFolder: "dir",
    fileId: f.file_id,
    base: f.id,
  }));
  for (const entries of [deletions.slice(0, 1), deletions.slice(1)]) {
    c.send("save", { entries });
    await c.next("answers");
  }
  c.send("list", { bin: true });
  const bin = (await c.next("list")).files;
  expect(bin).toMatchObject(files.map(() => ({ groupId, groupFolder: "dir", groupCount: 3 })));
  c.send("save", {
    entries: [entry("dir/a", "new"), { operation: "restore", versionId: bin[1].id, saveId: crypto.randomUUID() }],
  });
  const restored = (await c.next("answers")).answers[1].newest;
  c.send("save", { entries: [entry("dir/b", "edited", restored.id)] });
  await c.next("answers");
  const reader = await connect(h, drive, "reader", { write: false });
  reader.send("undoDelete", { groupId });
  expect((await reader.next("error")).code).toBe("rights");
  for (const count of [2, 0]) {
    c.send("undoDelete", { groupId });
    expect(await c.next("undoDelete")).toMatchObject({ count, more: false });
  }
  c.send("list");
  const live = (await c.next("list")).files;
  expect(live.map((x) => x.text).sort()).toEqual(["a", "c", "edited", "new"]);
  expect(live.find((x) => x.path === "dir/a")?.text).toBe("new");
  reader.close();
  c.close();
});

it("labels desktop typing without granting permission to edit shared instructions", async () => {
  const account = crypto.randomUUID();
  const c = await connect(h, crypto.randomUUID(), "desktop-session", { account, organization: true });
  c.send("save", { entries: ["note", "AGENTS.md"].map((path) => ({ ...entry(path, "text"), person: true })) });
  expect((await c.next("answers")).answers).toMatchObject([
    { newest: { who: "person", person: account } },
    { code: "rights" },
  ]);
  c.close();
});

it("keeps one folder group across pages and resumes a partial undo after restart", async () => {
  const drive = crypto.randomUUID(),
    groupId = crypto.randomUUID();
  let c = await connect(h, drive, "a");
  for (let page = 0; page < 2; page++) {
    c.send("save", { entries: Array.from({ length: 130 }, (_, i) => entry("many/" + page + "-" + i, "hi")) });
    const entries = (await c.next("answers")).answers.map(({ newest: f }) => ({
      operation: "delete",
      fileId: f.file_id,
      base: f.id,
      groupId,
      groupFolder: "many",
      saveId: crypto.randomUUID(),
    }));
    c.send("save", { entries });
    await c.next("answers");
  }
  c.send("list", { bin: true, after: 516 });
  expect((await c.next("list")).files).toMatchObject(Array.from({ length: 4 }, () => ({ groupCount: 260, groupId })));
  c.send("undoDelete", { groupId });
  expect(await c.next("undoDelete")).toMatchObject({ count: 128, more: true });
  await h.inspect(drive).restart();
  await c.closed;
  c = await connect(h, drive, "a");
  for (const count of [128, 4]) {
    c.send("undoDelete", { groupId });
    expect(await c.next("undoDelete")).toMatchObject({ count, more: count === 128 });
  }
  c.send("list", { bin: true });
  expect((await c.next("list")).files).toHaveLength(0);
  c.close();
});

it("validates the last page of a rename before moving the first, then moves every page", async () => {
  const drive = crypto.randomUUID(),
    c = await connect(h, drive, "a");
  const last = "d/" + ("z".repeat(240) + "/").repeat(4) + "end";
  c.send("save", { entries: Array.from({ length: 200 }, (_, i) => entry("d/" + i, "ok")).concat(entry(last, "end")) });
  expect((await c.next("answers")).counter).toBe(201);
  const rename = { operation: "rename", path: "d", folder: true, saveId: crypto.randomUUID() };
  c.send("save", { entries: [{ ...rename, name: "x".repeat(100) }] });
  expect(await c.next("answers")).toMatchObject({ counter: 201, answers: [{ code: "name" }] });
  c.send("save", { entries: [{ ...rename, name: "docs" }] });
  expect((await c.next("answers")).counter).toBe(402);
  c.send("list", { after: 201 });
  const files = (await c.next("list")).files;
  expect(files).toHaveLength(201);
  expect(files.every((f) => f.path.startsWith("docs/"))).toBe(true);
  c.close();
});

it("accepts a verified retired base after its path moved and was reused", async () => {
  const drive = crypto.randomUUID(),
    c = await connect(h, drive, "a");
  const first = entry("old", "a\nb\n");
  c.send("save", { entries: [first] });
  const base = (await c.next("answers")).answers[0].newest;
  c.send("save", {
    entries: [
      entry("old", "A\nb\n", base.id),
      { operation: "rename", fileId: base.file_id, path: "old", name: "new", saveId: crypto.randomUUID() },
      entry("old", "replacement"),
    ],
  });
  await c.next("answers");
  await h.inspect(drive).cleanup(Date.now() + 25 * 3600000);
  const late = entry("old", "a\nB\n", base.id);
  c.send("save", { entries: [late] });
  expect((await c.next("answers")).answers[0].result).toBe("need");
  c.send("start", { entries: [{ ...late, start: first }] });
  expect((await c.next("answers")).answers[0]).toMatchObject({ result: "merged", newest: { path: "new" } });
  c.send("read", { path: "new" });
  expect((await c.next("read")).text).toBe("A\nB\n");
  c.close();
});

it("lets the same account finish a deletion after sign-in, and refuses a different account", async () => {
  const drive = crypto.randomUUID(),
    account = crypto.randomUUID(),
    groupId = crypto.randomUUID();
  const first = await connect(h, drive, "desktop-previous", { account });
  first.send("save", { entries: [entry("a", "a"), entry("b", "b")] });
  const [a, b] = (await first.next("answers")).answers.map(({ newest: f }) => ({
    operation: "delete",
    fileId: f.file_id,
    base: f.id,
    saveId: crypto.randomUUID(),
    groupId,
  }));
  first.send("save", { entries: [a] });
  await first.next("answers");
  first.close();
  const other = await connect(h, drive, "desktop-other", { account: crypto.randomUUID() });
  other.send("save", { entries: [b] });
  expect((await other.next("answers")).answers[0].code).toBe("reused");
  other.close();
  const next = await connect(h, drive, "desktop-next", { account });
  next.send("save", { entries: [b] });
  expect((await next.next("answers")).answers[0].result).toBe("deleted");
  next.close();
});

it("charges every moved file to one durable hourly allowance across machines", async () => {
  const drive = crypto.randomUUID(),
    room = h.inspect(drive);
  const c = await connect(h, drive, "first");
  for (let i = 0; i < 4; i++) {
    c.send("save", { entries: Array.from({ length: 200 }, (_, j) => entry("f0/" + (200 * i + j), "content")) });
    await c.next("answers");
  }
  const rename = (n: number) => ({
    operation: "rename",
    folder: true,
    path: "f" + n,
    name: "f" + (n + 1),
    saveId: crypto.randomUUID(),
  });
  const first = rename(0);
  for (const move of [first, first, rename(1), rename(2)]) {
    c.send("save", { entries: [move] });
    expect((await c.next("answers")).answers[0].result).toBe("same");
  }
  c.close();
  await room.crash().catch(() => {});
  const next = await connect(h, drive, "second");
  const retry = rename(3);
  next.send("save", { entries: [retry] });
  await expect.poll(() => next.queue.find((r) => r.type === "slow" || r.type === "answers")?.type).toBe("slow");
  const slow = await next.next("slow");
  expect(slow.retryMs).toBeGreaterThan(0);
  expect(slow.retryMs).toBeLessThanOrEqual(3600000);
  expect((await h.inspect(drive).stats()).counter).toBe(3200);
  await h.inspect(drive).setTime(Date.now() + 3600001);
  next.send("save", { entries: [retry] });
  expect((await next.next("answers")).counter).toBe(4000);
  next.close();
});

it("expires old rename hints in bounded nightly passes but keeps refreshed paths and version identity", async () => {
  const drive = crypto.randomUUID(),
    room = h.inspect(drive),
    c = await connect(h, drive, "client");
  const then = Date.now(),
    day = 86400000;
  await room.setTime(then);
  c.send("save", { entries: Array.from({ length: 140 }, (_, i) => entry("a/" + i, "content")) });
  const originals = (await c.next("answers")).answers.map((a) => a.newest);
  const first = originals[0];
  const move = async (path: string, name: string) => {
    c.send("save", { entries: [{ operation: "rename", folder: true, path, name, saveId: crypto.randomUUID() }] });
    await c.next("answers");
  };
  await move("a", "b");
  await move("b", "a");
  c.send("save", { entries: originals.slice(1).map((f, i) => entry("a/" + (i + 1), "between", f.id)) });
  const between = (await c.next("answers")).answers.map((a) => a.newest);
  await room.setTime(then + 20 * day);
  await move("a", "c");
  c.send("save", { entries: between.map((f, i) => entry("c/" + (i + 1), "edited", f.id)) });
  await c.next("answers");
  expect((await room.stats()).aliases).toBe(280);
  c.close();
  for (let i = 0; i < 12; i++) await room.fireAlarm(then + 31 * day + i * 1000);
  expect((await room.stats()).aliases).toBe(141);
  for (let i = 0; i < 12; i++) await room.fireAlarm(then + 51 * day + i * 1000);
  expect((await room.stats()).aliases).toBe(2);
  const again = await connect(h, drive, "other");
  again.send("save", { entries: [entry("b/0", "updated", first.id)] });
  expect((await again.next("answers")).answers[0].newest.path).toBe("c/0");
  again.close();
});

it("recognizes desktop agent names from the provider list only on a desktop grant", async () => {
  const d = "local-agents";
  const desktop = await connect(h, d, "desktop-local", { account: crypto.randomUUID() });
  desktop.send("save", {
    entries: ["OpenCode", "Antigravity", "untrusted"].map((author, i) => ({ ...entry("note" + i, "text"), author })),
  });
  expect((await desktop.next("answers")).answers.map((a) => a.newest.author)).toEqual([
    "OpenCode",
    "Antigravity",
    null,
  ]);
  desktop.close();
  const cloud = await connect(h, d, "cloud", { person: true });
  cloud.send("save", { entries: [{ ...entry("note", "text"), author: "OpenCode" }] });
  expect((await cloud.next("answers")).answers[0].newest.author).toBeNull();
  cloud.close();
});
