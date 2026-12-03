import { describe, expect, it } from "vitest";
import { shouldRenderTranscriptTurnInitially } from "../transcript-content-policy";

const decide = (input: Partial<Parameters<typeof shouldRenderTranscriptTurnInitially>[0]>) =>
  shouldRenderTranscriptTurnInitially({
    index: 0,
    turnCount: 400,
    anchorIndex: -1,
    activeProviderSegment: false,
    pendingLocalTurn: false,
    ...input,
  });

describe("initial transcript turn content", () => {
  it("keeps the tail mounted when there is no saved reading anchor", () => {
    expect(decide({ index: 394 })).toBe(true);
    expect(decide({ index: 393 })).toBe(false);
  });

  it("keeps the saved reading anchor and nearby turns mounted", () => {
    expect(decide({ index: 96, anchorIndex: 100 })).toBe(true);
    expect(decide({ index: 104, anchorIndex: 100 })).toBe(true);
    expect(decide({ index: 95, anchorIndex: 100 })).toBe(false);
    expect(decide({ index: 105, anchorIndex: 100 })).toBe(false);
    expect(decide({ index: 394, anchorIndex: 100 })).toBe(false);
  });

  it("keeps active provider and pending Local turns mounted outside the anchor and tail", () => {
    expect(decide({ index: 100, anchorIndex: 200, activeProviderSegment: true })).toBe(true);
    expect(decide({ index: 100, anchorIndex: 200, pendingLocalTurn: true })).toBe(true);
  });
});
