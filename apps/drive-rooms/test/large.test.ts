import { afterAll, beforeAll, it, expect } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { connect, entry, start, ticket, type Harness } from "./harness";

let h: Harness;
beforeAll(async () => {
  h = await start();
});
afterAll(async () => {
  await h?.close();
});
type Machine = Awaited<ReturnType<typeof connect>>;
function file(path: string, bytes: Buffer, base: string | null = null) {
  return {
    operation: "save",
    path,
    base,
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    saveId: randomUUID(),
  };
}
async function save(c: Machine, op: object) {
  c.send("save", { entries: [op] });
  return (await c.next("answers")).answers[0];
}
async function request(path: string, token: string, bytes?: Buffer, range?: string) {
  return fetch(new URL(path, await h.url()), {
    method: bytes ? "PUT" : "GET",
    headers: {
      Authorization: "Bearer " + token,
      ...(range && { Range: range }),
    },
    body: bytes && new Uint8Array(bytes),
  });
}
it("publishes only the reserved bytes, replays the receipt and reads a range as an attachment", async () => {
  const drive = "raw",
    token = ticket(drive),
    c = await connect(h, drive, "mac");
  const bytes = Buffer.alloc(70000, 65),
    op = file("test.html", bytes);
  const grant = await save(c, op);
  expect(grant.result).toBe("upload");
  const path = "/raw/upload/" + grant.upload;
  expect((await request(path, token, bytes.subarray(1))).ok).toBe(false);
  expect((await request(path, token, Buffer.alloc(bytes.length, 66))).ok).toBe(false);
  expect((await h.inspect(drive).stats()).counter).toBe(0);
  const response = await request(path, token, bytes);
  expect(response.status).toBe(200);
  const answer = await response.json();
  expect(answer.result).toBe("saved");
  expect(await save(c, op)).toEqual(answer);
  expect((await h.inspect(drive).stats()).counter).toBe(1);
  const url = "/raw/content/" + answer.saved;
  const partial = await request(url, token, undefined, "bytes=2-5");
  expect(partial.status).toBe(206);
  expect(partial.headers.get("content-range")).toBe("bytes 2-5/70000");
  expect(partial.headers.get("content-disposition")).toBe("attachment");
  expect(partial.headers.get("x-content-type-options")).toBe("nosniff");
  expect(await partial.text()).toBe("AAAA");
  expect(Buffer.from(await (await request(url, token)).arrayBuffer())).toEqual(bytes);
  expect((await request(url, ticket("other"))).status).toBe(404);
  expect((await request("/other/content/" + answer.saved, ticket("other"))).status).toBe(404);
  expect((await request("/raw/content/missing", token)).status).toBe(404);
  c.close();
});

async function sendFile(
  c: Machine,
  drive: string,
  bytes: Buffer,
  path = "note",
  base: string | null = null,
  machine = "mac",
) {
  const op = file(path, bytes, base);
  const grant = await save(c, op);
  expect(grant.result).toBe("upload");
  const r = await request("/" + drive + "/upload/" + grant.upload, ticket(drive, machine), bytes);
  expect(r.status).toBe(200);
  return await r.json();
}

