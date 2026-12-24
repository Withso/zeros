import { Hono } from "hono";
import type pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthedUser } from "../../auth.js";
import { HttpError } from "../../authz.js";
import type { ProcessLease } from "../process-lease.js";
import { CloudV2PromptSignals } from "../prompt-signals.js";
import { CloudLocalDevices } from "./devices.js";
import type { CloudLocalCommands } from "./requests.js";
import { createCloudLocalDeviceRoutes } from "./routes.js";
import type { CloudLocalCommandSignals } from "./signals.js";

const cleanups: (() => Promise<void>)[] = [];
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
  vi.useRealTimers(); vi.restoreAllMocks();
});

async function open(options: { push?: boolean; renew?: boolean; lease?: boolean; leased?: boolean; leaseDown?: boolean; presenceRequired?: boolean; tokenSeconds?: number; delivering?: () => boolean;
  syncHints?: boolean; heldHeartbeat?: boolean; machineTargets?: boolean; headers?: Record<string, string> } = {}) {
  const identity = { deviceId: "11111111-1111-4111-8111-111111111111", registrationId: "22222222-2222-4222-8222-222222222222",
    instanceId: "33333333-3333-4333-8333-333333333333" };
  const user = { id: "44444444-4444-4444-8444-444444444444", authentication: { sessionId: "session", tokenExpiresAt: Date.now()/1000+(options.tokenSeconds ?? 3600) } } as AuthedUser;
  const devices = new CloudLocalDevices({} as pg.Pool), waits = new CloudV2PromptSignals();
  const value = { device: { ...identity, name: "Fixture", capabilities: ["local-commands-v1" as const] },
    presence: options.presenceRequired === false ? { presenceRequired: false, reachableUntil: null }
      : { presenceRequired: true, reachableUntil: new Date(Date.now()+65_000).toISOString() }, hasRequests: false, checkedAt: new Date().toISOString() };
  const openStream = vi.spyOn(devices, "openStream").mockResolvedValue({ ...value, streamId: "stream", leased: options.lease === true && options.leased !== false });
  const closeStream = vi.spyOn(devices, "closeStream").mockResolvedValue();
  const release = vi.fn(), confirm = vi.fn();
  const presenceLease = { acquire: vi.fn(async () => { if (options.leaseDown) throw new Error("down"); return "lease"; }), orphan: vi.fn(),
    hold: vi.fn((_key: string) => ({ confirm, release })) };
  const snapshot = vi.spyOn(devices, "snapshot").mockResolvedValue(value);
  let lease = Date.now() + 65_000;
  const renewPresence = vi.spyOn(devices, "renewPresence").mockImplementation(async () => { lease = Date.now() + 65_000; return new Date(lease).toISOString(); });
  const deviceListeners = new Set<() => void>(), sessionListeners = new Set<() => void>();
  const signals = { start: async () => {}, healthy: () => true, delivering: options.delivering ?? (() => true), wait: waits.wait.bind(waits),
    deviceChanges: (_user: string, _device: string, notify: () => void) => { deviceListeners.add(notify); return () => { deviceListeners.delete(notify); }; },
    sessionChanged: (changed: () => void) => { sessionListeners.add(changed); return () => { sessionListeners.delete(changed); }; } };
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("user", user); await next(); });
  app.route("/", createCloudLocalDeviceRoutes({ devices, signals: signals as CloudLocalCommandSignals, ...(options.push ? { push: true } : {}),
    ...(options.renew ? { renewPresence: true } : {}), ...(options.lease ? { presenceLease: presenceLease as unknown as ProcessLease } : {}),
    ...(options.syncHints ? { syncHints: true } : {}),
    ...(options.machineTargets === undefined ? {} : { requests: { machineTargets: options.machineTargets } as CloudLocalCommands }),
    ...(options.heldHeartbeat ? { heldHeartbeat: true } : {}) }));
  const controller = new AbortController();
  const response = await app.request(`/v1/cloud-v2/devices/${identity.deviceId}/events`, { signal: controller.signal,
    headers: { "x-zeros-device-id": identity.deviceId, "x-zeros-device-registration": identity.registrationId, "x-zeros-device-instance": identity.instanceId, ...options.headers } });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader(), decoder = new TextDecoder();
  let output = "";
  let closed = false;
  const pump = (async () => { for (;;) { const next = await reader.read(); if (next.done) { closed = true; return; } output += decoder.decode(next.value); } })();
  cleanups.push(async () => { controller.abort(); await reader.cancel(); await pump; });
  await vi.advanceTimersByTimeAsync(0);
  expect(output).toContain("event: ready");
  return { snapshot, value, renewPresence, openStream, closeStream, presenceLease, release, confirm, lease: () => lease, wake: () => waits.wakeAll(), output: () => output,
    heartbeats: () => output.split("event: heartbeat").length - 1, closed: () => closed,
    syncs: () => output.split("event: sync\n").length - 1, ready: () => JSON.parse(/event: ready\ndata: (.*)\n/.exec(output)![1]!),
    deviceChange: () => { for (const notify of deviceListeners) notify(); waits.wakeAll(); },
    sessionChange: () => { for (const changed of sessionListeners) changed(); waits.wakeAll(); }, listeners: () => sessionListeners.size + deviceListeners.size };
}

