import { describe, expect, it } from "vitest";
import { CloudV2StartQueue } from "./start-queue.js";

const at = (id: string) => ({ id, updatedAt: "2026-12-31T12:00:00.000Z" });

describe("the queue of starts Boat has no place for", () => {
  it("lets everybody through until a refusal, then one after the named wait", () => {
    const queue = new CloudV2StartQueue();
    expect([queue.starts(0), queue.waiting(0)]).toEqual([Infinity, false]);
    queue.refused(at("a"), 1_000, 5_000);
    expect([queue.starts(5_999), queue.waiting(5_999), queue.nextIn(2_000)]).toEqual([0, true, 4_000]);
    expect(queue.starts(6_000)).toBe(1);
    queue.asks("b", 6_000);
    expect(queue.starts(6_000)).toBe(0);
    expect([queue.passes("a"), queue.passes("b")]).toEqual([false, true]);
  });
  it("opens for all when the one that asked got a place, and for nobody else's", () => {
    const queue = new CloudV2StartQueue();
    queue.refused(at("a"), 0, 1_000);
    expect(queue.placed("late")).toBe(false);
    expect(queue.waiting(0)).toBe(true);
    queue.asks("b", 1_000);
    expect(queue.placed("b")).toBe(true);
    expect([queue.starts(0), queue.waiting(0)]).toEqual([Infinity, false]);
  });
  it("gives the next one its turn at once when the one that asked ended for its own reason", () => {
    const queue = new CloudV2StartQueue();
    queue.refused(at("a"), 0, 1_000); queue.asks("b", 1_000); queue.ended("b");
    expect(queue.starts(1_000)).toBe(1);
  });
  it("doesn't wait for one that asks and gets no answer: the next one asks after half a minute", () => {
    const queue = new CloudV2StartQueue();
    queue.refused(at("a"), 0, 1_000); queue.asks("b", 1_000);
    expect([queue.starts(30_999), queue.nextIn(11_000)]).toEqual([0, 20_000]);
    expect(queue.starts(31_000)).toBe(1);
    queue.asks("c", 31_000);
    // The late answer of the first one still counts for all, and its end takes nobody's turn.
    queue.ended("b");
    expect(queue.starts(31_000)).toBe(0);
    expect(queue.placed("c")).toBe(true);
  });
  it("keeps the longer wait when several were refused together", () => {
    const queue = new CloudV2StartQueue();
    queue.refused(at("a"), 0, 60_000); queue.refused(at("b"), 10, 1_000);
    expect(queue.starts(59_999)).toBe(0);
  });
  it("ends by itself when nobody asks any more", () => {
    const queue = new CloudV2StartQueue();
    queue.refused(at("a"), 0, 1_000);
    expect(queue.waiting(60_000)).toBe(true);
    expect([queue.waiting(200_000), queue.starts(200_000)]).toEqual([false, Infinity]);
  });
  it("remembers the first refusal of this start, not of an earlier one of the same workspace", () => {
    const queue = new CloudV2StartQueue();
    expect(queue.refused(at("a"), 5, 1)).toBe(5);
    expect(queue.refused(at("a"), 900, 1)).toBe(5);
    expect(queue.firstRefusal(at("a"))).toBe(5);
    const again = { id: "a", updatedAt: "2026-12-31T13:00:00.000Z" };
    expect(queue.firstRefusal(again)).toBeUndefined();
    expect(queue.refused(again, 1_000, 1)).toBe(1_000);
  });
  it("names the organizations it served, the longest ago first", () => {
    const queue = new CloudV2StartQueue();
    queue.served("one"); queue.served("two"); queue.served("one");
    expect(queue.lastServed).toEqual(["two", "one"]);
  });
});
