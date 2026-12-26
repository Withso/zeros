import { describe, expect, it } from "vitest";

import { claudeLimitResetsAt, codexLimitResetsAt, mergeCodexLimits } from "../usage-limit-reset";

const NOW = Date.UTC(2026, 11, 26, 12), HOUR = 60 * 60_000;
const seconds = (ms: number) => ms / 1000;

describe("Claude's usage limit", () => {
  const limit = { status: "rejected", rateLimitType: "five_hour", resetsAt: seconds(NOW + 2 * HOUR), overageStatus: "rejected" };

  it.each(["five_hour", "seven_day", "seven_day_opus", undefined])("keeps the reset of the limit that was hit: %s", (rateLimitType) => {
    expect(claudeLimitResetsAt({ ...limit, rateLimitType }, NOW)).toBe(NOW + 2 * HOUR);
  });

  it.each([
    ["no time came", { ...limit, resetsAt: undefined }],
    ["the request may go on", { ...limit, status: "allowed_warning" }],
    ["the time has passed", { ...limit, resetsAt: seconds(NOW - 1000) }],
    ["the time is too far away", { ...limit, resetsAt: seconds(NOW + 60 * 24 * HOUR) }],
    ["the time is not a number", { ...limit, resetsAt: "4:30pm" }],
    ["extra usage is used up", { ...limit, rateLimitType: "overage" }],
    ["credits must be bought", { ...limit, errorCode: "credits_required" }],
    ["a team's budget is used up", { ...limit, limitScope: "group_pool" }],
    ["there is no notice", undefined],
  ])("knows no time when %s", (_, info) => {
    expect(claudeLimitResetsAt(info, NOW)).toBeUndefined();
  });
});

describe("Codex's usage limit", () => {
  const five = (usedPercent: number, resetsAt: number | null = seconds(NOW + 2 * HOUR)) => ({ usedPercent, windowDurationMins: 300, resetsAt });
  const week = (usedPercent: number, resetsAt: number | null = seconds(NOW + 50 * HOUR)) => ({ usedPercent, windowDurationMins: 10_080, resetsAt });
  const at = (limits: unknown, code = "usageLimitExceeded") => codexLimitResetsAt(code, limits, NOW);

  it("waits for the window that is full, and for the later one when both are", () => {
    expect(at({ primary: five(100), secondary: week(40) })).toBe(NOW + 2 * HOUR);
    expect(at({ primary: five(30), secondary: week(100) })).toBe(NOW + 50 * HOUR);
    expect(at({ primary: five(100), secondary: week(100) })).toBe(NOW + 50 * HOUR);
  });

  it.each([
    ["no window is full", { primary: five(99), secondary: week(40) }],
    ["the full window has no time", { primary: five(100, null), secondary: null }],
    ["one of two full windows has no time", { primary: five(100), secondary: week(100, null) }],
    ["the workspace's spending is stopped", { primary: five(100), secondary: null, spendControlReached: true }],
    ["the workspace ran out of credits", { primary: five(100), secondary: null, rateLimitReachedType: "workspace_member_credits_depleted" }],
    ["no limits came", null],
  ])("knows no time when %s", (_, limits) => {
    expect(at(limits)).toBeUndefined();
  });

  it("knows no time for a request rate limit, a spend limit or a busy server", () => {
    for (const code of ["rateLimitExceeded", "apiKeySpendLimitExceeded", "serverOverloaded", undefined])
      expect(codexLimitResetsAt(code, { primary: five(100), secondary: null }, NOW)).toBeUndefined();
  });

  it("keeps a window that a sparse update leaves out, and none of another limit's", () => {
    const first = mergeCodexLimits(undefined, { limitId: "codex", primary: five(80), secondary: week(100) });
    expect(at(mergeCodexLimits(first, { limitId: "codex", primary: five(90), secondary: null }))).toBe(NOW + 50 * HOUR);
    expect(at(mergeCodexLimits(first, { limitId: "other", primary: five(90), secondary: null }))).toBeUndefined();
    expect(mergeCodexLimits(first, undefined)).toEqual(first);
  });
});
