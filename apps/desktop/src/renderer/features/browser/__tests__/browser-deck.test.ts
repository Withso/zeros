import { describe, expect, it } from "vitest";

import {
  BROWSER_DECK_AGENT_SCALE_RANGE,
  BROWSER_DECK_DONE_LINGER_MS,
  BROWSER_DECK_SPREAD_PX,
  BROWSER_DECK_TUCK_PX,
  browserDeckAgentJoins,
  browserDeckAgentScale,
  browserDeckAgentState,
  browserDeckCornerSides,
  browserDeckOffsets,
  browserDeckOrder,
  browserDeckOverflow,
  nearestBrowserDeckCorner,
  nextBrowserDeckDone,
} from "../browser-deck";

describe("browser deck order and layout", () => {
  it("puts the chosen card in front and the rest newest first", () => {
    expect(browserDeckOrder(["a", "b", "c"], null)).toEqual(["c", "b", "a"]);
    expect(browserDeckOrder(["a", "b", "c"], "a")).toEqual(["a", "c", "b"]);
    // A front card that left the deck no longer leads.
    expect(browserDeckOrder(["a", "b"], "gone")).toEqual(["b", "a"]);
  });

  it("tucks cards 10px apart and spreads them 40px apart on hover", () => {
    expect(browserDeckOffsets(3, false).map((card) => card.offset)).toEqual([
      0,
      BROWSER_DECK_TUCK_PX,
      2 * BROWSER_DECK_TUCK_PX,
    ]);
    expect(browserDeckOffsets(3, true).map((card) => card.offset)).toEqual([
      0,
      BROWSER_DECK_SPREAD_PX,
      2 * BROWSER_DECK_SPREAD_PX,
    ]);
  });

  it("draws three cards and counts the rest", () => {
    expect(browserDeckOffsets(5, false).map((card) => card.visible)).toEqual([
      true,
      true,
      true,
      false,
      false,
    ]);
    expect(browserDeckOverflow(5)).toBe(2);
    expect(browserDeckOverflow(2)).toBe(0);
  });

  it("snaps a drag to the nearest corner of the chat column", () => {
    const area = { left: 300, top: 40, width: 800, height: 600 };
    expect(nearestBrowserDeckCorner({ x: 1000, y: 600 }, area)).toBe(
      "bottom-right",
    );
    expect(nearestBrowserDeckCorner({ x: 320, y: 60 }, area)).toBe("top-left");
    expect(nearestBrowserDeckCorner({ x: 320, y: 600 }, area)).toBe(
      "bottom-left",
    );
    expect(nearestBrowserDeckCorner({ x: 1000, y: 60 }, area)).toBe(
      "top-right",
    );
    expect(browserDeckCornerSides("top-left")).toEqual({
      bottom: false,
      right: false,
    });
  });
});

describe("browser deck agent cards", () => {
  it("names every agent state and drops a page the agent no longer has", () => {
    expect(
      browserDeckAgentState({ status: "working", actor: "agent" }, false),
    ).toBe("working");
    expect(browserDeckAgentState({ status: "ready", actor: "agent" }, false)).toBe(
      "thinking",
    );
    expect(
      browserDeckAgentState(
        { status: "awaiting-confirmation", actor: "agent" },
        false,
      ),
    ).toBe("waiting");
    expect(
      browserDeckAgentState({ status: "ready", actor: "user", paused: true }, false),
    ).toBe("paused");
    expect(browserDeckAgentState({ status: "ready", actor: "user" }, true)).toBe(
      "done",
    );
    expect(browserDeckAgentState({ status: "ready", actor: "user" }, false)).toBe(
      null,
    );
    expect(browserDeckAgentState({ status: "closed", actor: "agent" }, true)).toBe(
      null,
    );
  });

  it("joins every working agent whose tab is off screen (N14)", () => {
    expect(
      browserDeckAgentJoins({ state: "working", tabVisible: false, hidden: false }),
    ).toBe(true);
    expect(
      browserDeckAgentJoins({ state: "working", tabVisible: true, hidden: false }),
    ).toBe(false);
    expect(
      browserDeckAgentJoins({ state: "waiting", tabVisible: false, hidden: true }),
    ).toBe(false);
    expect(
      browserDeckAgentJoins({ state: null, tabVisible: false, hidden: false }),
    ).toBe(false);
  });

  it("keeps a finished agent's card for four seconds, then lets it go", () => {
    const finished = {
      browserSessionId: "a",
      status: "ready" as const,
      actor: "user" as const,
    };
    const started = nextBrowserDeckDone({
      previousAgentSessions: new Set(["a"]),
      activities: [finished],
      done: new Map(),
      now: 1_000,
    });
    expect(started.get("a")).toBe(1_000 + BROWSER_DECK_DONE_LINGER_MS);
    // The linger keeps its deadline across renders.
    expect(
      nextBrowserDeckDone({
        previousAgentSessions: new Set(),
        activities: [finished],
        done: started,
        now: 2_000,
      }).get("a"),
    ).toBe(1_000 + BROWSER_DECK_DONE_LINGER_MS);
    expect(
      nextBrowserDeckDone({
        previousAgentSessions: new Set(),
        activities: [finished],
        done: started,
        now: 1_000 + BROWSER_DECK_DONE_LINGER_MS,
      }).size,
    ).toBe(0);
    // A page that was never in the deck, or that the agent took back, is
    // not done.
    expect(
      nextBrowserDeckDone({
        previousAgentSessions: new Set(),
        activities: [finished],
        done: new Map(),
        now: 1_000,
      }).size,
    ).toBe(0);
    expect(
      nextBrowserDeckDone({
        previousAgentSessions: new Set(),
        activities: [{ ...finished, actor: "agent" }],
        done: started,
        now: 1_500,
      }).size,
    ).toBe(0);
    // A taken-over page is paused, not done.
    expect(
      nextBrowserDeckDone({
        previousAgentSessions: new Set(["a"]),
        activities: [{ ...finished, paused: true }],
        done: new Map(),
        now: 1_000,
      }).size,
    ).toBe(0);
  });

  it("scales an agent card from its free corner within its limits", () => {
    const start = { scale: 1, width: 300, height: 200 };
    const max = { width: 900, height: 600 };
    expect(browserDeckAgentScale(start, 0, 0, max)).toBe(1);
    expect(browserDeckAgentScale(start, 150, 0, max)).toBeCloseTo(1.5);
    expect(browserDeckAgentScale(start, -1_000, -1_000, max)).toBe(
      BROWSER_DECK_AGENT_SCALE_RANGE.min,
    );
    expect(browserDeckAgentScale(start, 5_000, 0, max)).toBe(
      BROWSER_DECK_AGENT_SCALE_RANGE.max,
    );
    expect(
      browserDeckAgentScale(start, 5_000, 0, { width: 450, height: 600 }),
    ).toBeCloseTo(1.5);
  });
});
