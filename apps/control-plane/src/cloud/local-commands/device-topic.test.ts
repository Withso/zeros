import type pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthedUser } from "../../auth.js";
import { HttpError } from "../../authz.js";
import type { AccountStreamTopicEnd } from "../account-stream-contract.js";
import type { ProcessLease } from "../process-lease.js";
import { CloudV2PromptSignals } from "../prompt-signals.js";
import { DEVICE_SOCKET_LIVENESS_FEATURE } from "./contract.js";
import { DeviceTopicGate } from "./device-gate.js";
import { createDeviceTopic } from "./device-topic.js";
import { CloudLocalDevices } from "./devices.js";
import { deviceSignal, type CloudLocalCommandSignals } from "./signals.js";

const PERSON = "44444444-4444-4444-8444-444444444444";
const device = (index = 1) => ({ deviceId: `11111111-1111-4111-8111-${String(index).padStart(12, "0")}`,
  registrationId: "22222222-2222-4222-8222-222222222222", instanceId: "33333333-3333-4333-8333-333333333333" });
const person = (expiresInSeconds = 3_600, sessionId = "session") =>
  ({ id: PERSON, authentication: { sessionId, tokenExpiresAt: Date.now()/1000 + expiresInSeconds } }) as AuthedUser;
const transient = () => new Error("timeout exceeded when trying to connect");

const stops: Array<() => void> = [];
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
afterEach(() => { for (const stop of stops.splice(0)) stop(); vi.useRealTimers(); vi.restoreAllMocks(); });

/** The device topic over fake devices, lease and signals (pushes proven, so a held stream reads only when woken). */
function fixture(options: { gate?: DeviceTopicGate; delivering?: () => boolean; snapshotMs?: number } = {}) {
  const devices = new CloudLocalDevices({} as pg.Pool), waits = new CloudV2PromptSignals();
  const openStream = vi.spyOn(devices, "openStream").mockResolvedValue({ streamId: "stream", leased: true, checkedAt: new Date().toISOString() });
  const closeStream = vi.spyOn(devices, "closeStream").mockResolvedValue();
  const snapshot = vi.spyOn(devices, "snapshot").mockImplementation(async (_user, identity) => {
    if (options.snapshotMs) await new Promise(resolve => setTimeout(resolve, options.snapshotMs));
    return { device: { ...identity, name: "Fixture", capabilities: ["local-commands-v1" as const] },
      presence: { presenceRequired: false, reachableUntil: null }, hasRequests: false, checkedAt: new Date().toISOString() };
  });
  const holds: Array<{ confirm: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn> }> = [];
  const lease = { acquire: vi.fn(async () => "lease"), orphan: vi.fn(),
    hold: vi.fn(() => { const hold = { confirm: vi.fn(), release: vi.fn() }; holds.push(hold); return hold; }) };
  let hint: ((value: { workspaceId: string; notificationId: string }) => void) | undefined;
  const signals = { start: async () => {}, healthy: () => true, delivering: options.delivering ?? (() => true), wait: waits.wait.bind(waits),
    deviceChanges: () => () => {}, sessionChanged: () => () => {},
    notifications: (_user: string, _binding: unknown, listener: typeof hint) => { hint = listener; return () => {}; } };
  const notifications = { read: vi.fn(async () => [] as unknown[]) };
  const gate = options.gate ?? new DeviceTopicGate(3, 0);
  const topic = createDeviceTopic({ devices, signals, push: true, presenceLease: lease, tokenHandoff: true, notifications } as never,
    { gate, random: () => 0.5 });
  const open = (identity = device(), user: () => AuthedUser = () => person()) => {
    const messages: Array<{ event: string; data: unknown }> = [], ends: AccountStreamTopicEnd[] = [], socket = new AbortController();
    const answer = topic.open({ topic: "device", device: identity }, { user, message: (event, data) => { messages.push({ event, data }); },
      end: code => { ends.push(code); }, signal: socket.signal }).then(value => { if ("stop" in value) stops.push(() => value.stop()); return value; });
    return { answer, messages, ends, close: (reason?: string) => socket.abort(reason), wake: () => waits.wake(deviceSignal(PERSON, identity.deviceId)) };
  };
  const ready = async (side: ReturnType<typeof open>) => {
    const value = await side.answer;
    if (!("stop" in value)) throw new Error(`ended ${value.ended}`);
    return value;
  };
  return { devices, openStream, closeStream, snapshot, lease, holds, waits, gate, notifications, open, ready, hint: (value: { workspaceId: string; notificationId: string }) => hint!(value) };
}

