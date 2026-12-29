import { afterAll, beforeAll, it, expect } from "vitest";
import { connect, entry, start, ticket, type Harness } from "./harness";
let h: Harness;
beforeAll(async () => {
  h = await start();
});
afterAll(async () => {
  await h.close();
});

it("reserves across 50 concurrent Drives, leaving five percent for text edits only", async () => {
  const clients = await Promise.all(
    Array.from({ length: 50 }, (_, i) => connect(h, "many" + i, "mac", { org: "together", limit: 1000 })),
  );
  const save = async (text: string, bases?: string[]) =>
    Promise.all(
      clients.map(async (c, i) => {
        c.send("save", { entries: [entry("a", text, bases?.[i])] });
        return (await c.next("answers")).answers[0];
      }),
    );
  const first = await save("a".repeat(20));
  expect(first.every((a) => a.newest?.bytes === 20)).toBe(true);
  const next = await save(
    "b".repeat(21),
    first.map((a) => a.newest.id),
  );
  expect(next.every((a) => a.newest?.bytes === 21)).toBe(true);
  const excess = await save(
    "c".repeat(22),
    next.map((a) => a.newest.id),
  );
  expect(excess.every((a) => a.code === "full")).toBe(true);
  for (const c of clients) c.close();
}, 30000);

it("refuses new files when full, keeps retries stable, and frees the newest bytes on delete", async () => {
  const c = await connect(h, "quota", "x", { org: "small", limit: 100 });
  const a = entry("note", "x".repeat(100));
  c.send("save", { entries: [a, entry("second", "1"), a] });
  const [ok, full, repeated] = (await c.next("answers")).answers;
  expect(full.code).toBe("full");
  expect(repeated.newest.id).toBe(ok.newest.id);
  c.send("save", { entries: [entry("note", "y".repeat(105), ok.newest.id)] });
  const head = (await c.next("answers")).answers[0].newest;
  expect(head.bytes).toBe(105);
  c.send("save", {
    entries: [
      { operation: "delete", fileId: head.file_id, base: head.id, saveId: crypto.randomUUID() },
      entry("fresh", "z".repeat(100)),
    ],
  });
  expect((await c.next("answers")).answers[1].newest.bytes).toBe(100);
  c.close();
});

it("reports all heads in one snapshot, retries after five minutes and repairs a bad count the next day", async () => {
  const org = "changed",
    account = h.organization(org);
  const start = Date.now();
  for (const drive of ["one", "two"]) {
    const c = await connect(h, drive, "mac", { org, limit: 1000 });
    c.send("save", { entries: [entry("file", "some content")] });
    const head = (await c.next("answers")).answers[0].newest;
    c.send("save", { entries: [entry("file", "short", head.id)] });
    await c.next("answers");
    await h.inspect(drive).trigger(start + 70000);
    c.close();
  }
  const snapshot = [
    { drive: "one", used: 5 },
    { drive: "two", used: 5 },
  ];
  expect((await account.trigger(start + 80000, true))[0].drives).toEqual(snapshot);
  expect(await account.trigger(start + 379999)).toHaveLength(1);
  expect((await account.trigger(start + 380000))[1].drives).toEqual(snapshot);
  expect(await account.trigger(start + 680000)).toHaveLength(2);
  await h.inspect("two").miscount(99);
  await h.inspect("two").trigger(start + 86500000);
  const fixed = await account.trigger(start + 86600000);
  expect(fixed).toHaveLength(3);
  expect(fixed[2].drives).toEqual([snapshot[1]]);
});

it("counts a conflict sibling, a restore and a deletion at their actual sizes after a restart", async () => {
  const local = await start();
  try {
    const opts = { org: "conflict", limit: 20 };
    const drive = "budget";
    let c = await connect(local, drive, "x", opts);
    c.send("save", { entries: [entry("a", "1234567890")] });
    const a = (await c.next("answers")).answers[0].newest;
    c.send("save", { entries: [entry("a", "abcdefghijk")] });
    expect((await c.next("answers")).answers[0].code).toBe("full");
    c.send("save", {
      entries: [
        { operation: "delete", fileId: a.file_id, base: a.id, saveId: crypto.randomUUID() },
        entry("b", "x".repeat(15)),
      ],
    });
    expect((await c.next("answers")).answers[1].newest.bytes).toBe(15);
    c.close();
    await local.replace();
    c = await connect(local, drive, "x", opts);
    c.send("save", { entries: [{ operation: "restore", versionId: a.id, saveId: crypto.randomUUID() }] });
    expect((await c.next("answers")).answers[0].code).toBe("full");
    c.close();
  } finally {
    await local.close();
  }
});

