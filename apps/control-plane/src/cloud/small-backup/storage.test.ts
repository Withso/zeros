import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { cloudV2CheckpointObject, cloudV2CheckpointStorage } from "../checkpoint.js";
import { fixture } from "./fixture.test-helper.js";
import { restoreBranches, restoreEdits } from "./restore.js";
import { readSmallBackup, writeSmallBackup } from "./transfer.js";
import { backupService, removeRetired, type Row, type Storage } from "./storage.js";

function setup() {
  const f = fixture();
  const workspace = randomUUID(), access = { workspace, accessEpoch: "1" };
  const stop = { machine: "fixture", generation: "1", attempt: randomUUID() };
  const row: Row = { workspace, authorized: true, accessEpoch: "1", lastUse: Date.now(), stop };
  const objects = new Map<string, Buffer>(), retired = new Set<string>();
  const held = () => new Set([row.pending?.object, row.slots?.latest.object, row.slots?.older?.object]);
  const storage: Storage = {
    async atomic(id, signal, use) {
      signal.throwIfAborted();
      const before = held();
      const result = use(id === workspace ? row : undefined);
      const after = held();
      for (const object of before) if (object && !after.has(object)) retired.add(object);
      return result;
    },
    signedSha256: true,
    async put(object, bytes, signal, headers) {
      signal.throwIfAborted();
      if (headers.IfNoneMatch !== "*") throw new Error("mutable object");
      if (storage.signedSha256 && headers.ChecksumSHA256 !== createHash("sha256").update(bytes).digest("base64")) {
        throw new Error("checksum mismatch");
      }
      if (objects.has(object) || row.pending?.object !== object) throw new Error("unregistered upload");
      objects.set(object, Buffer.from(bytes));
    },
    async head(object) {
      const bytes = objects.get(object);
      if (!bytes) throw new Error("missing object");
      return { size: bytes.length, ...(storage.signedSha256 && { checksum: createHash("sha256").update(bytes).digest("base64") }) };
    },
    async get(object, _signal, count) {
      const bytes = objects.get(object);
      if (!bytes) throw new Error("missing object");
      return Buffer.from(bytes.subarray(0, count));
    },
    async isRetired(id, object) { return id === workspace && retired.has(object); },
    async remove(object) { objects.delete(object); },
  };
  const keys = { currentKeyVersion: 1, keys: { 1: randomBytes(32).toString("base64url") } };
  const service = backupService(storage, keys);
  const next = () => { row.stop = { ...stop, generation: String(BigInt(row.stop!.generation) + 1n), attempt: randomUUID() }; };
  const write = (wake?: AbortSignal) => writeSmallBackup(service, { enabled: true, supported: true, access, stop: row.stop!, sources: [f.source], wake });
  const read = () => readSmallBackup(service, access);
  return { ...f, workspace, access, row, storage, objects, next, write, read, service };
}

it("touches nothing when off or when the installed worker predates the helper", async () => {
  const f = setup();
  const lookup = vi.spyOn(f.storage, "atomic");
  const options = { access: f.access, stop: f.row.stop!, sources: [f.source] };
  for (const flags of [{}, { enabled: false, supported: true }, { enabled: true }, { enabled: true, supported: false }]) {
    expect(await writeSmallBackup(f.service, { ...options, ...flags })).toBe("skipped");
  }
  expect(lookup).not.toHaveBeenCalled();
  expect(f.objects.size).toBe(0);
});

it("publishes only ciphertext and fixed metadata, reuses exact bytes, then supersedes with a clean stop", async () => {
  const f = setup();
  const file = join(f.main, "private-name");
  writeFileSync(file, "private contents");
  expect(await f.write()).toBe("saved");
  const before = f.row.slots!.latest;
  expect(JSON.stringify(f.row)).not.toMatch(/private-name|private contents/);
  expect(f.objects.size).toBe(1);
  expect((await f.read()).latest.madeAt).toBe(before.madeAt);
  f.next();
  expect(await f.write()).toBe("unchanged");
  expect(f.objects.size).toBe(1);
  expect(f.row.slots!.latest.madeAt).toBe(before.madeAt);
  f.next();
  rmSync(file);
  expect(await f.write()).toBe("saved");
  const saved = await f.read();
  expect(saved.latest.data.size).toBe(0);
  expect(saved.older).toBeUndefined();
});