describe("the device topic's open", () => {
  it("retries a failing open until its 6 s deadline, then ends signals_unhealthy so the Mac subscribes again", async () => {
    const f = fixture();
    f.openStream.mockRejectedValue(transient());
    const side = f.open();
    let answered: number | undefined;
    void side.answer.then(() => { answered = Date.now(); });
    await vi.advanceTimersByTimeAsync(10_000);
    // Attempts at 0, 1 s and 3 s; the next (4 s later) would pass the deadline.
    expect(await side.answer).toEqual({ ended: "signals_unhealthy" });
    expect(f.openStream).toHaveBeenCalledTimes(3);
    expect(answered! - 1_000_000).toBe(3_000);
  });

  it("waits for the gate no longer than its deadline, and writes nothing after", async () => {
    const f = fixture({ gate: new DeviceTopicGate(1, 0) });
    void f.gate.run(() => new Promise(() => {}));
    const side = f.open();
    await vi.advanceTimersByTimeAsync(5_999);
    expect(f.lease.hold).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await side.answer).toEqual({ ended: "signals_unhealthy" });
    expect(f.openStream).not.toHaveBeenCalled();
  });

  it("waits for the gate for its first read no longer than its deadline, and answers without waiting for its close", async () => {
    const f = fixture({ gate: new DeviceTopicGate(1, 0) });
    let busy = false;
    // The open's own write takes the slot first; then another stream's read holds it past the deadline.
    f.openStream.mockImplementationOnce(async () => {
      void f.gate.run(() => new Promise(() => {})); busy = true;
      return { streamId: "stream", leased: true, checkedAt: new Date().toISOString() };
    });
    const side = f.open();
    let answered: number | undefined;
    void side.answer.then(() => { answered = Date.now(); });
    await vi.advanceTimersByTimeAsync(7_000);
    expect(busy).toBe(true);
    expect(await side.answer).toEqual({ ended: "signals_unhealthy" });
    expect(answered! - 1_000_000).toBe(6_000);
    expect(f.snapshot).not.toHaveBeenCalled();
  });

  it("answers a lease that cannot be written now signals_unhealthy, not the route's sticky unavailable, without writing the row", async () => {
    const f = fixture();
    f.lease.acquire.mockRejectedValue(transient());
    const side = f.open();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await side.answer).toEqual({ ended: "signals_unhealthy" });
    expect(f.openStream).not.toHaveBeenCalled();
    expect(f.holds.every(hold => hold.release.mock.calls.length === 1)).toBe(true);
  });

  it("closes a row its lease did not take (lapsed by the database's clock) and answers signals_unhealthy, so the Mac subscribes again", async () => {
    const f = fixture();
    f.openStream.mockResolvedValueOnce({ streamId: "stream", leased: false, checkedAt: new Date().toISOString() });
    expect(await f.open().answer).toEqual({ ended: "signals_unhealthy" });
    expect(f.closeStream).toHaveBeenCalledOnce();
    // A Mac without a liveness stream cannot be held: the route, for the session.
    f.openStream.mockResolvedValueOnce({ streamId: null, leased: false, checkedAt: new Date().toISOString() });
    expect(await f.open().answer).toEqual({ ended: "unavailable" });
  });

  it("writes nothing once its socket stopped it while it waited for the gate", async () => {
    const f = fixture({ gate: new DeviceTopicGate(1, 0) });
    let free!: () => void;
    void f.gate.run(() => new Promise<void>(resolve => { free = resolve; }));
    const side = f.open();
    await vi.advanceTimersByTimeAsync(100);
    side.close();
    free();
    await vi.advanceTimersByTimeAsync(100);
    await side.answer;
    expect(f.openStream).not.toHaveBeenCalled();
    expect(f.closeStream).not.toHaveBeenCalled();
  });

  it("writes nothing once its socket stopped it while its lease was being taken", async () => {
    const f = fixture();
    let taken!: (id: string) => void;
    f.lease.acquire.mockImplementationOnce(() => new Promise<string>(resolve => { taken = resolve; }));
    const side = f.open();
    await vi.advanceTimersByTimeAsync(10);
    side.close();
    taken("lease");
    await vi.advanceTimersByTimeAsync(10);
    await side.answer;
    expect(f.openStream).not.toHaveBeenCalled();
    expect(f.holds[0]!.release).toHaveBeenCalledOnce();
  });

  it("ends its first read when its socket stops it before ready, as that stop would", async () => {
    const f = fixture({ snapshotMs: 100 }), side = f.open();
    await vi.advanceTimersByTimeAsync(50);
    side.close("token_end");
    await vi.advanceTimersByTimeAsync(100);
    expect("ready" in await side.answer).toBe(false);
    expect(f.closeStream).not.toHaveBeenCalled();
    expect(f.holds[0]!.release).toHaveBeenCalledOnce();
  });

  it.each([
    ["token_end", 0, 0], ["deploy_drain", 0, 0], ["revoked", 0, 1], ["missed_pong", 1, 0], [undefined, 1, 0],
  ] as const)("stopped by its socket (%s) while its row was written, ends as that stop would: %i closes, %i orphans", async (reason, closes, orphans) => {
    const f = fixture();
    let written!: () => void;
    f.openStream.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { written = resolve; });
      return { streamId: "stream", leased: true, checkedAt: new Date().toISOString() };
    });
    const side = f.open();
    await vi.advanceTimersByTimeAsync(10);
    side.close(reason);
    written();
    await vi.advanceTimersByTimeAsync(10);
    await side.answer;
    expect(f.snapshot).not.toHaveBeenCalled();
    expect(f.closeStream).toHaveBeenCalledTimes(closes);
    expect(f.lease.orphan).toHaveBeenCalledTimes(orphans);
    expect(f.holds[0]!.release).toHaveBeenCalled();
  });
});