it("keeps device snapshot and reachability SQL idle until the sixty-second fallback", async () => {
  const f = await open(); f.snapshot.mockClear();
  await vi.advanceTimersByTimeAsync(59_999);
  expect(f.snapshot).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(f.snapshot).toHaveBeenCalledOnce();
  expect(f.output()).toContain("event: heartbeat");
});

it("rechecks a changed device immediately and refuses delivery after revocation", async () => {
  const f = await open();
  f.snapshot.mockRejectedValue(new HttpError(401, "session_revoked", "Unavailable"));
  f.wake(); await vi.advanceTimersByTimeAsync(0);
  expect(f.output()).toContain('"code":"session_revoked"');
});

describe("with device pushes (CLOUD_V2_DEVICE_EVENTS_PUSH)", () => {
  it("keeps an idle stream without presence out of the database between hints, and still writes its heartbeat", async () => {
    const f = await open({ push: true, presenceRequired: false }); f.snapshot.mockClear();
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(f.snapshot).not.toHaveBeenCalled();
    expect(f.heartbeats()).toBe(9);
    expect(f.output()).toContain('"presence":{"presenceRequired":false,"reachableUntil":null}');
  });

  it("reads at every heartbeat while LISTEN is up but unproven (deaf), keeps the stream open, and idles again once proven", async () => {
    let delivering = true;
    const f = await open({ push: true, presenceRequired: false, delivering: () => delivering }); f.snapshot.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.snapshot).not.toHaveBeenCalled();
    delivering = false;
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(f.snapshot).toHaveBeenCalledTimes(3);
    expect(f.closed()).toBe(false);
    delivering = true;
    await vi.advanceTimersByTimeAsync(60_000);
    f.snapshot.mockClear();
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(f.snapshot).not.toHaveBeenCalled();
  });

  it("rereads an idle stream at the ten-minute safety interval", async () => {
    const f = await open({ push: true, presenceRequired: false }); f.snapshot.mockClear();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(f.snapshot).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(f.snapshot).toHaveBeenCalledTimes(2);
  });

  it("rereads at once on a hint, and a revocation it finds still ends the stream", async () => {
    const f = await open({ push: true, presenceRequired: false }); f.snapshot.mockClear();
    await vi.advanceTimersByTimeAsync(30_000);
    f.snapshot.mockRejectedValue(new HttpError(401, "session_revoked", "Unavailable"));
    f.wake(); await vi.advanceTimersByTimeAsync(0);
    expect(f.snapshot).toHaveBeenCalledOnce();
    expect(f.output()).toContain('"code":"session_revoked"');
  });

  it("keeps renewing a required presence on every heartbeat", async () => {
    const f = await open({ push: true, presenceRequired: true }); f.snapshot.mockClear();
    f.wake(); await vi.advanceTimersByTimeAsync(10_000);
    expect(f.snapshot).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 10_000);
    expect(f.snapshot).toHaveBeenCalledTimes(6);
  });

  it("still ends the stream just before its token", async () => {
    const f = await open({ push: true, presenceRequired: false, tokenSeconds: 300 }); f.snapshot.mockClear();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(f.snapshot).not.toHaveBeenCalled();
    expect(f.closed()).toBe(true);
  });
});

