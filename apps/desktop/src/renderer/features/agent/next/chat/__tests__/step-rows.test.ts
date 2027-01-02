// How a run of steps becomes lines, and what a change and a browser say.

import { describe, expect, it, vi } from "vitest";
vi.mock("dompurify", () => ({ default: { addHook: vi.fn(), sanitize: (value: string) => value } }));
import type { AgentMessage, AgentToolMessage } from "../../../use-agent-session";
import { browserToolActivity } from "../../../../browser/browser-tool-activity";
import { editSteps } from "../steps/step-edit";
import { failedSteps, isOwnLine, isStepGroup, knownWords, shownEvents, stepRows, whatRunDid } from "../steps/step-rows";
import { surfaceAction, surfaceLine, surfaceRows } from "../steps/step-surface";

let count = 0;
const tool = (over: Partial<AgentToolMessage>): AgentToolMessage => {
  const id = `t${++count}`;
  return { kind: "tool", id, toolCallId: id, title: "Tool", toolKind: "other", status: "completed", createdAt: count, updatedAt: count, ...over };
};
const read = (path: string, over: Partial<AgentToolMessage> = {}) => tool({ toolKind: "read", title: `Reading ${path}`, rawInput: { file_path: path }, ...over });
const search = (pattern: string) => tool({ toolKind: "search", title: `Grep ${pattern}`, rawInput: { pattern } });
const run = (command: string, over: Partial<AgentToolMessage> = {}) => tool({ toolKind: "execute", title: `Running ${command}`, rawInput: { command }, ...over });
const edit = (path: string) => tool({ toolKind: "edit", title: `Editing ${path}`, rawInput: { file_path: path, old_string: "a", new_string: "b" } });
const issues = (name: string, over: Partial<AgentToolMessage> = {}) => tool({ toolKind: "mcp", title: `mcp__issues__${name}`, rawInput: {}, ...over });
const browser = (name: string, input: object = {}, over: Partial<AgentToolMessage> = {}) => tool({ toolKind: "mcp", title: `mcp__zeros_browser__${name}`, rawInput: input, ...over });
const todos = (...states: string[]) => tool({ title: "TodoWrite", rawInput: { todos: states.map((status, index) => ({ content: `Step ${index}`, status })) } });
const words = (text: string, role: "agent" | "thought" = "agent"): AgentMessage => ({ kind: "text", id: `m${++count}`, role, text, createdAt: count } as AgentMessage);
const rows = (events: AgentMessage[], over: Partial<Parameters<typeof stepRows>[1]> = {}) => stepRows(events, { live: false, closed: true, ...over });
const kinds = (events: AgentMessage[], over?: Partial<Parameters<typeof stepRows>[1]>) => rows(events, over).map((row) => row.kind === "event" ? "1" : `${row.kind} ${row.events.length}`);