it("passes the sealed original date through recovery for weeks, with both slots expiring from last use", async () => {
  const f = setup(), day = 86_400_000;
  const original = Date.UTC(2026, 11, 3);
  const now = vi.spyOn(Date, "now").mockReturnValue(original);
  try {
    f.row.lastUse = original;
    writeFileSync(join(f.main, ".env"), "older");
    await f.write();
    writeFileSync(join(f.main, ".env"), Buffer.alloc(5_100_000));
    for (const days of [10, 20, 30]) {
      f.next();
      f.row.lastUse = original + days * day;
      now.mockReturnValue(f.row.lastUse + 500);
      writeFileSync(join(f.main, "file"), String(days));
      await f.write();
    }
    expect(f.row.slots!.older?.madeAt).toBe(original);
    now.mockReturnValue(f.row.lastUse + 14 * day - 1);
    const pair = await f.read();
    const target = f.fresh();
    const restored = await restoreBranches(pair.latest, f.source.id, target, pair.older);
    expect(restored.olderMadeAt).toBe(original);
    await restoreEdits(restored, "recovered/older-main");
    expect(readFileSync(join(target, ".env"), "utf8")).toBe("older");
    now.mockReturnValue(f.row.lastUse + 14 * day);
    await expect(f.read()).rejects.toThrow(/^backup_inconsistent$/);
  } finally { now.mockRestore(); }
});

function pausePut(f: ReturnType<typeof setup>) {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const put = f.storage.put;
  vi.spyOn(f.storage, "put").mockImplementationOnce(async (...args) => {
    await put(...args);
    entered.resolve();
    await release.promise;
  });
  return { entered: entered.promise, resume: () => release.resolve() };
}

it.each(["newer save", "workspace deleted", "access revoked", "machine replaced", "retry"] as const)(
  "ignores an upload completed after %s", async change => {
    const f = setup();
    await f.write();
    f.next();
    writeFileSync(join(f.main, "file"), "late");
    const pause = pausePut(f), late = f.write();
    await pause.entered;
    if (change === "newer save") {
      f.next();
      writeFileSync(join(f.main, "file"), "newer");
      expect(await f.write()).toBe("saved");
    } else if (change === "workspace deleted") {
      f.row.deleted = true;
      delete f.row.slots;
      delete f.row.pending;
    } else if (change === "access revoked") {
      f.row.authorized = false;
      f.row.accessEpoch = "2";
    } else if (change === "machine replaced") f.row.stop = { ...f.row.stop!, machine: "other" };
    else f.row.stop = { ...f.row.stop!, attempt: randomUUID() };
    const before = JSON.stringify(f.row);
    pause.resume();
    await expect(late).rejects.toThrow(/^backup_inconsistent$/);
    expect(JSON.stringify(f.row) === before).toBe(true);
    if (change === "newer save") {
      expect([...(await f.read()).latest.data.values()].some(p => p.bytes.toString() === "newer")).toBe(true);
    }
  });

it("rejects corrupted confirmation and hides storage errors while keeping the preceding save", async () => {
  const f = setup();
  await f.write();
  const object = f.row.slots!.latest.object;
  f.next();
  writeFileSync(join(f.main, "private-name"), "changed");
  const head = f.storage.head;
  vi.spyOn(f.storage, "head").mockImplementation(async (id, signal) => {
    const result = await head(id, signal);
    return id === object ? result : { ...result, checksum: "wrong" };
  });
  await expect(f.write()).rejects.toThrow(/^backup_inconsistent$/);
  expect(f.row.slots!.latest.object).toBe(object);
  vi.spyOn(f.storage, "put").mockRejectedValueOnce(new Error("private-name"));
  f.next();
  await expect(f.write()).rejects.toThrow(/^backup_inconsistent$/);
  expect((await f.read()).latest.data.size).toBe(0);
});

