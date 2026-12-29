import { afterEach, beforeEach, it, expect } from "vitest";
import { request } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { connect, entry, key, start, ticket, type Harness } from "./harness";
import { encode } from "../src/ticket";

let h: Harness;
beforeEach(async () => {
  h = await start();
});
afterEach(async () => {
  await h.close();
});
async function command(drive: string, step: string, org = "local", expires = Date.now() + 60000) {
  const body = encode(new TextEncoder().encode(JSON.stringify({ drive, org, expires, step })));
  const proof = encode(ed25519.sign(new TextEncoder().encode("drive-empty-v1." + body), key.secretKey));
  return (
    await fetch(new URL("/empty", await h.url()), {
      method: "POST",
      headers: { Authorization: "Bearer " + body + "." + proof },
    })
  ).status;
}
it("requires the separate signed command and a closed room before touching contents", async () => {
  const drive = "vault",
    c = await connect(h, drive, "mac");
  const bucket = await h.bucket(),
    object = drive + "/packs/example",
    neighbor = drive + "2/packs/other";
  await bucket.put(object, "value");
  await bucket.put(neighbor, "other");
  c.send("save", { entries: [entry("note", "written")] });
  await c.next("answers");
  const token = ticket(drive);
  expect(
    (await fetch(new URL("/empty", await h.url()), { method: "POST", headers: { Authorization: "Bearer " + token } }))
      .status,
  ).toBe(403);
  expect(await command(drive, "close", "local", Date.now() - 1)).toBe(403);
  expect(await command(drive, "close", "wrong")).toBe(409);
  expect(await command(drive, "objects")).toBe(409);
  expect(await command(drive, "room")).toBe(409);
  expect(await bucket.head(object)).not.toBeNull();
  expect(await command(drive, "close")).toBe(204);
  await c.closed;
  expect(await command(drive, "objects", "wrong")).toBe(409);
  expect(await bucket.head(object)).not.toBeNull();
  expect((await h.upgrade(drive, token)).status).toBe(403);
  expect(await command(drive, "room")).toBe(409);
  expect(await command(drive, "objects")).toBe(204);
  expect(await command(drive, "room")).toBe(204);
  await h.replace();
  for (const step of ["close", "objects", "room"]) expect(await command(drive, step)).toBe(204);
  expect((await h.upgrade(drive, token)).status).toBe(403);
  expect((await h.upgrade(drive, ticket(drive, "new", { revision: 900000 }))).status).toBe(403);
  const files = await h.bucket();
  expect(await files.head(object)).toBeNull();
  expect(await (await files.get(neighbor))!.text()).toBe("other");
  expect(await h.inspect(drive).remaining()).toEqual({ tables: [], keys: ["closed"], alarm: null });
}, 30000);
it("does not publish or leave behind an upload that finishes after emptying", async () => {
  const drive = "uploading",
    c = await connect(h, drive, "mac"),
    room = h.inspect(drive),
    data = Buffer.alloc(1000000, 45);
  const sha256 = createHash("sha256").update(data).digest("hex");
  c.send("save", {
    entries: [{ operation: "save", path: "file", bytes: data.length, sha256, base: null, saveId: randomUUID() }],
  });
  const id = (await c.next("answers")).answers[0].upload;
  const slow = request(new URL("/" + drive + "/upload/" + id, await h.url()), {
    method: "PUT",
    headers: { Authorization: "Bearer " + ticket(drive), "Content-Length": data.length },
  });
  const answer = new Promise<number>((resolve, reject) => {
    slow.on("response", (r) => {
      r.resume();
      r.on("end", () => resolve(r.statusCode!));
    });
    slow.on("error", reject);
  });
  try {
    slow.write(data.subarray(0, 500000));
    await expect.poll(() => room.claimed()).toBe(true);
    for (const step of ["close", "objects", "room"]) expect(await command(drive, step)).toBe(204);
    slow.end(data.subarray(500000));
    expect(await answer).toBe(404);
    expect((await (await h.bucket()).list()).objects).toHaveLength(0);
    expect((await h.inspect(drive).remaining()).tables).toEqual([]);
    // A different Worker may have died after the PUT, before it could
    // notice closure and remove the late bytes itself.
    const bucket = await h.bucket();
    await bucket.put(drive + "/" + sha256, data);
    await bucket.put(drive + "2/keep", "untouched");
    await h.replace();
    const after = h.inspect(drive);
    const alarm = (await after.remaining()).alarm;
    expect(alarm).not.toBeNull();
    await after.trigger(alarm!);
    expect(await (await h.bucket()).head(drive + "/" + sha256)).toBeNull();
    expect(await (await (await h.bucket()).get(drive + "2/keep"))!.text()).toBe("untouched");
    expect(await after.remaining()).toEqual({ tables: [], keys: ["closed"], alarm: null });
  } finally {
    slow.destroy();
  }
}, 30000);
it("walks every page of an expired prefix, even after a lost page reply", async () => {
  const drive = "many",
    bucket = await h.bucket();
  for (let batch = 0; batch < 10; batch++)
    await Promise.all(Array.from({ length: 51 }, (_, n) => bucket.put(drive + "/" + batch + "-" + n, "data")));
  expect(await command(drive, "close")).toBe(204);
  expect(await command(drive, "objects")).toBe(202);
  expect((await bucket.list()).objects).toHaveLength(10);
  await h.replace();
  expect(await command(drive, "objects")).toBe(204);
  expect(await command(drive, "room")).toBe(204);
  expect((await (await h.bucket()).list()).objects).toHaveLength(0);
}, 30000);
