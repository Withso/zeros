import { describe, expect, it } from "vitest";
import { planResetLabel, planTitle } from "../plan-usage";

describe("planTitle", () => {
  it("names the product before a bare plan", () => {
    expect(planTitle("claude", "max")).toBe("Claude Max");
    expect(planTitle("codex", "pro")).toBe("ChatGPT Pro");
    expect(planTitle("cursor", "Pro")).toBe("Cursor Pro");
  });
  it("keeps a plan that already names the product, and falls back to it", () => {
    expect(planTitle("claude", "Claude Team")).toBe("Claude Team");
    expect(planTitle("codex", undefined)).toBe("ChatGPT");
    expect(planTitle("claude", "  ")).toBe("Claude");
  });
});

describe("planResetLabel", () => {
  const now = new Date(2026, 11, 15, 8, 0).getTime();
  const at = (minutes: number) => now + minutes * 60_000;
  it("counts minutes and hours within a day", () => {
    expect(planResetLabel(at(42), now)).toBe("Resets in 42 min");
    expect(planResetLabel(at(130), now)).toBe("Resets in 2 h 10 min");
    expect(planResetLabel(at(180), now)).toBe("Resets in 3 h");
  });
  it("names the weekday and time within a week, then the date", () => {
    expect(planResetLabel(new Date(2026, 11, 21, 9, 0).getTime(), now)).toBe("Resets Monday 9:00");
    expect(planResetLabel(new Date(2027, 0, 1, 0, 0).getTime(), now)).toBe("Resets 1 January");
  });
  it("says when the time is missing or past", () => {
    expect(planResetLabel(undefined, now)).toBe("Reset time unavailable");
    expect(planResetLabel(now - 1, now)).toBe("Reset pending");
  });
});
