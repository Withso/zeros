import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CLAUDE_MOVED_NOTE, ClaudeSendNow, claudeMovedCommandOutput } from "../claude-send-now";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { expect(vi.getTimerCount()).toBe(0); vi.useRealTimers(); });
const flush = () => vi.advanceTimersByTimeAsync(0);
const called = (id: string, input: object = {}, frame: object = {}) => ({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input }] }, ...frame });
const known = (id: string, frame: object = {}) => ({ type: "system", subtype: "task_started", task_id: `task-${id}`, tool_use_id: id, is_backgrounded: false, ...frame });
const ended = (id: string) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id }] } });
const hook = (id: string, tool_response: object) => ({ hook_event_name: "PostToolUse", tool_use_id: id, tool_response });
const note = { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: CLAUDE_MOVED_NOTE } };
function setup(answer: (id: string) => boolean | Promise<boolean> = () => true) {
  const backgroundTasks = vi.fn(async (id: string) => answer(id));
  const sendNow = new ClaudeSendNow(() => ({ backgroundTasks }));
  return { sendNow, backgroundTasks, asked: () => backgroundTasks.mock.calls.map(([id]) => id), see: (...frames: object[]) => frames.forEach(frame => sendNow.observe(frame)) };
}

it("moves every call that holds the turn at once, one request at a time", async () => {
  let running = 0, most = 0;
  const h = setup(async () => { most = Math.max(most, ++running); await Promise.resolve(); running--; return true; });
  h.see(called("A"), called("B"), known("A"), known("B"));
  await flush(); expect(h.asked()).toEqual([]);
  h.sendNow.sent("one"); h.sendNow.sent("two"); h.sendNow.sent("three");
  await flush();
  expect(h.asked()).toEqual(["A", "B"]); expect(most).toBe(1);
  expect(h.sendNow.note(hook("A", { backgroundedByUser: true }))).toEqual(note);
  expect(h.sendNow.note(hook("A", { backgroundedByUser: true }))).toEqual({});
  h.sendNow.close();
});

it("moves a command when Claude Code gets to know it, and leaves one alone that ended before", async () => {
  const h = setup();
  h.see(called("quick")); h.sendNow.sent("one"); h.see(ended("quick"), known("quick"), called("slow"));
  await flush(); expect(h.asked()).toEqual([]);
  h.see(known("slow")); await flush(); expect(h.asked()).toEqual(["slow"]);
  h.sendNow.close();
});

it("leaves the next command where it is once Claude has read the only message", async () => {
  const h = setup();
  h.see(called("first"), called("second"), known("first")); h.sendNow.sent("one"); await flush();
  h.see(ended("first")); h.sendNow.settled("one", true); h.see(known("second"));
  await vi.advanceTimersByTimeAsync(20_000);
  expect(h.asked()).toEqual(["first"]);
});

it("moves the next command too while the message is still unread", async () => {
  const h = setup();
  h.see(called("first"), called("second"), known("first")); h.sendNow.sent("one"); await flush();
  h.see(ended("first"), known("second")); await flush();
  expect(h.asked()).toEqual(["first", "second"]);
  h.sendNow.close();
});

it.each<[string, object[]]>([
  ["a helper's own command", [called("A", {}, { parent_tool_use_id: "helper" }), known("A")]],
  ["a command inside a moved helper", [called("A"), known("A", { parent_task_id: "helper" })]],
  ["work Claude itself started in the background", [called("A", { run_in_background: true }), known("A", { is_backgrounded: true })]],
  ["work that is in the background already", [called("A"), known("A", { is_backgrounded: true })]],
  ["a call Claude Code has no task for", [called("A")]],
  ["a call nobody announced", [known("A")]],
])("never moves %s", async (_case, frames) => {
  const h = setup(); h.see(...frames); h.sendNow.sent("one");
  await vi.advanceTimersByTimeAsync(20_000);
  expect(h.asked()).toEqual([]);
});

it("asks again each second for 15 seconds when a call can't be moved, then waits as before", async () => {
  const h = setup(() => false);
  h.see(called("A"), known("A")); h.sendNow.sent("one");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.asked()).toHaveLength(15);
  expect(h.sendNow.note(hook("A", { backgroundedByUser: true }))).toEqual({});
});

it.each(["read", "refused", "end of the turn", "stop", "close"])("ends its attempts on %s", async end => {
  const h = setup(() => false);
  h.see(called("A"), known("A")); h.sendNow.sent("one");
  await vi.advanceTimersByTimeAsync(1_500); const before = h.asked().length;
  if (end === "read" || end === "refused") h.sendNow.settled("one", end === "read"); else if (end === "end of the turn") h.sendNow.turnEnded(); else if (end === "stop") h.sendNow.stopped(); else h.sendNow.close();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(20_000); expect(h.asked()).toHaveLength(before);
});

it("sets no timer when the chat closes during a request", async () => {
  let answer = (_moved: boolean) => {};
  const h = setup(() => new Promise(resolve => { answer = resolve; }));
  h.see(called("A"), known("A")); h.sendNow.sent("one"); await flush();
  h.sendNow.close(); answer(false); await vi.advanceTimersByTimeAsync(20_000);
  expect(h.asked()).toEqual(["A"]);
});

