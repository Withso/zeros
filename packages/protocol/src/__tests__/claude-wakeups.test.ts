import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeWakeups } from "../claude-wakeups";

const cron = (id: string, prompt = id, more: object = {}) => ({ id, prompt, ...more });
const saved = (wakeups: ClaudeWakeups) => { let ids: string[] | undefined; void wakeups.save(async stopped => { ids = stopped; }); return ids; };
const due = (source?: string) => ({ type: "command_lifecycle", command_uuid: "c", state: "started", ...(source && { wakeup_source: source }) });

it("lets everything run until there was a Stop", () => {
  const wakeups = new ClaudeWakeups();
  expect(wakeups.list([cron("a"), cron("b")])).toHaveLength(2);
  expect(wakeups.arrives("schedule_wakeup", "a").refused).toBe(false);
  expect(wakeups.arrives("loop_wakeup", "unknown").refused).toBe(false);
  expect(wakeups.note()).toBeUndefined();
});

it("knows a job by the start of a long prompt and by a placeholder that Claude fills in", () => {
  const wakeups = new ClaudeWakeups(), long = "x".repeat(1_000);
  wakeups.list([cron("long", `${long}… [+20 chars]`), cron("loop", "<<autonomous-loop>>"), cron("empty", "")]);
  wakeups.stop();
  wakeups.planned("CronCreate", { prompt: "new" }, { id: "new" });
  expect(wakeups.arrives("schedule_wakeup", `${long}${"y".repeat(20)}`).refused).toBe(true);
  expect(wakeups.arrives("schedule_wakeup", "# Autonomous loop check").refused).toBe(true);
  expect(wakeups.arrives("schedule_wakeup", "new").refused).toBe(false);
});

it("stops what Claude planned in the very turn that was stopped, although it learns of it later", () => {
  const wakeups = new ClaudeWakeups();
  wakeups.stop();
  expect(wakeups.arrives("schedule_wakeup", "never seen").refused).toBe(true);
  wakeups.planned("CronCreate", { prompt: "after" }, { id: "after" });
  expect(wakeups.list([cron("before"), cron("after")]).map(({ id }) => id)).toEqual(["after"]);
  expect(saved(wakeups)).toEqual(["before"]);
  expect(saved(wakeups)).toBeUndefined();
  expect(wakeups.note()).toContain("before");
  expect(wakeups.note()).toBeUndefined();
});

it("runs the wake-up that replaced a stopped one, and not one that Claude only took back", () => {
  const wakeups = new ClaudeWakeups();
  wakeups.list([cron("w", "check", { loop: true })]);
  wakeups.stop("w");
  wakeups.planned("ScheduleWakeup", { stop: true }, {});
  expect(wakeups.arrives("loop_wakeup", "check").refused).toBe(true);
  wakeups.planned("ScheduleWakeup", { prompt: "check" }, {});
  expect(wakeups.arrives("loop_wakeup", "check").refused).toBe(false);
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
  expect(wakeups.arrives("schedule_wakeup", "a").refused).toBe(true);
  expect([blocked, result, { type: "assistant" }].map(frame => wakeups.observe(frame))).toEqual([true, true, false]);
  wakeups.observe({ ...due(), state: "completed" });
  expect(wakeups.observe(result)).toBe(false);
});