describe("the lines of a run", () => {
  it("puts looks of one kind together when they stand in a row", () => {
    expect(kinds([read("a.ts"), read("b.ts"), search("x"), search("y"), search("z"), read("c.ts")])).toEqual(["looks 2", "looks 3", "1"]);
  });

  it("never puts together what changed something", () => {
    expect(kinds([run("git add a"), run("git commit"), edit("a.ts"), edit("b.ts")])).toEqual(["1", "1", "1", "1"]);
  });

  it("keeps a look that failed on a line of its own", () => {
    expect(kinds([read("a.ts"), read("b.ts", { status: "failed" }), read("c.ts"), read("d.ts")])).toEqual(["1", "1", "looks 2"]);
  });

  it("says something between two looks where it was said", () => {
    expect(kinds([read("a.ts"), words("Both of them."), read("b.ts")])).toEqual(["1", "1", "1"]);
  });

  it("keeps a step that waits for the person on its own line", () => {
    const waits = read("b.ts", { status: "pending" });
    expect(kinds([read("a.ts"), waits, read("c.ts")], { live: true, keep: new Set([waits.id]) })).toEqual(["1", "1", "1"]);
  });

  it("puts the calls to one connection together, also when one failed", () => {
    expect(kinds([issues("list_issues"), issues("create_issue", { status: "failed" }), tool({ toolKind: "mcp", title: "mcp__mail__send", rawInput: {} })])).toEqual(["calls 2", "1"]);
  });

  it("has one line for the plan, wherever it's changed", () => {
    const events = [todos("in_progress", "pending"), read("a.ts"), todos("completed", "in_progress")];
    expect(kinds(events)).toEqual(["plan 2", "1"]);
    expect(rows(events)[0]!.id).toBe(events[0]!.id);
  });

  it("keeps the line of a browser while more of it can come", () => {
    const opened = browser("open", { url: "https://a.example" });
    expect(rows([opened], { live: true, closed: false })[0]).toMatchObject({ kind: "surface", live: true });
    expect(rows([opened], { live: true, closed: true })[0]).toMatchObject({ kind: "surface", live: false });
    expect(rows([browser("click", {}, { status: "in_progress" })], { live: false })[0]).toMatchObject({ kind: "surface", live: false });
  });
});

describe("what isn't shown", () => {
  const load = (over: Partial<AgentToolMessage> = {}) => tool({ toolKind: "tool_search", title: "Finding tools", rawInput: { query: "select:WebFetch" }, ...over });
  it("leaves out steps about the agent itself, except one that failed", () => {
    const failed = load({ status: "failed" }), seen = read("a.ts");
    expect(shownEvents([load(), failed, seen], false)).toEqual([failed, seen]);
  });
  it("hands back the same list when nothing is left out", () => {
    const events = [read("a.ts")];
    expect(shownEvents(events, false)).toBe(events);
  });
  it("has the line of a chart until the chart is there", () => {
    const chart = (name: string, over: Partial<AgentToolMessage> = {}) => tool({ toolKind: "mcp", title: `mcp__design-draft__${name}`, rawInput: {}, ...over });
    const made = chart("visualize_create"), checked = chart("visualize_compile", { status: "in_progress" }), shown = chart("visualize_present");
    expect(shownEvents([made], true)).toEqual([made]);
    expect(shownEvents([made, checked], true)).toEqual([checked]);
    expect(shownEvents([made, chart("visualize_compile"), shown], false)).toEqual([shown]);
  });
});

describe("the group", () => {
  it("needs two lines", () => {
    expect(isStepGroup([read("a.ts")])).toBe(false);
    expect(isStepGroup([read("a.ts"), edit("a.ts")])).toBe(true);
    expect(isStepGroup([run("pnpm test"), run("pnpm test")])).toBe(true);
    expect(isStepGroup([words("Let me see.", "thought"), read("a.ts")])).toBe(true);
    expect(isStepGroup([todos("pending"), todos("completed")])).toBe(false);
    expect(isStepGroup([words("I look at it first.")])).toBe(true);
  });
  it("isn't made for steps that are one line", () => {
    expect(isStepGroup([read("a.ts"), read("b.ts")])).toBe(false);
    expect(isStepGroup([browser("open"), browser("click")])).toBe(false);
    expect(isStepGroup([issues("get_issue"), issues("list")])).toBe(false);
  });
  it("is made when one of them has a line of its own", () => {
    expect(isStepGroup([read("a.ts"), read("b.ts", { status: "failed" })])).toBe(true);
    expect(isStepGroup([browser("open"), issues("list")])).toBe(true);
    expect(isStepGroup([read("a.ts"), search("x")])).toBe(true);
  });
  it("leaves several steps in one line where they are while the agent works", () => {
    expect(isOwnLine([read("a.ts"), read("b.ts", { status: "in_progress" })])).toBe(true);
    expect(isOwnLine([issues("get_issue"), issues("list", { status: "in_progress" })])).toBe(true);
    // A browser can be opened from its first action on.
    expect(isOwnLine([browser("open", {}, { status: "in_progress" })])).toBe(true);
    expect(isOwnLine([read("a.ts", { status: "in_progress" })])).toBe(false);
    expect(isOwnLine([read("a.ts"), run("pnpm test", { status: "in_progress" })])).toBe(false);
    expect(isOwnLine([words("Let me see.", "thought")])).toBe(false);
  });
  it("says what was done, each kind once and every file once", () => {
    expect(whatRunDid([read("a.ts"), read("b.ts"), read("a.ts"), search("x"), edit("a.ts"), edit("a.ts"), run("pnpm test"), browser("click")]))
      .toBe("Read 2 files, searched, changed 1 file, ran 1 command, used the browser");
    expect(whatRunDid([search("x"), search("y"), issues("get_issue"), issues("list"), tool({ toolKind: "subagent", title: "Agent", rawInput: { description: "x" } })]))
      .toBe("Searched 2 times, used Issues, started 1 agent");
  });
  it("counts what failed, and not what was stopped or turned down", () => {
    expect(failedSteps([read("a.ts", { status: "failed" }), run("x", { status: "failed", rawOutput: { status: "declined" } }), browser("click", {}, { status: "failed" }), read("b.ts")])).toBe(2);
  });
});

