import { describe, expect, it } from "vitest";
import { withCodexEstimatedCost } from "../estimated-cost";

const usage = { inputTokens: 300_000, cacheReadTokens: 200_000, outputTokens: 10_000, reasoningTokens: 4_000 };

describe("Codex estimated cost", () => {
  it("bills cache reads at the cached rate and reasoning as part of output", () => {
    // 100K ordinary × $1.75 + 200K cached × $0.175 + 10K output × $14.
    expect(withCodexEstimatedCost(usage, { model: "gpt-5.3-codex", apiKeyBilling: true })).toEqual({
      ...usage, costKind: "estimated", totalCostUsd: 0.35,
    });
  });

  it("leaves Fast, plan sign-ins, unknown models and incomplete counts unpriced", () => {
    for (const turn of [
      { model: "gpt-5.3-codex", apiKeyBilling: true, serviceTier: "priority" },
      { model: "gpt-5.3-codex", apiKeyBilling: false },
      { model: "gpt-5.3-codex-preview", apiKeyBilling: true },
      { model: null, apiKeyBilling: true },
    ]) expect(withCodexEstimatedCost(usage, turn)).toBe(usage);
    expect(withCodexEstimatedCost({ inputTokens: 5 }, { model: "gpt-5.3-codex", apiKeyBilling: true }))
      .not.toHaveProperty("totalCostUsd");
  });
});
