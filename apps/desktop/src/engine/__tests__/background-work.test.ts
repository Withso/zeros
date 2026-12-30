import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BackgroundWork } from "../background-work";

const SECOND = 1_000, START = 1_800_000_000_000;
let work: BackgroundWork;
const command = { tasks: [{ taskId: "1" }] as never[], activity: null }, over = { tasks: [], activity: null };
const says = (state: "running" | "idle" | "requires_action") => ({ tasks: [], activity: { state, startedAt: START } });
const report = (seconds: number, update: Parameters<BackgroundWork["reported"]>[1], id = "one", workspaceId = "ws") => {
  vi.setSystemTime(START + seconds * SECOND);
  work.reported(id, update, () => workspaceId);
};
const ranAt = (seconds: number, workspaceId = "ws") => work.ranDuring(workspaceId, START + seconds * SECOND, START + seconds * SECOND + 999);

beforeEach(() => { vi.useFakeTimers(); work = new BackgroundWork(); });
afterEach(() => { vi.useRealTimers(); });

it("counts a command and the agent's own next step, but not a process that waits for a message", () => {
  report(0, says("idle"));
  expect(ranAt(0)).toBe(false);
  for (const update of [command, says("running"), says("requires_action")]) {
    report(10, update);
    expect(ranAt(10)).toBe(true);
    report(20, says("idle"));
    expect(ranAt(30)).toBe(false);
  }
});

it("knows each period afterwards, to the second a commit is dated with", () => {
  report(10, says("running"));
  report(12.5, command);
  report(20.5, says("idle"));
  report(40, command);
  report(50, over);
  expect([5, 9, 10, 15, 20, 21, 30, 40, 50, 51].filter((at) => ranAt(at))).toEqual([10, 15, 20, 40, 50]);
});

it("counts everything while the agent still works, only in its own workspace, and until its process is gone", () => {
  report(10, command);
  report(11, command, "two", "other");
  expect([ranAt(5), ranAt(5, "other"), ranAt(5, "third")]).toEqual([true, true, false]);
  vi.setSystemTime(START + 20 * SECOND);
  work.ended("one");
  work.ended("one");
  expect([ranAt(5), ranAt(15), ranAt(21), ranAt(21, "other")]).toEqual([false, true, false, true]);
});
