import { EventEmitter } from "node:events";
import type pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PostgresSecurityEventBroker } from "./security-events.js";
import { startWorkerNotifications } from "./worker-notifications.js";
import { postgresNotificationSubscription } from "./postgres-notifications.js";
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

/** A LISTEN pool and a query pool. A beat commits and is heard by the session listening when it commits, unless
 * `deaf` (socket up, nothing heard); `refuse` fails that many beats, `refused` every one; `hold` delays commits;
 * `noticeAfterMs` delivers a notice that long after its result. */
function proving() {
  vi.useFakeTimers();
  const sessions: ReturnType<typeof client>[] = [];
  const listenPool = { connect: vi.fn(async () => { const next = client(); sessions.push(next); return next; }) } as unknown as pg.Pool;
  const state = { deaf: false, refuse: 0, refused: false, checkFails: false, noticeAfterMs: -1, hold: undefined as Promise<void> | undefined,
    beats: [] as string[], checks: [] as string[], channel: "" };
  const result = (text: string, rows: unknown[]) => {
    const length = text.includes("statement_timeout") ? 6 : 5;
    return Array.from({ length }, (_, index) => ({ rows: index === length - 2 ? rows : [] }));
  };
  const queryPool = { connect: vi.fn(async () => Object.assign(new EventEmitter(), {
    release: vi.fn(),
    query: vi.fn(async (text: string) => {
      if (text === "ROLLBACK") return {};
      const beat = /pg_notify\('(zeros_listen_proof_[0-9a-f]{16})',\s*'(\d+)'\)/.exec(text);
      if (!beat) {
        state.checks.push(text);
        if (state.checkFails) throw new Error("synthetic check failure");
        return result(text, [{ c0: 7, c1: "second" }]);
      }
      if (state.refused || state.refuse > 0) { state.refuse -= 1; throw new Error("synthetic beat refused"); }
      state.beats.push(text); state.channel = beat[1]!;
      if (state.hold) await state.hold;
      const session = sessions.at(-1)!, deliver = () => session.emit("notification", { channel: beat[1], payload: beat[2] });
      if (!state.deaf) { if (state.noticeAfterMs >= 0) setTimeout(deliver, state.noticeAfterMs); else queueMicrotask(deliver); }
      return result(text, [{ sent: false }]);
    }),
  })) } as unknown as pg.Pool;
  return { sessions, listenPool, queryPool, state };
}
const held = () => { let release!: () => void; const promise = new Promise<void>(resolve => { release = resolve; }); return { promise, release }; };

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
      expect(f.sessions[0]!.query.mock.calls.join(" ")).not.toContain("zeros_listen_proof_");
    } finally { await plain.stop(); }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("is healthy and ready only once a beat it sent is heard, on its own channel, and passes hints while unproven", async () => {
    const f = proving(), ready = vi.fn(), hint = vi.fn();
    f.state.deaf = true;
    const proven = postgresNotificationSubscription(f.listenPool, { channels: ["test_hint"], onNotification: hint, onReady: ready,
      deliveryProof: { pool: f.queryPool } });
    try {
      await proven.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.state.beats).toHaveLength(1);
      expect(f.sessions[0]!.query.mock.calls.join(" ")).toContain(`LISTEN ${f.state.channel}`);
      expect(proven.listening()).toBe(true);
      expect(proven.healthy()).toBe(false);
      // A number this listener never sent proves nothing.
      f.sessions[0]!.emit("notification", { channel: f.state.channel, payload: "999" });
      expect(proven.healthy()).toBe(false);
      f.sessions[0]!.emit("notification", { channel: "test_hint", payload: "" });
      expect(hint).toHaveBeenCalledOnce();
      f.state.deaf = false;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(proven.healthy()).toBe(true);
      expect(ready).toHaveBeenCalledOnce();
      expect(hint).toHaveBeenCalledOnce();
    } finally { await proven.stop(); }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives each listener its own proof channel", () => {
    const first = proving(), second = proving();
    const a = postgresNotificationSubscription(first.listenPool, { channels: ["test_hint"], onNotification: vi.fn(), deliveryProof: { pool: first.queryPool } });
    const b = postgresNotificationSubscription(second.listenPool, { channels: ["test_hint"], onNotification: vi.fn(), deliveryProof: { pool: second.queryPool } });
    const channel = (subscription: unknown) => (subscription as { options: { channels: string[] } }).options.channels.at(-1)!;
    expect(channel(a)).toMatch(/^zeros_listen_proof_[0-9a-f]{16}$/);
    expect(channel(a).length).toBeLessThan(63);
    expect(channel(a)).not.toBe(channel(b));
  });

  it("refuses a second query pool for one listener", () => {
    const f = proving(), other = proving();
    postgresNotificationSubscription(f.listenPool, { channels: ["test_a"], onNotification: vi.fn(), deliveryProof: { pool: f.queryPool } });
    expect(() => postgresNotificationSubscription(f.listenPool, { channels: ["test_b"], onNotification: vi.fn(),
      deliveryProof: { pool: other.queryPool } })).toThrow("delivery_proof_pool_mismatch");
  });

  it("keeps proof through one dropped beat and one refused beat", async () => {
    const f = proving(), disconnect = vi.fn();
    const proven = postgresNotificationSubscription(f.listenPool, { channels: ["test_hint"], onNotification: vi.fn(), onDisconnect: disconnect,
      deliveryProof: { pool: f.queryPool } });
    try {
      await proven.start();
      await vi.advanceTimersByTimeAsync(0);
      f.state.deaf = true;
      await vi.advanceTimersByTimeAsync(10_000);
      f.state.deaf = false;
      f.state.refuse = 1;
      const sent = f.state.beats.length;
      await vi.advanceTimersByTimeAsync(12_000);
      // Refused once, retried 1.5 s later.
      expect(f.state.beats.length).toBe(sent + 1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(proven.healthy()).toBe(true);
      expect(disconnect).not.toHaveBeenCalled();
      expect(f.sessions).toHaveLength(1);
    } finally { await proven.stop(); }
  });

  it("calls onDisconnect at the window after the last heard beat was sent, keeps the session for refused beats, and replays", async () => {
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
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(f.sessions).toHaveLength(1);
      expect(disconnect).toHaveBeenCalledOnce();
      f.state.refused = false;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(proven.healthy()).toBe(true);
      expect(ready).toHaveBeenCalledTimes(2);
    } finally { await proven.stop(); }
  });

  it("replaces a session that heard and went deaf with its socket up, warns once, and is ready again on the new one", async () => {
    const f = proving(), ready = vi.fn(), disconnect = vi.fn(), plainReady = vi.fn();
    vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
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
      await vi.advanceTimersByTimeAsync(11_000);
      expect(f.sessions[0]!.release).toHaveBeenCalledExactlyOnceWith(true);
      expect(f.sessions).toHaveLength(2);
      expect(proven.healthy()).toBe(true);
      expect(ready).toHaveBeenCalledTimes(2);
      expect(plainReady).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledExactlyOnceWith("[database] notification listener is not hearing its delivery proof; replacing its session");
    } finally { await Promise.all([proven.stop(), plain.stop()]); }
  });

  it("replaces a session that never hears a beat too, backing off 1, 2 … minutes between replacements, warning once", async () => {
    const f = proving();
    vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    f.state.deaf = true;
    const proven = postgresNotificationSubscription(f.listenPool, { channels: ["test_hint"], onNotification: vi.fn(),
      deliveryProof: { pool: f.queryPool } });
    try {
      await proven.start();
      await vi.advanceTimersByTimeAsync(29_999);
      expect(f.sessions).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_001 + 1_000);
      expect(f.sessions).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(89_000 - 32_000);
      expect(f.sessions).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(f.sessions).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(208_000 - 92_000);
      expect(f.sessions).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(4_000);
      expect(f.sessions).toHaveLength(4);
      expect(warn).toHaveBeenCalledOnce();
      expect(proven.healthy()).toBe(false);
    } finally { await proven.stop(); }
  });

  it("proves a subscriber joining an already-proven session only with a beat sent after its own LISTEN", async () => {
    const f = proving(), first = vi.fn(), late = vi.fn();
    const a = postgresNotificationSubscription(f.listenPool, { channels: ["test_a"], onNotification: vi.fn(), onReady: first,
      deliveryProof: { pool: f.queryPool } });
    const b = postgresNotificationSubscription(f.listenPool, { channels: ["test_b"], onNotification: vi.fn(), onReady: late,
      deliveryProof: { pool: f.queryPool } });
    try {
      await a.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(a.healthy()).toBe(true);
      f.state.deaf = true;
      await b.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.sessions[0]!.query.mock.calls.at(-1)![0]).toContain("LISTEN test_b");
      expect(b.listening()).toBe(true);
      expect(b.healthy()).toBe(false);
      expect(late).not.toHaveBeenCalled();
      f.state.deaf = false;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(b.healthy()).toBe(true);
      expect(late).toHaveBeenCalledOnce();
      expect(first).toHaveBeenCalledOnce();
    } finally { await Promise.all([a.stop(), b.stop()]); }
  });

  it("does not let a beat in flight across a session replacement prove the new session's subscribers", async () => {
    const f = proving(), ready = vi.fn();
    vi.spyOn(console, "info").mockImplementation(() => {});
    const proven = postgresNotificationSubscription(f.listenPool, { channels: ["test_hint"], onNotification: vi.fn(), onReady: ready,
      deliveryProof: { pool: f.queryPool } });
    try {
      await proven.start();
      await vi.advanceTimersByTimeAsync(0);
      const hold = held(); f.state.hold = hold.promise;
      await vi.advanceTimersByTimeAsync(10_000);
      f.sessions[0]!.emit("end");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(f.sessions).toHaveLength(2);
      expect(proven.listening()).toBe(true);
      f.state.hold = undefined; hold.release();
      await vi.advanceTimersByTimeAsync(0);
      // The held beat was numbered before this LISTEN; the beat wanted meanwhile follows at once and proves it.
      expect(ready).toHaveBeenCalledTimes(2);
      expect(proven.healthy()).toBe(true);
      expect(f.sessions).toHaveLength(2);
    } finally { await proven.stop(); }
  });

  it("sends one beat at a time when a beat is slower than the interval, and measures freshness from its send", async () => {
    const f = proving(), disconnect = vi.fn();
    const proven = postgresNotificationSubscription(f.listenPool, { channels: ["test_hint"], onNotification: vi.fn(), onDisconnect: disconnect,
      deliveryProof: { pool: f.queryPool } });
    try {
      await proven.start();
      await vi.advanceTimersByTimeAsync(0);
      const hold = held(); f.state.hold = hold.promise;
      const sent = f.state.beats.length;
      await vi.advanceTimersByTimeAsync(25_000);
      expect(f.state.beats.length).toBe(sent + 1);
      f.state.hold = undefined; hold.release();
      await vi.advanceTimersByTimeAsync(0);
      // The slow beat was sent at 10 s: proof now runs to 40 s.
      await vi.advanceTimersByTimeAsync(4_000);
      expect(proven.healthy()).toBe(true);
      expect(disconnect).not.toHaveBeenCalled();
      expect(f.sessions).toHaveLength(1);
    } finally { await proven.stop(); }
  });

  it("keeps proof and the session when a notice arrives after its beat's result", async () => {
    const f = proving(), disconnect = vi.fn();
    f.state.noticeAfterMs = 2_000;
    const proven = postgresNotificationSubscription(f.listenPool, { channels: ["test_hint"], onNotification: vi.fn(), onDisconnect: disconnect,
      deliveryProof: { pool: f.queryPool } });
    try {
      await proven.start();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(proven.healthy()).toBe(true);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(proven.healthy()).toBe(true);
      expect(disconnect).not.toHaveBeenCalled();
      expect(f.sessions).toHaveLength(1);
    } finally { await proven.stop(); }
  });

  it("stops cleanly with a beat in flight", async () => {
    const f = proving(), ready = vi.fn();
    const proven = postgresNotificationSubscription(f.listenPool, { channels: ["test_hint"], onNotification: vi.fn(), onReady: ready,
      deliveryProof: { pool: f.queryPool } });
    const hold = held(); f.state.hold = hold.promise;
    await proven.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.state.beats).toHaveLength(1);
    await proven.stop();
    hold.release();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ready).not.toHaveBeenCalled();
    expect(f.state.beats).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops beating when a session loss drops its only prover", async () => {
    const f = proving();
    const proven = postgresNotificationSubscription(f.listenPool, { channels: ["test_hint"], onNotification: vi.fn(), reconnect: false,
      onUnavailable: vi.fn(), deliveryProof: { pool: f.queryPool } });
    await proven.start();
    await vi.advanceTimersByTimeAsync(0);
    f.sessions[0]!.emit("end");
    const sent = f.state.beats.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.state.beats).toHaveLength(sent);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("sends one beat per listener at the shortest interval asked, and every check once per window in its own statement", async () => {
    const f = proving(), first = vi.fn(), second = vi.fn(), heard = vi.fn();
    const a = postgresNotificationSubscription(f.listenPool, { channels: ["test_a"], onNotification: vi.fn(),
      deliveryProof: { pool: f.queryPool, heard, check: { query: sql`SELECT 7`, result: first } } });
    const b = postgresNotificationSubscription(f.listenPool, { channels: ["test_b"], onNotification: vi.fn(),
      deliveryProof: { pool: f.queryPool, intervalMs: 5_000, check: { query: sql`SELECT 'second'`, result: second } } });
    try {
      await Promise.all([a.start(), b.start()]);
      await vi.advanceTimersByTimeAsync(0);
      const beats = f.state.beats.length, checks = f.state.checks.length;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(f.state.beats.length - beats).toBe(3);
      expect(f.state.checks.length - checks).toBe(1);
      expect(f.state.beats.join(" ")).not.toContain("SELECT 7");
      expect(f.state.checks.at(-1)).toContain("(SELECT 7) AS c0, (SELECT 'second') AS c1");
      expect(f.state.checks.at(-1)).not.toContain("pg_notify");
      expect(first).toHaveBeenLastCalledWith(7);
      expect(second).toHaveBeenLastCalledWith("second");
      expect(heard.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(a.healthy() && b.healthy()).toBe(true);
      await b.stop();
      const after = f.state.beats.length;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(f.state.beats.length - after).toBe(2);
      expect(a.healthy()).toBe(true);
    } finally { await Promise.all([a.stop(), b.stop()]); }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps every subscriber's proof when a check fails", async () => {
    const f = proving(), failed = vi.fn(), result = vi.fn(), disconnect = vi.fn();
    f.state.checkFails = true;
    const proven = postgresNotificationSubscription(f.listenPool, { channels: ["test_hint"], onNotification: vi.fn(), onDisconnect: disconnect,
      deliveryProof: { pool: f.queryPool, check: { query: sql`SELECT 1`, result, failed } } });
    try {
      await proven.start();
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect(failed).toHaveBeenCalled();
      expect(result).not.toHaveBeenCalled();
      expect(proven.healthy()).toBe(true);
      expect(disconnect).not.toHaveBeenCalled();
    } finally { await proven.stop(); }
  });

  it("never counts the beat against the request in which its listener was first built and started", async () => {
    const f = proving();
    // Real timers: fake ones run every callback in the context of whoever advances them.
    vi.useRealTimers();
    let proven: ReturnType<typeof postgresNotificationSubscription> | undefined, request = -1;
    try {
      await observeTransactionTiming(async () => {
        proven = postgresNotificationSubscription(f.listenPool, { channels: ["test_hint"], onNotification: vi.fn(),
          deliveryProof: { pool: f.queryPool, intervalMs: 20 } });
        await proven.start();
        await new Promise(resolve => setTimeout(resolve, 150));
      }, summary => { request = summary.transactions; });
      expect(f.state.beats.length).toBeGreaterThanOrEqual(3);
      expect(proven!.healthy()).toBe(true);
      expect(request).toBe(0);
    } finally { await proven?.stop(); }
  });
});