it("checks access again before returning an in-flight read", async () => {
  const f = setup();
  await f.write();
  const get = f.storage.get;
  vi.spyOn(f.storage, "get").mockImplementationOnce(async (...args) => {
    const bytes = await get(...args);
    f.row.accessEpoch = "2";
    return bytes;
  });
  await expect(f.read()).rejects.toThrow(/^backup_inconsistent$/);
});

it("leaves a stuck upload immediately on wake and ignores its eventual reply", async () => {
  const f = setup(), wake = new AbortController();
  const pause = pausePut(f), writing = f.write(wake.signal);
  await pause.entered;
  wake.abort(new Error("private-name"));
  await expect(writing).rejects.toThrow(/^backup_wake$/);
  pause.resume();
  await new Promise(resolve => setImmediate(resolve));
  expect(f.row.slots).toBeUndefined();
});

it("checks the same five-second clock inside the final transaction after a slow confirmation", async () => {
  const f = setup();
  const clock = vi.spyOn(performance, "now").mockReturnValue(100);
  const atomic = f.storage.atomic;
  try {
    vi.spyOn(f.storage, "atomic").mockImplementation((...args) => {
      if (f.objects.size) clock.mockReturnValue(5100);
      return atomic(...args);
    });
    await expect(f.write()).rejects.toThrow(/^backup_timeout$/);
    expect(f.row.slots).toBeUndefined();
  } finally { clock.mockRestore(); }
});

it("keeps the old reader and cleanup isolated from new objects, and the new ones from old objects", async () => {
  const f = setup();
  const old = cloudV2CheckpointObject(f.workspace, randomUUID());
  f.objects.set(old, Buffer.from("legacy"));
  await f.write();
  const current = f.row.slots!.latest;
  const get = vi.spyOn(f.storage, "get");
  f.row.slots!.latest = { ...current, object: old };
  await expect(f.read()).rejects.toThrow();
  expect(get).not.toHaveBeenCalled();
  f.row.slots!.latest = current;
  await removeRetired(f.storage, f.workspace, [old, current.object.replace(f.workspace, randomUUID())], "remove");
  expect(f.objects.has(old)).toBe(true);
  const legacy = cloudV2CheckpointStorage({ async send({ input }: { input: { Key?: string } }) {
    if (input.Key) { f.objects.delete(input.Key); return {}; }
    return { Contents: [...f.objects.keys()].map(Key => ({ Key })) };
  } } as never, { bucket: "fixture" });
  await expect(legacy.size(f.workspace, current.object)).rejects.toThrow();
  await legacy.prune(f.workspace);
  expect([...f.objects.keys()]).toEqual([current.object]);
  expect((await f.read()).latest.madeAt).toBe(current.madeAt);
});

it("still returns the newest work when only the supplementary object is unavailable", async () => {
  const f = setup();
  writeFileSync(join(f.main, "growing"), "small");
  await f.write();
  f.next();
  writeFileSync(join(f.main, "growing"), Buffer.alloc(5_100_000));
  writeFileSync(join(f.main, "file"), "new work");
  await f.write();
  f.objects.delete(f.row.slots!.older!.object);
  const result = await f.read();
  expect(result.olderUnavailable).toBe(true);
  expect(result.older).toBeUndefined();
  expect([...result.latest.data.values()].some(p => p.bytes.toString() === "new work")).toBe(true);
});

it("does not expose path information on a recovery collision", async () => {
  const f = setup();
  writeFileSync(join(f.root, ".env"), "secret");
  await writeSmallBackup(f.service, { enabled: true, supported: true, access: f.access, stop: f.row.stop!,
    projectRoot: f.root, sources: [f.source] });
  const { restoreProjectFiles } = await import("./restore.js");
  await expect(restoreProjectFiles((await f.read()).latest, f.root)).rejects.toThrow(/^backup_restore_failed$/);
  expect(readFileSync(join(f.root, ".env"), "utf8")).toBe("secret");
});

