import { EventEmitter } from "node:events";
import type pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PostgresSecurityEventBroker } from "./security-events.js";
import { startWorkerNotifications } from "./worker-notifications.js";
import { DELIVERY_PROOF_CHANNEL, postgresNotificationSubscription } from "./postgres-notifications.js";
import { sql } from "./sql-fragment.js";
import { observeTransactionTiming } from "./request-timing.js";

const organization = "11111111-1111-4111-8111-111111111111";
function client() {
  return Object.assign(new EventEmitter(), { query: vi.fn(async (_sql: string) => ({ rows: [] })), release: vi.fn() });
}
function fixture() {
  vi.useFakeTimers();
  const clients: ReturnType<typeof client>[] = [];
  const connect = vi.fn(async () => { const next = client(); clients.push(next); return next; });
  const pool = { connect } as unknown as pg.Pool;
  const broker = new PostgresSecurityEventBroker(pool), security = vi.fn();
  broker.subscribe(security);
  const workos = vi.fn(), sweep = vi.fn(), warn = vi.fn();
  const stopWorker = startWorkerNotifications(pool, { workos, security: sweep }, { warn });
  const stop = async () => { await Promise.all([stopWorker(), broker.stop()]); };
  return { clients, connect, pool, broker, security, workos, sweep, warn, stopWorker, stop };
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("shared PostgreSQL notifications", () => {
  it("does not evict healthy shared LISTEN consumers at the query pool's ten-minute lifetime", async () => {
    const f = fixture();
    try {
      await f.broker.start();
      await vi.advanceTimersByTimeAsync(0);
      f.workos.mockClear(); f.warn.mockClear();
      const statements = f.clients[0]!.query.mock.calls.length;
      await vi.advanceTimersByTimeAsync(10 * 60_000 + 1_000);
      expect(f.connect).toHaveBeenCalledOnce();
      expect(f.clients[0]!.release).not.toHaveBeenCalled();
      expect(f.broker.healthy()).toBe(true);
      expect(f.workos).not.toHaveBeenCalled();
      expect(f.warn).not.toHaveBeenCalled();
      expect(f.clients[0]!.query).toHaveBeenCalledTimes(statements);
    } finally { await f.stop(); }
  });

  it("still retires the held session before 24 hours and replays once on its replacement", async () => {
    vi.useFakeTimers();
    const first = client(), replacement = client(), ready = vi.fn(), unavailable = vi.fn();
    const connect = vi.fn().mockResolvedValueOnce(first).mockResolvedValue(replacement);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const subscription = postgresNotificationSubscription({ connect } as unknown as pg.Pool, {
      channels: ["test_hint"], onNotification: vi.fn(), onReady: ready, onUnavailable: unavailable,
    });
    try {
      await subscription.start(); info.mockClear();
      await vi.advanceTimersByTimeAsync(23 * 60 * 60_000 - 1);
      expect(first.release).not.toHaveBeenCalled();
      expect(first.query).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(first.release).toHaveBeenCalledExactlyOnceWith(true);
      expect(unavailable).toHaveBeenCalledOnce();
      expect(subscription.healthy()).toBe(false);
      expect(info).toHaveBeenCalledExactlyOnceWith("[database] notification listener rotating at lifetime limit");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(connect).toHaveBeenCalledTimes(2);
      expect(subscription.healthy()).toBe(true);
      expect(ready).toHaveBeenCalledTimes(2);
      expect(info).toHaveBeenLastCalledWith("[database] notification listener restored");
    } finally { await subscription.stop(); }
    expect(replacement.release).toHaveBeenCalledExactlyOnceWith(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("announces recovery only after all renewed LISTEN acknowledgements, without a reconnect storm", async () => {
    const f = fixture(), info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      await f.broker.start();
      await vi.advanceTimersByTimeAsync(0);
      info.mockClear(); f.workos.mockClear(); const old = f.clients[0]!;
      old.emit("error", new Error("synthetic private idle close")); old.emit("end");
      f.connect.mockRejectedValueOnce(new Error("synthetic private reconnect failure"));
      await vi.advanceTimersByTimeAsync(999);
      expect(f.connect).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(f.connect).toHaveBeenCalledTimes(2);
      expect(info).not.toHaveBeenCalled();
      let acknowledge!: () => void;
      const renewed = client();
      renewed.query.mockImplementationOnce(() => new Promise(resolve => { acknowledge = () => resolve({ rows: [] }); }));
      f.connect.mockImplementationOnce(async () => { f.clients.push(renewed); return renewed; });
      await vi.advanceTimersByTimeAsync(1_999);
      expect(f.connect).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.connect).toHaveBeenCalledTimes(3);
      expect(info).not.toHaveBeenCalled();
      expect(f.workos).not.toHaveBeenCalled();
      acknowledge();
      await vi.advanceTimersByTimeAsync(0);
      expect(info).toHaveBeenCalledExactlyOnceWith("[database] notification listener restored");
      expect(f.workos).toHaveBeenCalledOnce();
      expect(f.broker.healthy()).toBe(false);
      old.emit("error", new Error("synthetic late socket error"));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(f.connect).toHaveBeenCalledTimes(3);
      expect(info).toHaveBeenCalledTimes(1);
      expect(old.release).toHaveBeenCalledExactlyOnceWith(true);
    } finally { await f.stop(); }
  });

  it("serves all remaining consumers through one checked-out connection", async () => {
    const f = fixture();
    try {
      await f.broker.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.connect).toHaveBeenCalledTimes(1);
      const sql = f.clients[0]!.query.mock.calls.map(([text]) => text).join("; ");
      for (const channel of ["zeros_account_maintenance_work", "zeros_security_event", "zeros_security_publication_work"]) {
        expect(sql).toContain(`LISTEN ${channel}`);
      }
      expect(f.broker.healthy()).toBe(true);
      expect(f.workos).toHaveBeenCalledOnce();
    } finally { await f.stop(); }
    expect(f.clients[0]!.release).toHaveBeenCalledExactlyOnceWith(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("routes only the matching hints and keeps the other consumers alive when one stops", async () => {
    const f = fixture();
    try {
      await f.broker.start();
      await vi.advanceTimersByTimeAsync(0);
      f.workos.mockClear(); f.sweep.mockClear(); f.security.mockClear();
      const connection = f.clients[0]!;
      connection.emit("notification", { channel: "zeros_account_maintenance_work", payload: "private" });
      connection.emit("notification", { channel: "zeros_security_publication_work", payload: "invalid" });
      connection.emit("notification", { channel: "unknown", payload: "" });
      expect(f.workos).not.toHaveBeenCalled();
      expect(f.sweep).not.toHaveBeenCalled();
      expect(f.security).not.toHaveBeenCalled();
      connection.emit("notification", { channel: "zeros_account_maintenance_work", payload: "" });
      connection.emit("notification", { channel: "zeros_security_publication_work", payload: "" });
      connection.emit("notification", { channel: "zeros_security_event", payload: "" });
      expect(f.workos).toHaveBeenCalledOnce();
      expect(f.sweep).toHaveBeenCalledOnce();
      expect(f.security).toHaveBeenCalledOnce();
      await f.stopWorker();
      expect(connection.release).not.toHaveBeenCalled();
      connection.emit("notification", { channel: "zeros_account_maintenance_work", payload: "" });
      connection.emit("notification", { channel: "zeros_security_event", payload: "" });
      expect(f.workos).toHaveBeenCalledOnce();
      expect(f.security).toHaveBeenCalledTimes(2);
    } finally { await f.stop(); }
  });

  it("repairs every durable queue after disconnect, but leaves security streams unhealthy until explicitly restarted", async () => {
    const f = fixture();
    try {
      await f.broker.start();
      await vi.advanceTimersByTimeAsync(0);
      f.workos.mockClear(); f.sweep.mockClear(); f.security.mockClear();
      f.clients[0]!.emit("error", new Error("synthetic disconnect"));
      expect(f.broker.healthy()).toBe(false);
      expect(f.security).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(f.connect).toHaveBeenCalledTimes(2);
      expect(f.workos).toHaveBeenCalledOnce();
      expect(f.sweep).toHaveBeenCalledOnce();
      expect(f.broker.healthy()).toBe(false);
      await f.broker.start();
      expect(f.broker.healthy()).toBe(true);
      expect(f.connect).toHaveBeenCalledTimes(2);
    } finally { await f.stop(); }
  });

  it("joins an already listening security session without acquiring a second connection", async () => {
    vi.useFakeTimers();
    const connection = client(), connect = vi.fn(async () => connection), wake = vi.fn();
    const pool = { connect } as unknown as pg.Pool;
    const broker = new PostgresSecurityEventBroker(pool);
    await broker.start();
    const stopWorker = startWorkerNotifications(pool, { workos: wake });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(connect).toHaveBeenCalledOnce();
      expect(wake).toHaveBeenCalledOnce();
      await broker.stop();
      expect(connection.release).not.toHaveBeenCalled();
      connection.emit("notification", { channel: "zeros_account_maintenance_work", payload: "" });
      expect(wake).toHaveBeenCalledTimes(2);
    } finally { await stopWorker(); await broker.stop(); }
    expect(connection.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("does not hold an explicit security reconnect behind the worker backoff timer", async () => {
    const f = fixture();
    try {
      await f.broker.start();
      await vi.advanceTimersByTimeAsync(0);
      f.clients[0]!.emit("end");
      const starting = f.broker.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.broker.healthy()).toBe(true);
      expect(f.connect).toHaveBeenCalledTimes(2);
      await starting;
    } finally { await f.stop(); }
  });

  it("fails initial callers once and repairs automatic consumers after a failed LISTEN", async () => {
    const f = fixture();
    const failed = client();
    failed.query.mockRejectedValueOnce(new Error("synthetic private driver detail"));
    f.connect.mockImplementationOnce(async () => { f.clients.push(failed); return failed; });
    try {
      await expect(f.broker.start()).rejects.toThrow("synthetic private driver detail");
      await vi.advanceTimersByTimeAsync(0);
      expect(failed.release).toHaveBeenCalledExactlyOnceWith(true);
      expect(f.security).toHaveBeenCalledOnce();
      expect(f.warn).toHaveBeenCalledOnce();
      expect(JSON.stringify(f.warn.mock.calls)).not.toContain("private");
      expect(f.broker.healthy()).toBe(false);
      f.sweep.mockClear();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(f.connect).toHaveBeenCalledTimes(2);
      expect(f.workos).toHaveBeenCalledOnce();
      expect(f.sweep).toHaveBeenCalledOnce();
      expect(f.broker.healthy()).toBe(false);
    } finally { await f.stop(); }
  });

  it("keeps listeners for different database pools isolated", async () => {
    const first = client(), second = client(), firstWake = vi.fn(), secondWake = vi.fn();
    const firstSubscription = postgresNotificationSubscription({ connect: async () => first } as unknown as pg.Pool,
      { channels: ["test_hint"], onNotification: firstWake });
    const secondSubscription = postgresNotificationSubscription({ connect: async () => second } as unknown as pg.Pool,
      { channels: ["test_hint"], onNotification: secondWake });
    try {
      await Promise.all([firstSubscription.start(), secondSubscription.start()]);
      first.emit("notification", { channel: "test_hint", payload: "" });
      expect(firstWake).toHaveBeenCalledOnce();
      expect(secondWake).not.toHaveBeenCalled();
      await firstSubscription.stop();
      expect(second.release).not.toHaveBeenCalled();
      second.emit("notification", { channel: "test_hint", payload: "" });
      expect(secondWake).toHaveBeenCalledOnce();
    } finally { await Promise.all([firstSubscription.stop(), secondSubscription.stop()]); }
  });

  it("keeps a stopped consumer inert when another channel's LISTEN acknowledgement is delayed", async () => {
    vi.useFakeTimers();
    const connection = client(), pool = { connect: vi.fn(async () => connection) } as unknown as pg.Pool;
    const broker = new PostgresSecurityEventBroker(pool);
    await broker.start();
    let acknowledge!: () => void;
    connection.query.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { acknowledge = resolve; });
      return { rows: [] };
    });
    const wake = vi.fn();
    const stopWorker = startWorkerNotifications(pool, { workos: wake });
    await vi.advanceTimersByTimeAsync(0);
    await stopWorker();
    acknowledge();
    await vi.advanceTimersByTimeAsync(0);
    expect(broker.healthy()).toBe(true);
    expect(wake).not.toHaveBeenCalled();
    connection.emit("notification", { channel: "zeros_account_maintenance_work", payload: "" });
    expect(wake).not.toHaveBeenCalled();
    await broker.stop();
    expect(connection.release).toHaveBeenCalledExactlyOnceWith(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("discards a late acquisition once after every consumer stops, without issuing LISTEN", async () => {
    vi.useFakeTimers();
    let acquire!: (value: ReturnType<typeof client>) => void;
    const connection = client(), connect = vi.fn(() => new Promise<ReturnType<typeof client>>(resolve => { acquire = resolve; }));
    const pool = { connect } as unknown as pg.Pool;
    const workos = vi.fn();
    const stopWorker = startWorkerNotifications(pool, { workos });
    await vi.advanceTimersByTimeAsync(0);
    const stopping = Promise.all([stopWorker()]);
    acquire(connection);
    await stopping;
    expect(connect).toHaveBeenCalledOnce();
    expect(connection.release).toHaveBeenCalledExactlyOnceWith(true);
    expect(connection.query).not.toHaveBeenCalled();
    expect(workos).not.toHaveBeenCalled();

    expect(vi.getTimerCount()).toBe(0);
  });

  it("fans out a notification even if another consumer throws, without logging its error", async () => {
    const connection = client(), pool = { connect: async () => connection } as unknown as pg.Pool;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {}), wake = vi.fn();
    const first = postgresNotificationSubscription(pool, { channels: ["test_hint"],
      onNotification: () => { throw new Error("synthetic private detail"); } });
    const second = postgresNotificationSubscription(pool, { channels: ["test_hint"], onNotification: wake });
    try {
      await Promise.all([first.start(), second.start()]);
      connection.emit("notification", { channel: "test_hint", payload: "synthetic private payload" });
      expect(wake).toHaveBeenCalledOnce();
      expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
      expect(first.healthy()).toBe(true);
      expect(second.healthy()).toBe(true);
    } finally { await Promise.all([first.stop(), second.stop()]); }
  });

  it("rejects non-static SQL identifiers before acquiring a connection", () => {
    const connect = vi.fn(), pool = { connect } as unknown as pg.Pool;
    for (const channel of ["", "test; SELECT 1", "test\nchannel", "quoted\"channel", "a".repeat(64)]) {
      expect(() => postgresNotificationSubscription(pool, { channels: [channel], onNotification: vi.fn() }))
        .toThrow("invalid_database_notification_channel");
    }
    expect(connect).not.toHaveBeenCalled();
  });
});

/** A LISTEN pool and a query pool whose beat reaches the LISTEN session unless it is `deaf` (socket up, nothing heard). */
function proving() {
  vi.useFakeTimers();
  const sessions: ReturnType<typeof client>[] = [];
  const listenPool = { connect: vi.fn(async () => { const next = client(); sessions.push(next); return next; }) } as unknown as pg.Pool;
  const state = { deaf: false, refused: false, beats: [] as string[] };
  const queryPool = { connect: vi.fn(async () => Object.assign(new EventEmitter(), {
    release: vi.fn(),
    query: vi.fn(async (text: string) => {
      if (state.refused) throw new Error("synthetic beat refused");
      const beat = /pg_notify\('zeros_listen_delivery_proof', '([0-9a-f-]{36})'\)/.exec(text);
      if (beat) {
        state.beats.push(text);
        const session = sessions.at(-1)!;
        if (!state.deaf) queueMicrotask(() => session.emit("notification", { channel: DELIVERY_PROOF_CHANNEL, payload: beat[1] }));
      }
      return [{ rows: [] }, { rows: [] }, { rows: [] }, { rows: [{ sent: false, c0: 7, c1: "second" }] }, { rows: [] }];
    }),
  })) } as unknown as pg.Pool;
  return { sessions, listenPool, queryPool, state };
}

describe("deliveryProof", () => {
  it("leaves healthy() and onReady unchanged for a subscription that does not opt in, and sends no beat", async () => {
    const f = proving(), ready = vi.fn();
    const plain = postgresNotificationSubscription(f.listenPool, { channels: ["test_hint"], onNotification: vi.fn(), onReady: ready });
    try {
      await plain.start();
      expect(plain.healthy()).toBe(true);
      expect(plain.listening()).toBe(true);
      expect(ready).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.state.beats).toHaveLength(0);
      expect(f.sessions[0]!.query.mock.calls.join(" ")).not.toContain(DELIVERY_PROOF_CHANNEL);
    } finally { await plain.stop(); }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("is healthy and ready only once its own beat arrives, and ignores another process's", async () => {
    const f = proving(), ready = vi.fn(), hint = vi.fn();
    f.state.deaf = true;
    const proven = postgresNotificationSubscription(f.listenPool, { channels: ["test_hint"], onNotification: hint, onReady: ready,
      deliveryProof: { pool: f.queryPool } });
    try {
      await proven.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.state.beats).toHaveLength(1);
      expect(proven.listening()).toBe(true);
      expect(proven.healthy()).toBe(false);
      expect(ready).not.toHaveBeenCalled();
      f.sessions[0]!.emit("notification", { channel: DELIVERY_PROOF_CHANNEL, payload: "00000000-0000-4000-8000-000000000000" });
      expect(proven.healthy()).toBe(false);
      // Hints still flow while unproven; the proof channel never reaches a consumer.
      f.sessions[0]!.emit("notification", { channel: "test_hint", payload: "" });
      expect(hint).toHaveBeenCalledOnce();
      f.state.deaf = false;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(proven.healthy()).toBe(true);
      expect(ready).toHaveBeenCalledOnce();
      expect(hint).toHaveBeenCalledOnce();
    } finally { await proven.stop(); }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("calls onDisconnect within two intervals of the last beat heard, and onReady to replay when beats return", async () => {
    const f = proving(), ready = vi.fn(), disconnect = vi.fn();
    const proven = postgresNotificationSubscription(f.listenPool, { channels: ["test_hint"], onNotification: vi.fn(), onReady: ready,
      onDisconnect: disconnect, deliveryProof: { pool: f.queryPool } });
    try {
      await proven.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(proven.healthy()).toBe(true);
      f.state.refused = true;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(proven.healthy()).toBe(true);
      expect(disconnect).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(proven.healthy()).toBe(false);
      expect(proven.listening()).toBe(true);
      expect(disconnect).toHaveBeenCalledOnce();
      // A refused beat is the query pool's failure, not deafness: the LISTEN session is kept.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.sessions).toHaveLength(1);
      expect(disconnect).toHaveBeenCalledOnce();
      f.state.refused = false;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(proven.healthy()).toBe(true);
      expect(ready).toHaveBeenCalledTimes(2);
    } finally { await proven.stop(); }
  });

  it("replaces a session that heard and went deaf with its socket up, and is ready again on the new one", async () => {
    const f = proving(), ready = vi.fn(), disconnect = vi.fn(), plainReady = vi.fn();
    vi.spyOn(console, "info").mockImplementation(() => {});
    const proven = postgresNotificationSubscription(f.listenPool, { channels: ["test_hint"], onNotification: vi.fn(), onReady: ready,
      onDisconnect: disconnect, deliveryProof: { pool: f.queryPool } });
    const plain = postgresNotificationSubscription(f.listenPool, { channels: ["test_other"], onNotification: vi.fn(), onReady: plainReady });
    try {
      await Promise.all([proven.start(), plain.start()]);
      await vi.advanceTimersByTimeAsync(0);
      expect(ready).toHaveBeenCalledOnce();
      f.state.deaf = true;
      await vi.advanceTimersByTimeAsync(30_001);
      expect(proven.healthy()).toBe(false);
      expect(disconnect).toHaveBeenCalledOnce();
      expect(f.sessions).toHaveLength(1);
      f.state.deaf = false;
      await vi.advanceTimersByTimeAsync(15_000 + 1_000);
      expect(f.sessions[0]!.release).toHaveBeenCalledExactlyOnceWith(true);
      expect(f.sessions).toHaveLength(2);
      expect(proven.healthy()).toBe(true);
      expect(ready).toHaveBeenCalledTimes(2);
      expect(plainReady).toHaveBeenCalledTimes(2);
    } finally { await Promise.all([proven.stop(), plain.stop()]); }
  });

  it("never replaces a session that has not heard a beat, so a misdirected query pool cannot loop", async () => {
    const f = proving();
    f.state.deaf = true;
    const proven = postgresNotificationSubscription(f.listenPool, { channels: ["test_hint"], onNotification: vi.fn(),
      deliveryProof: { pool: f.queryPool } });
    try {
      await proven.start();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(f.sessions).toHaveLength(1);
      expect(proven.healthy()).toBe(false);
    } finally { await proven.stop(); }
  });

  it("never counts the beat against the request whose start() first asked for it", async () => {
    const f = proving();
    // Real timers: fake ones run every callback in the context of whoever advances them.
    vi.useRealTimers();
    // The listener pool's shared session exists before any request, as composition creates it at startup.
    const plain = postgresNotificationSubscription(f.listenPool, { channels: ["test_other"], onNotification: vi.fn() });
    const proven = postgresNotificationSubscription(f.listenPool, { channels: ["test_hint"], onNotification: vi.fn(),
      deliveryProof: { pool: f.queryPool, intervalMs: 20 } });
    let request = -1;
    try {
      await observeTransactionTiming(async () => {
        await proven.start();
        await new Promise(resolve => setTimeout(resolve, 150));
      }, summary => { request = summary.transactions; });
      expect(f.state.beats.length).toBeGreaterThanOrEqual(4);
      expect(proven.healthy()).toBe(true);
      expect(request).toBe(0);
    } finally { await Promise.all([plain.stop(), proven.stop()]); }
  });

  it("sends one beat per listener pool at the shortest interval asked, carrying every consumer's check", async () => {
    const f = proving(), first = vi.fn(), second = vi.fn();
    const a = postgresNotificationSubscription(f.listenPool, { channels: ["test_a"], onNotification: vi.fn(),
      deliveryProof: { pool: f.queryPool, check: { query: sql`SELECT 7`, result: first } } });
    const b = postgresNotificationSubscription(f.listenPool, { channels: ["test_b"], onNotification: vi.fn(),
      deliveryProof: { pool: f.queryPool, intervalMs: 5_000, check: { query: sql`SELECT 'second'`, result: second } } });
    try {
      await Promise.all([a.start(), b.start()]);
      await vi.advanceTimersByTimeAsync(0);
      const beats = f.state.beats.length;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(f.state.beats.length - beats).toBe(3);
      expect(f.state.beats.at(-1)).toContain("(SELECT 7) AS c0, (SELECT 'second') AS c1");
      expect(first).toHaveBeenLastCalledWith(7);
      expect(second).toHaveBeenLastCalledWith("second");
      expect(a.healthy() && b.healthy()).toBe(true);
      await b.stop();
      const after = f.state.beats.length;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(f.state.beats.length - after).toBe(1);
      expect(a.healthy()).toBe(true);
    } finally { await Promise.all([a.stop(), b.stop()]); }
    expect(vi.getTimerCount()).toBe(0);
  });
});
