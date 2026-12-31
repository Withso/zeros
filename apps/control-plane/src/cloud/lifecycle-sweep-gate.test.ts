import { afterEach, describe, expect, it, vi } from "vitest";
import { CloudV2Lifecycle, type CloudV2LifecycleDeps, type CloudV2LifecycleWorkspace } from "./lifecycle.js";
import { CloudV2StartQueue } from "./start-queue.js";
import type { CloudV2SweepDue } from "./sweep-probe.js";

const NONE: CloudV2SweepDue = { lifecycle: false, computers: false, readyCopies: false, bases: false, sharedBase: false, leases: false, heal: false,
  providerStop: false, checkpointRetry: false, maintenanceWake: false };

function stopping(): CloudV2LifecycleWorkspace & { attempts: number } {
  const at = new Date().toISOString();
  return {
    id: "6f2b7c1e-3b0a-4f7e-9d43-8a0b2b9c6d11", organizationId: "org", creatorUserId: "u", name: "w", repository: "o/r",
    branch: "zeros/w", baseBranch: "main", state: "stopping", boatSandboxId: "bx_stop1", computerBuildId: null, errorCode: null, activeAt: null, archivedAt: null,
    leaseRenewedAt: null, baseCommit: null, checkpoint: null, restorePending: false, restoreAttempt: null, restoreCreate: null, checkpointUploadUntil: null, stopGeneration: "2",
    checkpointRetryFork: null, createdAt: at, updatedAt: at, attempts: 1,
  };
}

function setup(due: () => Promise<CloudV2SweepDue>, claimed: (CloudV2LifecycleWorkspace & { attempts: number })[] = [],
  next: () => number | null | undefined = () => null, extra: Partial<Record<string, unknown>> = {}) {
  const store = {
    idleSince: vi.fn(async () => []),
    claimPending: vi.fn(async (_limit: number, _lease: number, exclude: readonly string[] = [], states: readonly string[] = []) =>
      claimed.filter(row => states.includes(row.state) && !exclude.includes(row.id))),
    nextLifecycleDue: vi.fn(async (_claimable?: { states: readonly string[]; excludeIds: readonly string[] }): Promise<number | null> => null),
    leasesDue: vi.fn(async () => []),
    healCandidates: vi.fn(async () => []), healDue: vi.fn(async () => false), healFailed: vi.fn(async () => false),
    transition: vi.fn(async () => null),
    defer: vi.fn(async () => {}),
    restoreReturningPrivate: vi.fn(async () => 0), archiveDepartedPrivate: vi.fn(async () => []), startRetentionClocks: vi.fn(async () => 0),
    archiveInactive: vi.fn(async () => ({ archived: [], notices: 0 })),
    claimCheckpointRetry: vi.fn(async () => null), claimMaintenanceWake: vi.fn(async () => null),
    maintenanceBacklog: vi.fn(async () => ({ deadlines: [], usedToday: 0 })), clearStaleMaintenance: vi.fn(async () => 0),
    silentWorkers: vi.fn(async (_before: Date, _limit: number, _exclude?: readonly string[], _after?: string): Promise<{ id: string; silentSince: string; pending: "turn" | "message"; cursor: string }[]> => []),
    stopSilentWorker: vi.fn(async (_id: string, _before: Date) => true),
  };
  const prompts = { wakePending: vi.fn(async () => {}), prune: vi.fn(async () => {}) };
  const executionActivations = { tick: vi.fn(async () => {}) };
  const runtimeUpdates = { tick: vi.fn(async () => {}), close: vi.fn() };
  const builds = { tick: vi.fn(async (_options?: { candidates?: boolean; bases?: boolean; sharedBase?: boolean }) => {}), close: vi.fn() };
  const readyCopyBuilds = { tick: vi.fn(async (_options?: { ifDue?: boolean }) => {}), close: vi.fn() };
  const sweepProbe = { read: vi.fn(async (_now: Date) => ({ due: await due(), lifecycleNextMs: next() })) };
  let release!: (value: boolean) => void;
  const stopWorker = vi.fn(() => new Promise<boolean>(resolve => { release = resolve; }));
  const lifecycle = new CloudV2Lifecycle({ store, prompts, executionActivations, runtimeUpdates, builds, readyCopyBuilds, sweepProbe, stopWorker, healFailed: true,
    now: () => Date.now(), sleep: async () => {}, compute: { stop: vi.fn(async () => {}) }, ...extra } as unknown as CloudV2LifecycleDeps);
  const counts = () => ({
    probe: sweepProbe.read.mock.calls.length, activations: executionActivations.tick.mock.calls.length, runtime: runtimeUpdates.tick.mock.calls.length,
    wake: prompts.wakePending.mock.calls.length, idle: store.idleSince.mock.calls.length, claims: store.claimPending.mock.calls.length,
    computers: builds.tick.mock.calls.filter(([options]) => options?.candidates !== false).length,
    computerTimers: builds.tick.mock.calls.length, copies: readyCopyBuilds.tick.mock.calls.length,
  });
  return { lifecycle, store, builds, readyCopyBuilds, sweepProbe, executionActivations, counts, release: (value: boolean) => release?.(value) };
}

