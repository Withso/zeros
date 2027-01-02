// @vitest-environment jsdom
// Find in the new steps: what it counts in the data is what the page shows,
// also in a line that is folded into another one.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseFindQuery } from "@/renderer/shared/lib/find-query";
import { expectSame, readBoth } from "../../../__tests__/find-page-rows";
import { createFindReader } from "../../../find/find-rows";
import { groupMessagesIntoTurns } from "../../../turn-grouping";
import type { AgentMessage, AgentToolMessage } from "../../../use-agent-session";
import { createFindSteps, type FindSteps } from "../steps/step-find";
import { stepsKnown } from "../steps/step-known";

vi.mock("@xterm/xterm", () => ({ Terminal: class {} }));

let count = 0;
const tool = (over: Partial<AgentToolMessage>): AgentToolMessage => {
  const id = `t${++count}`;
  return { kind: "tool", id, toolCallId: id, title: "Tool", toolKind: "other", status: "completed", createdAt: count * 1_000, updatedAt: count * 1_000, settledAt: count * 1_000, ...over };
};
const text = (over: object): AgentMessage => ({ kind: "text", id: `m${++count}`, role: "agent", text: "", createdAt: count * 1_000, ...over }) as AgentMessage;
const read = (path: string, words = "") => tool({ toolKind: "read", title: "Read", rawInput: { file_path: path }, ...(words ? { rawOutput: words } : {}) });
const run = (command: string, output = "", over: Partial<AgentToolMessage> = {}) => tool({ toolKind: "execute", title: "Bash", rawInput: { command }, rawOutput: { exitCode: 0, output }, ...over });
const call = (name: string, input: object, rawOutput: unknown) => tool({ title: `mcp__linear__${name}`, toolKind: "mcp", rawInput: input, rawOutput });

const steps = (events: AgentMessage[], between = true): FindSteps => {
  const find = createFindSteps(), names = { known: stepsKnown(groupMessagesIntoTurns(events)), place: () => "your Mac", ref: ({ name }: { name?: string }) => name ?? "" };
  return (run, options) => find(run, { ...options, names, scheme: null, inBetweenOutside: options.inBetweenOutside && between });
};

beforeEach(() => {
  count = 0;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }));
});
afterEach(() => vi.unstubAllGlobals());

