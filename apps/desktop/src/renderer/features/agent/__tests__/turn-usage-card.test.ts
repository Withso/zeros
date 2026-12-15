import { describe, expect, it } from "vitest";
import { turnUsageDisplay } from "../turn-usage-card";

describe("timer usage details", () => {
  it("shows one estimated cost and cache-inclusive input without counting cache twice", () => {
    expect(
      turnUsageDisplay("claude", {
        accountingVersion: 1,
        inputTokens: 415,
        outputTokens: 20,
        cacheReadTokens: 300,
        totalCostUsd: 5.34,
      }),
    ).toEqual({
      name: "Claude",
      title: "Claude",
      speed: null,
      input: "415",
      output: "20",
      cacheRead: "300",
      cost: "$5.34",
      estimated: true,
    });
  });
  it("distinguishes included Cursor usage from unknown cost and rejects invalid amounts", () => {
    expect(
      turnUsageDisplay("cursor", { accountingVersion: 1, totalCostUsd: 0 })
        .cost,
    ).toBe("$0.00");
    for (const amount of [undefined, -1, Number.NaN, Infinity]) {
      expect(
        turnUsageDisplay("cursor", {
          accountingVersion: 1,
          totalCostUsd: amount,
        }).cost,
      ).toBe("Unavailable");
    }
  });
  it("does not fabricate Codex USD or display uncorrectable legacy totals as turn cost", () => {
    expect(
      turnUsageDisplay("codex", { accountingVersion: 1, totalCostUsd: 5 }).cost,
    ).toBe("Unavailable");
    expect(turnUsageDisplay("claude", { totalCostUsd: 5 }).cost).toBe(
      "Unavailable",
    );
    expect(turnUsageDisplay("cursor", null)).toMatchObject({
      input: "Unavailable",
      output: "Unavailable",
      cacheRead: "Unavailable",
      cost: "Unavailable",
    });
    expect(
      turnUsageDisplay("codex", { inputTokens: 100, cacheReadTokens: 80 })
        .input,
    ).toBe("100");
  });
  it("shows the engine's Codex estimate, marked estimated", () => {
    expect(
      turnUsageDisplay("codex", {
        accountingVersion: 1,
        costKind: "estimated",
        inputTokens: 300,
        cacheReadTokens: 200,
        totalCostUsd: 1.234,
      }),
    ).toMatchObject({ input: "300", cost: "$1.23", estimated: true });
    expect(
      turnUsageDisplay("codex", {
        accountingVersion: 1,
        costKind: "reported",
        totalCostUsd: 2,
      }).cost,
    ).toBe("Unavailable");
  });
});

describe("what the turn ran with", () => {
  const usage = { accountingVersion: 1 as const, inputTokens: 100, outputTokens: 3_412 };
  it("names the agent, model and effort, and the reply speed over the API time", () => {
    const details = turnUsageDisplay("claude", usage, { model: "claude-sonnet-5-5", effort: "high", apiDurationMs: 74_000 });
    expect(details.title).toBe("Claude · Sonnet 5.5 · High");
    expect(details.speed).toBe("46 tokens/s");
  });
  it("keeps an older turn to the agent's name, with no speed", () => {
    expect(turnUsageDisplay("codex", usage)).toMatchObject({ title: "Codex", speed: null });
    expect(turnUsageDisplay("claude", usage, { model: "claude-sonnet-5-5" })).toMatchObject({ title: "Claude · Sonnet 5.5", speed: null });
  });
  it("shows an unknown model id as it is and no speed without output", () => {
    expect(turnUsageDisplay("cursor", { accountingVersion: 1 }, { model: "fixture-model", apiDurationMs: 1000 }))
      .toMatchObject({ title: "Cursor · fixture-model", speed: null });
  });
});