it("reserves capacity before upload, survives restart and expiry returns it to another Drive", async () => {
  const options = { org: "reserved", limit: 90000 };
  const a = await connect(h, "reserve-a", "mac", options);
  const op = file("one", Buffer.alloc(90000));
  expect((await save(a, { ...op, bytes: 100000001 })).code).toBe("size");
  const grant = await save(a, op);
  expect(grant.result).toBe("upload");
  expect((await save(a, { ...op, path: "other" })).code).toBe("reused");
  expect((await save(a, entry("two", "a"))).code).toBe("full");
  a.close();
  await a.closed;
  await h.replace();
  const room = h.inspect("reserve-a");
  await room.trigger(Date.now() + 65000);
  const b = await connect(h, "reserve-b", "mac", options);
  expect((await save(b, op)).code).toBe("full");
  await room.trigger(Date.now() + 601000);
  expect(
    (await request("/reserve-a/upload/" + grant.upload, ticket("reserve-a", "mac", options), Buffer.alloc(90000)))
      .status,
  ).toBe(404);
  const d = await connect(h, "reserve-c", "mac", options);
  expect((await save(d, op)).result).toBe("upload");
  b.close();
  d.close();
});
it("checks the writer, organization rules and removal at both boundaries", async () => {
  const drive = "grants",
    options = { organization: true },
    c = await connect(h, drive, "mac", options);
  const bytes = Buffer.alloc(80000),
    op = file("note", bytes);
  expect((await save(c, { ...op, path: "Agents.md" })).code).toBe("rights");
  const read = await connect(h, drive, "view", { ...options, write: false });
  expect((await save(read, op)).code).toBe("rights");
  const grant = await save(c, op);
  const uri = "/grants/upload/" + grant.upload;
  for (const token of [
    ticket("else"),
    ticket(drive, "other", options),
    ticket(drive, "mac", { ...options, write: false }),
  ])
    expect((await request(uri, token, bytes)).status).toBe(404);
  await h.inspect(drive).revoke("mac", 1);
  expect((await request(uri, ticket(drive, "mac", options), bytes)).status).toBe(404);
  expect((await h.inspect(drive).stats()).counter).toBe(0);
  read.close();
});
it("merges large texts, preserves historical content, deletion and restore", async () => {
  const drive = "merge",
    c = await connect(h, drive, "mac"),
    token = ticket(drive);
  const make = (a: string, b: string) => Buffer.from(a + "\n" + "x".repeat(75000) + "\n" + b + "\n");
  const base = await sendFile(c, drive, make("a", "b"));
  const first = await sendFile(c, drive, make("A", "b"), "note", base.saved);
  const second = await sendFile(c, drive, make("a", "B"), "note", base.saved);
  expect(second.result).toBe("merged");
  const read = async (id: string) => Buffer.from(await (await request("/merge/content/" + id, token)).arrayBuffer());
  expect((await read(second.newest.id)).equals(make("A", "B"))).toBe(true);
  expect((await read(first.saved)).equals(make("A", "b"))).toBe(true);
  const del = await save(c, {
    operation: "delete",
    fileId: first.newest.file_id,
    base: second.newest.id,
    saveId: randomUUID(),
  });
  expect(del.result).toBe("deleted");
  const restored = await save(c, { operation: "restore", versionId: base.saved, saveId: randomUUID() });
  expect((await read(restored.newest.id)).equals(make("a", "b"))).toBe(true);
  c.send("list");
  const page = await c.next("list");
  expect(page.files[0].text).toBeUndefined();
  c.close();
});
it("continues serving small writes when the large input for a merge goes missing", async () => {
  const drive = "fault",
    c = await connect(h, drive, "mac");
  const bytes = Buffer.alloc(72000, 120);
  const first = await sendFile(c, drive, bytes);
  await (await h.bucket()).delete(drive + "/" + first.newest.sha256);
  const op = { ...entry("note", "extra"), operation: "add" };
  expect((await save(c, op)).code).toBe("unavailable");
  expect((await save(c, entry("small", "ok"))).result).toBe("saved");
  await (await h.bucket()).put(drive + "/" + first.newest.sha256, bytes, { sha256: first.newest.sha256 });
  const added = await save(c, op);
  expect(added.result).toBe("saved");
  expect(await (await request("/fault/content/" + added.saved, ticket(drive))).text()).toBe(
    bytes.toString() + "\nextra\n",
  );
  c.close();
});

it("rejects a key split between chunks, and the same save can be retried", async () => {
  const drive = "scan",
    c = await connect(h, drive, "mac"),
    token = ticket(drive);
  const secret = Buffer.from("-----BEGIN " + "PRIVATE KEY-----");
  const bytes = Buffer.alloc(180000, 32);
  secret.copy(bytes, 65525);
  const op = file("note", bytes);
  const grant = await save(c, op);
  const r = await request("/scan/upload/" + grant.upload, token, bytes);
  expect(r.status).toBe(422);
  expect((await h.inspect(drive).stats()).counter).toBe(0);
  expect(await (await h.bucket()).head("scan/" + op.sha256)).toBeNull();
  expect((await save(c, op)).upload).toBe(grant.upload);
  c.close();
});

it("serializes identical writes but charges every independent save", async () => {
  const drive = "identical",
    bytes = Buffer.alloc(80000, 12);
  const checks = await Promise.all(
    Array.from({ length: 8 }, async (_, i) => {
      const machine = "m" + i;
      const c = await connect(h, drive, machine);
      try {
        return await sendFile(c, drive, bytes, "p" + i, null, machine);
      } finally {
        c.close();
      }
    }),
  );
  expect(new Set(checks.map((a) => a.saved)).size).toBe(8);
  expect((await (await h.bucket()).list({ prefix: drive + "/" })).objects).toHaveLength(1);
});

