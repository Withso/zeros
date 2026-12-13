import { describe, expect, it } from "vitest";
import { CLAUDE_AUTO_COMPACT_WINDOWS, claudeAutoCompactWindowFromEnv } from "../context-usage";

describe("Claude auto-compact window", () => {
  it("offers only sizes Claude accepts (at least 100K)", () => {
    expect(Math.min(...CLAUDE_AUTO_COMPACT_WINDOWS)).toBe(100_000);
  });

  it("reads only an offered window from env and treats anything else as Default", () => {
    expect(claudeAutoCompactWindowFromEnv({ ZEROS_CLAUDE_AUTO_COMPACT_WINDOW: "200000" })).toBe(200_000);
    for (const value of [undefined, "", "50000", "200000.0", " 200000", "1e6", "123456"]) {
      expect(claudeAutoCompactWindowFromEnv(value === undefined ? {} : { ZEROS_CLAUDE_AUTO_COMPACT_WINDOW: value })).toBeUndefined();
    }
    expect(claudeAutoCompactWindowFromEnv(undefined)).toBeUndefined();
  });
});