describe("the words of the new steps, in the data and in the page", () => {
  it.each<[string, () => AgentMessage[], string[]]>([
    ["a command and its output", () => [run("pnpm test auth", "auth.test.ts\nzanzibar passed")], ["Ran", "$ pnpm test auth | auth.test.ts\nzanzibar passed"]],
    ["a command without words", () => [run("mkdir jar")], ["Ran | mkdir jar"]],
    ["a failed command", () => [run("pnpm lint", "checked 4\nerror in cookie.ts", { status: "failed", rawOutput: { exitCode: 1, output: "checked 4\nerror in cookie.ts" } })], ["Run", "$ pnpm lint | checked 4\nerror in cookie.ts"]],
    ["a file", () => [read("/w/src/cookie.ts", "     1\u2192const cookie = 1;\n     2\u2192save(cookie);\n")], ["Read | cookie.ts", "const cookie = 1;\nsave(cookie);"]],
    ["several files in one line", () => [read("/w/a.ts", "     1\u2192cookie\n"), read("/w/b.ts")], ["Read 2 files", "a.ts", "cookie", "b.ts"]],
    ["a search", () => [tool({ title: "Grep", toolKind: "search", rawInput: { pattern: "set-cookie" }, rawOutput: "src/session.ts\nsrc/cookie.ts" })], ["Searched", "pattern | set-cookie | src/session.ts\nsrc/cookie.ts"]],
    ["a search that found nothing", () => [tool({ title: "Grep", toolKind: "search", rawInput: { pattern: "cookie jar" }, rawOutput: "" })], ["Searched | cookie jar"]],
    ["a connection", () => [call("create_issue", { title: "Fix cookie", team: "Jar" }, "{\"id\":\"ZER-12\",\"state\":\"Open\"}"), call("list_teams", {}, "[]")],
      ["Linear", "Create issue", "title | Fix cookie | team | Jar | id | ZER-12 | state | Open", "List teams"]],
    ["a plan", () => [tool({ title: "TodoWrite", toolKind: "other", rawInput: { todos: [{ content: "Move the cookie", status: "completed" }, { content: "Add a test", status: "pending" }] } })], ["Plan", "Move the cookie | Add a test"]],
    ["a plan of single tasks", () => [
      tool({ title: "TaskCreate", toolKind: "task_create", rawInput: { subject: "Move the cookie", description: "Before the redirect" }, rawOutput: "Task #1 created" }),
      tool({ title: "TaskUpdate", toolKind: "task_update", rawInput: { taskId: "1", status: "in_progress" }, rawOutput: "Updated task #1" }),
    ], ["Plan", "Move the cookie | Before the redirect"]],
    ["a thought", () => [text({ role: "thought", text: "The cookie is late.\n\nMove it before the redirect." })], ["Thought", "The cookie is late. | Move it before the redirect."]],
    ["a step without anything to open", () => [tool({ title: "Skill", toolKind: "skill", rawInput: { skill: "cookie-jar" } })], ["Used | /cookie-jar"]],
    ["the words of an error", () => [tool({ title: "mcp__linear__get_issue", toolKind: "mcp", status: "failed", rawInput: { id: "1" }, rawOutput: "No cookie with this number" })], ["Linear · Get issue", "id | 1 | No cookie with this number"]],
    ["a safety review", () => [tool({ title: "Review", toolKind: "other", rawInput: { command: "rm jar" }, rawOutput: { zerosSafetyReview: { status: "denied", actionType: "command", riskLevel: "high", rationale: "It deletes the cookie jar." } } })],
      ["Review", "Status: denied | Action: command | Risk: high | It deletes the cookie jar."]],
    ["what an agent said between two runs", () => [read("/w/a.ts"), read("/w/b.ts"), text({ phase: "commentary", text: "Now the cookie." }), read("/w/c.ts"), run("ls")],
      ["Read 2 files", "a.ts", "b.ts", "Now the cookie.", "Read | c.ts", "Ran | ls"]],
  ])("agree for %s", async (_name, events, page) => {
    const all = events();
    await expectSame(all, page, undefined, steps(all));
  });

  it("agree for the actions in one browser", async () => {
    const use = (name: string, input: object, output = "ok") => tool({ title: `mcp__claude-in-chrome__${name}`, toolKind: "mcp", rawInput: input, rawOutput: output });
    const events = [use("navigate", { url: "https://cookie.example/jar" }), use("computer", { action: "scroll", scroll_direction: "down" }), use("computer", { action: "scroll", scroll_direction: "down" }), use("get_page_text", {}, "Every cookie is baked today.")];
    const { seen, drawn, known } = await readBoth(events, undefined, steps(events));
    for (const { key, words } of seen) for (const [word, [data, shown]] of Object.entries(words)) expect(`${key} ${word} ${data}`).toBe(`${key} ${word} ${shown}`);
    for (const key of drawn) expect(known).toContain(key);
    expect(seen.map(({ page }) => page).join(" ")).toContain("cookie.example/jar");
  });

  it("agree for the steps of a sub-agent", async () => {
    const agent = tool({ id: "a1", toolCallId: "a1", title: "Agent", toolKind: "subagent" as AgentToolMessage["toolKind"],
      rawInput: { description: "Check the limits", prompt: "Compare **cookie** limits.", subagent_type: "general-purpose" }, rawOutput: "Thirty days is common." });
    const children = new Map<string, AgentMessage[]>([["a1", [read("/w/a.ts"), read("/w/b.ts"), run("cat limits.md", "wombat", { parentToolId: "a1" })]]]);
    await expectSame([agent], ["Agent · general-purpose | Check the limits", "Compare cookie limits.", "Read 2 files", "a.ts", "b.ts", "Ran", "$ cat limits.md | wombat", "Thirty days is common."], children, steps([agent]));
  });
});

describe("while find is open", () => {
  const rows = (events: AgentMessage[], reader = createFindReader(), find = steps(events)) => reader.rows({ turns: groupMessagesIntoTurns(events), subagentChildren: new Map(), editBaselines: new Map(), live: true, steps: find });
  it("keeps what it counted when the agent goes on", () => {
    const one = run("pnpm test", "cookie"), find = steps([one]), reader = createFindReader(), before = rows([one], reader, find);
    const after = rows([one, run("ls")], reader, find);
    expect(after.slice(0, before.length).map(({ source }) => source)).toEqual(before.map(({ source }) => source));
    before.forEach(({ source }, index) => expect(after[index]!.source).toBe(source));
  });
  it("reads a change only when the word is in it", () => {
    const edit = tool({ toolKind: "edit", title: "Edit", rawInput: { file_path: "/w/due.ts", old_string: "const jar = 1;", new_string: "const cookie = 1;" } });
    const [head, body] = rows([edit]);
    expect(head!.source.count(parseFindQuery("due.ts")!)).toBe(1);
    expect(body!.source.count(parseFindQuery("cookie")!)).toBe(1);
    expect(body!.source.count(parseFindQuery("jar")!)).toBe(1);
  });
  it("looks into older messages the same way", () => {
    const events = [read("/w/a.ts"), read("/w/b.ts")], reader = createFindReader();
    expect(reader.holds(events, parseFindQuery("Read 2 files")!, steps(events))).toBe(true);
    expect(reader.holds(events, parseFindQuery("Read 2 files")!)).toBe(false);
  });
});