it("rechecks the head after writing a merged object while other saves continue", async () => {
  const drive = "racing",
    c = await connect(h, drive, "mac"),
    room = h.inspect(drive);
  const make = (a: string, b: string, d: string) => Buffer.from([a, b, d, "x".repeat(75000)].join("\n"));
  const base = await sendFile(c, drive, make("a", "b", "c"));
  const first = await sendFile(c, drive, make("A", "b", "c"), "note", base.saved);
  await room.pauseOutput();
  const pending = sendFile(c, drive, make("a", "B", "c"), "note", base.saved);
  await expect.poll(() => room.outputWaiting()).toBe(true);
  try {
    expect((await save(c, entry("other", "small"))).result).toBe("saved");
    await sendFile(c, drive, make("A", "b", "C"), "note", first.saved);
  } finally {
    await room.resumeOutput();
  }
  const reply = await pending;
  expect(reply.result).toBe("merged");
  const actual = await request("/racing/content/" + reply.newest.id, ticket(drive));
  expect(await actual.text()).toBe(make("A", "B", "C").toString());
  c.close();
});
it("rejects a delayed completion after expiry and a new reservation with the same save ID", async () => {
  const drive = "expired",
    c = await connect(h, drive, "mac"),
    room = h.inspect(drive);
  const op = file("new", Buffer.alloc(70000, 65));
  const grant = await save(c, op);
  await room.trigger(Date.now() + 610000);
  const other = { ...file("new", Buffer.alloc(70000, 66)), saveId: op.saveId };
  const replacement = await save(c, other);
  expect(replacement.upload).not.toBe(grant.upload);
  expect((await request("/expired/upload/" + grant.upload, ticket(drive), Buffer.alloc(70000, 65))).status).toBe(404);
  expect((await room.stats()).counter).toBe(0);
  c.close();
});
it("keeps a checked object private after a lost response, then reuses it after restart", async () => {
  const drive = "lost",
    c = await connect(h, drive, "mac");
  const bytes = Buffer.alloc(70000, 65),
    op = file("new", bytes);
  const grant = await save(c, op);
  c.close();
  await c.closed;
  const name = drive + "/" + op.sha256;
  await (await h.bucket()).put(name, bytes, { sha256: op.sha256 });
  const original = (await (await h.bucket()).head(name))!.version;
  await h.replace();
  const d = await connect(h, drive, "mac");
  expect((await h.inspect(drive).stats()).counter).toBe(0);
  expect((await request("/lost/content/" + op.sha256, ticket(drive))).status).toBe(404);
  expect((await save(d, op)).upload).toBe(grant.upload);
  expect((await request("/lost/upload/" + grant.upload, ticket(drive), bytes)).status).toBe(200);
  expect((await (await h.bucket()).head(name))?.version).toBe(original);
  d.close();
  await d.closed;
  await h.replace();
  const e = await connect(h, drive, "mac");
  expect((await save(e, op)).result).toBe("saved");
  expect((await h.inspect(drive).stats()).counter).toBe(1);
  e.close();
});

it("returns the space when a writer disconnects part way through the body", async () => {
  const drive = "cut",
    opts = { org: "cut", limit: 100000 },
    c = await connect(h, drive, "mac", opts);
  const op = file("note", Buffer.alloc(100000, 65));
  const grant = await save(c, op);
  const room = h.inspect(drive);
  const { request: put } = await import("node:http");
  const upload = put(new URL("/cut/upload/" + grant.upload, await h.url()), {
    method: "PUT",
    headers: { Authorization: "Bearer " + ticket(drive, "mac", opts), "Content-Length": op.bytes },
  });
  upload.on("error", () => {});
  try {
    upload.write(Buffer.alloc(24000, 65));
    await expect.poll(() => room.claimed()).toBe(true);
  } finally {
    upload.destroy();
  }
  c.close();
  await h.replace();
  const back = h.inspect(drive);
  await back.trigger(Date.now() + 601000);
  expect((await back.stats()).counter).toBe(0);
  expect(await (await h.bucket()).head(drive + "/" + op.sha256)).toBeNull();
  const d = await connect(h, "cut-other", "mac", opts);
  expect((await save(d, op)).result).toBe("upload");
  d.close();
});

it("uses a machine's returned short base when the incoming edit is large", async () => {
  const drive = "missingbase",
    c = await connect(h, drive, "mac");
  const original = entry("file", "start\nend\n");
  const base = await save(c, original);
  await save(c, entry("file", "top\nstart\nend\n", base.saved!));
  await h.inspect(drive).cleanup(Date.now() + 25 * 3600000);
  const body = Buffer.from(original.text + "x".repeat(71000) + "\n"),
    op = file("file", body, base.saved);
  expect((await save(c, op)).result).toBe("need");
  c.send("start", { entries: [{ ...op, start: original }] });
  const grant = (await c.next("answers")).answers[0];
  const reply = await request("/missingbase/upload/" + grant.upload, ticket(drive), body);
  const answer = await reply.json();
  expect(answer.result).toBe("merged");
  expect(await (await request("/missingbase/content/" + answer.newest.id, ticket(drive))).text()).toBe(
    "top\n" + body.toString(),
  );
  c.close();
});