describe("a change of a file", () => {
  const said = (over: Partial<AgentToolMessage>, baseline?: string) =>
    editSteps(tool({ toolKind: "edit", ...over }), baseline).map(({ is, path, counts }) => [is.name, path, counts && `+${counts.added}${counts.removed === undefined ? "" : ` -${counts.removed}`}`].filter(Boolean).join(" | "));
  const whole = { file_path: "a.ts", content: "one\ntwo\n" };
  const hunk = { oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [" one", "-two", "+three"] };
  it.each<[string, Partial<AgentToolMessage>, string[]]>([
    ["Claude changes a part", { rawInput: { file_path: "a.ts", old_string: "a", new_string: "b" } }, ["Changed | a.ts | +1 -1"]],
    ["Claude writes a new file", { rawInput: whole, rawOutput: { type: "create", structuredPatch: [] } }, ["Created | a.ts | +2"]],
    ["Claude writes over a file", { rawInput: whole, rawOutput: { structuredPatch: [hunk] } }, ["Changed | a.ts | +1 -1"]],
    ["Claude doesn't say which", { rawInput: whole }, ["Wrote | a.ts"]],
    ["Cursor writes a file", { rawInput: { path: "a.ts", fileText: "one\n" }, rawOutput: { status: "success", value: { linesCreated: 1 } } }, ["Wrote | a.ts"]],
    ["Cursor changes one", { rawInput: { path: "a.ts" }, rawOutput: { status: "success", value: { diffString: "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b\n" } } }, ["Changed | a.ts | +1 -1"]],
    ["Codex adds, changes, moves and deletes", { rawInput: { changes: [
      { path: "new.ts", kind: { type: "add" }, diff: "one\n" }, { path: "a.ts", kind: { type: "update" }, diff: "@@ -1 +1,2 @@\n a\n+b\n" },
      { path: "b.ts", kind: { type: "update", move_path: "c.ts" }, diff: "@@ -1 +1 @@\n-a\n+b\n" }, { path: "old.ts", kind: { type: "delete" }, diff: "gone\n" },
    ] } }, ["Wrote | new.ts", "Changed | a.ts | +1 -0", "Moved | c.ts | +1 -1", "Deleted | old.ts"]],
    ["it failed", { status: "failed", rawInput: { file_path: "a.ts", old_string: "a", new_string: "b" } }, ["Change | a.ts"]],
    ["it still runs", { status: "in_progress", rawInput: { file_path: "a.ts", old_string: "a", new_string: "b" } }, ["Changing | a.ts"]],
    ["another computer says only the file", { title: "Editing src/a.ts" }, ["Changed | src/a.ts"]],
  ])("%s", (_, over, lines) => expect(said(over)).toEqual(lines));
  it("has the numbers of a file that it wrote before in this chat", () => {
    expect(said({ rawInput: whole }, "one\n")).toEqual(["Changed | a.ts | +1 -0"]);
  });
});