it("does not grant a fresh five seconds to an upload when capture used part of the budget", async () => {
  const f = setup(), timeout = new AbortController();
  const timer = vi.spyOn(AbortSignal, "timeout");
  const pause = pausePut(f);
  timer.mockImplementationOnce(() => timeout.signal);
  try {
    const writing = f.write();
    await pause.entered;
    expect(timer.mock.calls.filter(([ms]) => ms === 5000)).toHaveLength(1);
    timeout.abort();
    await expect(writing).rejects.toThrow(/^backup_timeout$/);
    pause.resume();
    await new Promise(resolve => setImmediate(resolve));
    expect(f.row.slots).toBeUndefined();
  } finally { timer.mockRestore(); }
});

it("does not resurrect expired slots if use resumes before cleanup", async () => {
  const f = setup();
  writeFileSync(join(f.main, "note"), "expired");
  await f.write();
  f.row.lastUse += 14 * 86_400_000;
  const time = vi.spyOn(Date, "now").mockReturnValue(f.row.lastUse);
  try {
    await expect(f.read()).rejects.toThrow(/^backup_inconsistent$/);
    f.next();
    writeFileSync(join(f.main, "note"), Buffer.alloc(5_100_000));
    expect(await f.write()).toBe("saved");
    expect((await f.read()).older).toBeUndefined();
  } finally { time.mockRestore(); }
});

it("captures the stop identity at admission even if the same row object is updated", async () => {
  const f = setup(), pause = pausePut(f);
  const writing = f.write();
  await pause.entered;
  f.row.stop!.generation = "2";
  pause.resume();
  await expect(writing).rejects.toThrow(/^backup_inconsistent$/);
  expect(f.row.slots).toBeUndefined();
});

it("refuses to publish when another server recorded a waiting wake before cancellation arrived", async () => {
  const f = setup(), pause = pausePut(f);
  const writing = f.write();
  await pause.entered;
  f.row.wakeWaiting = true;
  pause.resume();
  await expect(writing).rejects.toThrow(/^backup_inconsistent$/);
  expect(f.row.slots).toBeUndefined();
});

it("only removes retired objects and never reflects removal errors", async () => {
  const f = setup();
  await f.write();
  const first = f.row.slots!.latest.object;
  f.next();
  writeFileSync(join(f.main, "file"), "change");
  await f.write();
  const current = f.row.slots!.latest.object;
  const remove = vi.spyOn(f.storage, "remove").mockRejectedValueOnce(new Error("private-name"));
  await expect(removeRetired(f.storage, f.workspace, [first], "remove")).rejects.toThrow(/^backup_cleanup_failed$/);
  remove.mockRestore();
  await removeRetired(f.storage, f.workspace, [first, current], "remove");
  expect([...f.objects.keys()]).toEqual([current]);
});

for (const partial of [false, true]) {
  it.each(["latest missing", "latest damaged", "older missing", "retired key"] as const)(
    "writes a " + (partial ? "partial" : "complete") + " save after %s and compares normally next time", async problem => {
      const f = setup();
      const path = join(f.main, "growing");
      writeFileSync(path, "original");
      await f.write();
      if (problem === "older missing") {
        f.next();
        writeFileSync(path, Buffer.alloc(5_100_000));
        await f.write();
        f.objects.delete(f.row.slots!.older!.object);
      }
      const previous = f.row.slots!.latest;
      if (problem === "latest missing") f.objects.delete(previous.object);
      if (problem === "latest damaged") {
        const bytes = f.objects.get(previous.object)!;
        bytes[10] = bytes[10]! ^ 1;
      }
      if (problem === "retired key") previous.envelope.keyVersion++;
      f.next();
      writeFileSync(path, partial ? Buffer.alloc(5_100_000) : "replacement");
      writeFileSync(join(f.main, "file"), "new work");
      expect(await f.write()).toBe("saved");
      expect(f.row.slots!.older?.object).toBe(partial && problem !== "older missing" ? previous.object : undefined);
      const next = await f.read();
      expect([...next.latest.data.values()].some(p => p.bytes.toString() === "new work")).toBe(true);
      f.next();
      expect(await f.write()).toBe("unchanged");
    });
}

