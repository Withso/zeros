import { EventEmitter } from "node:events";
import type pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PostgresSecurityEventBroker, PUBLISHER_READER_GRACE_MS, SecurityEventPublisher, waitForSecurityEventWake, SECURITY_STREAM_SCOPE_CHANNEL, securityEventScope } from "./security-events.js";

function fixture(query = vi.fn(async (_sql: string) => ({ rows: [] }))) {
  const client = Object.assign(new EventEmitter(), { query, release: vi.fn() });
  const connect = vi.fn(async () => client);
  const pool = { connect } as unknown as pg.Pool;
  return { client, connect, broker: new PostgresSecurityEventBroker(pool) };
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it("keeps an empty security outbox quiet for sixty seconds and wakes on a change", async () => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
  let pending = false;
  const query = vi.fn(async (sql: string) => {
    if (sql.includes(" AS delay_ms")) return { rows: [{ delay_ms: pending ? 0 : null }], rowCount: 1 };
    const published = pending && sql.includes("UPDATE security_events e SET delivery_sequence");
    if (published) pending = false;
    return { rows: [], rowCount: published ? 1 : 0 };
  });
  const client = { query, release: vi.fn() };
  const publisher = new SecurityEventPublisher({ connect: async () => client } as unknown as pg.Pool);
  const stop = publisher.start();
  try {
    await vi.advanceTimersByTimeAsync(0);
    const initial = query.mock.calls.length;
    expect(initial).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(query).toHaveBeenCalledTimes(initial);
    await vi.advanceTimersByTimeAsync(1);
    expect(query.mock.calls.length).toBeGreaterThan(initial);
    pending = true;
    publisher.notify();
    // Readers in this process get the grace to publish it first; none did, so the publisher does.
    await vi.advanceTimersByTimeAsync(PUBLISHER_READER_GRACE_MS - 1);
    expect(pending).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(pending).toBe(false);
  } finally { await stop(); }
});

describe("security event listener lifecycle", () => {
  it("waits sixty seconds when idle and wakes immediately for a notification", async () => {
    vi.useFakeTimers();
    const { client, broker } = fixture();
    await broker.start();
    const wake = vi.fn();
    const waiting = waitForSecurityEventWake(broker, new AbortController().signal, broker.revision()).then(wake);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(wake).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); await waiting;
    expect(wake).toHaveBeenCalledOnce();
    const notified = waitForSecurityEventWake(broker, new AbortController().signal, broker.revision()).then(wake);
    client.emit("notification", { channel: "zeros_security_event" });
    await notified;
    expect(wake).toHaveBeenCalledTimes(2);
    await broker.stop();
  });
  it("wakes catalog replay without repeating authority checks, and wakes both on a gap", async () => {
    const { client, broker } = fixture(), feed = vi.fn(), authority = vi.fn();
    broker.subscribe(feed);
    broker.subscribe(authority, "authority");
    await broker.start();
    const before = broker.revision();
    client.emit("notification", { channel: "zeros_cloud_v2_catalog" });
    expect(feed).toHaveBeenCalledOnce();
    expect(authority).not.toHaveBeenCalled();
    expect(broker.revision()).toBe(before + 1);
    client.emit("notification", { channel: "zeros_security_event" });
    expect(feed).toHaveBeenCalledTimes(2);
    expect(authority).toHaveBeenCalledOnce();
    client.emit("error", new Error("synthetic gap"));
    expect(feed).toHaveBeenCalledTimes(3);
    expect(authority).toHaveBeenCalledTimes(2);
    await broker.stop();
  });

  it("does not lose a notification arriving between replay and waiter subscription", async () => {
    vi.useFakeTimers();
    const { client, broker } = fixture();
    await broker.start();
    const beforeReplay = broker.revision();
    client.emit("notification", { channel: "zeros_security_event" });
    let woke = false;
    const waiting = waitForSecurityEventWake(broker, new AbortController().signal, beforeReplay).then(() => { woke = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(woke).toBe(true);
    await waiting;
    await broker.stop();
  });
  it("never trusts pushes without deliveryProof: healthy while listening, never delivering", async () => {
    const { broker } = fixture();
    expect(broker.healthy()).toBe(false);
    await broker.start();
    expect(broker.healthy()).toBe(true);
    expect(broker.delivering()).toBe(false);
  });

  it("discards the checked-out connection after LISTEN fails", async () => {
    const { client, broker } = fixture(
      vi.fn(async () => {
        throw new Error("LISTEN failed");
      }),
    );
    await expect(broker.start()).rejects.toThrow("LISTEN failed");
    expect(client.release).toHaveBeenCalledExactlyOnceWith(true);
    expect(broker.healthy()).toBe(false);
    await broker.stop();
  });

  it("releases a failed listener exactly once and wakes subscribers", async () => {
    const { client, broker } = fixture();
    const wake = vi.fn();
    broker.subscribe(wake);
    await broker.start();
    client.emit("error", new Error("failover"));
    expect(broker.healthy()).toBe(false);
    expect(client.release).toHaveBeenCalledExactlyOnceWith(true);
    expect(wake).toHaveBeenCalledOnce();
    await broker.stop();
    expect(client.release).toHaveBeenCalledOnce();
  });

  it("does not publish a listener when stop races the LISTEN acknowledgement", async () => {
    let acknowledge!: () => void;
    const query = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        acknowledge = resolve;
      });
      return { rows: [] };
    });
    const { client, broker } = fixture(query);
    const starting = broker.start();
    await vi.waitFor(() => expect(query).toHaveBeenCalledOnce());
    const stopping = broker.stop();
    acknowledge();
    await starting;
    expect(broker.healthy()).toBe(false);
    await stopping;
    expect(client.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("cannot acquire another connection after stopping", async () => {
    const { connect, broker } = fixture();
    await broker.stop();
    await broker.start();
    expect(connect).not.toHaveBeenCalled();
  });

  it("retires a continuously checked-out listener before the provider lifetime limit", async () => {
    vi.useFakeTimers();
    const { client, broker } = fixture();
    const wake = vi.fn();
    broker.subscribe(wake);
    await broker.start();
    await vi.advanceTimersByTimeAsync(23 * 60 * 60_000);
    expect(broker.healthy()).toBe(false);
    expect(client.release).toHaveBeenCalledExactlyOnceWith(true);
    expect(wake).toHaveBeenCalledOnce();
    await broker.stop();
  });
});

