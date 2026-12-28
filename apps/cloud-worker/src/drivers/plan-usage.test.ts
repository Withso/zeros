import { expect, it } from "vitest";
import { claudePlanUsage, codexPlanUsage } from "./plan-usage";

it("does not infer Claude utilization from a threshold or a rejection", () => {
  for (const status of ["allowed", "allowed_warning", "rejected"]) {
    const reading = claudePlanUsage({ status, rateLimitType: "five_hour", surpassedThreshold: 0.9, resetsAt: "tomorrow" });
    expect(reading?.windows).toEqual([{ id: "five-hour", usedPercent: null, resetsAt: null }]);
  }
  expect(claudePlanUsage({ status: "allowed", rateLimitType: "seven_day", utilization: 0 })?.windows?.[0]?.usedPercent).toBe(0);
  expect(claudePlanUsage({ status: "rejected", rateLimitType: "overage" })).toBeNull();
  expect(claudePlanUsage({ status: "rejected", rateLimitType: "five_hour", limitScope: "group_pool" })).toBeNull();
});

it("uses only explicit Codex durations, keeping incomplete and absent windows distinct", () => {
  const primary = { windowDurationMins: 10080, resetsAt: 1800018000, usedPercent: null };
  const secondary = { windowDurationMins: 300, resetsAt: null, usedPercent: 100 };
  expect(codexPlanUsage({ limitId: "codex", primary, secondary })?.windows).toEqual([
    { id: "weekly", usedPercent: null, resetsAt: 1800018000000 }, { id: "five-hour", usedPercent: 100, resetsAt: null },
  ]);
  expect(codexPlanUsage({ limitId: "another-model", primary })).toBeNull();
  expect(codexPlanUsage({ planType: "plus", primary: { usedPercent: 90 }, secondary: null })).toMatchObject({ plan: "plus", windows: null });
  expect(codexPlanUsage({ primary: null, secondary: null })).toBeNull();
  expect(codexPlanUsage({ primary: { ...primary, usedPercent: 110, resetsAt: "1800018000" } })?.windows)
    .toEqual([{ id: "weekly", usedPercent: null, resetsAt: null }]);
});
