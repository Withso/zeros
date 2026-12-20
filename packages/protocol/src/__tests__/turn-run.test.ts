import { describe, expect, it } from "vitest";
import { decodeStoredAgentMessage } from "../agent-messages";
import { cleanTurnRun } from "../turns";

describe("what a turn ran with", () => {
  it("keeps only bounded text and a positive whole API time", () => {
    expect(cleanTurnRun({ model: " claude-opus-5-5 ", effort: "high", apiDurationMs: 4200.6 }))
      .toEqual({ model: "claude-opus-5-5", effort: "high", apiDurationMs: 4201 });
    expect(cleanTurnRun({ model: "x".repeat(201), effort: "", apiDurationMs: -1 })).toBeNull();
    expect(cleanTurnRun({ apiDurationMs: Number.NaN, model: 5 })).toBeNull();
    for (const value of [null, undefined, "model", [], 3]) expect(cleanTurnRun(value)).toBeNull();
  });

  it("reads a mirrored prompt's run and refuses a malformed one", () => {
    const row = (run: unknown) => decodeStoredAgentMessage({ msgId: "opening", kind: "text", createdAt: 1, payload: JSON.stringify({
      id: "opening", kind: "text", role: "user", text: "Change files", createdAt: 1,
      turnSummary: { ord: 1, agentId: "claude", startedAt: 1, endedAt: 2, status: "completed", files: [], run },
    }) });
    expect(row({ model: "claude-opus-5-5", apiDurationMs: 4200 })).toMatchObject({
      kind: "text", turnSummary: { run: { model: "claude-opus-5-5", apiDurationMs: 4200 } } });
    expect(row(undefined)).toMatchObject({ kind: "text" });
    expect(row({ model: 5 }).kind).not.toBe("text");
  });
});
