import { EventEmitter } from "node:events";
import type pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startWorkerNotifications } from "./worker-notifications.js";
import { PROTOCOL_DATABASE_CONTEXT } from "./db-context.js";
import { CloudWorkerScheduler, WORKER_SAFETY_POLL_MS, WorkerWakeSource } from "./worker-scheduler.js";

function client() {
  return Object.assign(new EventEmitter(), { query: vi.fn().mockResolvedValue({}), release: vi.fn() });
}
function fixture(wakes?: WorkerWakeSource) {
  vi.useFakeTimers();
  const first = client(), second = client();
  const connect = vi.fn().mockResolvedValueOnce(first).mockResolvedValue(second);
  const workos = vi.fn(), security = vi.fn(), warn = vi.fn();
  const stop = startWorkerNotifications({ connect } as unknown as pg.Pool, { workos, security }, { warn }, wakes);
  return { first, second, connect, workos, security, warn, stop };
}
afterEach(() => { vi.useRealTimers(); });

describe("background worker notifications", () => {
  it("listens before repairing the startup gap, and accepts only payload-free worker hints", async () => {
    const { first, workos, security, stop } = fixture();
    await vi.advanceTimersByTimeAsync(0);
    expect(first.query).toHaveBeenCalledWith(`BEGIN; ${PROTOCOL_DATABASE_CONTEXT}; LISTEN zeros_account_maintenance_work; LISTEN zeros_security_publication_work; COMMIT`);
    expect(workos).toHaveBeenCalledOnce();
    expect(security).toHaveBeenCalledOnce();
    workos.mockClear(); security.mockClear();
    first.emit("notification", { channel: "zeros_account_maintenance_work", payload: "" });
    first.emit("notification", { channel: "zeros_security_publication_work", payload: "" });
    first.emit("notification", { channel: "zeros_security_event", payload: "" });
    first.emit("notification", { channel: "zeros_security_publication_work", payload: "untrusted" });
    expect(workos).toHaveBeenCalledOnce();
    expect(security).toHaveBeenCalledOnce();
    await stop();
    expect(first.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("passes execution deadlines (epoch ms) to their handler only, and drops anything else", async () => {
    vi.useFakeTimers();
    const session = client(), due = vi.fn(), security = vi.fn();
    const stop = startWorkerNotifications({ connect: vi.fn().mockResolvedValue(session) } as unknown as pg.Pool, { security, executionDue: due });
    await vi.advanceTimersByTimeAsync(0);
    expect(session.query).toHaveBeenCalledWith(`BEGIN; ${PROTOCOL_DATABASE_CONTEXT}; LISTEN zeros_security_publication_work; LISTEN zeros_cloud_v2_execution_due; COMMIT`);
    security.mockClear();
    for (const payload of ["1790000000000", "", "-1", "1.5", "1e12", "9".repeat(16), "abc"]) {
      session.emit("notification", { channel: "zeros_cloud_v2_execution_due", payload });
    }
    expect(due.mock.calls).toEqual([[1_790_000_000_000]]);
    expect(security).not.toHaveBeenCalled();
    await stop();
  });

  it("reconnects after errors without returning LISTEN sessions to the request pool", async () => {
    const { first, second, workos, security, stop } = fixture();
    await vi.advanceTimersByTimeAsync(0);
    first.emit("error", new Error("private driver details"));
    first.emit("end");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(first.release).toHaveBeenCalledExactlyOnceWith(true);
    expect(second.query).toHaveBeenCalledOnce();
    expect(workos).toHaveBeenCalledTimes(2);
    expect(security).toHaveBeenCalledTimes(2);
    await stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retries a failed connection with bounded backoff and closed diagnostics", async () => {
    vi.useFakeTimers();
    const connect = vi.fn().mockRejectedValue(new Error("private connection URL"));
    const warn = vi.fn();
    const stop = startWorkerNotifications({ connect } as unknown as pg.Pool,
      { workos: vi.fn(), security: vi.fn() }, { warn });
    await vi.advanceTimersByTimeAsync(31_000);
    expect(connect).toHaveBeenCalledTimes(6);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
    await stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connect).toHaveBeenCalledTimes(6);
  });

  it("retires long-held connections and suppresses late acquisition after stop", async () => {
    const { first, second, stop } = fixture();
    await vi.advanceTimersByTimeAsync(23 * 60 * 60_000 + 1_000);
    expect(first.release).toHaveBeenCalledExactlyOnceWith(true);
    expect(second.query).toHaveBeenCalledOnce();
    await stop();

    let resolve!: (value: ReturnType<typeof client>) => void;
    const pending = new Promise<ReturnType<typeof client>>(r => { resolve = r; });
    const late = client(), wake = vi.fn();
    const stopLate = startWorkerNotifications({ connect: () => pending } as unknown as pg.Pool,
      { workos: wake, security: wake });
    const stopping = stopLate();
    resolve(late);
    await stopping;
    expect(late.release).toHaveBeenCalledExactlyOnceWith(true);
    expect(late.query).not.toHaveBeenCalled();
    expect(wake).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("shared account queue wakes", () => {
  it("listens and reconnects with only WorkOS registered, without any cloud worker", async () => {
    vi.useFakeTimers();
    const first = Object.assign(new EventEmitter(), {
      query: vi.fn(async () => ({})),
      release: vi.fn(),
    });
    const second = Object.assign(new EventEmitter(), {
      query: vi.fn(async () => ({})),
      release: vi.fn(),
    });
    const connect = vi
        .fn()
        .mockResolvedValueOnce(first)
        .mockResolvedValue(second),
      workos = vi.fn();
    const stop = startWorkerNotifications(
      { connect } as unknown as pg.Pool,
      { workos },
    );
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(first.query).toHaveBeenCalledExactlyOnceWith(
        `BEGIN; ${PROTOCOL_DATABASE_CONTEXT}; LISTEN zeros_account_maintenance_work; COMMIT`,
      );
      expect(workos).toHaveBeenCalledOnce();
      first.emit("notification", {
        channel: "zeros_account_maintenance_work",
        payload: "private",
      });
      expect(workos).toHaveBeenCalledOnce();
      first.emit("notification", {
        channel: "zeros_account_maintenance_work",
        payload: "",
      });
      expect(workos).toHaveBeenCalledTimes(2);
      first.emit("error", new Error("disconnected"));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(workos).toHaveBeenCalledTimes(3);
    } finally {
      await stop();
    }
    second.emit("notification", {
      channel: "zeros_account_maintenance_work",
      payload: "",
    });
    expect(workos).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports its health to event scheduling and runs every worker when LISTEN connects or drops", async () => {
    const wakes = new WorkerWakeSource(), changed = vi.fn();
    wakes.register({ listenerChanged: changed });
    const { first, second, stop } = fixture(wakes);
    expect(wakes.healthy()).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(wakes.healthy()).toBe(true); expect(changed).toHaveBeenCalledOnce();
    first.emit("end");
    expect(wakes.healthy()).toBe(false); expect(changed).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(second.query).toHaveBeenCalledOnce();
    expect(wakes.healthy()).toBe(true); expect(changed).toHaveBeenCalledTimes(3);
    await stop();
    expect(wakes.healthy()).toBe(false);
  });

  it("with deliveryProof, returns a worker to its minute poll within 30 s of LISTEN going deaf with its socket up", async () => {
    vi.useFakeTimers();
    const session = client(), state = { deaf: false };
    const proofPool = { connect: vi.fn(async () => Object.assign(new EventEmitter(), { release: vi.fn(), query: vi.fn(async (text: string) => {
      const beat = /pg_notify\('(zeros_listen_proof_[0-9a-f]{16})',\s*'(\d+)'\)/.exec(text);
      if (beat && !state.deaf) queueMicrotask(() => session.emit("notification", { channel: beat[1], payload: beat[2] }));
      return [{}, {}, {}, {}, { rows: [{ sent: false }] }, {}];
    }) })) } as unknown as pg.Pool;
    const wakes = new WorkerWakeSource(), deadline = vi.fn().mockResolvedValue(null);
    const worker = new CloudWorkerScheduler(60_000, vi.fn().mockResolvedValue(undefined), vi.fn(), deadline, { readBeforeRun: true, wakes });
    const stop = startWorkerNotifications({ connect: vi.fn().mockResolvedValue(session) } as unknown as pg.Pool,
      { workos: vi.fn() }, { warn: vi.fn() }, wakes, { pool: proofPool });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(wakes.healthy()).toBe(true);
      worker.start(); await vi.advanceTimersByTimeAsync(0);
      deadline.mockClear();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(deadline).not.toHaveBeenCalled();
      state.deaf = true;
      await vi.advanceTimersByTimeAsync(30_001);
      expect(wakes.healthy()).toBe(false);
      await vi.advanceTimersByTimeAsync(10);
      expect(deadline).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(deadline).toHaveBeenCalledTimes(2);
      expect(WORKER_SAFETY_POLL_MS).toBeGreaterThan(5 * 60_000 + 30_001);
    } finally { await worker.stop(); await stop(); }
  });
});