const FULL = { activations: 1, runtime: 1, wake: 1, idle: 1, claims: 2, computers: 1, computerTimers: 1, copies: 1 };
const times = (n: number) => Object.fromEntries(Object.entries(FULL).map(([key, value]) => [key, value * n]));

describe("lifecycle sweep gate", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("runs the first sweep as a full pass without probing", async () => {
    vi.useFakeTimers();
    const f = setup(async () => NONE);
    const stop = f.lifecycle.start();
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      expect(f.counts()).toEqual({ probe: 0, ...FULL });
    } finally { await stop(); }
  });

  it("still claims while a start waits for a place at Boat, which writes down who came since", async () => {
    vi.useFakeTimers();
    const queue = new CloudV2StartQueue();
    const f = setup(async () => NONE, [], () => null, { startQueue: queue });
    const stop = f.lifecycle.start();
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      queue.refused({ id: "w", updatedAt: "now" }, Date.now(), 60 * 60_000);
      const before = f.store.claimPending.mock.calls.length;
      f.lifecycle.notice();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(f.store.claimPending.mock.calls.slice(before).map(call => (call as unknown[])[4])).toContainEqual({ starts: 0, served: [] });
      expect(f.store.idleSince).toHaveBeenCalledTimes(1);
    } finally { await stop(); }
  });

  it("probes once per idle sweep and runs no gated statement while nothing is due", async () => {
    vi.useFakeTimers();
    const f = setup(async () => NONE);
    const stop = f.lifecycle.start();
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.advanceTimersByTimeAsync(3 * 60_000);
      // The Computer builder still ticks for its refresh scan, with no candidate scan, base sweep or shared base claim.
      expect(f.counts()).toEqual({ probe: 3, ...FULL, computerTimers: 4 });
      expect(f.builds.tick).toHaveBeenLastCalledWith({ candidates: false, bases: false, sharedBase: false, observedAt: expect.any(Number) });
      // The probe's statement carried the next deadline; only the full pass read it separately.
      expect(f.store.nextLifecycleDue).toHaveBeenCalledTimes(1);
      // The lease and heal scans ran in the first full pass only.
      expect(f.store.leasesDue).toHaveBeenCalledTimes(1);
      expect(f.store.healCandidates).toHaveBeenCalledTimes(1);
    } finally { await stop(); }
  });

  it("takes the deadline from the probe after a sweep that admitted no lifecycle work, and reads it after one that did", async () => {
    vi.useFakeTimers();
    let due = NONE, next: number | null | undefined = null;
    const f = setup(async () => due, [], () => next);
    const stop = f.lifecycle.start();
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      expect(f.store.nextLifecycleDue).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.counts().probe).toBe(1);
      expect(f.store.nextLifecycleDue).toHaveBeenCalledOnce();
      // A deadline the probe found is its statement's own read: the next sweep comes then.
      next = 20_000;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.counts().probe).toBe(2);
      expect(f.store.nextLifecycleDue).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(f.counts().probe).toBe(3);
      // A sweep that admitted lifecycle work reads the deadline after it: its claims moved deadlines.
      due = { ...NONE, lifecycle: true }; next = null;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(f.counts().probe).toBe(4);
      expect(f.store.nextLifecycleDue).toHaveBeenCalledTimes(2);
      // A probe whose deadline term could not be evaluated falls back to the read.
      due = NONE; next = undefined;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.counts().probe).toBe(5);
      expect(f.store.nextLifecycleDue).toHaveBeenCalledTimes(3);
    } finally { await stop(); }
  });

  it.each([10_000, 5_000])("sweeps at a retry another replica deferred to %i ms without a notice, read by the next probe", async (deferred) => {
    vi.useFakeTimers();
    let next = 50_000;
    const f = setup(async () => NONE, [], () => next);
    f.store.nextLifecycleDue.mockResolvedValue(50_000);
    const stop = f.lifecycle.start();
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.advanceTimersByTimeAsync(50_000);
      expect(f.counts().probe).toBe(1);
      // Replica B records a shorter retry and shuts down; no state changes, so no notice.
      next = deferred;
      await vi.advanceTimersByTimeAsync(50_000);
      expect(f.counts().probe).toBe(2);
      await vi.advanceTimersByTimeAsync(deferred - 1);
      expect(f.counts().probe).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.counts().probe).toBe(3);
    } finally { await stop(); }
  });

  it("runs only the categories the probe reports due", async () => {
    vi.useFakeTimers();
    let due = NONE;
    const f = setup(async () => due);
    const stop = f.lifecycle.start();
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      due = { ...NONE, lifecycle: true };
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.counts()).toEqual({ probe: 1, ...FULL, activations: 2, runtime: 2, wake: 2, idle: 2, claims: 4, computerTimers: 2 });
      due = { ...NONE, computers: true };
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.counts()).toEqual({ probe: 2, ...FULL, activations: 2, runtime: 2, wake: 2, idle: 2, claims: 4, computers: 2, computerTimers: 3 });
      expect(f.builds.tick).toHaveBeenLastCalledWith({ candidates: true, bases: false, sharedBase: false, observedAt: expect.any(Number) });
      due = { ...NONE, bases: true };
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.builds.tick).toHaveBeenLastCalledWith({ candidates: false, bases: true, sharedBase: false, observedAt: expect.any(Number) });
      due = { ...NONE, sharedBase: true };
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.builds.tick).toHaveBeenLastCalledWith({ candidates: false, bases: false, sharedBase: true, observedAt: expect.any(Number) });
      due = { ...NONE, leases: true, heal: true };
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.store.leasesDue).toHaveBeenCalledTimes(2);
      expect(f.store.healCandidates).toHaveBeenCalledTimes(2);
      due = { ...NONE, readyCopies: true };
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.counts()).toEqual({ probe: 6, ...FULL, activations: 2, runtime: 2, wake: 2, idle: 2, claims: 4, computers: 2, computerTimers: 7, copies: 2 });
    } finally { await stop(); }
  });

  it.each([true, false])("runs the provider-stop scan, checkpoint retry and maintenance wake only when the probe finds their work (probeClaims %s)", async probeClaims => {
    vi.useFakeTimers();
    let due = NONE;
    const providerStop = { scan: vi.fn(async () => {}) };
    const f = setup(async () => due, [], () => null, { providerStop, checkpoints: {}, checkpointRetry: true, retention: true, ...(probeClaims ? { probeClaims } : {}) });
    const scans = () => [providerStop.scan.mock.calls.length, f.store.claimCheckpointRetry.mock.calls.length, f.store.claimMaintenanceWake.mock.calls.length];
    const stop = f.lifecycle.start();
    try {
      // The first sweep is a full pass: all three run.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(scans()).toEqual([1, 1, 1]);
      await vi.advanceTimersByTimeAsync(3 * 60_000);
      expect(scans()).toEqual(probeClaims ? [1, 1, 1] : [4, 4, 4]);
      due = { ...NONE, providerStop: true, checkpointRetry: true, maintenanceWake: true };
      await vi.advanceTimersByTimeAsync(60_000);
      expect(scans()).toEqual(probeClaims ? [2, 2, 2] : [5, 5, 5]);
    } finally { await stop(); }
  });

  it.each([true, false])("has a full pass read ready copies' due work before their tick only with probeClaims (%s); a probed pass ticks as it found", async probeClaims => {
    vi.useFakeTimers();
    let due = NONE;
    const f = setup(async () => due, [], () => null, probeClaims ? { probeClaims } : {});
    const stop = f.lifecycle.start();
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      expect(f.readyCopyBuilds.tick.mock.calls).toEqual([probeClaims ? [{ ifDue: true }] : []]);
      due = { ...NONE, readyCopies: true };
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.readyCopyBuilds.tick.mock.calls.slice(1)).toEqual([[]]);
      // A notice makes the next sweep full again.
      f.lifecycle.wake();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.readyCopyBuilds.tick.mock.calls.slice(2)).toEqual([probeClaims ? [{ ifDue: true }] : []]);
    } finally { await stop(); }
  });

  it("counts a probe that found no lease or heal work as that minute's scan, so a woken pass inside the minute runs neither", async () => {
    vi.useFakeTimers();
    let due = NONE;
    const f = setup(async () => due);
    const stop = f.lifecycle.start();
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      expect(f.store.leasesDue).toHaveBeenCalledOnce();
      expect(f.store.healCandidates).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.counts().probe).toBe(1);
      f.lifecycle.wake();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.counts().probe).toBe(1);
      expect(f.store.leasesDue).toHaveBeenCalledOnce();
      expect(f.store.healCandidates).toHaveBeenCalledOnce();
      due = { ...NONE, leases: true, heal: true };
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.store.leasesDue).toHaveBeenCalledTimes(2);
      expect(f.store.healCandidates).toHaveBeenCalledTimes(2);
    } finally { await stop(); }
  });

  it("does not count an empty heal probe as the minute's scan while every slot is busy", async () => {
    vi.useFakeTimers();
    let due = NONE;
    const claimed: (CloudV2LifecycleWorkspace & { attempts: number })[] = [];
    const f = setup(async () => due, claimed);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    (f.lifecycle as unknown as { step: () => Promise<void> }).step = () => held;
    const stop = f.lifecycle.start();
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      expect(f.store.healCandidates).toHaveBeenCalledOnce();
      // Slots full when the heal scan's minute comes round, with nothing to heal.
      await vi.advanceTimersByTimeAsync(59_000);
      claimed.push(...["a", "b", "c", "d"].map(id => ({ ...stopping(), id, state: "starting" as const })));
      due = { ...NONE, lifecycle: true };
      f.lifecycle.notice();
      await vi.advanceTimersByTimeAsync(0);
      claimed.length = 0; due = NONE;
      await vi.advanceTimersByTimeAsync(1_500);
      // A notice sweeps with every slot busy.
      f.lifecycle.notice();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.counts().probe).toBe(2);
      // A workspace becomes eligible, then the slots clear: the next sweep scans it.
      due = { ...NONE, heal: true };
      await vi.advanceTimersByTimeAsync(1_000);
      release();
      await vi.advanceTimersByTimeAsync(4_000);
      expect(f.store.healCandidates).toHaveBeenCalledTimes(2);
    } finally { release(); await stop(); }
  });

  it("does not count an empty lease probe as the minute's scan while a renewal is in flight", async () => {
    vi.useFakeTimers();
    let due = NONE;
    const f = setup(async () => due);
    const stop = f.lifecycle.start();
    let finish!: () => void;
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      expect(f.store.leasesDue).toHaveBeenCalledOnce();
      // A is due: this replica starts renewing it, and the renewal is slow.
      f.store.leasesDue.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve([]); }));
      due = { ...NONE, leases: true };
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.store.leasesDue).toHaveBeenCalledTimes(2);
      // Another replica renews A; the next minute's probe finds nothing while this renewal is still running.
      due = NONE;
      await vi.advanceTimersByTimeAsync(63_000);
      // B becomes due as the renewal ends: the next sweep scans it.
      due = { ...NONE, leases: true };
      finish();
      await vi.advanceTimersByTimeAsync(4_000);
      expect(f.store.leasesDue).toHaveBeenCalledTimes(3);
    } finally { finish?.(); await stop(); }
  });

  it("never gates a sweep woken by a lifecycle notice", async () => {
    vi.useFakeTimers();
    const f = setup(async () => NONE);
    const stop = f.lifecycle.start();
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      f.lifecycle.wake();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.counts()).toEqual({ probe: 0, ...times(2) });
      // The pass after it is gated again.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.counts()).toEqual({ probe: 1, ...times(2), computerTimers: 3 });
    } finally { await stop(); }
  });

  it("keeps a woken sweep full when the notice arrives while the probe runs", async () => {
    vi.useFakeTimers();
    let answer!: (due: CloudV2SweepDue) => void;
    const f = setup(() => new Promise<CloudV2SweepDue>(resolve => { answer = resolve; }));
    const stop = f.lifecycle.start();
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.sweepProbe.read).toHaveBeenCalledOnce();
      f.lifecycle.wake();
      answer(NONE);
      await vi.advanceTimersByTimeAsync(0);
      expect(f.counts()).toEqual({ probe: 1, ...times(2), computerTimers: 3 });
    } finally { answer?.(NONE); await stop(); }
  });

  it("runs a full pass ten minutes after the last one, whatever the probe says", async () => {
    vi.useFakeTimers();
    const f = setup(async () => NONE);
    const stop = f.lifecycle.start();
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.advanceTimersByTimeAsync(9 * 60_000);
      expect(f.counts()).toEqual({ probe: 9, ...FULL, computerTimers: 10 });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.counts()).toEqual({ probe: 9, ...times(2), computerTimers: 11 });
    } finally { await stop(); }
  });

  it("runs the full pass when the probe fails", async () => {
    vi.useFakeTimers();
    let fail = false;
    const f = setup(async () => { if (fail) throw new Error("probe down"); return NONE; });
    const stop = f.lifecycle.start();
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      fail = true;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.counts()).toEqual({ probe: 1, ...times(2) });
    } finally { await stop(); }
  });

  it("retries a failed full pass as a full pass, and only a completed one moves the ten-minute fallback", async () => {
    vi.useFakeTimers();
    const f = setup(async () => NONE);
    f.executionActivations.tick.mockRejectedValueOnce(new Error("transient"));
    const stop = f.lifecycle.start();
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(f.counts()).toEqual({ probe: 0, ...FULL, activations: 2 });
      // The fallback counts from the completed pass: nine probes, then a full pass at ten minutes.
      await vi.advanceTimersByTimeAsync(9 * 60_000);
      expect(f.counts().probe).toBe(9);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.counts()).toMatchObject({ probe: 9, copies: 2 });
    } finally { await stop(); }
  });

  describe("silent worker stop", () => {
    const id = "0d1f5e2a-8c3b-4d6e-9f70-1a2b3c4d5e6f";
    it("never scans with the switch off", async () => {
      vi.useFakeTimers();
      const f = setup(async () => ({ ...NONE, providerStop: true }));
      const stop = f.lifecycle.start();
      try {
        await vi.advanceTimersByTimeAsync(2_000);
        await vi.advanceTimersByTimeAsync(3 * 60_000);
        expect(f.store.silentWorkers).not.toHaveBeenCalled();
      } finally { await stop(); }
    });

    const stops = (warn: ReturnType<typeof vi.fn>) => warn.mock.calls.filter(([line]) => line === "[cloud-v2] silent worker stop");
    /** A silent candidate always found, a probe that finds nobody home, and sweeps every 2 s. */
    function silent(absent = vi.fn(async (_id: string) => true), extra: Partial<Record<string, unknown>> = {}) {
      const warn = vi.fn();
      const f = setup(async () => NONE, [], () => 2_000, { silentWorkerStop: true, silentWorkerAbsent: absent, logger: { warn }, ...extra });
      f.store.nextLifecycleDue.mockResolvedValue(2_000);
      f.store.silentWorkers.mockImplementation(async () => [{ id, silentSince: new Date(Date.now() - 21 * 60_000).toISOString(), pending: "turn", cursor: id }]);
      return { ...f, warn, absent };
    }

    // A control-plane or database outage loses healthy workers' busy reports: a process that has not swept cleanly
    // for the whole deadline cannot tell their silence from a dead worker's.
    it("stops nothing until the process has swept for the deadline without a failure, then scans once a minute", async () => {
      vi.useFakeTimers();
      const f = silent();
      const stop = f.lifecycle.start();
      try {
        await vi.advanceTimersByTimeAsync(19 * 60_000 + 50_000);
        expect(f.counts().probe).toBeGreaterThan(100);
        expect(f.store.silentWorkers).not.toHaveBeenCalled();
        expect(f.absent).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(20_000);
        expect(f.store.silentWorkers).toHaveBeenCalledOnce();
        const [before, limit] = f.store.silentWorkers.mock.calls[0]!;
        expect(Date.now() - before.getTime()).toBeGreaterThanOrEqual(20 * 60_000);
        expect(limit).toBeLessThanOrEqual(4);
        expect(f.absent).toHaveBeenCalledExactlyOnceWith(id);
        expect(f.store.stopSilentWorker).toHaveBeenCalledExactlyOnceWith(id, before);
        expect(stops(f.warn)).toEqual([["[cloud-v2] silent worker stop",
          { workspaceId: id.slice(0, 8), reason: "worker_silent", pending: "turn", silentSeconds: expect.any(Number) }]]);
        // Once a minute, however often the sweep runs; a stop the recheck refused is not logged.
        f.store.stopSilentWorker.mockResolvedValue(false);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(f.store.silentWorkers).toHaveBeenCalledTimes(2);
        expect(f.store.stopSilentWorker).toHaveBeenCalledTimes(2);
        expect(stops(f.warn)).toHaveLength(1);
      } finally { await stop(); }
    });

    it.each([
      ["a failed sweep probe", (f: ReturnType<typeof silent>) => { f.sweepProbe.read.mockRejectedValueOnce(new Error("db down")); }],
      ["a failed sweep", (f: ReturnType<typeof silent>) => { f.store.idleSince.mockRejectedValueOnce(new Error("db down")); f.lifecycle.wake(); }],
      ["a failed scan", (f: ReturnType<typeof silent>) => { f.store.silentWorkers.mockRejectedValueOnce(Object.assign(new Error("down"), { code: "db_unavailable" })); }],
      ["a pause in sweeping", () => { vi.setSystemTime(Date.now() + 5 * 60_000); }],
    ])("restarts the clock after %s", async (_name, fail) => {
      vi.useFakeTimers();
      const f = silent();
      const stop = f.lifecycle.start();
      try {
        await vi.advanceTimersByTimeAsync(21 * 60_000);
        const stopped = f.store.stopSilentWorker.mock.calls.length;
        expect(stopped).toBeGreaterThan(0);
        fail(f);
        await vi.advanceTimersByTimeAsync(19 * 60_000);
        expect(f.store.stopSilentWorker).toHaveBeenCalledTimes(stopped);
        await vi.advanceTimersByTimeAsync(2 * 60_000);
        expect(f.store.stopSilentWorker.mock.calls.length).toBeGreaterThan(stopped);
      } finally { await stop(); }
    });

    it("does not stop a workspace whose worker answers the probe, nor probe it again for ten minutes", async () => {
      vi.useFakeTimers();
      const f = silent(vi.fn(async (_id: string) => false));
      const stop = f.lifecycle.start();
      try {
        await vi.advanceTimersByTimeAsync(21 * 60_000);
        expect(f.absent).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(9 * 60_000);
        expect(f.store.silentWorkers.mock.calls.length).toBeGreaterThan(5);
        expect(f.absent).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(2 * 60_000);
        expect(f.absent).toHaveBeenCalledTimes(2);
        expect(f.store.stopSilentWorker).not.toHaveBeenCalled();
        expect(stops(f.warn)).toEqual([]);
      } finally { await stop(); }
    });

    /** `count` silent candidates in the database's order; only the last one's worker is absent. */
    function crowd(count: number) {
      const ids = Array.from({ length: count }, (_, n) => `0d1f5e2a-8c3b-4d6e-9f70-${n.toString(16).padStart(12, "0")}`);
      const probed = new Map<string, number[]>();
      const absent = vi.fn(async (candidate: string) => {
        probed.set(candidate, [...probed.get(candidate) ?? [], Date.now()]);
        return candidate === ids.at(-1);
      });
      const f = silent(absent);
      const silentSince = new Date(Date.now() - 21 * 60_000).toISOString(), stopped = new Set<string>();
      f.store.stopSilentWorker.mockImplementation(async (candidate: string) => { stopped.add(candidate); return true; });
      f.store.silentWorkers.mockImplementation(async (_before: Date, limit: number, exclude: readonly string[] = [], after?: string) =>
        ids.slice(after === undefined ? 0 : ids.indexOf(after) + 1).filter(candidate => !exclude.includes(candidate) && !stopped.has(candidate))
          .slice(0, limit).map(candidate => ({ id: candidate, silentSince, pending: "message" as const, cursor: candidate })));
      return { ...f, ids, absent, probed };
    }

    it.each([5, 41, 100])("probes the last of %i silent candidates while the others stay inconclusive", async count => {
      vi.useFakeTimers();
      const f = crowd(count);
      const stop = f.lifecycle.start();
      try {
        await vi.advanceTimersByTimeAsync(20 * 60_000 + Math.ceil(count / 4) * 60_000 + 30_000);
        expect(f.absent).toHaveBeenCalledWith(f.ids.at(-1));
        expect(f.store.stopSilentWorker).toHaveBeenCalledExactlyOnceWith(f.ids.at(-1), expect.any(Date));
        for (const times of f.probed.values()) for (const [n, at] of times.entries())
          if (n) expect(at - times[n - 1]!).toBeGreaterThanOrEqual(10 * 60_000);
      } finally { await stop(); }
    });

    it("returns to inconclusive candidates while newer silent workers keep arriving", async () => {
      vi.useFakeTimers();
      const minute = 60_000, rows: { id: string; since: number }[] = [], stopped = new Set<string>();
      const originals = Array.from({ length: 4 }, (_, n) => `0d1f5e2a-8c3b-4d6e-9f70-${n.toString(16).padStart(12, "0")}`);
      for (const id of originals) rows.push({ id, since: Date.now() - 21 * minute });
      let arrivals = 0;
      const probed = new Map<string, number>();
      // The originals answer once, then go silent; every newer worker is gone when probed.
      const f = silent(vi.fn(async (candidate: string) => {
        probed.set(candidate, (probed.get(candidate) ?? 0) + 1);
        return !originals.includes(candidate) || probed.get(candidate)! > 1;
      }));
      f.store.stopSilentWorker.mockImplementation(async (candidate: string) => { stopped.add(candidate); return true; });
      f.store.silentWorkers.mockImplementation(async (before: Date, limit: number, exclude: readonly string[] = [], after?: string) => {
        for (let n = 0; n < 4; n++) rows.push({ id: `1d1f5e2a-8c3b-4d6e-9f70-${(arrivals++).toString(16).padStart(12, "0")}`, since: Date.now() - 20 * minute - 1_000 });
        const key = (row: { id: string; since: number }) => `${new Date(row.since).toISOString()}|${row.id}`;
        return rows.filter(row => row.since < before.getTime() && !stopped.has(row.id) && !exclude.includes(row.id) && (after === undefined || key(row) > after))
          .sort((a, b) => key(a) < key(b) ? -1 : 1).slice(0, limit)
          .map(row => ({ id: row.id, silentSince: new Date(row.since).toISOString(), pending: "message" as const, cursor: key(row) }));
      });
      const stop = f.lifecycle.start();
      try {
        await vi.advanceTimersByTimeAsync(20 * minute + 15 * minute);
        for (const id of originals) {
          expect(probed.get(id)).toBe(2);
          expect(stopped.has(id)).toBe(true);
        }
      } finally { await stop(); }
    });

    it("stops nothing without the probe, and a failing probe stops nothing", async () => {
      vi.useFakeTimers();
      for (const f of [silent(vi.fn(async (_id: string) => true), { silentWorkerAbsent: undefined }), silent(vi.fn(async (_id: string): Promise<boolean> => { throw new Error("boom"); }))]) {
        const stop = f.lifecycle.start();
        try {
          await vi.advanceTimersByTimeAsync(25 * 60_000);
          expect(f.store.stopSilentWorker).not.toHaveBeenCalled();
        } finally { await stop(); }
      }
    });

    it("probes candidates beside the sweep, never holding it, one scan at a time", async () => {
      vi.useFakeTimers();
      // A probe takes as long as two slow refusals.
      const f = silent(vi.fn(async (_id: string) => { await new Promise(resolve => setTimeout(resolve, 90_000)); return true; }));
      const stop = f.lifecycle.start();
      try {
        await vi.advanceTimersByTimeAsync(20 * 60_000 + 10_000);
        expect(f.absent).toHaveBeenCalledOnce();
        const probes = f.counts().probe;
        await vi.advanceTimersByTimeAsync(70_000);
        expect(f.counts().probe - probes).toBeGreaterThan(20);
        expect(f.store.silentWorkers).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(30_000);
        expect(f.store.stopSilentWorker).toHaveBeenCalledOnce();
      } finally { const stopped = stop(); await vi.advanceTimersByTimeAsync(90_000); await stopped; }
    });

    it("keeps the rest of the pass when the scan fails", async () => {
      vi.useFakeTimers();
      const f = silent();
      f.store.silentWorkers.mockRejectedValue(Object.assign(new Error("down"), { code: "db_unavailable" }));
      const stop = f.lifecycle.start();
      try {
        await vi.advanceTimersByTimeAsync(21 * 60_000);
        expect(f.store.silentWorkers).toHaveBeenCalled();
        expect(f.warn).toHaveBeenCalledWith(expect.stringContaining("silent worker scan failed"));
        expect(f.counts().probe).toBeGreaterThan(100);
      } finally { await stop(); }
    });
  });

  it("gates lifecycle admission by the probe while a step is in flight, and sweeps when it ends", async () => {
    vi.useFakeTimers();
    const claimed = [stopping()];
    const f = setup(async () => NONE, claimed, () => 120_000);
    f.store.nextLifecycleDue.mockResolvedValue(120_000);
    const stop = f.lifecycle.start();
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      claimed.length = 0;
      expect(f.counts().claims).toBe(2);
      // The stop step waits on its worker: no sweep until its claim's deadline, bounded by the idle minute.
      await vi.advanceTimersByTimeAsync(59_999);
      expect(f.counts()).toMatchObject({ probe: 0, claims: 2, idle: 1 });
      await vi.advanceTimersByTimeAsync(1);
      expect(f.counts()).toMatchObject({ probe: 1, claims: 2, idle: 1 });
      f.release(true);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(f.counts()).toMatchObject({ probe: 2, claims: 2, idle: 1 });
    } finally { f.release(true); await stop(); }
  });
});

