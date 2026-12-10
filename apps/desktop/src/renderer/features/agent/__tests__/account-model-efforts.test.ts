import { describe, expect, it } from "vitest";
import { withAccountEfforts } from "../session-config-options";

describe("withAccountEfforts", () => {
  const live = [
    { value: "gemini-pro", label: "Gemini Pro", effortLevels: [] },
    { value: "gemini-flash", label: "Gemini Flash", effortLevels: [] },
  ];

  it("gives a live session's models the levels the account list has for them", () => {
    const account = [
      { value: "gemini-pro", label: "Gemini Pro", effortLevels: ["low", "high"] as const },
      { value: "gemini-flash", label: "Gemini Flash", effortLevels: [] },
    ].map((option) => ({ ...option, effortLevels: [...option.effortLevels] }));
    const merged = withAccountEfforts(live, account);
    expect(merged[0]!.effortLevels).toEqual(["low", "high"]);
    expect(merged[1]!.effortLevels).toEqual([]);
  });

  it("leaves the models alone without an account list", () => {
    expect(withAccountEfforts(live, undefined)).toBe(live);
  });

  it("keeps levels the session already lists", () => {
    const own = [{ value: "gemini-pro", label: "Gemini Pro", effortLevels: ["medium" as const] }];
    const account = [{ value: "gemini-pro", label: "Gemini Pro", effortLevels: ["low" as const, "high" as const] }];
    expect(withAccountEfforts(own, account)[0]!.effortLevels).toEqual(["medium"]);
  });
});
