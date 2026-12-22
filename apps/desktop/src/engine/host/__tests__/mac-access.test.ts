import { randomBytes, randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { MacAccess } from "../mac-access";

const account = randomUUID();
const config = { account, origin: "https://zeros-relay-staging.example.workers.dev", base: "https://example.test", selection: "all" as const };

it("does not open a host for a status read and ends its single run on disable", async () => {
  const refresh = vi.fn();
  const start = vi.fn(async ({ signal }: { signal: AbortSignal }) => ({
    ready: Promise.resolve(), ended: new Promise<void>(resolve => signal.addEventListener("abort", () => resolve())), outcome: Promise.resolve(null), refresh,
  }));
  const runtime = new MacAccess({ data: "/unused", profileKey: randomBytes(32), ports: {} as never }, start);
  const write = vi.fn();
  expect(runtime.active).toBe(false);
  expect(start).not.toHaveBeenCalled();
  await runtime.configure(config, write);
  expect(runtime.active).toBe(true);
  await runtime.configure({ ...config, selection: [] }, write);
  expect(start).toHaveBeenCalledOnce();
  expect(refresh).toHaveBeenCalledOnce();
  await runtime.stop();
  expect(start.mock.calls[0]![0].signal.aborted).toBe(true);
  expect(runtime.active).toBe(false);
});

it("does not start when a disable overtakes a pending activation", async () => {
  let finish!: () => void;
  const ready = new Promise<void>(resolve => { finish = resolve; });
  const start = vi.fn(async ({ signal }: { signal: AbortSignal }) => ({
    ready, ended: new Promise<void>(resolve => signal.addEventListener("abort", () => resolve())), outcome: Promise.resolve(null), refresh: vi.fn(),
  }));
  const runtime = new MacAccess({ data: "/unused", profileKey: randomBytes(32), ports: {} as never }, start);
  const opening = runtime.configure(config, vi.fn());
  await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
  const stopping = runtime.stop();
  finish();
  await expect(opening).rejects.toThrow();
  await stopping;
  expect(runtime.active).toBe(false);
});

it("answers a switch off before it gives the room back, and starts again only once that has settled", async () => {
  const start = vi.fn(async ({ signal }: { signal: AbortSignal }) => ({
    ready: Promise.resolve(), ended: new Promise<void>(resolve => signal.addEventListener("abort", () => resolve())), outcome: Promise.resolve(null), refresh: vi.fn(),
  }));
  const settle: Array<() => void> = [];
  const release = vi.fn(() => new Promise<void>(resolve => { settle.push(resolve); }));
  const runtime = new MacAccess({ data: "/unused", profileKey: randomBytes(32), ports: {} as never }, start, release);
  const write = vi.fn();
  await runtime.configure(config, write);
  const off = () => runtime.accept({ type: "host.macAccess", id: randomUUID(), config: null }, write);
  await off();
  expect(write.mock.calls.map(([line]) => JSON.parse(line))).toEqual([{ type: "engine.macAccess", id: expect.any(String), ok: true, projects: [] }]);
  expect(release).toHaveBeenCalledOnce();

  // Off once more while it waits: it must not come on afterwards.
  const overtaken = runtime.configure(config, write), refused = expect(overtaken).rejects.toThrow();
  await off();
  const last = runtime.configure(config, write);
  expect(start).toHaveBeenCalledOnce();
  settle[0]!();
  await refused;
  await last;
  expect(start).toHaveBeenCalledTimes(2);
  expect(release).toHaveBeenCalledOnce();
  await runtime.stop();
  expect(release).toHaveBeenCalledOnce();
});
