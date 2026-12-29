import { describe, expect, it } from "vitest";
import { MACHINE_SIZES, ORGANIZATION_PLANS, PLAN_IDS, cloudMinutes, planAllowsMachine } from "./plans.js";

describe("organization plans", () => {
  it("keeps the complete limits in plan order", () => {
    expect(PLAN_IDS).toEqual(["free", "lite", "pro", "max", "ultra", "internal"]);
    expect(ORGANIZATION_PLANS).toEqual({
      free: {
        cloudMinutesPerMonth: 0, largestMachineCpus: 0, cloudMemoryGbAtOnce: 0,
        otherComputers: 0, connectionMessagesPerMonth: 0, storageBytes: 0, members: 1, cloudBots: false,
      },
      lite: {
        cloudMinutesPerMonth: 17_000, largestMachineCpus: 4, cloudMemoryGbAtOnce: 64,
        otherComputers: null, connectionMessagesPerMonth: 100_000_000, storageBytes: 10_000_000_000, members: 3, cloudBots: true,
      },
      pro: {
        cloudMinutesPerMonth: 60_000, largestMachineCpus: 8, cloudMemoryGbAtOnce: 128,
        otherComputers: null, connectionMessagesPerMonth: 300_000_000, storageBytes: 50_000_000_000, members: null, cloudBots: true,
      },
      max: {
        cloudMinutesPerMonth: 200_000, largestMachineCpus: 16, cloudMemoryGbAtOnce: 512,
        otherComputers: null, connectionMessagesPerMonth: 500_000_000, storageBytes: 250_000_000_000, members: null, cloudBots: true,
      },
      ultra: {
        cloudMinutesPerMonth: 420_000, largestMachineCpus: 16, cloudMemoryGbAtOnce: 1_024,
        otherComputers: null, connectionMessagesPerMonth: 1_000_000_000, storageBytes: 1_000_000_000_000, members: null, cloudBots: true,
      },
      internal: {
        cloudMinutesPerMonth: null, largestMachineCpus: 16, cloudMemoryGbAtOnce: null,
        otherComputers: null, connectionMessagesPerMonth: null, storageBytes: null, members: null, cloudBots: true,
      },
    });
  });

  it("counts elapsed minutes at the rate for each machine", () => {
    expect(MACHINE_SIZES).toEqual([
      { cpus: 2, memoryGb: 4, cloudMinutesPerMinute: 1 },
      { cpus: 4, memoryGb: 8, cloudMinutesPerMinute: 2 },
      { cpus: 8, memoryGb: 16, cloudMinutesPerMinute: 4 },
      { cpus: 16, memoryGb: 32, cloudMinutesPerMinute: 12 },
    ]);
    expect(MACHINE_SIZES.map(({ cpus }) => cloudMinutes(cpus, 2.5))).toEqual([2.5, 5, 10, 30]);
  });

  it.each(PLAN_IDS)("allows only known sizes up to the ceiling for %s", (id) => {
    const largest = ORGANIZATION_PLANS[id].largestMachineCpus;
    expect([0, ...MACHINE_SIZES.map(size => size.cpus)]).toContain(largest);
    for (const { cpus } of MACHINE_SIZES) expect(planAllowsMachine(id, cpus)).toBe(cpus <= largest);
    for (const cpus of [0, 3, 32]) expect(planAllowsMachine(id, cpus)).toBe(false);
  });

  it.each([-1, NaN, Infinity, -Infinity])("rejects invalid elapsed minutes (%s)", minutes => {
    expect(() => cloudMinutes(4, minutes)).toThrow(RangeError);
  });

  it("refuses to count unknown machines even for zero minutes", () => {
    expect(() => cloudMinutes(3, 0)).toThrow(RangeError);
  });

  it("never reduces a limit from free through ultra", () => {
    const tiers = PLAN_IDS.filter(id => id !== "internal");
    for (const [index, id] of tiers.entries()) {
      const previous = tiers[index - 1];
      if (!previous) continue;
      const limits = ORGANIZATION_PLANS[id];
      for (const key of Object.keys(limits) as (keyof typeof limits)[]) {
        expect(Number(limits[key] ?? Infinity), key).toBeGreaterThanOrEqual(Number(ORGANIZATION_PLANS[previous][key] ?? Infinity));
      }
    }
  });
});
