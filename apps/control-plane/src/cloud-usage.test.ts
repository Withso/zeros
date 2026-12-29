import { describe, expect, it } from "vitest";
import { summarizeCloudUsage, type CloudUsagePeriod } from "./cloud-usage.js";

const period = (overrides: Partial<CloudUsagePeriod> = {}): CloudUsagePeriod => ({ workspaceId: "a", userId: "one", cpus: 2, seconds: 30, ...overrides });

describe("Cloud time", () => {
  it("splits a workspace across members and sizes, keeping erased members in the total", () => {
    const result = summarizeCloudUsage([period(), period({ cpus: 4 }), period({ seconds: 60, cpus: 8, userId: "two" }),
      period({ workspaceId: "b", seconds: 120, cpus: 16, userId: null })]);
    expect(result).toMatchObject({ seconds: 240, cloudMinutes: 29.5 });
    expect(result.bySize.get(2)).toEqual({ seconds: 30, cloudMinutes: 0.5 });
    expect(result.bySize.get(4)).toEqual({ seconds: 30, cloudMinutes: 1 });
    expect(result.bySize.get(8)).toEqual({ seconds: 60, cloudMinutes: 4 });
    expect(result.bySize.get(16)).toEqual({ seconds: 120, cloudMinutes: 24 });
    expect(result.byMember.get("one")).toMatchObject({ seconds: 60, cloudMinutes: 1.5 });
    expect(result.byMember.get("two")).toMatchObject({ seconds: 60, cloudMinutes: 4 });
    expect(result.byMember.size).toBe(2);
    expect(result.byMember.get("one")?.bySize.get(4)?.seconds).toBe(30);
    expect(result.byWorkspace.get("a")).toMatchObject({ seconds: 120, cloudMinutes: 5.5 });
  });

  it("rejects unknown sizes", () => {
    expect(() => summarizeCloudUsage([period({ cpus: 3 })])).toThrow(RangeError);
  });
});
