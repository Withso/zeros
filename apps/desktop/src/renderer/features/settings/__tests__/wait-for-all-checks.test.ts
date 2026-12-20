import { describe, expect, it } from "vitest";
import { allChecksHoldReason } from "../wait-for-all-checks";

describe("allChecksHoldReason", () => {
  it("names failed checks first, then running ones", () => {
    expect(allChecksHoldReason({ total: 3, failed: 1, pending: 1, checks: [] }))
      .toBe("1 check failed. Wait for every check is on in Settings › Git & PR.");
    expect(allChecksHoldReason({ total: 3, failed: 0, pending: 2, checks: [] }))
      .toBe("2 checks still running. Wait for every check is on in Settings › Git & PR.");
  });

  it("counts a check waiting for approval as still running", () => {
    expect(allChecksHoldReason({
      total: 1, failed: 0, pending: 0,
      checks: [{ name: "deploy", status: "waiting", conclusion: null, detailsUrl: null, startedAt: null, completedAt: null }],
    })).toBe("1 check still running. Wait for every check is on in Settings › Git & PR.");
  });

  it("lets Merge through once every check passed", () => {
    expect(allChecksHoldReason({ total: 2, failed: 0, pending: 0, checks: [] })).toBeNull();
  });
});