describe("lifecycle sweeps around starts", () => {
  afterEach(() => { vi.useRealTimers(); });
  const LEASE = 120_000, STEP = 20_000, HELLO = 3_000, HELLO_POLL = 30_000;

  /** Lifecycle rows as the database holds them, each due at `dueAt` (a claim leases it, as claimPending does). A step holds
   * its slot for STEP (Boat resume, runtime install, token delivery) and defers for the worker's hello, which arrives HELLO
   * later and takes the row out of the lifecycle states (no notice). Counts each statement the sweep sends. */
  function starts() {
    const rows = new Map<string, { state: "starting" | "stopping"; dueAt: number }>();
    const claimable = (states: readonly string[] = ["creating", "starting", "stopping", "deleting"], exclude: readonly string[] = []) =>
      [...rows].filter(([id, row]) => row.dueAt <= Date.now() && states.includes(row.state) && !exclude.includes(id));
    const nextMs = (claimable?: { states: readonly string[]; excludeIds: readonly string[] }) => {
      const due = [...rows].filter(([id, row]) => !claimable || claimable.states.includes(row.state) && !claimable.excludeIds.includes(id)).map(([, row]) => row.dueAt);
      return due.length ? Math.max(0, Math.min(...due) - Date.now()) : null;
    };
    const f = setup(async () => ({ ...NONE, lifecycle: claimable().length > 0 }), [], () => nextMs());
    f.store.nextLifecycleDue.mockImplementation(async (claimable?: { states: readonly string[]; excludeIds: readonly string[] }) => nextMs(claimable));
    f.store.claimPending.mockImplementation(async (limit: number, _lease: number, exclude: readonly string[] = [], states: readonly string[] = []) =>
      claimable(states, exclude).slice(0, limit).map(([id, row]) => {
        row.dueAt = Date.now() + LEASE;
        return { ...stopping(), id, state: row.state, boatSandboxId: `bx_${id}`, attempts: 1 };
      }));
    (f.lifecycle as unknown as { step: (workspace: { id: string }) => Promise<void> }).step = async workspace => {
      await new Promise(resolve => setTimeout(resolve, STEP));
      // As store.defer and the hello, only while the row is still starting.
      const row = rows.get(workspace.id);
      if (row?.state !== "starting") return;
      row.dueAt = Date.now() + HELLO_POLL;
      setTimeout(() => { if (rows.get(workspace.id)?.state === "starting") rows.delete(workspace.id); }, HELLO);
    };
    const statements = () => {
      const { probe, activations, runtime, wake, idle, claims } = f.counts();
      return { probe, admissions: idle, statements: probe + activations + runtime + wake + idle + claims + f.store.nextLifecycleDue.mock.calls.length };
    };
    /** The person's start: the row enters 'starting' and its notice wakes the lifecycle. */
    const start = (id: string) => { rows.set(id, { state: "starting", dueAt: Date.now() }); f.lifecycle.notice(); };
    return { ...f, rows, start, statements };
  }

  /** Shutdown waits for steps in flight, whose time is fake. */
  async function drained(stop: () => Promise<void>) {
    const stopped = stop();
    await vi.advanceTimersByTimeAsync(STEP);
    await stopped;
  }

  /** Started, past the first full pass and settled on the idle minute. */
  async function idle(f: ReturnType<typeof starts>) {
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(60_000);
    return f.statements();
  }
  type Spent = ReturnType<ReturnType<typeof starts>["statements"]>;
  const delta = (after: Spent, before: Spent) =>
    ({ probe: after.probe - before.probe, admissions: after.admissions - before.admissions, statements: after.statements - before.statements });

  it("sweeps a start at its notice, its step's end and its deadline, never on a fast cadence while the step runs", async () => {
    vi.useFakeTimers();
    const f = starts();
    const stop = f.lifecycle.start();
    try {
      const before = await idle(f);
      f.start("w1");
      await vi.advanceTimersByTimeAsync(0);
      // The notice's probed sweep admits the start: probe, activations, handoffs, prompt wakes, idle stop, two claims, deadline.
      expect(delta(f.statements(), before)).toEqual({ probe: 1, admissions: 1, statements: 8 });
      await vi.advanceTimersByTimeAsync(STEP - 1);
      expect(delta(f.statements(), before)).toEqual({ probe: 1, admissions: 1, statements: 8 });
      // The step's end: one probe, which also reads the deferred row's deadline.
      await vi.advanceTimersByTimeAsync(1 + 2_000);
      expect(delta(f.statements(), before)).toEqual({ probe: 2, admissions: 1, statements: 9 });
      // The hello took the row out of the lifecycle states; its deadline's sweep finds nothing.
      await vi.advanceTimersByTimeAsync(HELLO_POLL);
      expect(f.rows.size).toBe(0);
      expect(delta(f.statements(), before)).toEqual({ probe: 3, admissions: 1, statements: 10 });
    } finally { await drained(stop); }
  });

  it("sweeps five overlapping starts at most ten statements each", async () => {
    vi.useFakeTimers();
    const f = starts();
    const stop = f.lifecycle.start();
    try {
      const before = await idle(f);
      for (const id of ["w1", "w2", "w3", "w4", "w5"]) {
        f.start(id);
        await vi.advanceTimersByTimeAsync(5_000);
      }
      await vi.advanceTimersByTimeAsync(STEP + HELLO_POLL);
      expect(f.rows.size).toBe(0);
      const spent = delta(f.statements(), before);
      expect(spent.admissions).toBe(5);
      expect(spent.statements).toBeLessThanOrEqual(5 * 10);
      expect(spent.probe).toBeLessThanOrEqual(5 * 3);
    } finally { await drained(stop); }
  });

  it("admits a start queued behind full slots when a step ends", async () => {
    vi.useFakeTimers();
    const f = starts();
    const stop = f.lifecycle.start();
    try {
      await idle(f);
      for (const id of ["w1", "w2", "w3", "w4", "w5"]) f.rows.set(id, { state: "starting", dueAt: Date.now() });
      f.lifecycle.notice();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.rows.get("w5")!.dueAt).toBeLessThanOrEqual(Date.now());
      // Queued behind this process's busy slots, the fifth is not polled: only activations' deadlines count.
      expect(f.store.nextLifecycleDue).toHaveBeenLastCalledWith({ states: [], excludeIds: ["w1", "w2", "w3", "w4"] });
      // The first four steps end together: one sweep admits the fifth.
      await vi.advanceTimersByTimeAsync(STEP + 2_000);
      expect(f.rows.get("w5")!.dueAt).toBeGreaterThan(Date.now());
      expect(f.counts().idle).toBe(3);
    } finally { await drained(stop); }
  });

  it("does not poll a stop that arrives for a row whose start step is in flight here; the step's end claims it", async () => {
    vi.useFakeTimers();
    const f = starts();
    const stop = f.lifecycle.start();
    try {
      const before = await idle(f);
      f.start("w1");
      await vi.advanceTimersByTimeAsync(5_000);
      // The person stops it mid-step: the row enters 'stopping', due now, and its notice wakes the lifecycle.
      f.rows.set("w1", { state: "stopping", dueAt: Date.now() });
      f.lifecycle.notice();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.store.nextLifecycleDue).toHaveBeenLastCalledWith({ states: ["creating", "starting", "deleting", "stopping"], excludeIds: ["w1"] });
      await vi.advanceTimersByTimeAsync(STEP - 5_000 - 1);
      expect(delta(f.statements(), before)).toMatchObject({ probe: 2, admissions: 2 });
      await vi.advanceTimersByTimeAsync(1 + 2_000);
      expect(delta(f.statements(), before)).toMatchObject({ probe: 3, admissions: 3 });
      expect(f.rows.get("w1")?.dueAt).toBeGreaterThan(Date.now());
    } finally { await drained(stop); }
  });

  it("finds a wake that waited for a stop when the stop step ends", async () => {
    vi.useFakeTimers();
    let wakeDue = false;
    const f = starts();
    f.sweepProbe.read.mockImplementation(async () => ({ due: { ...NONE, lifecycle: wakeDue || [...f.rows.values()].some(row => row.dueAt <= Date.now()) },
      lifecycleNextMs: f.rows.size ? 0 : null }));
    const stop = f.lifecycle.start();
    try {
      await idle(f);
      f.rows.set("w1", { state: "stopping", dueAt: Date.now() });
      (f.lifecycle as unknown as { step: () => Promise<void> }).step = async () => {
        await new Promise(resolve => setTimeout(resolve, STEP));
        // Stopped: a message queued meanwhile now asks for a wake, with no notice.
        f.rows.delete("w1"); wakeDue = true;
      };
      f.lifecycle.notice();
      await vi.advanceTimersByTimeAsync(0);
      const woken = f.counts().wake;
      await vi.advanceTimersByTimeAsync(STEP + 2_000);
      expect(f.counts().wake).toBe(woken + 1);
    } finally { await drained(stop); }
  });

  it("probes on a notice and sweeps every category once on a reconnect", async () => {
    vi.useFakeTimers();
    const f = starts();
    const stop = f.lifecycle.start();
    try {
      const before = await idle(f);
      f.lifecycle.notice();
      await vi.advanceTimersByTimeAsync(0);
      expect(delta(f.statements(), before)).toMatchObject({ probe: 1, admissions: 0 });
      expect(f.builds.tick).toHaveBeenLastCalledWith({ candidates: false, bases: false, sharedBase: false, observedAt: expect.any(Number) });
      f.lifecycle.wake();
      await vi.advanceTimersByTimeAsync(0);
      expect(delta(f.statements(), before)).toMatchObject({ probe: 1, admissions: 1 });
      expect(f.builds.tick).toHaveBeenLastCalledWith();
    } finally { await drained(stop); }
  });
});