describe("with keyed presence renewal (CLOUD_V2_DEVICE_PRESENCE_RENEW)", () => {
  it("renews a required presence with the keyed write on each heartbeat, not a snapshot, and sends the renewed lease", async () => {
    const f = await open({ push: true, renew: true, presenceRequired: true }); f.snapshot.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.renewPresence).toHaveBeenCalledOnce();
    expect(f.renewPresence).toHaveBeenCalledWith(expect.objectContaining({ id: "44444444-4444-4444-8444-444444444444" }),
      expect.objectContaining({ deviceId: "11111111-1111-4111-8111-111111111111" }), "stream");
    expect(f.snapshot).not.toHaveBeenCalled();
    expect(f.output()).toContain(`"reachableUntil":"${new Date(f.lease()).toISOString()}"`);
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(f.renewPresence).toHaveBeenCalledTimes(5);
    expect(f.snapshot).not.toHaveBeenCalled();
  });

  it("still reads the full snapshot on a hint and at the ten-minute safety interval", async () => {
    const f = await open({ push: true, renew: true, presenceRequired: true }); f.snapshot.mockClear();
    f.wake(); await vi.advanceTimersByTimeAsync(0);
    expect(f.snapshot).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(f.snapshot).toHaveBeenCalledTimes(2);
    expect(f.renewPresence).toHaveBeenCalledTimes(9);
  });

  it("reads the full snapshot in the same tick when the renewal matches nothing (row gone or stream replaced), so a stale stream ends", async () => {
    const f = await open({ push: true, renew: true, presenceRequired: true }); f.snapshot.mockClear();
    f.renewPresence.mockResolvedValueOnce(null);
    f.snapshot.mockRejectedValueOnce(new HttpError(409, "device_registration_changed", "Unavailable"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.renewPresence).toHaveBeenCalledOnce();
    expect(f.snapshot).toHaveBeenCalledOnce();
    expect(f.output()).toContain('"code":"device_registration_changed"');
    expect(f.closed()).toBe(true);
  });

  it("a stream that no longer requires presence learns it from the fallback snapshot", async () => {
    const f = await open({ push: true, renew: true, presenceRequired: true }); f.snapshot.mockClear();
    f.renewPresence.mockResolvedValueOnce(null);
    f.snapshot.mockResolvedValueOnce({ ...f.value, presence: { presenceRequired: false, reachableUntil: null } });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.output()).toContain('event: presence\ndata: {"presenceRequired":false,"reachableUntil":null}');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.renewPresence).toHaveBeenCalledOnce();
  });

  it("does nothing without pushes: every heartbeat reads the snapshot as before", async () => {
    const f = await open({ renew: true, presenceRequired: true }); f.snapshot.mockClear();
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(f.snapshot).toHaveBeenCalledTimes(3);
    expect(f.renewPresence).not.toHaveBeenCalled();
  });
});

describe("with a process lease (CLOUD_V2_DEVICE_PRESENCE_LEASE)", () => {
  it("registers the hold before the stream's row is written, and holds a required presence with no read or write per heartbeat", async () => {
    const f = await open({ push: true, renew: true, lease: true, presenceRequired: true }); f.snapshot.mockClear();
    const key = f.presenceLease.hold.mock.calls[0]![0];
    expect(f.openStream).toHaveBeenCalledWith(expect.anything(), expect.anything(), "lease", key);
    expect(f.presenceLease.hold.mock.invocationCallOrder[0]).toBeLessThan(f.openStream.mock.invocationCallOrder[0]!);
    expect(f.confirm.mock.invocationCallOrder[0]).toBeGreaterThan(f.openStream.mock.invocationCallOrder[0]!);
    expect(f.release).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(f.snapshot).not.toHaveBeenCalled();
    expect(f.renewPresence).not.toHaveBeenCalled();
    expect(f.heartbeats()).toBe(9);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.snapshot).toHaveBeenCalledOnce();
  });

  it("still reads the full snapshot on a hint", async () => {
    const f = await open({ push: true, lease: true, presenceRequired: true }); f.snapshot.mockClear();
    f.wake(); await vi.advanceTimersByTimeAsync(0);
    expect(f.snapshot).toHaveBeenCalledOnce();
  });

  it("releases the hold and keeps the per-heartbeat renewal for a stream the lease did not take", async () => {
    const f = await open({ push: true, renew: true, lease: true, leased: false, presenceRequired: true }); f.snapshot.mockClear();
    expect(f.release).toHaveBeenCalledOnce();
    expect(f.confirm).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(f.renewPresence).toHaveBeenCalledTimes(2);
  });

  it("opens without the lease when it cannot be acquired", async () => {
    const f = await open({ push: true, lease: true, leased: false, leaseDown: true, presenceRequired: true });
    expect(f.openStream).toHaveBeenCalledWith(expect.anything(), expect.anything(), null, expect.any(String));
    expect(f.release).toHaveBeenCalledOnce();
    expect(f.confirm).not.toHaveBeenCalled();
  });

  it("releases the hold before closing, and asks the lease to reconcile when the close fails", async () => {
    const f = await open({ push: true, lease: true, presenceRequired: true, tokenSeconds: 300 });
    f.closeStream.mockRejectedValueOnce(new Error("down"));
    await vi.advanceTimersByTimeAsync(300_000);
    expect(f.closed()).toBe(true);
    expect(f.release.mock.invocationCallOrder[0]).toBeLessThan(f.closeStream.mock.invocationCallOrder[0]!);
    expect(f.presenceLease.orphan).toHaveBeenCalledOnce();
  });
});

