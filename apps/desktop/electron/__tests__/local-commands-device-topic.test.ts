import { describe, expect, it, vi } from "vitest";
import type { LocalCommandDevice } from "@zeros/protocol/local-commands";
import type { AccountStreamTopicHandler } from "../cloud-account-stream/topics";
import type { DeviceEvent } from "../local-commands/control";
import { DEVICE_TOPIC_COOL_OFFS_MS, deviceTopicEvents } from "../local-commands/device-topic";
import { AccountStreamTopics } from "../cloud-account-stream/topics";

const device: LocalCommandDevice = { deviceId: "00000000-0000-4000-8000-000000000001", registrationId: "00000000-0000-4000-8000-000000000002",
  instanceId: "00000000-0000-4000-8000-000000000003", name: "Fixture Mac", capabilities: ["local-commands-v1"] };
const presence = { presenceRequired: true, reachableUntil: null };
const ready = { deviceId: device.deviceId, registrationId: device.registrationId, instanceId: device.instanceId, presence, heartbeatIntervalMs: 25_000 };
const routeEvent: DeviceEvent = { event: "ready", data: { ...ready, heartbeatIntervalMs: 300_000 } };

function harness() {
  let session: string | null = "account:session-1", clock = 0;
  const registrations: Array<{ handler: AccountStreamTopicHandler; close: ReturnType<typeof vi.fn> }> = [];
  const routes: AbortSignal[] = [];
  const lines: string[] = [];
  const events = deviceTopicEvents({
    topic: (_name, handler) => { const close = vi.fn(); registrations.push({ handler, close }); return { close }; },
    route: async function* (_device, signal) { routes.push(signal); yield routeEvent; },
    session: () => session, now: () => clock, log: line => { lines.push(line); },
  });
  /** One channel-loop connection: its events until it ends. */
  const connect = () => {
    const controller = new AbortController(), seen: DeviceEvent[] = [];
    let done = false;
    const run = (async () => { for await (const event of events(device, controller.signal)) seen.push(event); done = true; })();
    return { seen, run, abort: () => controller.abort(), get done() { return done; } };
  };
  const last = () => registrations.at(-1)!;
  return { connect, registrations, routes, lines, last, signIn: (next: string | null) => { session = next; }, advance: (ms: number) => { clock += ms; } };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

describe("device events over the account stream's device topic", () => {
  it("delivers the topic's ready and events without opening the route, and ends when the topic is interrupted", async () => {
    const h = harness(), c = h.connect();
    await settle();
    expect(h.registrations).toHaveLength(1);
    expect(h.last().handler.request()).toEqual({ topic: "device", device: { deviceId: device.deviceId, registrationId: device.registrationId,
      instanceId: device.instanceId }, options: { syncWanted: true, syncHints: true, heldHeartbeat: true, notifyTurnKey: true } });
    h.last().handler.subscribed(ready);
    h.last().handler.message("presence", { presenceRequired: false, reachableUntil: null });
    h.last().handler.message("sync", {});
    await settle();
    expect(c.seen).toEqual([{ event: "ready", data: ready }, { event: "presence", data: { presenceRequired: false, reachableUntil: null } },
      { event: "sync", data: {} }]);
    expect(c.done).toBe(false);
    h.last().handler.interrupted("socket");
    await c.run;
    expect(h.last().close).toHaveBeenCalledOnce();
    expect(h.routes).toEqual([]);
  });

  it("marks the ready socket-live only where the topic offers device-socket-liveness-v1", async () => {
    const h = harness(), offered = h.connect();
    await settle();
    h.last().handler.subscribed(ready, ["device-socket-liveness-v1", "a-later-feature"]);
    await settle();
    expect(offered.seen).toEqual([{ event: "ready", data: ready, socketLiveness: true }]);
    h.last().handler.subscribed(ready, ["device-may-have-run-v1"]);
    await settle();
    expect(offered.seen[1]).toEqual({ event: "ready", data: ready, mayHaveRun: true });
    offered.abort(); await offered.run;
    const plain = h.connect();
    await settle();
    h.last().handler.subscribed(ready, []);
    await settle();
    expect(plain.seen).toEqual([{ event: "ready", data: ready }]);
    plain.abort(); await plain.run;
  });

  it("drops an event the route would not send, and anything before ready", async () => {
    const h = harness(), c = h.connect();
    await settle();
    h.last().handler.message("presence", presence);
    h.last().handler.subscribed(ready);
    h.last().handler.message("presence", { presenceRequired: "yes" });
    h.last().handler.message("unknown", {});
    h.last().handler.message("revoked", { code: "session_revoked" });
    await settle();
    expect(c.seen).toEqual([{ event: "ready", data: ready }, { event: "revoked", data: { code: "session_revoked" } }]);
    c.abort(); await c.run;
  });

  it("ends a connection whose ready does not parse, so the loop reconnects", async () => {
    const h = harness(), c = h.connect();
    await settle();
    h.last().handler.subscribed({ deviceId: "not-a-uuid" });
    await c.run;
    expect(c.seen).toEqual([]);
    expect(h.routes).toEqual([]);
  });

  it.each(["not_offered", "not_served", "ended_repeatedly"] as const)(
    "after fallback %s, uses the route now and for the rest of the session", async reason => {
      const h = harness(), c = h.connect();
      await settle();
      h.last().handler.fallback(reason);
      await c.run;
      expect(c.seen).toEqual([routeEvent]);
      expect(h.lines).toEqual([`device events from the route reason=${reason}`]);
      await h.connect().run;
      expect(h.registrations).toHaveLength(1);
      expect(h.routes).toHaveLength(2);
      // A new sign-in asks for the topic again.
      h.signIn("account:session-2");
      const next = h.connect();
      await settle();
      expect(h.registrations).toHaveLength(2);
      next.abort(); await next.run;
    });

  it("registers route-first, so no connection waits for a socket", async () => {
    const options: unknown[] = [];
    const events = deviceTopicEvents({ topic: (_name, handler, option) => { options.push(option); handler.fallback("socket"); return { close: vi.fn() }; },
      route: async function* () { yield routeEvent; }, session: () => "account:session-1", log: () => {} });
    const seen: DeviceEvent[] = [];
    for await (const event of events(device, new AbortController().signal)) seen.push(event);
    expect(options).toEqual([{ routeFirst: true }]);
    expect(seen).toEqual([routeEvent]);
  });

  it.each(["socket", "unready"] as const)("after fallback %s (not ready), uses the route for 5 minutes, then asks again", async reason => {
    const h = harness(), c = h.connect();
    await settle();
    h.last().handler.fallback(reason);
    await c.run;
    expect(c.seen).toEqual([routeEvent]);
    h.advance(DEVICE_TOPIC_COOL_OFFS_MS[0] - 1);
    // A reopen inside the cool-off (a token's end, a dropped socket) goes straight to the route.
    await h.connect().run;
    expect(h.registrations).toHaveLength(1);
    expect(h.routes).toHaveLength(2);
    h.advance(1);
    const next = h.connect();
    await settle();
    expect(h.registrations).toHaveLength(2);
    next.abort(); await next.run;
  });

  it("escalates the cool-off for a subscribe left unanswered, 5 then 15 then 60 minutes, until a ready", async () => {
    const h = harness();
    const unanswered = async () => {
      const before = h.registrations.length, c = h.connect();
      await settle();
      expect(h.registrations).toHaveLength(before + 1);
      h.last().handler.fallback("subscribe"); await c.run;
    };
    const asksAfter = async (ms: number) => {
      const before = h.registrations.length;
      h.advance(ms - 1); await h.connect().run;
      expect(h.registrations).toHaveLength(before);
      h.advance(1);
    };
    await unanswered(); await asksAfter(5 * 60_000);
    await unanswered(); await asksAfter(15 * 60_000);
    await unanswered(); await asksAfter(60 * 60_000);
    await unanswered(); await asksAfter(60 * 60_000);
    // A ready resets it.
    const c = h.connect(); await settle();
    h.last().handler.subscribed(ready);
    await settle();
    h.last().handler.interrupted("ended"); c.abort(); await c.run;
    await unanswered(); await asksAfter(5 * 60_000);
    await unanswered();
  });

  it.each(["revoked", "stopped"] as const)("after fallback %s, asks for the topic again at the next connection", async reason => {
    const h = harness(), c = h.connect();
    await settle();
    h.last().handler.fallback(reason);
    await c.run;
    const next = h.connect();
    await settle();
    expect(h.registrations).toHaveLength(2);
    next.abort(); await next.run;
  });

  it("falls back during the registration itself, on a socket known not to offer topics", async () => {
    const h = harness();
    const events = deviceTopicEvents({ topic: (_name, handler) => { handler.fallback("not_offered"); return { close: vi.fn() }; },
      route: async function* () { yield routeEvent; }, session: () => "account:session", log: () => undefined });
    const seen: DeviceEvent[] = [];
    for await (const event of events(device, new AbortController().signal)) seen.push(event);
    expect(seen).toEqual([routeEvent]);
    expect(h.routes).toEqual([]);
  });

  it("uses the route once when no account stream is offered yet, and asks for the topic on the next connection", async () => {
    const h = harness(), c = h.connect();
    await settle();
    h.last().handler.fallback("stopped");
    await c.run;
    expect(c.seen).toEqual([routeEvent]);
    const next = h.connect();
    await settle();
    expect(h.registrations).toHaveLength(2);
    next.abort(); await next.run;
  });

  it("asks the route once when revoked before ready, and not after ready, where the revoked event was delivered", async () => {
    const h = harness(), before = h.connect();
    await settle();
    // As AccountStreamTopics reports a revoked answer to the subscribe.
    h.last().handler.interrupted("ended");
    h.last().handler.fallback("revoked");
    await before.run;
    expect(before.seen).toEqual([routeEvent]);
    const after = h.connect();
    await settle();
    expect(h.registrations).toHaveLength(2);
    h.last().handler.subscribed(ready);
    h.last().handler.message("revoked", { code: "device_registration_changed" });
    h.last().handler.interrupted("ended");
    h.last().handler.fallback("revoked");
    await after.run;
    expect(after.seen.map(event => event.event)).toEqual(["ready", "revoked"]);
    expect(h.routes).toHaveLength(1);
    expect(h.lines).toEqual([]);
  });

  it("after a revocation past ready (a refused session, 4001), asks the route on the next connection only", async () => {
    const h = harness(), c = h.connect();
    await settle();
    h.last().handler.subscribed(ready);
    h.last().handler.interrupted("socket");
    h.last().handler.fallback("revoked");
    await c.run;
    expect(h.routes).toHaveLength(0);
    await h.connect().run;
    expect(h.routes).toHaveLength(1);
    expect(h.registrations).toHaveLength(1);
    const later = h.connect();
    await settle();
    expect(h.registrations).toHaveLength(2);
    later.abort(); await later.run;
  });

  it("keeps a connection whose topic was interrupted before ready, as the topic subscribes again by itself", async () => {
    const h = harness(), c = h.connect();
    await settle();
    h.last().handler.interrupted("socket");
    h.last().handler.interrupted("ended");
    await settle();
    expect(c.done).toBe(false);
    h.last().handler.subscribed(ready);
    await settle();
    expect(c.seen).toEqual([{ event: "ready", data: ready }]);
    expect(h.registrations).toHaveLength(1);
    c.abort(); await c.run;
  });

  it("moves the session to the route after three ends within ten minutes, not three spread wider", async () => {
    const h = harness();
    const end = async (gap: number) => {
      h.advance(gap);
      const c = h.connect();
      await settle();
      h.last().handler.subscribed(ready);
      h.last().handler.interrupted("ended");
      await c.run;
    };
    await end(0); await end(6 * 60_000); await end(6 * 60_000);
    expect(h.lines).toEqual([]);
    await end(60_000);
    expect(h.lines).toEqual(["device events from the route reason=ended_repeatedly"]);
    await h.connect().run;
    expect(h.routes).toHaveLength(1);
    expect(h.registrations).toHaveLength(4);
  });

  it("stops at once when the channel loop aborts, closing its registration", async () => {
    const h = harness(), c = h.connect();
    await settle();
    h.last().handler.subscribed(ready);
    await settle();
    c.abort();
    await c.run;
    expect(h.last().close).toHaveBeenCalledOnce();
    expect(h.routes).toEqual([]);
  });
});

describe("device events with the real topic registry, on a virtual clock", () => {
  /** The registry over a fake socket, the adapter over the registry, and when each connection got its first event. */
  function wired() {
    vi.useFakeTimers();
    let sent: Array<Record<string, unknown>> = [], socket = true;
    const topics = new AccountStreamTopics({ set: (run, ms) => setTimeout(run, ms), clear: timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
      now: () => Date.now(), random: () => 0.5, started: () => true, send: frame => { if (!socket) return false; sent.push(frame); return true; }, log: () => {} });
    const routes: number[] = [];
    const events = deviceTopicEvents({ topic: (name, handler, options) => topics.add(name, handler, options),
      route: async function* () { routes.push(Date.now()); yield routeEvent; }, session: () => "account:session-1", log: () => {} });
    const connect = () => {
      const controller = new AbortController(), started = Date.now(), seen: number[] = [];
      const run = (async () => { for await (const _event of events(device, controller.signal)) seen.push(Date.now() - started); })();
      return { seen, run, abort: () => controller.abort() };
    };
    const lastSubscribe = () => sent.filter(frame => frame.type === "topic.subscribe").at(-1)!;
    return { topics, routes, connect, lastSubscribe, drop: () => { socket = false; topics.dropped(); }, reset: () => { sent = []; } };
  }

  it.each([
    ["the topic ends signals_unhealthy before its first ready", (w: ReturnType<typeof wired>) => w.topics.frame({ type: "topic.ended", id: String(w.lastSubscribe().id), topic: "device", code: "signals_unhealthy" })],
    ["the socket drops while it subscribes", (w: ReturnType<typeof wired>) => w.drop()],
  ] as const)("goes to the route with no gap over 1 s when %s", async (_name, fail) => {
    const w = wired();
    try {
      w.topics.ready(true);
      const c = w.connect();
      await vi.advanceTimersByTimeAsync(300);
      fail(w);
      await vi.advanceTimersByTimeAsync(10);
      await c.run;
      expect(c.seen).toHaveLength(1);
      expect(c.seen[0]).toBeLessThanOrEqual(1_000);
    } finally { vi.useRealTimers(); }
  });

  it("uses the route at once with no ready socket", async () => {
    const w = wired();
    try {
      const c = w.connect();
      await vi.advanceTimersByTimeAsync(10);
      await c.run;
      expect(c.seen).toEqual([0]);
    } finally { vi.useRealTimers(); }
  });
});
