import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CloudExecutionContexts } from "./store.js";
import { CloudExecutionMaintenance } from "./maintenance.js";

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function fixture(delays: Array<number | null> = []) {
  const query = vi.fn(async (text: string) => ({ rows: / AS delay\b/.test(text) ? [{ delay: delays.shift() ?? null }] : [], rowCount: 0 }));
  const client = { query, release: vi.fn(), on: vi.fn(), once: vi.fn(), removeListener: vi.fn() };
  const pool = { connect: vi.fn(async () => client) };
  return { query, maintenance: new CloudExecutionMaintenance({ pool } as unknown as CloudExecutionContexts) };
}

it("makes no execution maintenance queries between sixty-second fallbacks when no context is active", async () => {
  vi.spyOn(Math, "random").mockReturnValue(0);
  const { query, maintenance } = fixture(), stop = maintenance.start(vi.fn());
  try {
    await vi.advanceTimersByTimeAsync(0);
    const initial = query.mock.calls.length;
    expect(initial).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(query).toHaveBeenCalledTimes(initial);
    await vi.advanceTimersByTimeAsync(1);
    expect(query.mock.calls.length).toBeGreaterThan(initial);
  } finally { await stop(); }
});

it("still reconciles the next context deadline before the fallback", async () => {
  const { query, maintenance } = fixture([250]), stop = maintenance.start(vi.fn());
  try {
    await vi.advanceTimersByTimeAsync(0);
    const initial = query.mock.calls.length;
    await vi.advanceTimersByTimeAsync(249);
    expect(query).toHaveBeenCalledTimes(initial);
    await vi.advanceTimersByTimeAsync(1);
    expect(query.mock.calls.length).toBeGreaterThan(initial);
  } finally { await stop(); }
});

it("does not leave maintenance queries scheduled after shutdown", async () => {
  const { query, maintenance } = fixture(), stop = maintenance.start(vi.fn());
  await vi.advanceTimersByTimeAsync(0); await stop();
  const initial = query.mock.calls.length;
  await vi.advanceTimersByTimeAsync(180_000);
  expect(query).toHaveBeenCalledTimes(initial);
});

it("reads once per idle tick and sweeps only when that read finds work, then reads only deadlines", async () => {
  vi.spyOn(Math, "random").mockReturnValue(0);
  const { query, maintenance } = fixture([null, 0, null]), stop = maintenance.start(vi.fn());
  const statements = () => query.mock.calls.map(([text]) => String(text)).filter(text => !/^(BEGIN|COMMIT|ROLLBACK|SET|RESET|SELECT set_config)/i.test(text.trim()));
  try {
    await vi.advanceTimersByTimeAsync(0);
    // At rest: the read before the tick, and nothing else.
    expect(statements()).toHaveLength(1);
    expect(statements()[0]).toMatch(/cloud_v2_reassignments WHERE expires_at<=clock_timestamp\(\)\) OR EXISTS\(SELECT 1 FROM cloud_v2_execution_contexts c WHERE c\.state='retired'/);
    await vi.advanceTimersByTimeAsync(60_000);
    // Work found: the sweep runs, and the read after it asks only about deadlines.
    const after = statements().slice(1);
    expect(after.some(text => text.includes("DELETE FROM cloud_v2_reassignments"))).toBe(true);
    expect(after.at(-1)).toMatch(/ AS delay\b/);
    expect(after.at(-1)).not.toMatch(/cloud_v2_reassignments|state='retired'/);
  } finally { await stop(); }
});
