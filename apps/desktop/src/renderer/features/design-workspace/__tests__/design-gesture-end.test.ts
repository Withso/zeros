import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDesignGestureEnd } from "../design-gesture-end";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function setup() {
  let next = 1, hidden = false;
  const pending = new Map<number, FrameRequestCallback>(), ended: string[] = [];
  const gesture = createDesignGestureEnd(80,
    (callback) => { const id = next++; pending.set(id, callback); return id; },
    (id) => { pending.delete(id); }, () => hidden);
  return {
    ended, pending,
    input: (name: string) => gesture.touch(() => ended.push(name)),
    cancel: () => gesture.cancel(),
    hide: () => { hidden = true; },
    /** One display frame: waiting input first, then animation callbacks. */
    frame(input?: string) {
      if (input) gesture.touch(() => ended.push(input));
      const due = [...pending]; pending.clear();
      for (const [, callback] of due) callback(0);
    },
  };
}

it("ends once, with the frame after the pause", () => {
  const { ended, pending, input, frame } = setup();
  input("first"); vi.advanceTimersByTime(60);
  input("last"); vi.advanceTimersByTime(79);
  frame();
  expect(ended).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(ended).toEqual([]);
  frame();
  expect(ended).toEqual(["last"]);
  vi.advanceTimersByTime(500); frame();
  expect(ended).toEqual(["last"]);
  expect(pending.size).toBe(0);
});

it("goes on when the late frame of a slow canvas still brings input", () => {
  const { ended, input, frame } = setup();
  input("step 0");
  for (let step = 1; step <= 5; step++) {
    // Each frame takes longer than the pause; its input waited for it.
    vi.advanceTimersByTime(140);
    frame(`step ${step}`);
    expect(ended).toEqual([]);
  }
  vi.advanceTimersByTime(80); frame();
  expect(ended).toEqual(["step 5"]);
});

it("can be cancelled in the pause and while it waits for the frame", () => {
  const { ended, pending, input, cancel, frame } = setup();
  input("a"); vi.advanceTimersByTime(40); cancel(); vi.advanceTimersByTime(200); frame();
  input("b"); vi.advanceTimersByTime(80); expect(pending.size).toBe(1); cancel(); frame();
  expect(ended).toEqual([]);
  expect(pending.size).toBe(0);
});

it("ends without a frame on a page nobody sees", () => {
  const { ended, pending, input, hide } = setup();
  input("a"); hide(); vi.advanceTimersByTime(80);
  expect(ended).toEqual(["a"]);
  expect(pending.size).toBe(0);
});
