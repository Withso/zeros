import { randomBytes, randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { MacAccess } from "../mac-access";

const account = randomUUID();
const config = { account, origin: "https://zeros-relay-staging.example.workers.dev", base: "https://example.test", selection: "all" as const };

it("does not open a host for a status read and ends its single run on disable", async () => {
  const refresh = vi.fn();
  const start = vi.fn(async ({ signal }: { signal: AbortSignal }) => ({
    ready: Promise.resolve(), ended: new Promise<void>(resolve => signal.addEventListener("abort", () => resolve())), refresh,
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
    ready, ended: new Promise<void>(resolve => signal.addEventListener("abort", () => resolve())), refresh: vi.fn(),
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
