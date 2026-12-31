import { randomBytes, randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { fixture } from "./fixture.test-helper.js";
import { objectFor } from "./object.js";
import { withinBudget } from "./deadline.js";
import { runOnMachine } from "./machine.js";
import { smallBackupRequests, signedObjects } from "./requests.js";
import type { Pointer } from "./storage.js";

function setup() {
  const f = fixture(), id = randomUUID(), workspace = randomUUID();
  let address = { version: 2 as const, workspace, object: objectFor(workspace, id), madeAt: Date.now() };
  let latest: Pointer | undefined;
  const objects = new Map<string, Buffer>();
  const key = randomBytes(32).toString("base64url");
  const store = {
    async open() { return { ...await this.ticket(), plan: { sources: [f.source] } }; },
    async ticket() {
      return { remainingMs: 4900, address, latest, older: undefined, snapshot: { lastUse: address.madeAt, latest: latest?.object, older: undefined } };
    },
    finish: vi.fn(async (_auth, _snapshot, save?: Pointer) => {
      if (save) latest = save;
      address = { ...address, object: objectFor(workspace, randomUUID()) };
    }),
  };
  const storage = {
    async put(object: string) { return "https://storage.invalid/" + object; },
    async range(object: string) { return "https://storage.invalid/" + object; },
    head: vi.fn(async (object: string) => objects.get(object)?.length),
  };
  const handle = smallBackupRequests(store, storage, { currentKeyVersion: 1, keys: { 1: key } });
  const posts: unknown[] = [];
  const reads: number[] = [];
  const request: typeof fetch = async (url, options) => {
    const target = new URL(String(url)), headers = new Headers(options?.headers);
    expect(options?.redirect).toBe("error");
    if (target.origin === "https://cloud.invalid") {
      expect(headers.get("Authorization")).toBe("Bearer fixture");
      const body = JSON.parse(String(options!.body));
      posts.push(body);
      return Response.json(await handle("fixture", body, options!.signal!));
    }
    expect(headers.has("Authorization")).toBe(false);
    const path = target.pathname.slice(1);
    if (options?.method === "PUT") {
      expect(headers.get("If-None-Match")).toBe("*");
      expect(objects.has(path)).toBe(false);
      objects.set(path, Buffer.from(await new Response(options.body).arrayBuffer()));
      return new Response();
    }
    const data = objects.get(path)!;
    const count = Number(headers.get("Range")!.split("-")[1]) + 1;
    reads.push(count);
    return new Response(new Uint8Array(data.subarray(0, count)), { status: 206,
      headers: { "content-range": `bytes 0-${count-1}/${data.length}`, "content-length": String(count) } });
  };
  const run = () => withinBudget(undefined, budget => runOnMachine({ url: "https://cloud.invalid", id }, "fixture", budget, request));
  return { ...f, run, posts, reads, objects, storage, store, key, handle,
    next: () => { address = { ...address, object: objectFor(workspace, randomUUID()) }; } };
}

it("ships only sealed bytes, compares just the list and never sends the worker credential to storage", async () => {
  const f = setup();
  writeFileSync(join(f.main, ".env"), "private contents");
  expect(await f.run()).toMatchObject({ result: "saved", omitted: 0 });
  expect(await f.run()).toMatchObject({ result: "unchanged", bytes: 0 });
  expect(f.reads).toEqual([[...f.objects.values()][0]!.readUInt32BE()]);
  expect(f.objects.size).toBe(1);
  expect([...f.objects.values()][0]!.includes("private contents")).toBe(false);
  expect(JSON.stringify(f.posts)).not.toMatch(/private contents|\.env/);
  expect(JSON.stringify(f.posts)).not.toContain(f.key);
  expect(f.storage.head).toHaveBeenCalledTimes(1);
  expect(f.store.finish).toHaveBeenCalledTimes(2);
});

it("refuses a size mismatch and an envelope from a different object", async () => {
  const f = setup();
  f.storage.head.mockResolvedValueOnce(3);
  await expect(f.run()).rejects.toThrow();
  expect(f.store.finish).not.toHaveBeenCalled();
  f.next();
  await f.run();
  await expect(f.handle("fixture", f.posts[1], new AbortController().signal)).rejects.toThrow();
  expect(f.store.finish).toHaveBeenCalledTimes(1);
});

it("refuses confirmation before HEAD when the shared stop budget is exhausted", async () => {
  const f = setup();
  const ticket = f.store.ticket.bind(f.store);
  vi.spyOn(f.store, "ticket").mockImplementationOnce(ticket).mockImplementationOnce(async () => ({
    ...await ticket(), remainingMs: 0,
  }));
  await expect(f.run()).rejects.toThrow();
  expect(f.storage.head).not.toHaveBeenCalled();
  expect(f.store.finish).not.toHaveBeenCalled();
});

it("binds a create-only PUT and exact GET range in the storage signatures without contacting storage", async () => {
  const store = signedObjects({ bucket: "fixture", endpoint: "https://storage.invalid", accessKeyId: "fixture", secretAccessKey: "fixture" });
  const headers = (url: string) => new URL(url).searchParams.get("X-Amz-SignedHeaders")!.split(";");
  expect([...new URL(await store.put("fixture")).searchParams.keys()]).not.toContain("x-amz-checksum-crc32");
  expect(headers(await store.put("fixture"))).toContain("if-none-match");
  expect(headers(await store.range("fixture", 123))).toContain("range");
});