describe("a browser, the computer and a phone", () => {
  it.each<[object, string]>([[{ y: 600 }, "Scrolled down"], [{ y: -600 }, "Scrolled up"], [{ x: 200 }, "Scrolled right"], [{ x: -200, y: 0 }, "Scrolled left"], [{ direction: "up" }, "Scrolled up"], [{ direction: "{x}" }, "Scrolled"], [{}, "Scrolled"]])("says which way it went: %j", (sent, words) => {
    const event = browser("scroll", sent);
    expect(surfaceAction(event, browserToolActivity(event)!).name).toBe(words);
  });
  const surface = (events: AgentToolMessage[], live = false) => {
    const row = rows(events, { live, closed: !live })[0]!;
    if (row.kind !== "surface") throw new Error("no surface");
    return surfaceLine(row);
  };
  it("says closed what was changed, each once", () => {
    expect(surface([browser("open", { url: "https://a.example" }), browser("type"), browser("click"), browser("click"), browser("scroll")]))
      .toMatchObject({ name: "Used the browser", more: "Typed, clicked", state: "done" });
    expect(surface([browser("open", { url: "https://a.example" }), browser("screenshot")]).more).toBeUndefined();
  });
  it("says while it works what it does", () => {
    expect(surface([browser("click")], true)).toMatchObject({ name: "Using the browser", more: "Clicked", state: "works" });
  });
  it("is red when one failed, and says how many", () => {
    expect(surface([browser("open"), browser("click", {}, { status: "failed" }), browser("screenshot")])).toMatchObject({ name: "Used the browser", state: "failed", why: "1 of 3 steps failed" });
    expect(surface([browser("click", {}, { status: "failed" }), browser("click", {}, { status: "failed" })])).toMatchObject({ name: "Use the browser", state: "failed", why: "2 of 2 steps failed" });
  });
  it.each<[string, AgentToolMessage, string]>([
    ["a page", browser("open", { url: "https://ledger.example/checkout?x=1" }), "Opened | ledger.example/checkout"],
    ["a picture", browser("screenshot"), "Took a picture"],
    ["a failed click", browser("click", {}, { status: "failed" }), "Click"],
    ["Claude in Chrome", tool({ toolKind: "mcp", title: "mcp__claude-in-chrome__get_page_text", rawInput: {} }), "Read the page"],
    ["a phone by its name", tool({ toolKind: "mcp", title: "mcp__zeros_device__boot_device", rawInput: { device_id: "1" }, content: [{ type: "content", content: { type: "text", text: "iPhone 17 is running. Zeros shows it in a Simulator tab." } }] }), "Started iPhone 17"],
    ["an app on the phone", tool({ toolKind: "mcp", title: "mcp__zeros_device__launch_app", rawInput: { bundle_id: "com.acme.ledger.app" } }), "Opened the app"],
  ])("%s", (_, event, said) => {
    const { name, what } = surfaceAction(event, browserToolActivity(event)!);
    expect([name, what].filter(Boolean).join(" | ")).toBe(said);
  });
  it("counts the same move in a row, and keeps every click", () => {
    const actions = [browser("scroll"), browser("scroll"), browser("scroll"), browser("click"), browser("click")].map((event) => browserToolActivity(event)!);
    const lines = surfaceRows(actions);
    expect(lines.map(({ count }) => count)).toEqual([3, 1, 1]);
    expect(lines[0]!.name!("done")).toBe("Scrolled 3 times");
  });
});

it("reads the words of a step once", () => {
  const event = read("a.ts");
  expect(knownWords(event, false)).toBe(knownWords(event, false));
});