describe("organization-scoped catalog wakes", () => {
  const A = "0b0e5b8e-6a59-4d39-9a43-1c3bd6a1d0a1", B = "4f6c3c1e-2f7e-4c1b-8c55-7d1f0f0b9b02";
  const ALICE = "9d0b6a52-1f0e-4f0f-a2a4-5d3c1b7e8f01", BOB = "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
  const within = (organization: string, user = organization === A ? ALICE : BOB) => ({ organizations: new Set([organization]), user });
  it("wakes only the streams of the catalog notice's organization, and every stream for an unscoped subscriber", async () => {
    const { client, broker } = fixture(), a = vi.fn(), b = vi.fn(), unscoped = vi.fn(), authority = vi.fn();
    broker.subscribe(a, "all", within(A));
    broker.subscribe(b, "all", within(B));
    broker.subscribe(unscoped);
    broker.subscribe(authority, "authority");
    await broker.start();
    const before = broker.revision();
    client.emit("notification", { channel: "zeros_cloud_v2_catalog", payload: `7:${A}` });
    expect([a.mock.calls.length, b.mock.calls.length, unscoped.mock.calls.length, authority.mock.calls.length]).toEqual([1, 0, 1, 0]);
    expect(broker.wokeSince(before, within(A))).toBe(true);
    expect(broker.wokeSince(before, within(B))).toBe(false);
    expect(broker.wokeSince(before)).toBe(true);
    await broker.stop();
  });

  it("wakes every stream for a legacy or unparseable catalog payload, a security notice and a disconnect", async () => {
    const { client, broker } = fixture(), a = vi.fn(), b = vi.fn();
    broker.subscribe(a, "all", within(A));
    broker.subscribe(b, "all", within(B));
    await broker.start();
    for (const payload of ["8", `9:${A.toUpperCase()}x`, "", undefined]) {
      const before = broker.revision();
      client.emit("notification", { channel: "zeros_cloud_v2_catalog", payload });
      expect(broker.wokeSince(before, within(B))).toBe(true);
    }
    expect([a.mock.calls.length, b.mock.calls.length]).toEqual([4, 4]);
    client.emit("notification", { channel: "zeros_security_event", payload: "" });
    expect([a.mock.calls.length, b.mock.calls.length]).toEqual([5, 5]);
    client.emit("error", new Error("gap"));
    expect([a.mock.calls.length, b.mock.calls.length]).toEqual([6, 6]);
    await broker.stop();
  });

  it("a scoped wait ignores another organization's notice, including one before it subscribed", async () => {
    vi.useFakeTimers();
    const { client, broker } = fixture();
    await broker.start();
    const before = broker.revision();
    client.emit("notification", { channel: "zeros_cloud_v2_catalog", payload: `1:${B}` });
    let woke = false;
    const waiting = waitForSecurityEventWake(broker, new AbortController().signal, before, 60_000, within(A)).then(() => { woke = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(woke).toBe(false);
    client.emit("notification", { channel: "zeros_cloud_v2_catalog", payload: `2:${B}` });
    await vi.advanceTimersByTimeAsync(0);
    expect(woke).toBe(false);
    client.emit("notification", { channel: "zeros_cloud_v2_catalog", payload: `3:${A}` });
    await waiting;
    expect(woke).toBe(true);
    const missed = broker.revision();
    client.emit("notification", { channel: "zeros_cloud_v2_catalog", payload: `4:${A}` });
    await waitForSecurityEventWake(broker, new AbortController().signal, missed, 60_000, within(A));
    await broker.stop();
  });

  it("a scope hint wakes only that person's account streams; an unparseable one wakes every account stream and never authority", async () => {
    const { client, broker } = fixture(), a = vi.fn(), b = vi.fn(), authority = vi.fn();
    broker.subscribe(a, "all", within(A));
    broker.subscribe(b, "all", within(B));
    broker.subscribe(authority, "authority");
    await broker.start();
    const before = broker.revision();
    client.emit("notification", { channel: SECURITY_STREAM_SCOPE_CHANNEL, payload: BOB });
    expect([a.mock.calls.length, b.mock.calls.length, authority.mock.calls.length]).toEqual([0, 1, 0]);
    expect(broker.wokeSince(before, within(A))).toBe(false);
    expect(broker.wokeSince(before, within(B))).toBe(true);
    // A stream that subscribed before learning its organizations still has its person.
    expect(broker.wokeSince(before, { organizations: new Set(), user: BOB })).toBe(true);
    for (const payload of ["", "not-a-user", undefined]) client.emit("notification", { channel: SECURITY_STREAM_SCOPE_CHANNEL, payload });
    expect([a.mock.calls.length, b.mock.calls.length, authority.mock.calls.length]).toEqual([3, 4, 0]);
    await broker.stop();
  });
});

describe("securityEventScope", () => {
  const org = "11111111-1111-4111-8111-111111111111", person = "22222222-2222-4222-8222-222222222222";
  it("reads the person and organization a notice names", () => {
    expect(securityEventScope(`42:u:${person}`)).toEqual({ organizations: [], people: [person] });
    expect(securityEventScope(`42:o:${org}`)).toEqual({ organizations: [org], people: [] });
    expect(securityEventScope(`42:o:${org}:u:${person}`)).toEqual({ organizations: [org], people: [person] });
  });
  it.each([
    ["an account event's bare sequence", "42"], ["the revocation trigger's ''", ""], ["no payload", undefined], ["null", null],
    ["a scope without a sequence", `u:${person}`], ["the person first", `42:u:${person}:o:${org}`], ["an unknown scope", `42:w:${org}`],
    ["an uppercase id", "42:u:AAAAAAAA-2222-4222-8222-22222222222B"], ["a truncated id", `42:u:${person.slice(0, 35)}`], ["trailing text", `42:u:${person}:`],
    ["two people", `42:u:${person}:u:${person}`], ["a catalog payload", `42:${org}`], ["an overlong sequence", `${"9".repeat(20)}:u:${person}`],
  ])("%s is unscoped: every stream wakes", (_name, payload) => {
    expect(securityEventScope(payload)).toBeNull();
  });
});
