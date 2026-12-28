import { describe, expect, it } from "vitest";
import { summarizeCloudUsage, type CloudUsagePeriod } from "./cloud-usage.js";

const at = (seconds: number) => new Date(Date.UTC(2027, 0, 1) + seconds * 1_000);
const window = { marginSeconds: 0, from: at(0), until: at(120), asOf: at(120) };
const period = (overrides: Partial<CloudUsagePeriod> = {}): CloudUsagePeriod => ({
  workspaceId: "a", userId: "one", cpus: 2, startedAt: at(0), endedAt: at(120),
  firstMessageAt: at(-60), firstPersonActivityAt: null, lastSeenAt: null, boatStoppedAt: null, ...overrides,
});

describe("Cloud time", () => {
  it("clips to the half-open window, including fractions across month boundaries", () => {
    const rows = [period({ startedAt: at(-60), endedAt: at(-30) }), period({ startedAt: at(120), endedAt: at(240) }),
      period({ startedAt: at(-30), endedAt: at(0.125) }), period({ startedAt: at(119.5), endedAt: at(150) })];
    expect(summarizeCloudUsage(rows, window).seconds).toBe(0.625);
    expect(summarizeCloudUsage(rows, { ...window, from: at(-30), until: at(0) }).seconds).toBe(30);
    expect(summarizeCloudUsage(rows, { ...window, until: at(0) }).seconds).toBe(0);
  });

  it("starts at the earlier message or person activity and can compare message only", () => {
    const rows = [
      period({ firstMessageAt: null, firstPersonActivityAt: at(30) }),
      period({ workspaceId: "b", firstMessageAt: at(90), firstPersonActivityAt: at(60) }),
      period({ workspaceId: "c", firstMessageAt: null }),
      period({ workspaceId: "d", firstMessageAt: at(200) }),
      period({ workspaceId: "e", firstMessageAt: at(60), firstPersonActivityAt: at(90) }),
    ];
    expect(summarizeCloudUsage(rows, window).seconds).toBe(210);
    expect(summarizeCloudUsage(rows, { ...window, firstUse: "message" }).seconds).toBe(90);
  });

  it("splits a workspace across members and sizes, keeping erased members in the total", () => {
    const rows = [period({ endedAt: at(30) }), period({ startedAt: at(30), endedAt: at(60), cpus: 4 }),
      period({ startedAt: at(60), cpus: 8, userId: "two" }), period({ workspaceId: "b", cpus: 16, userId: null })];
    const result = summarizeCloudUsage(rows, window);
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

  it("caps live time at observation, respects earlier Boat evidence and never changes facts", () => {
    const open = period({ endedAt: null });
    const read = (row: CloudUsagePeriod) => summarizeCloudUsage([row], { ...window, asOf: at(100) }).seconds;
    expect(read(open)).toBe(100);
    expect(read({ ...open, lastSeenAt: at(40) })).toBe(40);
    expect(read({ ...open, lastSeenAt: at(80) })).toBe(80);
    expect(read({ ...open, boatStoppedAt: at(30) })).toBe(30);
    expect(read(period({ endedAt: at(70), boatStoppedAt: at(80) }))).toBe(70);
    expect(read(period({ endedAt: at(70), boatStoppedAt: at(40) }))).toBe(40);
    expect(read(period({ endedAt: at(70), lastSeenAt: at(10) }))).toBe(10);
    expect(read(period({ endedAt: at(70), boatStoppedAt: at(-1) }))).toBe(70);
    const stale = period({ lastSeenAt: at(10) });
    for (const endedAt of [null, at(100)]) {
      expect(summarizeCloudUsage([{ ...stale, endedAt }], { ...window, marginSeconds: 20 }).seconds).toBe(30);
    }
    expect(open.endedAt).toBeNull();
  });

  it("rejects unknown sizes, inverted windows and invalid dates", () => {
    expect(() => summarizeCloudUsage([], { ...window, marginSeconds: -1 })).toThrow(RangeError);
    expect(() => summarizeCloudUsage([period({ cpus: 3 })], window)).toThrow(RangeError);
    expect(() => summarizeCloudUsage([], { ...window, until: at(-1) })).toThrow(RangeError);
    expect(() => summarizeCloudUsage([], { ...window, asOf: new Date(NaN) })).toThrow(RangeError);
  });
});