it.each([true, false])(
  "takes over a stalled PUT and accepts the late ending once (same machine %s)",
  async (same) => {
    const drive = same ? "again" : "follower",
      bytes = Buffer.alloc(4_000_000, 42);
    const a = await connect(h, drive, "one"),
      b = same ? a : await connect(h, drive, "two");
    const first = file("one.bin", bytes),
      second = same ? first : file("two.bin", bytes);
    const grant = await save(a, first);
    const { request: put } = await import("node:http");
    const slow = put(new URL("/" + drive + "/upload/" + grant.upload, await h.url()), {
      method: "PUT",
      headers: { Authorization: "Bearer " + ticket(drive, "one"), "Content-Length": bytes.length },
    });
    const late = new Promise<number>((resolve) => {
      slow.once("response", (response) => {
        response.resume();
        response.on("end", () => resolve(response.statusCode!));
      });
      slow.on("error", () => resolve(0));
    });
    try {
      slow.write(bytes.subarray(0, bytes.length / 2));
      await expect.poll(() => h.inspect(drive).claimed()).toBe(true);
      const retry = await save(b, second);
      const response = await fetch(new URL("/" + drive + "/upload/" + retry.upload, await h.url()), {
        method: "PUT",
        body: new Uint8Array(bytes),
        headers: { Authorization: "Bearer " + ticket(drive, same ? "one" : "two") },
        signal: AbortSignal.timeout(same ? 2000 : 10000),
      });
      expect(response.status).toBe(200);
      expect((await response.json()).result).toBe("saved");
      slow.end(bytes.subarray(bytes.length / 2));
      if (same) await late;
      else expect(await late).toBe(200);
      expect((await save(a, first)).result).toBe("saved");
      expect((await h.inspect(drive).stats()).counter).toBe(same ? 1 : 2);
      expect((await (await h.bucket()).list({ prefix: drive + "/" })).objects).toHaveLength(1);
    } finally {
      slow.destroy();
      a.close();
      if (!same) b.close();
    }
  },
  20000,
);

it.each(["idle", "reload"])(
  "accepts a checked upload after hibernation (%s)",
  async (mode) => {
    const drive = "sleeping-" + mode,
      c = await connect(h, drive, "mac");
    const bytes = Buffer.alloc(1_000_000, 42),
      op = file("slow", bytes);
    const grant = await save(c, op);
    const { request: put } = await import("node:http");
    const slow = put(new URL("/" + drive + "/upload/" + grant.upload, await h.url()), {
      method: "PUT",
      headers: { Authorization: "Bearer " + ticket(drive), "Content-Length": bytes.length },
    });
    const result = new Promise<number>((resolve, reject) => {
      slow.on("response", (r) => {
        r.resume();
        r.on("end", () => resolve(r.statusCode!));
      });
      slow.on("error", reject);
    });
    try {
      slow.write(bytes.subarray(0, 500000));
      if (mode === "idle") {
        // Leave a real HTTP transfer open across workerd's idle eviction.
        await new Promise((resolve) => setTimeout(resolve, 25000));
      } else {
        const room = h.inspect(drive);
        await expect.poll(() => room.claimed()).toBe(true);
        await room.reloadUploads();
      }
      slow.end(bytes.subarray(500000));
      expect(await result).toBe(200);
      expect((await save(c, op)).result).toBe("saved");
      expect((await h.inspect(drive).stats()).counter).toBe(1);
    } finally {
      slow.destroy();
      c.close();
    }
  },
  45000,
);

it("round trips non-UTF8 inline files without replacing bytes", async () => {
  const c = await connect(h, "inline-bytes", "writer");
  const bytes = Buffer.alloc(65536, 255);
  const base64 = bytes.toString("base64");
  try {
    c.send("save", { entries: [{ ...file("picture", bytes), base64 }] });
    expect((await c.next("answers")).answers[0].result).toBe("saved");
    c.send("read", { path: "picture" });
    expect(await c.next("read")).toMatchObject({ base64 });
    c.send("list");
    expect((await c.next("list")).files[0]).toMatchObject({ base64 });
  } finally {
    c.close();
  }
});

it("binds a desktop upload to the signed account through publication", async () => {
  const drive = "account",
    account = randomUUID(),
    machine = "desktop-session";
  const c = await connect(h, drive, machine, { account });
  const bytes = Buffer.alloc(70000, 65);
  const grant = await save(c, { ...file("picture", bytes), person: true });
  const path = "/account/upload/" + grant.upload;
  expect((await request(path, ticket(drive, machine, { account: randomUUID() }), bytes)).ok).toBe(false);
  const response = await request(path, c.token, bytes);
  expect(await response.json()).toMatchObject({ newest: { person: account, who: "person" } });
  c.close();
});
