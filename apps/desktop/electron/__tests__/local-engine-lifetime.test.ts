import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { lifetimeStore } from "../local-engine-lifetime";

const dirs: string[] = [];
const folder = () => {
  const dir = fs.mkdtempSync(resolve("node_modules/.choice-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it("accepts only one exact record for this computer and physical folder", () => {
  const machine = randomUUID();
  const dir = folder(), other = folder();
  const store = lifetimeStore(dir, () => machine);
  const file = join(dir, "engine-lifetime.json");
  expect(store.read()).toBeNull();
  const on = { independent: true, root: dir };
  store.commit(on);
  expect(store.read()).toEqual(on);
  expect(lifetimeStore(dir, randomUUID).read()).toBeNull();
  fs.copyFileSync(file, join(other, "engine-lifetime.json"));
  expect(lifetimeStore(other, () => machine).read()).toBeNull();
  const raw = fs.readFileSync(file, "utf8");
  for (const value of ["", "{", raw.replace('"version":1', '"version":2'), JSON.stringify({ extra: 1, ...JSON.parse(raw) }), raw.replace("true", '"true"')]) {
    fs.writeFileSync(file, value);
    expect(store.read()).toBeNull();
  }
});

for (const independent of [true, false]) {
  it.each(["open", "write", "sync", "rename", "directory"] as const)("recovers the committed value on %s failure toward " + independent, step => {
    const dir = folder();
    const machine = randomUUID();
    const store = lifetimeStore(dir, () => machine);
    const before = { independent: !independent, root: dir };
    const after = { independent, root: dir };
    store.commit(before);
    const sync = fs.fsyncSync;
    const fail = () => { throw new Error("write interrupted"); };
    if (step === "open") vi.spyOn(fs, "openSync").mockImplementationOnce(fail);
    if (step === "write") vi.spyOn(fs, "writeFileSync").mockImplementationOnce(fail);
    if (step === "sync") vi.spyOn(fs, "fsyncSync").mockImplementationOnce(fail);
    if (step === "rename") vi.spyOn(fs, "renameSync").mockImplementationOnce(fail);
    if (step === "directory") vi.spyOn(fs, "fsyncSync").mockImplementationOnce(sync).mockImplementationOnce(fail);
    const expected = step === "directory" ? after : before;
    expect(store.commit(after)).toEqual(expected);
    expect(lifetimeStore(dir, () => machine).read()).toEqual(expected);
  });
}

it("keeps the same pipe for a late clean acknowledgement after bounded revocation", async () => {
  const { lifetimeChannel } = await import("../local-engine-lifetime");
  const { EventEmitter } = await import("node:events");
  const child = () => Object.assign(new EventEmitter(), {
    stdin: { writable: true, write: vi.fn() }, exitCode: null, signalCode: null,
  }) as unknown as import("node:child_process").ChildProcess;
  const previous = child(), current = child();
  const old = lifetimeChannel(previous), channel = lifetimeChannel(current);
  const revoke = vi.fn();
  vi.useFakeTimers();
  try {
    channel.accept('{"type":"engine.lifetimeReady"}');
    const wait = channel.stop().then(result => { if (result === "timeout") revoke(); return result; });
    old.accept('{"type":"engine.lifetimeStopped"}');
    previous.emit("close", 0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(revoke).toHaveBeenCalledOnce();
    expect(await Promise.race([wait, Promise.resolve("blocked")])).toBe("timeout");
    expect(current.listenerCount("close")).toBe(0);
    const resumed = channel.stop();
    channel.accept('{"type":"engine.lifetimeStopped"}');
    current.emit("close", 0);
    expect(await resumed).toBe("stopped");
    const detached = child(), other = lifetimeChannel(detached);
    other.accept('{"type":"engine.lifetimeReady"}');
    const lost = other.stop();
    detached.emit("close", 0);
    expect(await lost).toBe("lost");
    const failed = child(), draining = lifetimeChannel(failed);
    draining.accept('{"type":"engine.lifetimeReady"}');
    const noSeal = draining.stop();
    draining.accept('{"type":"engine.lifetimeDraining"}');
    failed.emit("close", 1);
    expect(await noSeal).toBe("failed");
  } finally { vi.useRealTimers(); }
});
