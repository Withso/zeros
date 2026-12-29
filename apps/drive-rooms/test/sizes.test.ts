import { afterAll, beforeAll, it, expect } from "vitest";
import { connect, entry, start, type Harness } from "./harness";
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
  expect(fixed[2].drives).toEqual(snapshot);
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
