import { describe, expect, it } from "vitest";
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
  wakeups.list([cron("long", `${long}… [+20 chars]`), cron("loop", "<<autonomous-loop>>"), cron("empty", "")]);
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

describe("jobs that come due together, which Claude joins into one prompt", () => {
  const plan = (wakeups: ClaudeWakeups, ...prompts: string[]) => { for (const prompt of prompts) wakeups.planned("CronCreate", { prompt }, { id: prompt }); };
  const due = (wakeups: ClaudeWakeups, ...prompts: string[]) => {
    const prompt = prompts.join("\n");
    return wakeups.refuses("schedule_wakeup", prompt) ? "refused" : wakeups.leaves("schedule_wakeup", prompt)?.match(/<stopped>[\s\S]*?<\/stopped>/g)?.map(part => part.slice(9, -10)) ?? "runs";
  };

  it("refuses two that Stop ended, whatever was planned after it", () => {
    const wakeups = new ClaudeWakeups();
    plan(wakeups, "check A", "check B");
    wakeups.stop();
    plan(wakeups, "check C");
    expect(due(wakeups, "check A", "check B")).toBe("refused");
    expect(due(wakeups, "check C")).toBe("runs");
  });

  it("names the one that Stop ended when another was planned for the same minute", () => {
    const wakeups = new ClaudeWakeups();
    plan(wakeups, "check A");
    wakeups.stop();
    plan(wakeups, "check B");
    expect(due(wakeups, "check A", "check B")).toEqual(["check A"]);
  });

  it("refuses two that were each stopped in the list, and names one of two", () => {
    const wakeups = new ClaudeWakeups();
    plan(wakeups, "check A", "check B");
    wakeups.stop("check A");
    expect(due(wakeups, "check A", "check B")).toEqual(["check A"]);
    wakeups.stop("check B");
    expect(due(wakeups, "check A", "check B")).toBe("refused");
  });

  it("takes prompts of several lines, long ones and blank ends apart where Claude joined them", () => {
    const wakeups = new ClaudeWakeups(), lines = "  first\n\nsecond  ", long = `${"L".repeat(40)}\n${"x y ".repeat(600)}END`;
    plan(wakeups, lines, "second  ", "check C\n", "first");
    wakeups.list([...[lines, "second  ", "check C\n", "first"].map(prompt => cron(prompt)), cron("long", `${long.slice(0, 1_000)}… [+${long.length - 1_000} chars]`)]);
    wakeups.stop(lines); wakeups.stop("check C\n");
    expect(due(wakeups, lines)).toBe("refused");
    expect(due(wakeups, "second  ", lines, "check C\n", "second  ")).toEqual([lines, "check C\n"]);
    expect(due(wakeups, lines, long, "check C\n")).toEqual([lines, "check C\n"]);
    wakeups.stop("long");
    expect(due(wakeups, lines, long, "check C\n")).toBe("refused");
    expect(due(wakeups, long, "second  ")).toEqual([`${long.slice(0, 500)}…`]);
  });

  it("finds a placeholder that Claude wrote out between two others", () => {
    const wakeups = new ClaudeWakeups(), loop = "# Autonomous loop check\n\nKeep going.";
    plan(wakeups, "check A", "<<autonomous-loop>>", "check B");
    wakeups.stop("<<autonomous-loop>>");
    expect(due(wakeups, "check A", loop, "check B")).toEqual([loop]);
    wakeups.stop("check A"); wakeups.stop("check B");
    expect(due(wakeups, "check A", loop, "check B")).toBe("refused");
  });

  it("keeps a job in mind that Claude saved in the folder and leaves out of its list", () => {
    const wakeups = new ClaudeWakeups();
    wakeups.planned("CronCreate", { prompt: "check A" }, { id: "a", durable: true });
    wakeups.list([]);
    wakeups.stop();
    plan(wakeups, "check B");
    expect(wakeups.changed()).toEqual(["a"]);
    expect(due(wakeups, "check A")).toBe("refused");
  });

  it("splits a long prompt of many lines among many jobs at once", () => {
    const wakeups = new ClaudeWakeups(), prompts = Array.from({ length: 50 }, (_, i) => `${"same start ".repeat(400)}\n${"- step\n".repeat(200)}${i}`);
    plan(wakeups, ...prompts);
    wakeups.stop(prompts[7]);
    const started = performance.now();
    expect(due(wakeups, ...prompts)).toHaveLength(1);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

it("knows a prompt that is nothing but planned work", () => {
  const wakeups = new ClaudeWakeups();
  wakeups.list([cron("a", "check A"), cron("w", "check W", { loop: true }), cron("loop", "<<autonomous-loop>>")]);
  expect(["check A", "check W", "check A\ncheck A", "check A please", "hello", "check A\nhello", ""].map(prompt => wakeups.knows(prompt)))
    .toEqual([true, true, true, false, false, false, false]);
});