describe("device-sync-hints-v1 (CLOUD_V2_DEVICE_SYNC_HINTS)", () => {
  const OPT_IN = { "x-zeros-sync-wanted": "1", "x-zeros-device-sync-hints": "1" };
  it("announces the feature to an opted-in stream and sends sync for each forwarded change", async () => {
    const f = await open({ push: true, syncHints: true, headers: OPT_IN });
    expect(f.ready().features).toEqual(["device-liveness-v1", "device-sync-hints-v1"]);
    expect(f.syncs()).toBe(0);
    f.deviceChange(); await vi.advanceTimersByTimeAsync(0);
    expect(f.syncs()).toBe(1);
    // A wake that is not a forwarded change (a request, a notification) sends no sync.
    f.wake(); await vi.advanceTimersByTimeAsync(0);
    expect(f.syncs()).toBe(1);
  });
  it("sends sync when its LISTEN session changes, since a change may have been missed", async () => {
    const f = await open({ push: true, syncHints: true, headers: OPT_IN });
    f.sessionChange(); await vi.advanceTimersByTimeAsync(0);
    expect(f.syncs()).toBe(1);
  });
  it.each([["the flag", { headers: OPT_IN }], ["the opt-in header", { syncHints: true, headers: { "x-zeros-sync-wanted": "1" } }]] as const)(
    "without %s announces nothing new and sends no sync", async (_missing, options) => {
      const f = await open({ push: true, ...options });
      expect(f.ready().features).toEqual(["device-liveness-v1"]);
      f.deviceChange(); f.sessionChange(); await vi.advanceTimersByTimeAsync(0);
      expect(f.syncs()).toBe(0);
      expect(f.output()).toContain("event: presence");
    });
  it("stops listening when the stream closes", async () => {
    const f = await open({ push: true, syncHints: true, headers: OPT_IN, tokenSeconds: 40 });
    expect(f.listeners()).toBe(2);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(f.closed()).toBe(true);
    expect(f.listeners()).toBe(0);
  });
});

describe("held-presence heartbeat (CLOUD_V2_DEVICE_HELD_HEARTBEAT)", () => {
  const OPT_IN = { "x-zeros-device-held-heartbeat": "1" };
  it("names a 30-minute interval to an opted-in stream the process lease holds", async () => {
    const f = await open({ push: true, lease: true, heldHeartbeat: true, headers: OPT_IN });
    expect(f.ready().heartbeatIntervalMs).toBe(1_800_000);
    expect(f.ready().features).toEqual(["device-liveness-v1"]);
  });
  it.each([
    ["the lease did not take the stream", { lease: true, leased: false, heldHeartbeat: true, headers: OPT_IN }],
    ["there is no lease", { heldHeartbeat: true, headers: OPT_IN }],
    ["the flag is off", { lease: true, headers: OPT_IN }],
    ["the desktop did not opt in", { lease: true, heldHeartbeat: true }],
  ] as const)("keeps five minutes when %s", async (_case, options) => {
    const f = await open({ push: true, ...options });
    expect(f.ready().heartbeatIntervalMs).toBe(300_000);
  });
});

describe("device-may-have-run-v1", () => {
  const OPT_IN = { "x-zeros-device-may-have-run": "1" };
  it("is named to a stream that asks for it", async () => {
    const f = await open({ machineTargets: true, headers: OPT_IN });
    expect(f.ready().features).toEqual(["device-liveness-v1", "device-may-have-run-v1"]);
  });
  it.each([["asks for it", { machineTargets: true, headers: {} }], ["can use it", { machineTargets: false, headers: OPT_IN }]] as const)(
    "is not named where nobody %s", async (_missing, options) => {
      expect((await open(options)).ready().features).toEqual(["device-liveness-v1"]);
    });
});
