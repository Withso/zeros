import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { lazyMacAccess } from "../mac-access-loader";

function folder() {
  const dir = mkdtempSync(join(tmpdir(), "mac-loader-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

it("stays unloaded while an app only says that remote access is off", async () => {
  const written: unknown[] = [], write = (line: string) => { written.push(JSON.parse(line)); };
  const access = { accept: vi.fn(async () => {}), stop: vi.fn(async () => {}) }, load = vi.fn(async () => access);
  const mac = lazyMacAccess(folder(), load);
  const off = { type: "host.macAccess", id: "1", config: null }, on = { type: "host.macAccess", id: "2", config: { selection: "all" } };
  mac.accept(off, write, "ports");
  await mac.stop();
  expect(load).not.toHaveBeenCalled();
  expect(written).toEqual([{ type: "engine.macAccess", id: "1", ok: true, projects: [], hostId: null }]);
  // Once it was on, switching it off reaches what serves.
  mac.accept(on, write, "ports");
  mac.accept(off, write, "ports");
  await vi.waitFor(() => expect(access.accept.mock.calls).toEqual([[on, write], [off, write]]));
  expect(load).toHaveBeenCalledExactlyOnceWith("ports");
  await mac.stop();
  expect(access.stop).toHaveBeenCalledOnce();
  expect(written).toHaveLength(1);
});

it("hears of an app that starts with it off on a Mac where it was on once", async () => {
  const write = vi.fn(), access = { accept: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
  const off = { type: "host.macAccess", id: "1", config: null };
  const data = folder();
  mkdirSync(join(data, "remote"));
  lazyMacAccess(data, async () => access).accept(off, write, "ports");
  await vi.waitFor(() => expect(access.accept.mock.calls).toEqual([[off, write]]));
  expect(write).not.toHaveBeenCalled();
});

it("answers who may open a Mac that never had it on, without loading it", () => {
  const written: unknown[] = [], load = vi.fn();
  lazyMacAccess(folder(), load).accept({ type: "host.macDevices", id: "1", account: "a" }, line => { written.push(JSON.parse(line)); }, "ports");
  expect(written).toEqual([{ type: "engine.macDevices", id: "1", devices: { machineId: null, devices: [] } }]);
  expect(load).not.toHaveBeenCalled();
});