describe("the device topic's stream", () => {
  it("drops only its hold when a deploy's drain stops it, so the Mac stays reachable until it reopens elsewhere", async () => {
    const f = fixture(), opened = await f.ready(f.open());
    opened.stop("deploy_drain");
    await vi.advanceTimersByTimeAsync(10);
    expect(f.holds[0]!.release).toHaveBeenCalledOnce();
    expect(f.closeStream).not.toHaveBeenCalled();
    expect(f.lease.orphan).not.toHaveBeenCalled();
  });

  it("closes its row and logs missed_pong when its socket missed a pong, as a client's close would", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const f = fixture(), opened = await f.ready(f.open());
    opened.stop("missed_pong");
    await vi.advanceTimersByTimeAsync(10);
    expect(f.holds[0]!.release).toHaveBeenCalledOnce();
    expect(f.closeStream).toHaveBeenCalledOnce();
    expect(f.lease.orphan).not.toHaveBeenCalled();
    const closed = log.mock.calls.map(([line]) => String(line)).filter(line => line.startsWith("[local-commands] channel_closed "));
    expect(closed).toHaveLength(1);
    expect(JSON.parse(closed[0]!.slice("[local-commands] channel_closed ".length)).reason).toBe("missed_pong");
  });

  it("reads as the socket's person after a reauthentication", async () => {
    let current = person();
    const f = fixture(), side = f.open(device(), () => current);
    await f.ready(side);
    current = person(7_200);
    side.wake();
    await vi.advanceTimersByTimeAsync(10);
    expect(f.snapshot.mock.calls.at(-1)![0]).toBe(current);
  });

  it("reads again after a failed read without waiting for another wake, until 60 s of failures end it signals_unhealthy", async () => {
    const f = fixture(), side = f.open();
    await f.ready(side);
    f.snapshot.mockClear();
    f.snapshot.mockRejectedValue(transient());
    side.wake();
    await vi.advanceTimersByTimeAsync(10);
    expect(f.snapshot).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.snapshot).toHaveBeenCalledTimes(2);
    // Failures at 0, 1, 3, 7, 15, 31 and 61 s: the last is past the limit.
    await vi.advanceTimersByTimeAsync(59_980);
    expect(side.ends).toEqual([]);
    await vi.advanceTimersByTimeAsync(20);
    expect(side.ends).toEqual(["signals_unhealthy"]);
    expect(f.snapshot).toHaveBeenCalledTimes(7);
  });

  it("keeps a notification's hint through a failed read, and delivers it on the retry", async () => {
    const f = fixture(), side = f.open();
    await f.ready(side);
    f.notifications.read.mockRejectedValueOnce(transient()).mockResolvedValueOnce([{ notificationId: "n1" }]);
    f.hint({ workspaceId: "w1", notificationId: "n1" });
    side.wake();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(f.notifications.read).toHaveBeenCalledTimes(2);
    expect(f.notifications.read.mock.calls[1]![2]).toEqual([{ workspaceId: "w1", notificationId: "n1" }]);
    expect(side.messages).toContainEqual({ event: "notify", data: { notificationId: "n1" } });
  });

  it("still sends its heartbeat when the read at the heartbeat fails and is retried, inside the Mac's 70 s watchdog", async () => {
    // Pushes not proven: every iteration reads, the heartbeat's too.
    const f = fixture({ delivering: () => false }), side = f.open();
    await f.ready(side);
    f.snapshot.mockRejectedValueOnce(transient());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(side.messages.filter(message => message.event === "heartbeat")).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(side.messages.filter(message => message.event === "heartbeat")).toHaveLength(1);
    // A minute after the one it sent.
    await vi.advanceTimersByTimeAsync(59_999);
    expect(side.messages.filter(message => message.event === "heartbeat")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(side.messages.filter(message => message.event === "heartbeat")).toHaveLength(2);
  });

  it("reads a refusal at the socket's token end, as last reauthenticated, as that end and not as a revocation", async () => {
    let current = person(5);
    const f = fixture(), side = f.open(device(), () => current);
    await f.ready(side);
    f.snapshot.mockRejectedValueOnce(new HttpError(401, "unauthorized", "expired"));
    side.wake();
    await vi.advanceTimersByTimeAsync(10);
    expect(side.ends).toEqual(["signals_unhealthy"]);
    expect(side.messages.map(message => message.event)).not.toContain("revoked");
    expect(f.closeStream).not.toHaveBeenCalled();
    // Reauthenticated far from its end, the same refusal is a revocation.
    current = person(5);
    const g = fixture(), next = g.open(device(), () => current);
    await g.ready(next);
    current = person(3_600);
    g.snapshot.mockRejectedValueOnce(new HttpError(401, "unauthorized", "revoked"));
    next.wake();
    await vi.advanceTimersByTimeAsync(10);
    expect(next.ends).toEqual(["revoked"]);
  });
});

