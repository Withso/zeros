import { expect, it } from "vitest";
import { ClaudeWakeups } from "../claude-wakeups";

const cron = (id: string, prompt = id, more: object = {}) => ({ id, prompt, ...more });
const due = (source?: string) => ({ type: "command_lifecycle", command_uuid: "c", state: "started", ...(source && { wakeup_source: source }) });

it("lets everything run until there was a Stop", () => {
  const wakeups = new ClaudeWakeups();
  expect(wakeups.list([cron("a"), cron("b")])).toHaveLength(2);
  expect(wakeups.refuses("schedule_wakeup", "a")).toBe(false);
  expect(wakeups.refuses("loop_wakeup", "unknown")).toBe(false);
  expect(wakeups.note()).toBeUndefined();
});

it("knows a job by the start of a long prompt and by a placeholder that Claude fills in", () => {
  const wakeups = new ClaudeWakeups(), long = "x".repeat(1_000);
  wakeups.list([cron("long", `${long}… [+20 chars]`), cron("loop", "<<autonomous-loop>>")]);
  wakeups.stop();
  wakeups.planned("CronCreate", { prompt: "new" }, { id: "new" });
  expect(wakeups.refuses("schedule_wakeup", `${long}${"y".repeat(20)}`)).toBe(true);
  expect(wakeups.refuses("schedule_wakeup", "# Autonomous loop check")).toBe(true);
  expect(wakeups.refuses("schedule_wakeup", "new")).toBe(false);
});

it("stops what Claude planned in the very turn that was stopped, although it learns of it later", () => {
  const wakeups = new ClaudeWakeups();
  wakeups.stop();
  expect(wakeups.refuses("schedule_wakeup", "never seen")).toBe(true);
  wakeups.planned("CronCreate", { prompt: "after" }, { id: "after" });
  expect(wakeups.list([cron("before"), cron("after")]).map(({ id }) => id)).toEqual(["after"]);
  expect(wakeups.changed()).toEqual(["before"]);
  expect(wakeups.changed()).toBeUndefined();
  expect(wakeups.note()).toContain("before");
  expect(wakeups.note()).toBeUndefined();
});

it("runs the wake-up that replaced a stopped one, and not one that Claude only took back", () => {
  const wakeups = new ClaudeWakeups();
  wakeups.list([cron("w", "check", { loop: true })]);
  wakeups.stop("w");
  wakeups.planned("ScheduleWakeup", { stop: true }, {});
  expect(wakeups.refuses("loop_wakeup", "check")).toBe(true);
  wakeups.planned("ScheduleWakeup", { prompt: "check" }, {});
  expect(wakeups.refuses("loop_wakeup", "check")).toBe(false);
  expect(wakeups.list([cron("w2", "check", { loop: true })])).toHaveLength(1);
});

it("hears the source in the frame before the hook, also when the hook overtakes it", async () => {
  const wakeups = new ClaudeWakeups();
  wakeups.observe(due());
  const source = wakeups.source(undefined);
  wakeups.observe({ ...due(), state: "completed" }); wakeups.observe(due("schedule_wakeup"));
  expect(await source).toBe("schedule_wakeup");
  // A helper's own frames say nothing about the chat.
  wakeups.observe({ ...due(), parent_tool_use_id: "agent" });
  expect(await wakeups.source(undefined)).toBe("schedule_wakeup");
  expect(await wakeups.source("loop_wakeup")).toBe("loop_wakeup");
});

it("hides only what Claude says about a refused wake-up", () => {
  const wakeups = new ClaudeWakeups(), result = { type: "result", num_turns: 0 }, blocked = { type: "system", subtype: "informational" };
  wakeups.list([cron("a")]); wakeups.stop();
  expect(wakeups.observe(result)).toBe(false);
  wakeups.observe(due("schedule_wakeup"));
  // A person's own hook can refuse it too, and that is news.
  expect(wakeups.observe(blocked)).toBe(false);
  expect(wakeups.refuses("schedule_wakeup", "a")).toBe(true);
  expect([blocked, result, { type: "assistant" }].map(frame => wakeups.observe(frame))).toEqual([true, true, false]);
  wakeups.observe({ ...due(), state: "completed" });
  expect(wakeups.observe(result)).toBe(false);
});
