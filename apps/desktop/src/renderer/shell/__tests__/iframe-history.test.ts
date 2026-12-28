import { describe, expect, it } from "vitest";

import {
  onlyHistoryStep,
  reconcileObservedIframeHistory,
  snapshotIframeHistory,
} from "../../features/browser/iframe-history";

const A = "https://example.com/a";
const B = "https://example.com/b";
const C = "https://example.com/c";

describe("iframe browser history reconciliation", () => {
  it("moves backward and forward when an in-page traversal reaches an adjacent entry", () => {
    const back = reconcileObservedIframeHistory([A, B], 1, A, null, true);
    expect(back).toEqual({ entries: [A, B], index: 0 });

    const forward = reconcileObservedIframeHistory(
      back.entries,
      back.index,
      B,
      null,
      true,
    );
    expect(forward).toEqual({ entries: [A, B], index: 1 });
  });

  it("truncates the forward arm for a genuinely new internal navigation", () => {
    expect(
      reconcileObservedIframeHistory([A, B, C], 1, `${B}/new`, null, true),
    ).toEqual({
      entries: [A, B, `${B}/new`],
      index: 2,
    });
  });

  it("appends a full navigation even when its URL matches the previous entry", () => {
    expect(reconcileObservedIframeHistory([A, B], 1, A, null, false)).toEqual({
      entries: [A, B, A],
      index: 2,
    });
  });

  it("replaces an explicitly requested entry with its redirect destination", () => {
    expect(reconcileObservedIframeHistory([A, B], 1, C, B)).toEqual({
      entries: [A, C],
      index: 1,
    });
  });

  it("snapshots entries by value so a cancelled load can restore them", () => {
    const entries = [A, B];
    const snapshot = snapshotIframeHistory(entries, 1);
    entries.push(C);
    expect(snapshot).toEqual({ entries: [A, B], index: 1 });
  });
});

describe("the one way a page can have gone through its history", () => {
  const OTHER = "https://other.example/";
  const page = (back: boolean, forward: boolean) => ({ back, forward });
  it.each([
    ["at its end", [A, B], 1, page(true, false), "back"],
    ["at its start", [A, B], 0, page(false, true), "forward"],
    ["from another site's page", [OTHER, B], 1, page(false, false), "back"],
    ["when only the page knows its history", [B], 0, page(false, true), "forward"],
    ["after an ordinary link back to a page it knows", [A, B, A], 2, page(true, false), "back"],
  ] as const)("is known %s", (_name, entries, index, ways, step) => {
    expect(onlyHistoryStep([...entries], index, ways)).toBe(step);
  });

  it.each([
    ["in the middle", [A, B, C], 1, page(true, true)],
    ["when the page sees a way the tab doesn't", [A, B], 1, page(true, true)],
    ["when neither knows a way", [A], 0, page(false, false)],
    // The page went back by itself from another site, which it can't see and the tab recorded as a new step.
    ["when another site's page may lie ahead", [A, B, OTHER, B], 3, page(true, false)],
    ["when it may lie ahead further away", [A, OTHER, B, OTHER, A], 4, page(false, false)],
  ] as const)("is not known %s", (_name, entries, index, ways) => {
    expect(onlyHistoryStep([...entries], index, ways)).toBeNull();
  });
});