it("prefers an older readable save that fills a gap to an unreadable latest", async () => {
  const f = setup();
  writeFileSync(join(f.main, ".env"), "still useful");
  await f.write();
  const first = f.row.slots!.latest.object;
  f.next();
  writeFileSync(join(f.main, ".env"), Buffer.alloc(5_100_000));
  await f.write();
  f.objects.delete(f.row.slots!.latest.object);
  f.next();
  writeFileSync(join(f.main, "file"), "another change");
  expect(await f.write()).toBe("saved");
  expect(f.row.slots!.older?.object).toBe(first);
  expect((await f.read()).olderUnavailable).toBe(false);
});

it("compares only sealed lists and confirms uploads with metadata alone", async () => {
  const f = setup();
  const get = vi.spyOn(f.storage, "get");
  const put = vi.spyOn(f.storage, "put");
  writeFileSync(join(f.main, "note"), randomBytes(1_000_000));
  await f.write();
  expect(get).not.toHaveBeenCalled();
  const first = f.row.slots!.latest;
  expect(first.listBytes).toBeLessThan(4096);
  expect(first.size).toBeGreaterThan(1_000_000);
  f.next();
  expect(await f.write()).toBe("unchanged");
  expect(get.mock.calls.map(c => c[2])).toEqual([first.listBytes]);
  expect(put).toHaveBeenCalledTimes(1);
  f.next();
  writeFileSync(join(f.main, "note"), Buffer.alloc(5_100_000));
  await f.write();
  const second = f.row.slots!.latest;
  get.mockClear();
  writeFileSync(join(f.main, "file"), "new work");
  f.next();
  await f.write();
  expect(get.mock.calls.map(c => c[2])).toEqual([second.listBytes, first.listBytes]);
  get.mockClear();
  expect((await f.read()).olderUnavailable).toBe(false);
  expect(get.mock.calls.map(c => c[2])).toEqual([undefined, undefined]);
});

it("detects damage outside the list when storage verifies full checksums", async () => {
  const f = setup();
  writeFileSync(join(f.main, "file"), "same");
  await f.write();
  const bytes = f.objects.get(f.row.slots!.latest.object)!;
  bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
  f.next();
  expect(await f.write()).toBe("saved");
  expect((await f.read()).latest.omitted.length).toBe(0);
});

it("can confirm size alone, still checks every byte at recovery and refuses a short upload", async () => {
  const f = setup();
  f.storage.signedSha256 = false;
  const put = vi.spyOn(f.storage, "put");
  await f.write();
  expect(put.mock.calls[0]![3].ChecksumSHA256).toBeUndefined();
  const old = f.row.slots!.latest.object;
  const bytes = f.objects.get(old)!;
  bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
  await expect(f.read()).rejects.toThrow(/^backup_inconsistent$/);
  f.next();
  writeFileSync(join(f.main, "file"), "changed");
  const head = f.storage.head;
  vi.spyOn(f.storage, "head").mockImplementation(async (...args) => {
    const details = await head(...args);
    return args[0] === old ? details : { size: details.size - 1 };
  });
  await expect(f.write()).rejects.toThrow(/^backup_inconsistent$/);
  expect(f.row.slots!.latest.object).toBe(old);
});