it("moves nothing while the person is asked, and gives each command 15 seconds from their answer", async () => {
  let answer = () => {};
  const h = setup(() => false), ask = h.sendNow.whileAsking(() => new Promise<string>(resolve => { answer = () => resolve("allow"); }));
  const first = ask(), answerFirst = answer, second = ask();
  h.see(called("A"), known("A")); h.sendNow.sent("one");
  await vi.advanceTimersByTimeAsync(40_000); expect(h.asked()).toEqual([]);
  answerFirst(); await first; await flush(); expect(h.asked()).toEqual([]);
  answer(); await expect(second).resolves.toBe("allow");
  await vi.advanceTimersByTimeAsync(60_000); expect(h.asked()).toHaveLength(15);
});

it("goes on when a card is withdrawn with an error", async () => {
  const h = setup(), ask = h.sendNow.whileAsking(async () => { throw new Error("withdrawn"); });
  h.see(called("A"), known("A")); h.sendNow.sent("one"); h.sendNow.stopped(); h.see(called("B"), known("B"));
  await expect(ask()).rejects.toThrow("withdrawn");
  h.sendNow.sent("two"); await flush(); expect(h.asked()).toEqual(["A", "B"]);
  h.sendNow.close();
});

it.each(["background work switched off", "an older program", "no program"])("asks once and never again with %s", async kind => {
  const backgroundTasks = vi.fn(async () => { throw new Error("Background tasks are disabled in this session."); });
  const reads = vi.fn(() => kind === "no program" ? null : kind === "an older program" ? {} : { backgroundTasks });
  const sendNow = new ClaudeSendNow(reads);
  sendNow.observe(called("A")); sendNow.observe(known("A")); sendNow.sent("one"); await vi.advanceTimersByTimeAsync(20_000);
  sendNow.sent("two"); sendNow.observe(called("B")); sendNow.observe(known("B")); await vi.advanceTimersByTimeAsync(20_000);
  expect(reads).toHaveBeenCalledOnce(); expect(sendNow.stopped()).toEqual([]);
});

it("hands Stop what was moved, or is being moved, for an unread message", async () => {
  let answer = (_moved: boolean) => {};
  const h = setup(id => id === "A" || new Promise(resolve => { answer = resolve; }));
  h.see(called("A"), called("B"), known("A"), known("B")); h.sendNow.sent("one"); await flush();
  expect(h.sendNow.stopped()).toEqual(["task-A", "task-B"]);
  answer(true); await flush(); expect(h.sendNow.stopped()).toEqual([]);
});

it("leaves a moved command running at Stop once Claude has read the message", async () => {
  const h = setup();
  h.see(called("A"), known("A")); h.sendNow.sent("one"); h.sendNow.sent("two"); await flush();
  h.sendNow.settled("one", true); expect(h.sendNow.stopped()).toEqual([]);
});

it("hands Stop the command also when a message it was moved for went back, or both did", async () => {
  for (const back of [["one"], ["one", "two"]]) {
    const h = setup(); h.see(called("A"), known("A")); h.sendNow.sent("one"); h.sendNow.sent("two"); await flush();
    for (const id of back) h.sendNow.settled(id, false);
    // Other messages settle too, like the turn's own prompt. They say nothing about these.
    h.sendNow.settled("prompt", true);
    expect(h.sendNow.stopped()).toEqual(["task-A"]);
  }
});

it("forgets the turn's messages and calls when the turn ends, not with a result frame", async () => {
  const h = setup(id => id === "A");
  h.see(called("A"), known("A"), { type: "result" }); h.sendNow.sent("one"); await flush(); expect(h.asked()).toEqual(["A"]);
  h.see(called("old"), known("old")); await flush(); h.sendNow.turnEnded();
  h.see(called("later"), known("later")); await vi.advanceTimersByTimeAsync(20_000);
  expect(h.asked()).toEqual(["A", "old"]); expect(h.sendNow.stopped()).toEqual([]);
  h.see(called("next"), known("next")); h.sendNow.sent("two"); await flush(); expect(h.asked()).toEqual(["A", "old", "next"]); h.sendNow.close();
});

it("adds the note only to a call that it moved", async () => {
  const h = setup();
  h.see(called("A"), called("helper"), called("done"), known("A"), known("helper"), known("done")); h.sendNow.sent("one"); await flush();
  expect(h.sendNow.note(hook("other", { backgroundedByUser: true }))).toEqual({});
  expect(h.sendNow.note(hook("helper", { status: "async_launched" }))).toEqual(note);
  expect(h.sendNow.note(hook("done", { stdout: "ended first" }))).toEqual({});
  expect(h.sendNow.note(undefined)).toEqual({});
  h.sendNow.close();
});

it("replaces only a moved command's result text", () => {
  expect(claudeMovedCommandOutput({ backgroundedByUser: true, stdout: "", stderr: "" })).toBe("");
  expect(claudeMovedCommandOutput({ backgroundedByUser: true, stdout: "out", stderr: "err" })).toBe("out\nerr");
  for (const other of [undefined, "text", { stdout: "out" }, { backgroundTaskId: "id", stdout: "" }]) expect(claudeMovedCommandOutput(other)).toBeUndefined();
});