describe("the device topic's gate under load", () => {
  it("serves a stream woken by its own device ahead of a wake of every stream", async () => {
    const f = fixture({ gate: new DeviceTopicGate(1, 0), snapshotMs: 100 }), sides = [];
    for (let index = 1; index <= 20; index++) {
      const side = f.open(device(index));
      await vi.advanceTimersByTimeAsync(100);
      await f.ready(side);
      sides.push(side);
    }
    f.snapshot.mockClear();
    // A LISTEN reconnect wakes every stream; then a request for the last one queued.
    f.waits.wakeAll();
    await vi.advanceTimersByTimeAsync(150);
    sides.at(-1)!.wake();
    const target = device(20).deviceId, woken = Date.now();
    await vi.waitUntil(async () => {
      await vi.advanceTimersByTimeAsync(10);
      return f.snapshot.mock.calls.some(call => call[1].deviceId === target);
    });
    // One read in flight, then its own: not behind the other 18.
    expect(Date.now() - woken).toBeLessThanOrEqual(100);
    expect(f.snapshot.mock.calls.findIndex(call => call[1].deviceId === target)).toBeLessThanOrEqual(2);
  });

  it("serves a stream its own device's hint woke ahead of streams a wider wake queued first", async () => {
    const f = fixture({ gate: new DeviceTopicGate(1, 0), snapshotMs: 100 }), sides = [];
    for (let index = 1; index <= 20; index++) {
      const side = f.open(device(index));
      await vi.advanceTimersByTimeAsync(100);
      await f.ready(side);
      sides.push(side);
    }
    f.snapshot.mockClear();
    const target = device(20).deviceId;
    // A security event for a person wakes every other stream; this one waits on its own key until its request.
    f.waits.wakeWhere(id => !id.endsWith(target));
    await vi.advanceTimersByTimeAsync(150);
    sides.at(-1)!.wake();
    await vi.waitUntil(async () => {
      await vi.advanceTimersByTimeAsync(10);
      return f.snapshot.mock.calls.some(call => call[1].deviceId === target);
    });
    expect(f.snapshot.mock.calls.findIndex(call => call[1].deviceId === target)).toBeLessThanOrEqual(2);
  });

  it("closes through the gate when every stream stops at once", async () => {
    let inFlight = 0, peak = 0;
    const f = fixture({ gate: new DeviceTopicGate(3, 0) });
    f.closeStream.mockImplementation(async () => {
      peak = Math.max(peak, ++inFlight);
      await new Promise(resolve => setTimeout(resolve, 50));
      inFlight--;
    });
    const opened = [];
    for (let index = 1; index <= 12; index++) opened.push(await f.ready(f.open(device(index))));
    for (const value of opened) value.stop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.closeStream).toHaveBeenCalledTimes(12);
    expect(peak).toBe(3);
  });
});

