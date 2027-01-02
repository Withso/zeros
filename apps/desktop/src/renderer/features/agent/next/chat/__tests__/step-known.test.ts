// What one step says only with a number and another one with words.

import { describe, expect, it, vi } from "vitest";
vi.mock("dompurify", () => ({ default: { addHook: vi.fn(), sanitize: (value: string) => value } }));
import type { Turn } from "../../../turn-grouping";
import type { AgentMessage, AgentToolMessage } from "../../../use-agent-session";
import { namesTask, sameKnown, stepsKnown, taskNameOf } from "../steps/step-known";
import { planTasks, planWords } from "../steps/step-plan";
import { stepWords } from "../steps/step-words";

let count = 0;
const tool = (over: Partial<AgentToolMessage>): AgentToolMessage => {
  const id = `t${++count}`;
  return { kind: "tool", id, toolCallId: id, title: "Tool", toolKind: "other", status: "completed", createdAt: count, updatedAt: count, ...over };
};
const turns = (...events: AgentMessage[][]) => events.map((own, index) => ({ key: `k${index}`, events: own }) as unknown as Turn);
const make = (subject: string, id: string, over: Partial<AgentToolMessage> = {}) =>
  tool({ toolKind: "task_create", title: "TaskCreate", rawInput: { subject, description: `More about ${subject}` }, rawOutput: { task: { id } }, ...over });
const change = (taskId: string, status: string, over: Partial<AgentToolMessage> = {}) => tool({ toolKind: "task_update", title: "TaskUpdate", rawInput: { taskId, status }, ...over });
const start = (command: string, id: string, description?: string) => tool({
  toolKind: "execute", title: "Bash", rawInput: { command, run_in_background: true, ...(description && { description }) },
  rawOutput: `Command running in background with ID: ${id}. Output is being written to: /tmp/${id}.output`,
});

describe("the name of something in the background", () => {
  it("comes from the command that started it, also in an answer before", () => {
    const { started } = stepsKnown(turns([start("pnpm dev", "b7", "Test server")], [start("pnpm watch", "b8")]));
    expect(taskNameOf(started, "b7")).toBe("Test server");
    expect(taskNameOf(started, "b8")).toBe("pnpm watch");
    expect(taskNameOf(started, "b9")).toBeUndefined();
  });
  it("comes from the task itself when the agent sends one", () => {
    const { started } = stepsKnown(turns([tool({ toolKind: "background_task", rawInput: { taskId: "b7", description: "Test server" } })]));
    expect(taskNameOf(started, "b7")).toBe("Test server");
  });
  it("stands in the words of the step, and never its number", () => {
    const stop = tool({ title: "TaskStop", rawInput: { task_id: "b7" } });
    expect(namesTask(stop)).toBe(true);
    expect(stepWords(stop, { taskName: () => "Test server" })).toMatchObject({ name: "Stopped", what: "Test server" });
    expect(JSON.stringify(stepWords(stop, { taskName: () => undefined }))).not.toContain("b7");
  });
  it("isn't looked for when nothing started", () => {
    const first = stepsKnown(turns([tool({ toolKind: "execute", rawInput: { command: "ls" } })]));
    expect(first).toEqual({ plan: [], started: [] });
    expect(sameKnown(first, stepsKnown(turns([tool({ toolKind: "read" })])))).toBe(true);
    expect(sameKnown(first, stepsKnown(turns([start("pnpm dev", "b7")])))).toBe(false);
  });
});

describe("the plan", () => {
  const say = (events: readonly AgentToolMessage[], calls: readonly AgentToolMessage[]) => { const { name, what, more } = planWords(events, planTasks(events, calls)); return [name, what, more].filter(Boolean).join(" | "); };
  it("is read from every call up to this one", () => {
    const one = make("Find it", "1"), two = make("Repair it", "2"), begin = change("1", "in_progress"), end = change("1", "completed");
    const { plan } = stepsKnown(turns([one, two], [begin, end]));
    expect(say([two], plan)).toBe("Plan | Find it | 0 of 2 done");
    expect(say([begin], plan)).toBe("Plan | Find it | 0 of 2 done");
    expect(say([begin, end], plan)).toBe("Plan | Repair it | 1 of 2 done");
  });
  it("loses what was deleted, and a change that failed changes nothing", () => {
    const one = make("Find it", "1"), two = make("Repair it", "2"), gone = change("2", "deleted"), broke = change("1", "completed", { status: "failed" });
    const { plan } = stepsKnown(turns([one, two, gone, broke]));
    expect(say([one, two, gone], plan)).toBe("Plan | Find it | 0 of 1 done");
    expect(planWords([broke], planTasks([broke], plan)).state).toBe("failed");
  });
  it("takes the whole list from an agent that sends it", () => {
    const list = tool({ title: "TodoWrite", rawInput: { todos: [{ content: "Find it", status: "completed" }, { content: "Repair it", status: "in_progress" }, { content: "Drop it", status: "cancelled" }] } });
    expect(say([list], [])).toBe("Plan | Repair it | 1 of 2 done");
  });
  it("leaves out a task whose words aren't loaded", () => {
    const end = change("7", "completed");
    expect(planTasks([end], [end])).toEqual([]);
    expect(planWords([end], [])).toMatchObject({ name: "Plan" });
  });
  it("leaves out the plan of an agent that works for this chat", () => {
    expect(stepsKnown(turns([make("Find it", "1", { parentToolId: "a1" })])).plan).toEqual([]);
  });
});