it("keeps the old save and refuses a changed access epoch during comparison", async () => {
  const f = setup();
  await f.write();
  const old = f.row.slots!.latest.object;
  f.next();
  writeFileSync(join(f.main, "file"), "changed");
  vi.spyOn(f.storage, "get").mockImplementationOnce(async () => {
    f.row.accessEpoch = "2";
    throw new Error("access changed");
  });
  await expect(f.write()).rejects.toThrow(/^backup_inconsistent$/);
  expect(f.row.slots!.latest.object).toBe(old);
  expect(f.objects.size).toBe(1);
});

it("only counts eligible removals by default, even when given a retired candidate", async () => {
  const f = setup();
  await f.write();
  const old = f.row.slots!.latest.object;
  f.next();
  writeFileSync(join(f.main, "file"), "other");
  await f.write();
  const remove = vi.spyOn(f.storage, "remove");
  const result = await removeRetired(f.storage, f.workspace, [old, f.row.slots!.latest.object]);
  expect(remove).not.toHaveBeenCalled();
  expect(result).toEqual({ eligible: 1, removed: 0 });
});

it("allows a ten second download on the independent sixty second recovery clock", async () => {
  const f = setup();
  writeFileSync(join(f.main, "file"), "wait for me");
  await f.write();
  const now = vi.spyOn(performance, "now").mockReturnValue(20);
  const timer = vi.spyOn(AbortSignal, "timeout");
  const get = f.storage.get;
  try {
    vi.spyOn(f.storage, "get").mockImplementationOnce(async (...args) => {
      now.mockReturnValue(10_020);
      return get(...args);
    });
    const recovered = await f.read();
    expect(timer).toHaveBeenCalledWith(60_000);
    expect([...recovered.latest.data.values()].some(p => p.bytes.toString() === "wait for me")).toBe(true);
  } finally { now.mockRestore(); timer.mockRestore(); }
});

it("retries each recovery object once and never retries a revoked read", async () => {
  const f = setup();
  writeFileSync(join(f.main, "note"), "prior");
  await f.write();
  f.next();
  writeFileSync(join(f.main, "note"), Buffer.alloc(5_100_000));
  await f.write();
  const counts = new Map<string, number>(), get = f.storage.get;
  const spy = vi.spyOn(f.storage, "get").mockImplementation(async (...args) => {
    const n = (counts.get(args[0]) ?? 0) + 1;
    counts.set(args[0], n);
    if (n === 1) throw new Error("interrupted");
    return get(...args);
  });
  expect((await f.read()).olderUnavailable).toBe(false);
  expect([...counts.values()]).toEqual([2, 2]);
  spy.mockClear().mockRejectedValue(new Error("still unavailable"));
  await expect(f.read()).rejects.toThrow("backup_inconsistent");
  expect(spy.mock.calls.filter(([id]) => id === f.row.slots!.latest.object)).toHaveLength(2);
  spy.mockClear().mockImplementation(async () => {
    f.row.authorized = false;
    throw new Error("revoked");
  });
  await expect(f.read()).rejects.toThrow("backup_inconsistent");
  expect(spy.mock.calls.filter(([id]) => id === f.row.slots!.latest.object)).toHaveLength(1);
});

it("abandons a hanging comparison after one second and still publishes the new work", async () => {
  const f = setup();
  writeFileSync(join(f.main, "note"), "previous");
  await f.write();
  const previous = f.row.slots!.latest.object;
  f.next();
  writeFileSync(join(f.main, "note"), Buffer.alloc(5_100_000));
  const timer = vi.spyOn(AbortSignal, "timeout");
  let signal: AbortSignal | undefined;
  vi.spyOn(f.storage, "get").mockImplementationOnce(async (_, s) => {
    signal = s;
    return new Promise<Buffer>(() => {});
  });
  try {
    expect(await f.write()).toBe("saved");
    expect(timer).toHaveBeenCalledWith(1_000);
    expect(signal?.aborted).toBe(true);
    expect(f.row.slots!.older?.object).toBe(previous);
    expect((await f.read()).olderUnavailable).toBe(false);
  } finally { timer.mockRestore(); }
}, 8000);