/** A held device topic whose access can change with no hint: it reads only on hints and its safety interval. */
async function held(heartbeat: boolean, machineTargets = false) {
  const identity = device(), user = person();
  const devices = new CloudLocalDevices({} as pg.Pool), waits = new CloudV2PromptSignals();
  let access = true;
  const value = () => ({ device: { ...identity, name: "Fixture", capabilities: ["local-commands-v1" as const] },
    presence: { presenceRequired: access, reachableUntil: access ? new Date(Date.now()+65_000).toISOString() : null }, hasRequests: false, checkedAt: new Date().toISOString() });
  vi.spyOn(devices, "openStream").mockResolvedValue({ streamId: "stream", leased: true, checkedAt: new Date().toISOString() });
  vi.spyOn(devices, "closeStream").mockResolvedValue();
  const snapshot = vi.spyOn(devices, "snapshot").mockImplementation(async () => value());
  const lease = { acquire: vi.fn(async () => "lease"), orphan: vi.fn(), hold: vi.fn(() => ({ confirm: vi.fn(), release: vi.fn() })) };
  const signals = { start: async () => {}, healthy: () => true, delivering: () => true, wait: waits.wait.bind(waits),
    deviceChanges: () => () => {}, sessionChanged: () => () => {} };
  const messages: Array<{ event: string; data: unknown }> = [];
  const opened = await createDeviceTopic({ devices, signals: signals as unknown as CloudLocalCommandSignals, push: true,
    presenceLease: lease as unknown as ProcessLease, tokenHandoff: true, requests: { machineTargets } as CloudLocalCommands }, { gate: new DeviceTopicGate(3, 0), ...(heartbeat ? { heartbeat: true } : {}) })
    .open({ topic: "device", device: identity }, { user: () => user, message: (event, data) => { messages.push({ event, data }); }, end: () => {} });
  if (!("stop" in opened)) throw new Error("ended");
  stops.push(() => opened.stop());
  snapshot.mockClear();
  return { opened, snapshot, messages, loseAccess: () => { access = false; } };
}

describe("the device topic's heartbeat (CLOUD_V2_DEVICE_TOPIC_HEARTBEAT)", () => {
  it("offers device-socket-liveness-v1 and rereads a held stream every 30 minutes instead of 10", async () => {
    const t = await held(true);
    expect(t.opened.features).toEqual([DEVICE_SOCKET_LIVENESS_FEATURE]);
    await vi.advanceTimersByTimeAsync(30 * 60_000 - 1);
    expect(t.snapshot).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(t.snapshot).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(t.snapshot).toHaveBeenCalledTimes(2);
  });

  it("tells the Mac of an access change no hint covers (a Hold, an entitlement or a connection's window) within 30 minutes", async () => {
    const t = await held(true);
    await vi.advanceTimersByTimeAsync(60_000);
    t.loseAccess();
    await vi.advanceTimersByTimeAsync(29 * 60_000);
    expect(t.messages.filter(message => message.event === "heartbeat").at(-1)?.data).toMatchObject({ presence: { presenceRequired: false } });
  });

  it("names device-may-have-run-v1 beside it where paired computers run commands", async () => {
    expect((await held(true, true)).opened.features).toEqual([DEVICE_SOCKET_LIVENESS_FEATURE, "device-may-have-run-v1"]);
    expect((await held(false, true)).opened.features).toEqual(["device-may-have-run-v1"]);
  });

  it("without it, offers nothing and keeps the ten-minute safety read", async () => {
    const t = await held(false);
    expect(t.opened.features).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(t.snapshot).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(t.snapshot).toHaveBeenCalledTimes(3);
  });
});
