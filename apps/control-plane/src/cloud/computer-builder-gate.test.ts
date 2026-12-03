import { describe, expect, it, vi } from "vitest";
import { CloudV2ComputerBuilder, type CloudV2Computers } from "./computer.js";

function setup(now?: () => number) {
  const computers = {
    options: { readyCopies: true },
    failInterrupted: vi.fn(async () => []),
    cleanupCandidates: vi.fn(async () => []),
    retryInterrupted: vi.fn(async () => 0),
    claim: vi.fn(async () => null),
    sharedBaseNow: vi.fn(async () => ({ name: null, building: false })),
    releaseLegacyBuilds: vi.fn(async () => 0),
    automaticBudgetRemaining: vi.fn(async () => 0),
    sweepCandidates: vi.fn(async () => []),
    refreshCandidates: vi.fn(async () => []),
  };
  const sharedBases = { tick: vi.fn(async () => {}) };
  const builder = new CloudV2ComputerBuilder({ computers: computers as unknown as CloudV2Computers, compute: {} as never, channel: "alpha",
    runtime: { sha256: "a".repeat(64), url: async () => "https://r2.example.test/runtime" }, cloneToken: async () => "token",
    sharedBases, refreshDelayMs: 0, ...(now ? { now } : {}) });
  return { builder, computers, sharedBases };
}

describe("Computer builder candidate gate", () => {
  it("skips cleanup, retries and claims when no candidate is due, and keeps its own-timer work", async () => {
    const f = setup();
    await f.builder.tick({ candidates: false });
    expect(f.computers.failInterrupted).not.toHaveBeenCalled();
    expect(f.computers.cleanupCandidates).not.toHaveBeenCalled();
    expect(f.computers.retryInterrupted).not.toHaveBeenCalled();
    expect(f.computers.claim).not.toHaveBeenCalled();
    expect(f.computers.releaseLegacyBuilds).toHaveBeenCalledOnce();
    expect(f.computers.sweepCandidates).toHaveBeenCalledOnce();
    expect(f.sharedBases.tick).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(f.computers.refreshCandidates).toHaveBeenCalledOnce());
  });

  it("runs every candidate scan by default and when candidates are due", async () => {
    for (const options of [undefined, { candidates: true }]) {
      const f = setup();
      await f.builder.tick(options);
      expect(f.computers.failInterrupted).toHaveBeenCalledOnce();
      expect(f.computers.cleanupCandidates).toHaveBeenCalledOnce();
      expect(f.computers.retryInterrupted).toHaveBeenCalledOnce();
      expect(f.computers.claim).toHaveBeenCalledOnce();
      expect(f.sharedBases.tick).toHaveBeenCalledOnce();
    }
  });

  it("counts a probe that found no base sweep due as that minute's sweep, so a full tick inside the minute skips it", async () => {
    let clock = 0;
    const f = setup(() => clock);
    await f.builder.tick({ candidates: false, bases: false, sharedBase: false });
    expect(f.computers.releaseLegacyBuilds).not.toHaveBeenCalled();
    clock = 59_999;
    await f.builder.tick();
    expect(f.computers.releaseLegacyBuilds).not.toHaveBeenCalled();
    expect(f.computers.sweepCandidates).not.toHaveBeenCalled();
    clock = 60_000;
    await f.builder.tick();
    expect(f.computers.releaseLegacyBuilds).toHaveBeenCalledOnce();
    expect(f.computers.sweepCandidates).toHaveBeenCalledOnce();
  });

  it("stamps a probe that found no base sweep due with when it was read, so a long cleanup cannot push the next sweep past one interval", async () => {
    let clock = 0;
    const f = setup(() => clock);
    f.computers.cleanupCandidates.mockImplementationOnce(async () => { clock += 75_000; return []; });
    await f.builder.tick({ candidates: true, bases: false, sharedBase: false, observedAt: 0 });
    expect(f.computers.releaseLegacyBuilds).not.toHaveBeenCalled();
    expect(f.sharedBases.tick).toHaveBeenLastCalledWith({ due: false, observedAt: 0 });
    // The first tick after cleanup ends finds the sweep due and runs it, as main would have at 75 s.
    clock = 77_000;
    await f.builder.tick({ candidates: false, bases: true, sharedBase: true, observedAt: 77_000 });
    expect(f.computers.releaseLegacyBuilds).toHaveBeenCalledOnce();
    expect(f.computers.sweepCandidates).toHaveBeenCalledOnce();
  });
});
