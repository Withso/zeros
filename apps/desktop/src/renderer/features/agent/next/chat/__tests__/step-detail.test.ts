// What an opened step shows.

import { describe, expect, it, vi } from "vitest";
vi.mock("dompurify", () => ({ default: { addHook: vi.fn(), sanitize: (value: string) => value } }));
import type { AgentToolMessage } from "../../../use-agent-session";
import { stepDetail, stepOpens, stepRaw, surfaceDetail } from "../steps/step-detail";
import { dataIn, valuesOf } from "../steps/step-values";
import { stepWords } from "../steps/step-words";

let count = 0;
const tool = (over: Partial<AgentToolMessage>): AgentToolMessage => {
  const id = `t${++count}`;
  return { kind: "tool", id, toolCallId: id, title: "Tool", toolKind: "other", status: "completed", createdAt: count, updatedAt: count, ...over };
};
const back = (text: string): Partial<AgentToolMessage> => ({ content: [{ type: "content", content: { type: "text", text } }] });
const parts = (over: Partial<AgentToolMessage>) => { const made = tool(over), is = stepWords(made, {}); return stepDetail(made, is)?.parts ?? null; };
const mcp = (name: string, rawInput: object, over: Partial<AgentToolMessage> = {}) => ({ toolKind: "mcp", title: `mcp__issues__${name}`, rawInput, ...over }) as Partial<AgentToolMessage>;

describe("names and values", () => {
  it("reads like words", () => {
    expect(valuesOf({ dueDate: "May 12", is_open: true, tags: ["bug", "web"], who: { name: "Kim", id: 4 } }))
      .toEqual([["due date", "May 12"], ["is open", "true"], ["tags", "bug, web"], ["who", "Kim"]]);
  });
  it("counts a list", () => expect(valuesOf([{ title: "One" }, { title: "Two" }])).toEqual([["1", "One"], ["2", "Two"]]));
  it("opens a list that is alone", () => expect(valuesOf({ issues: [{ title: "One" }] })).toEqual([["1", "One"]]));
  it.each(["token", "api_key", "clientSecret", "Authorization", "password"])("keeps %s back", (name) => {
    expect(JSON.stringify(valuesOf({ [name]: "s3cr3t", inside: { [name]: "s3cr3t" } }))).not.toContain("s3cr3t");
  });
  it("leaves out pictures as letters and the agent's own fields", () => {
    expect(valuesOf({ image: "data:image/png;base64,AAAA", _meta: { a: 1 }, toolSummary: "x", $schema: "y", title: "One" })).toEqual([["title", "One"]]);
  });
  it("takes only real data for data", () => {
    expect(dataIn('{"a":1}')).toEqual({ a: 1 });
    expect(dataIn("[x] done")).toBeNull();
    expect(dataIn("All tests pass")).toBeNull();
  });
});

describe("a step opened", () => {
  it("has the command and what it said", () => {
    expect(parts({ toolKind: "execute", title: "Bash", rawInput: { command: "pnpm test" }, ...back("14 passed") })).toEqual([{ kind: "printed", command: "pnpm test", text: "14 passed" }]);
  });
  it("has the red words apart when a command failed", () => {
    expect(parts({ toolKind: "execute", title: "Bash", status: "failed", rawInput: { command: "pnpm test" }, ...back("3 passed\nFAIL src/a.test.ts\nexpected true") }))
      .toEqual([{ kind: "printed", command: "pnpm test", text: "3 passed", error: "FAIL src/a.test.ts\nexpected true" }]);
  });
  it("doesn't take 0 errors for an error", () => {
    expect(parts({ toolKind: "execute", title: "Bash", status: "failed", rawInput: { command: "x" }, ...back("0 errors\nbye") })).toEqual([{ kind: "printed", command: "x", text: "0 errors\nbye", error: "" }]);
  });
  it("doesn't open when nothing came back", () => {
    expect(parts({ toolKind: "execute", title: "Bash", rawInput: { command: "pnpm build" }, ...back("") })).toBeNull();
    expect(parts({ toolKind: "read", title: "Read", rawInput: { file_path: "/work/a.ts" }, ...back("") })).toBeNull();
  });
  it("opens while a command runs, with the command", () => {
    const runs = tool({ toolKind: "execute", title: "Bash", status: "in_progress", rawInput: { command: "pnpm build" } });
    expect(stepOpens(runs, stepWords(runs, { live: true }))).toBe(true);
  });
  it("has what was sent to a connection and what came back", () => {
    expect(parts(mcp("get_issue", { id: "LED-2", part: "all" }, back('{"title":"Early","state":"open"}'))))
      .toEqual([{ kind: "both", sent: { values: [["id", "LED-2"], ["part", "all"]] }, back: { values: [["title", "Early"], ["state", "open"]], words: undefined, files: [], sounds: [] } }]);
  });
  it("shows one sentence that was sent as a sentence", () => {
    expect(parts(mcp("say", { text: "Hello there." }, back("ok")))?.[0]).toMatchObject({ kind: "both", sent: { words: "Hello there." } });
  });
  it("says why it didn't work", () => {
    expect(parts(mcp("create_issue", { title: "x" }, { status: "failed", ...back("You can’t write in this project") }))?.[0]).toMatchObject({ back: { error: "You can’t write in this project" } });
  });
  it("says that the agent's company cut it", () => {
    const made = tool({ toolKind: "execute", title: "Bash", rawInput: { command: "x" }, ...back("a") });
    expect(stepDetail(made, stepWords(made, {}))?.cut).toBe(false);
  });
});

describe("a browser", () => {
  const typed = tool({ toolKind: "mcp", title: "mcp__zeros_browser__type", rawInput: { target: "Password", text: "s3cr3t" }, ...back("Typed s3cr3t") });
  it("never shows what was typed", () => {
    expect(JSON.stringify(surfaceDetail(typed, false))).not.toContain("s3cr3t");
  });
  it("says why an action didn't work", () => {
    const broke = tool({ toolKind: "mcp", title: "mcp__zeros_browser__click", status: "failed", rawInput: {}, ...back("The button is gone") });
    expect(surfaceDetail(broke, false)?.parts).toEqual([{ kind: "both", back: { error: "The button is gone" } }]);
  });
});

describe("Copy", () => {
  it("gives the output of a command as it came", () => {
    expect(stepRaw(tool({ toolKind: "execute", title: "Bash", rawInput: { command: "x" }, ...back("a\nb") }))).toBe("a\nb");
  });
  it("gives what was sent and what came back as data", () => {
    expect(JSON.parse(stepRaw(tool(mcp("get", { id: 1 }, back('{"a":2}')))))).toEqual({ sent: { id: 1 }, cameBack: { a: 2 } });
  });
});
