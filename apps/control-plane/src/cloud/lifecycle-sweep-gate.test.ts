import { afterEach, describe, expect, it, vi } from "vitest";
import { CloudV2Lifecycle, type CloudV2LifecycleDeps, type CloudV2LifecycleWorkspace } from "./lifecycle.js";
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
    nextLifecycleDue: vi.fn(async (): Promise<number | null> => null),
    leasesDue: vi.fn(async () => []),
    healCandidates: vi.fn(async () => []), healDue: vi.fn(async () => false), healFailed: vi.fn(async () => false),
    transition: vi.fn(async () => null),
    defer: vi.fn(async () => {}),
    restoreReturningPrivate: vi.fn(async () => 0), archiveDepartedPrivate: vi.fn(async () => []), startRetentionClocks: vi.fn(async () => 0),
    archiveInactive: vi.fn(async () => ({ archived: [], notices: 0 })),
    claimCheckpointRetry: vi.fn(async () => null), claimMaintenanceWake: vi.fn(async () => null),
    maintenanceBacklog: vi.fn(async () => ({ deadlines: [], usedToday: 0 })), clearStaleMaintenance: vi.fn(async () => 0),
    silentWorkers: vi.fn(async (_before: Date, _limit: number): Promise<{ id: string; silentSince: string; pending: "turn" | "message" }[]> => []),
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

  it("reads no deadline after a probed sweep that found none, and reads it as before when the probe found one or lifecycle work ran", async () => {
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
      // A deadline the probe found is read again after the sweep: another replica may have shortened it without a notice.
      next = 20_000;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.counts().probe).toBe(2);
      expect(f.store.nextLifecycleDue).toHaveBeenCalledTimes(2);
      // A sweep that admitted lifecycle work reads the deadline after it, as before.
      due = { ...NONE, lifecycle: true }; next = null;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.counts().probe).toBe(3);
      expect(f.store.nextLifecycleDue).toHaveBeenCalledTimes(3);
      // A probe whose deadline term could not be evaluated falls back to the read.
      due = NONE; next = undefined;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.counts().probe).toBe(4);
      expect(f.store.nextLifecycleDue).toHaveBeenCalledTimes(4);
    } finally { await stop(); }
  });

  it.each([10_000, 5_000])("sweeps at a retry another replica deferred to %i ms without a notice, though the probe saw a later deadline", async (deferred) => {
    vi.useFakeTimers();
    const f = setup(async () => NONE, [], () => 50_000);
    const stop = f.lifecycle.start();
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.counts().probe).toBe(1);
      // Replica B records a shorter retry and shuts down; no state changes, so no notice.
      f.store.nextLifecycleDue.mockResolvedValue(deferred);
      await vi.advanceTimersByTimeAsync(60_000);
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
    const f = setup(async () => due);
    const stop = f.lifecycle.start();
    const inFlight = (f.lifecycle as unknown as { inFlight: Map<string, Promise<void>> }).inFlight;
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      expect(f.store.healCandidates).toHaveBeenCalledOnce();
      // Slots full when the heal scan's minute comes round, with nothing to heal.
      await vi.advanceTimersByTimeAsync(59_000);
      for (const id of ["a", "b", "c", "d"]) inFlight.set(id, new Promise(() => {}));
      await vi.advanceTimersByTimeAsync(1_500);
      expect(f.counts().probe).toBeGreaterThanOrEqual(1);
      // A workspace becomes eligible, then the slots clear: the next sweep scans it.
      due = { ...NONE, heal: true };
      await vi.advanceTimersByTimeAsync(1_000);
      inFlight.clear();
      await vi.advanceTimersByTimeAsync(4_000);
      expect(f.store.healCandidates).toHaveBeenCalledTimes(2);
    } finally { inFlight.clear(); await stop(); }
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
      f.store.silentWorkers.mockImplementation(async () => [{ id, silentSince: new Date(Date.now() - 21 * 60_000).toISOString(), pending: "turn" }]);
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

  it("keeps lifecycle admission ungated while a step is in flight", async () => {
    vi.useFakeTimers();
    const claimed = [stopping()];
    const f = setup(async () => NONE, claimed);
    const stop = f.lifecycle.start();
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      claimed.length = 0;
      expect(f.counts().claims).toBe(2);
      // The stop step waits on its worker; the next sweeps still admit.
      await vi.advanceTimersByTimeAsync(4_000);
      expect(f.counts().claims).toBeGreaterThanOrEqual(4);
      expect(f.counts().idle).toBeGreaterThanOrEqual(2);
      f.release(true);
    } finally { f.release(true); await stop(); }
  });
});