describe("jobs that come due together, which Claude joins into one prompt", () => {
  const plan = (wakeups: ClaudeWakeups, ...prompts: string[]) => { for (const prompt of prompts) wakeups.planned("CronCreate", { prompt }, { id: prompt }); };
  /** "runs", "refused", or what of it goes to Claude again. */
  const due = (wakeups: ClaudeWakeups, ...prompts: string[]) => {
    const { refused, rest, unclear } = wakeups.arrives("schedule_wakeup", prompts.join("\n"));
    expect(unclear).toBeUndefined();
    return rest ? rest.text.split("\n") : refused ? "refused" : "runs";
  };

  it("refuses two that Stop ended, whatever was planned after it", () => {
    const wakeups = new ClaudeWakeups();
    plan(wakeups, "check A", "check B");
    wakeups.stop();
    plan(wakeups, "check C");
    expect(due(wakeups, "check A", "check B")).toBe("refused");
    expect(due(wakeups, "check C")).toBe("runs");
  });

  it("sends the one again that was planned for the same minute after the other was stopped", () => {
    const wakeups = new ClaudeWakeups();
    plan(wakeups, "check A");
    wakeups.stop();
    plan(wakeups, "check B");
    expect(due(wakeups, "check A", "check B")).toEqual(["check B"]);
  });

  it("refuses two that were each stopped in the list, and sends the other of two again", () => {
    const wakeups = new ClaudeWakeups();
    plan(wakeups, "check A", "check B");
    wakeups.stop("check A");
    expect(due(wakeups, "check A", "check B")).toEqual(["check B"]);
    wakeups.stop("check B");
    expect(due(wakeups, "check A", "check B")).toBe("refused");
  });

  it("takes prompts of several lines, long ones and blank ends apart where Claude joined them", () => {
    const wakeups = new ClaudeWakeups(), lines = "  first\n\nsecond  ", long = `${"L".repeat(40)}\n${"x y ".repeat(600)}END`;
    plan(wakeups, lines, "second  ", "check C\n", "first");
    wakeups.list([...[lines, "second  ", "check C\n", "first"].map(prompt => cron(prompt)), cron("long", `${long.slice(0, 1_000)}… [+${long.length - 1_000} chars]`)]);
    wakeups.stop(lines); wakeups.stop("check C\n");
    expect(due(wakeups, lines)).toBe("refused");
    expect(due(wakeups, "second  ", lines, "check C\n", "second  ")).toEqual(["second  ", "second  "]);
    expect(due(wakeups, lines, long, "check C\n")?.toString()).toBe(long.split("\n").toString());
    wakeups.stop("long");
    expect(due(wakeups, lines, long, "check C\n")).toBe("refused");
    expect(due(wakeups, long, "second  ")).toEqual(["second  "]);
  });

  it("finds a placeholder that Claude wrote out between two others", () => {
    const wakeups = new ClaudeWakeups(), loop = "# Autonomous loop check\n\nKeep going.";
    plan(wakeups, "check A", "<<autonomous-loop>>", "check B");
    wakeups.stop("<<autonomous-loop>>");
    expect(due(wakeups, "check A", loop, "check B")).toEqual(["check A", "check B"]);
    wakeups.stop("check A"); wakeups.stop("check B");
    expect(due(wakeups, "check A", loop, "check B")).toBe("refused");
  });

  it("keeps a job in mind that Claude saved in the folder and leaves out of its list", () => {
    const wakeups = new ClaudeWakeups();
    wakeups.planned("CronCreate", { prompt: "check A" }, { id: "a", durable: true });
    wakeups.list([]);
    wakeups.stop();
    plan(wakeups, "check B");
    expect(saved(wakeups)).toEqual(["a"]);
    expect(due(wakeups, "check A")).toBe("refused");
  });

  it("splits a long prompt of many lines among many jobs at once", () => {
    const wakeups = new ClaudeWakeups(), prompts = Array.from({ length: 50 }, (_, i) => `${"same start ".repeat(400)}\n${"- step\n".repeat(200)}${i}`);
    plan(wakeups, ...prompts);
    wakeups.stop(prompts[7]);
    const started = performance.now();
    expect(due(wakeups, ...prompts)).toEqual(prompts.filter((_, i) => i !== 7).join("\n").split("\n"));
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

it("knows a prompt that is nothing but planned work", () => {
  const wakeups = new ClaudeWakeups();
  wakeups.list([cron("a", "check A"), cron("w", "check W", { loop: true }), cron("loop", "<<autonomous-loop>>")]);
  expect(["check A", "check W", "check A\ncheck A", "check A please", "hello", "check A\nhello", ""].map(prompt => wakeups.knows(prompt)))
    .toEqual([true, true, true, false, false, false, false]);
});

it("says what was stopped until it's saved", async () => {
  const wakeups = new ClaudeWakeups(), write = vi.fn(async (_: string[]) => {});
  wakeups.list([cron("a"), cron("b")]);
  wakeups.stop("a");
  write.mockRejectedValueOnce(new Error("disk full"));
  await expect(wakeups.save(write)).rejects.toThrow("disk full");
  await wakeups.save(write);
  wakeups.stop("b");
  await wakeups.save(write);
  await wakeups.save(write);
  expect(write.mock.calls).toEqual([[["a"]], [["a"]], [["a", "b"]]]);
});

it("runs nothing from before when it's lost what of it was stopped", () => {
  const wakeups = new ClaudeWakeups("unknown");
  expect(wakeups.arrives("schedule_wakeup", "check A").refused).toBe(true);
  wakeups.planned("CronCreate", { prompt: "check B" }, { id: "b" });
  expect(wakeups.list([cron("a", "check A"), cron("b", "check B")]).map(({ id }) => id)).toEqual(["b"]);
  expect(wakeups.arrives("schedule_wakeup", "check B").refused).toBe(false);
  expect(saved(wakeups)).toEqual(["a"]);
});

it("is waited for from the frame that announces a prompt until its hook has answered", async () => {
  const wakeups = new ClaudeWakeups();
  expect(wakeups.arriving).toBe(false);
  wakeups.observe(due("schedule_wakeup"));
  expect(wakeups.arriving).toBe(true);
  const answer = wakeups.answer(async () => { await wakeups.source(undefined); return wakeups.arrives("schedule_wakeup", "a"); });
  expect(wakeups.arriving).toBe(true);
  await answer;
  expect(wakeups.arriving).toBe(false);
  // The hook can also come first, and a message has one too.
  const other = wakeups.answer(async () => {});
  expect(wakeups.arriving).toBe(true);
  await other;
  expect(wakeups.arriving).toBe(false);
});

describe("which of several jobs came due", () => {
  const now = new Date(2027, 0, 1, 12, 0).getTime(), later = now + 3_600_000;
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"], now }); });
  afterEach(() => { vi.useRealTimers(); });
  const once = (wakeups: ClaudeWakeups, id: string, prompt: string, nextFireAt: number) =>
    wakeups.planned("CronCreate", { prompt, recurring: false }, { id, nextFireAt });
  const arrives = (wakeups: ClaudeWakeups, ...prompts: string[]) => wakeups.arrives("schedule_wakeup", prompts.join("\n"));

  it.each(["one by one", "with everything"])("refuses the stopped one of two with the same words, stopped %s", how => {
    const wakeups = new ClaudeWakeups();
    once(wakeups, "now", "check A", now);
    if (how === "one by one") once(wakeups, "later", "check A", later);
    wakeups.stop(how === "one by one" ? "now" : undefined);
    if (how !== "one by one") once(wakeups, "later", "check A", later);
    expect(arrives(wakeups, "check A").refused).toBe(true);
    vi.setSystemTime(later);
    expect(arrives(wakeups, "check A")).toEqual({ refused: false });
  });

  it("runs the one that still runs of two with the same words when the other was stopped for later", () => {
    const wakeups = new ClaudeWakeups();
    once(wakeups, "later", "check A", later); once(wakeups, "now", "check A", now);
    wakeups.stop("later");
    expect(arrives(wakeups, "check A")).toEqual({ refused: false });
    vi.setSystemTime(later);
    expect(arrives(wakeups, "check A").refused).toBe(true);
  });

  it("tells one job of two lines from two jobs of one", () => {
    const one = new ClaudeWakeups(), two = new ClaudeWakeups();
    for (const wakeups of [one, two]) {
      const [lines, whole] = wakeups === one ? [later, now] : [now, later];
      once(wakeups, "a", "check A", lines); once(wakeups, "b", "check B", lines);
      if (wakeups === one) { wakeups.stop("a"); wakeups.stop("b"); }
      once(wakeups, "both", "check A\ncheck B", whole);
      if (wakeups === two) wakeups.stop("both");
      expect(arrives(wakeups, "check A", "check B")).toEqual({ refused: false });
      vi.setSystemTime(later);
      expect(arrives(wakeups, "check A", "check B").refused).toBe(true);
      vi.setSystemTime(now);
    }
  });

  it("counts the same words when one job of two lines and two of one come together", () => {
    const wakeups = new ClaudeWakeups();
    once(wakeups, "a", "check A", now); once(wakeups, "b", "check B", now);
    wakeups.stop();
    once(wakeups, "both", "check A\ncheck B", now);
    expect(arrives(wakeups, "check A", "check B", "check A", "check B")).toEqual({ refused: true, rest: { uuid: expect.any(String), text: "check A\ncheck B" } });
  });

  it("goes by the schedule where Claude doesn't say when, and by the words where neither fits", () => {
    const wakeups = new ClaudeWakeups();
    wakeups.list([cron("noon", "check A", { schedule: "0 12 * * *", recurring: true }), cron("one", "check A", { schedule: "0 13 * * *", recurring: true })]);
    wakeups.stop("one");
    vi.setSystemTime(now + 86_400_000);
    // Both are due since yesterday, so the first is the one that still runs.
    expect(arrives(wakeups, "check A").refused).toBe(false);
    expect(arrives(wakeups, "check A").refused).toBe(true);
    vi.setSystemTime(now + 86_400_000 + 3_600_000);
    expect(arrives(wakeups, "check A").refused).toBe(true);
    vi.setSystemTime(now + 2 * 86_400_000);
    expect(arrives(wakeups, "check A").refused).toBe(false);
  });

  it("stops too much rather than too little where it can't tell, and says so once", () => {
    // Claude can start a one-time job up to 90 seconds early.
    const early = new ClaudeWakeups(), job = (id: string, prompt: string, minute: number) => cron(id, prompt, { schedule: `${minute} 12 1 1 *`, recurring: false });
    early.list([job("a", "check A", 1), job("b", "check A", 2), job("c", "check C", 1), job("d", "check D", 1)]);
    early.stop("a"); early.stop("c");
    expect(arrives(early, "check C")).toEqual({ refused: true });
    expect(arrives(early, "check D")).toEqual({ refused: false });
    expect(arrives(early, "check A")).toEqual({ refused: true, unclear: ["check A"] });
    expect(arrives(early, "check A")).toEqual({ refused: false });

    // A prompt from nowhere, after a Stop and alone or with one that still runs.
    const unknown = new ClaudeWakeups();
    expect(arrives(unknown, "who knows")).toEqual({ refused: false });
    unknown.stop();
    once(unknown, "new", "check B", now);
    expect(arrives(unknown, "who knows", "check B")).toEqual({ refused: true, unclear: ["who knows"], rest: { uuid: expect.any(String), text: "check B" } });
    expect(arrives(unknown, "who knows")).toEqual({ refused: true });

    // What was stopped is lost.
    const lost = new ClaudeWakeups("unknown");
    lost.list([job("a", "check A", 0)]);
    expect(arrives(lost, "check A")).toEqual({ refused: true, unclear: ["check A"] });
  });

  it("knows the rest of a joined prompt again when it comes, and refuses what was stopped meanwhile", async () => {
    const start = () => {
      const wakeups = new ClaudeWakeups();
      for (const id of ["a", "b", "c"]) once(wakeups, id, `check ${id}`, now);
      wakeups.stop("a");
      const { rest } = arrives(wakeups, "check a", "check b", "check c");
      return { wakeups, rest: rest!, comes: async (uuid = rest!.uuid) => { wakeups.observe({ type: "command_lifecycle", command_uuid: uuid, state: "started" }); return wakeups.source(undefined); } };
    };
    const runs = start();
    expect(runs.rest.text).toBe("check b\ncheck c");
    expect(await runs.comes("other")).toBeUndefined();
    expect(await runs.comes()).toBe("schedule_wakeup");
    expect(arrives(runs.wakeups, runs.rest.text)).toEqual({ refused: false });
    expect(await runs.comes()).toBeUndefined();

    const all = start();
    all.wakeups.stop();
    await all.comes();
    expect(arrives(all.wakeups, all.rest.text)).toEqual({ refused: true });

    const one = start();
    one.wakeups.stop("b");
    await one.comes();
    const again = arrives(one.wakeups, one.rest.text);
    expect(again).toEqual({ refused: true, rest: { uuid: expect.any(String), text: "check c" } });
    await one.comes(again.rest!.uuid);
    expect(arrives(one.wakeups, "check c")).toEqual({ refused: false });
  });

  it.each([
    ["*/15 * * * *", "2027-01-01T12:15"], ["7 * * * *", "2027-01-01T12:07"], ["0 9-11,14 * * *", "2027-01-01T14:00"], ["0 12 * * *", "2027-01-02T12:00"],
    ["30 8 * * 1-5", "2027-01-04T08:30"], ["0 0 * * 7", "2027-01-03T00:00"], ["0 0 13 * 1", "2027-01-04T00:00"], ["0 0 29 2 *", "2028-02-29T00:00"], ["10-20/5 13 * * *", "2027-01-01T13:10"],
  ])("knows when %s comes next", (schedule, next) => {
    const wakeups = new ClaudeWakeups(), at = new Date(next).getTime();
    wakeups.list([cron("stopped", "check A", { schedule, recurring: false })]);
    wakeups.stop("stopped");
    once(wakeups, "before", "check A", at - 60_000); once(wakeups, "after", "check A", at + 3_600_000);
    vi.setSystemTime(at - 60_000);
    expect(arrives(wakeups, "check A").refused).toBe(false);
    vi.setSystemTime(at);
    expect(arrives(wakeups, "check A").refused).toBe(true);
  });

  it("takes an end like the one of a cut prompt for what it is in a short one", () => {
    const wakeups = new ClaudeWakeups(), literal = "check A… [+10 chars]";
    wakeups.list([cron("a", literal), cron("b", "check A1234567890")]);
    wakeups.stop("a");
    expect(arrives(wakeups, "check A1234567890").refused).toBe(false);
    expect(arrives(wakeups, literal).refused).toBe(true);
  });
});