it("leaves a quarter for history and removes older versions before newer ones", async () => {
  const id = "history-size",
    room = h.inspect(id);
  const c = await connect(h, id, "editor", { org: "history-org", limit: 100 });
  let base: string | null = null;
  const now = Date.now();
  for (let i = 0; i < 3; i++) {
    await room.setTime(now - (3 - i) * 3600000);
    c.send("save", { entries: [entry("text", String(i).repeat(20), base)] });
    const head = (await c.next("answers")).answers[0].newest;
    base = head.id;
    if (i === 2) {
      while ((await room.trim()).more) {
        /* advance the bounded sweep */
      }
      c.send("history", { fileId: head.file_id });
      expect((await c.next("history")).versions.map((v) => v.number)).toEqual([3, 2]);
    }
  }
  c.close();
});

it("leaves refused space and deleted bytes available immediately to another Drive", async () => {
  const options = { org: "handoff", limit: 100 };
  const a = await connect(h, "large-a", "mac", options);
  const b = await connect(h, "large-b", "mac", options);
  a.send("save", { entries: [entry("huge", "x".repeat(101))] });
  expect((await a.next("answers")).answers[0].code).toBe("full");
  b.send("save", { entries: [entry("fits", "y".repeat(100))] });
  const head = (await b.next("answers")).answers[0].newest;
  expect(head?.bytes).toBe(100);
  b.send("save", {
    entries: [{ operation: "delete", fileId: head.file_id, base: head.id, saveId: crypto.randomUUID() }],
  });
  await b.next("answers");
  a.send("save", { entries: [entry("now", "z".repeat(100))] });
  expect((await a.next("answers")).answers[0].newest?.bytes).toBe(100);
  a.close();
  b.close();
});

it("keeps the whole quarter available to the only Drive with history", async () => {
  const options = { org: "pooled", limit: 10_000_000 };
  const c = await connect(h, "busy", "machine", options);
  const room = h.inspect("busy");
  let base: string | null = null;
  for (let i = 0; i < 30; i++) {
    await room.setTime(Date.now() - (30 - i) * 60000);
    c.send("save", { entries: [entry("log", String.fromCharCode(65 + i).repeat(40000), base)] });
    base = (await c.next("answers")).answers[0].newest.id;
  }
  for (let i = 0; i < 49; i++) {
    const other = await connect(h, "tiny" + i, "machine", options);
    other.send("save", { entries: [entry("x", "1")] });
    await other.next("answers");
    other.close();
  }
  await room.trigger(Date.now() + 70000);
  while ((await room.trim()).more) {
    /* finish the sweep */
  }
  c.send("history", { fileId: base!.split(":")[0] });
  expect((await c.next("history")).versions).toHaveLength(30);
  c.close();
}, 30000);

it("uses edit headroom for a conflict with a verified base, up to 105 percent", async () => {
  const c = await connect(h, "beside", "mac", { org: "edit-grace", limit: 1000 });
  const write = async (input: ReturnType<typeof entry>) => {
    c.send("save", { entries: [input] });
    return (await c.next("answers")).answers[0];
  };
  const first = await write(entry("a", "x".repeat(50)));
  await write(entry("b", "x".repeat(950)));
  await write(entry("a", "y".repeat(50), first.newest.id));
  expect((await write(entry("a", "z".repeat(51), first.newest.id))).code).toBe("full");
  const conflict = await write(entry("a", "z".repeat(50), first.newest.id));
  expect(conflict.saved).toBeTruthy();
  c.send("list", {});
  expect((await c.next("list")).files.reduce((n, file) => n + file.bytes, 0)).toBe(1050);
  expect((await write(entry("a", "q", first.newest.id))).code).toBe("full");
  c.close();
});

it("makes one request and no repeated writes for a full batch, then backs off", async () => {
  const c = await connect(h, "blocked", "mac", { org: "burst", limit: 1000 });
  const account = h.organization("burst");
  c.send("save", { entries: [entry("file", "x".repeat(1000))] });
  await c.next("answers");
  await h.inspect("blocked").trigger(Date.now() + 70000);
  const before = await account.calls();
  for (let n = 0; n < 2; n++) {
    c.send("save", { entries: Array.from({ length: 200 }, (_, i) => entry("n" + i, "1")) });
    expect((await c.next("answers")).answers.every((a) => a.code === "full")).toBe(true);
    const after = await account.calls();
    expect(after.n - before.n).toBe(1);
    expect(after.rows - before.rows).toBe(0);
  }
  c.send("list", {});
  const base = (await c.next("list")).files[0].id;
  c.send("save", { entries: [entry("file", "z".repeat(1051), base), entry("new-file", "1")] });
  expect((await c.next("answers")).answers.map((a) => a.code)).toEqual(["full", "full"]);
  expect((await account.calls()).n - before.n).toBe(1);
  c.close();
});

