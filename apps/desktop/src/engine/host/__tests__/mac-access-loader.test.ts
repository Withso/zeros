import { expect, it, vi } from "vitest";
import { lazyMacAccess } from "../mac-access-loader";

it("stays unloaded while an app only says that remote access is off", async () => {
  const written: unknown[] = [], write = (line: string) => { written.push(JSON.parse(line)); };
  const access = { accept: vi.fn(async () => {}), stop: vi.fn(async () => {}) }, load = vi.fn(async () => access);
  const mac = lazyMacAccess(load);
  const off = { type: "host.macAccess", id: "1", config: null }, on = { type: "host.macAccess", id: "2", config: { selection: "all" } };
  mac.accept(off, write, "ports");
  await mac.stop();
  expect(load).not.toHaveBeenCalled();
  expect(written).toEqual([{ type: "engine.macAccess", id: "1", ok: true, projects: [] }]);
  // Once it was on, switching it off reaches what serves.
  mac.accept(on, write, "ports");
  mac.accept(off, write, "ports");
  await vi.waitFor(() => expect(access.accept.mock.calls).toEqual([[on, write], [off, write]]));
  expect(load).toHaveBeenCalledExactlyOnceWith("ports");
  await mac.stop();
  expect(access.stop).toHaveBeenCalledOnce();
  expect(written).toHaveLength(1);
});