it("shares excess history among the biggest Drives, preserving small histories", async () => {
  const org = "pressure";
  const account = h.organization(org);
  for (const drive of ["p1", "p2", "p3"]) {
    const c = await connect(h, drive, "mac", { org, limit: 1200 });
    c.send("save", { entries: [entry("f", "a")] });
    await c.next("answers");
    c.close();
  }
  expect(await account.historyBudget("p1", 20)).toBeGreaterThanOrEqual(20);
  expect(await account.historyBudget("p2", 270)).toBeGreaterThanOrEqual(270);
  expect(await account.historyBudget("p3", 180)).toBe(140);
  expect(await account.historyBudget("p2", 270)).toBe(140);
});

it("reports changed Drives only, drops unknown ones, and refreshes the rest daily", async () => {
  const start = Date.now(),
    org = "partial",
    account = h.organization(org);
  const save = async (drive: string, path: string) => {
    const c = await connect(h, drive, "machine", { org, limit: 10000 });
    c.send("save", { entries: [entry(path, "1234")] });
    await c.next("answers");
    await h.inspect(drive).trigger(start + 70000);
    c.close();
  };
  for (const name of ["known", "quiet", "unlisted"]) await save(name, "note");
  expect((await account.trigger(start + 100000, ["unlisted"]))[0].drives).toHaveLength(3);
  await save("known", "new");
  expect((await account.trigger(start + 400000))[1].drives).toEqual([{ drive: "known", used: 8 }]);
  expect((await account.trigger(start + 86500000))[2].drives).toEqual([
    { drive: "known", used: 8 },
    { drive: "quiet", used: 4 },
  ]);
});

it("backs off failed reports up to an hour and stops on organization deletion", async () => {
  const now = Date.now(),
    org = "backoff",
    account = h.organization(org);
  const c = await connect(h, "backoff-drive", "mac", { org, limit: 100 });
  c.send("save", { entries: [entry("x", "x")] });
  await c.next("answers");
  await h.inspect("backoff-drive").trigger(now + 70000);
  let at = now + 80000;
  for (const [index, minutes] of [5, 10, 20, 40, 60, 60].entries()) {
    expect(await account.trigger(at, true)).toHaveLength(index + 1);
    at += minutes * 60000;
    expect(await account.trigger(at - 1, true)).toHaveLength(index + 1);
  }
  expect(await account.trigger(at, "gone")).toHaveLength(7);
  expect(await account.trigger(at + 2 * 86400000)).toHaveLength(7);
  c.close();
});

it("resumes reporting once a newer ticket confirms organization restoration", async () => {
  const org = "returning",
    account = h.organization(org),
    now = Date.now();
  const options = { org, limit: 1000, revision: 7 };
  const drive = "returning-a";
  const active = await connect(h, drive, "mac", options);
  const quiet = await connect(h, "returning-b", "mac", options);
  for (const c of [active, quiet]) {
    c.send("save", { entries: [entry("one", "x")] });
    await c.next("answers");
  }
  quiet.close();
  const room = h.inspect(drive);
  await room.trigger(now + 70000);
  await h.inspect("returning-b").trigger(now + 70000);
  expect((await account.trigger(now + 80000))[0].drives).toHaveLength(2);
  active.send("save", { entries: [entry("two", "x")] });
  await active.next("answers");
  await room.trigger(now + 150000);
  expect((await account.trigger(now + 380000, "gone"))[1].drives).toEqual([{ drive, used: 2 }]);

  const renew = async (revision: number) => {
    active.send("renew", { ticket: ticket(drive, "mac", { ...options, revision }) });
    await active.next("renewed");
    await room.trigger(now + 460000);
  };
  await renew(7);
  expect(await account.nextReport()).toBeNull();
  await renew(8);
  expect(await account.nextReport()).toBe(now + 680000);
  expect((await account.trigger(now + 680000))[2]?.drives).toEqual([
    { drive, used: 2 },
    { drive: "returning-b", used: 1 },
  ]);
  await renew(9);
  expect(await account.trigger(now + 980000)).toHaveLength(3);
  active.close();
});
