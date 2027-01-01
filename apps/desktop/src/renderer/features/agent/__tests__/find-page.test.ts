// @vitest-environment jsdom
// Find counts what the data says and marks what the page shows. Both read the
// same words here, for each kind of row, so "3 of 6" lights up the third.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseFindQuery } from "@/renderer/shared/lib/find-query";
import { TooltipProvider } from "@/renderer/shared/ui/primitives/tooltip";
import type { RendererContext } from "../renderers/types";
import { groupMessagesIntoTurns } from "../turn-grouping";
import { TurnDisclosureProvider } from "../turn-disclosures";
import type { AgentMessage, AgentToolMessage } from "../use-agent-session";
import { createFindFolds, FindFoldsContext } from "../find/find-folds";
import { createFindReader } from "../find/find-rows";
import { collectRowText, FIND_BREAK, FIND_ROW, findMatches } from "../find/find-text";

vi.mock("@xterm/xterm", () => ({ Terminal: class {} }));
vi.mock("@/renderer/shared/visualize/diagrams", async (original) => {
  const diagram = { width: 300, height: 200, name: "Cookie flow" };
  return { ...await original<object>(), knownDiagram: () => diagram, diagramPicture: () => "data:image/svg+xml," };
});
const { EventStripe } = await import("../renderers/event-stripe");

const tool = (fields: Partial<AgentToolMessage>): AgentToolMessage => ({
  kind: "tool", id: "t1", toolCallId: "t1", title: "Bash", toolKind: "execute", status: "completed",
  createdAt: 10, updatedAt: 20, settledAt: 20, ...fields,
});
const text = (fields: object): AgentMessage => ({ kind: "text", id: "m1", role: "agent", text: "", createdAt: 15, ...fields }) as AgentMessage;
const output = (value: string) => ({ exitCode: 0, output: value });

/** Each row of the page and of the data, with how often it holds each word. */
async function read(events: AgentMessage[], children = new Map<string, AgentMessage[]>()) {
  const container = document.createElement("div");
  document.body.append(container);
  const folds = createFindFolds();
  const turns = groupMessagesIntoTurns(events);
  const rows = createFindReader().rows({ turns, subagentChildren: children, editBaselines: new Map(), live: false });
  const ctx = {
    attachmentImagesActive: false, pendingQuestionToolCallIds: new Set(), editBaselines: new Map(), subagentChildren: children,
  } as unknown as RendererContext;
  const root: Root = createRoot(container);
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  await act(async () => root.render(createElement(TooltipProvider, null,
    createElement(FindFoldsContext.Provider, { value: folds },
      createElement(TurnDisclosureProvider, { events, subagentChildren: children,
        children: createElement(EventStripe, { events, ctx, live: false, groupKey: "turn" }) })))));
  const seen: { key: string; part: string; page: string; words: Record<string, [data: number, page: number]> }[] = [];
  for (const row of rows) {
    for (let round = 0; round < 5; round++) {
      let opened = false;
      await act(async () => { opened = folds.reveal(row); });
      await settle();
      if (!opened) break;
    }
    const element = [...container.querySelectorAll(`[${FIND_ROW}]`)].find((candidate) => candidate.getAttribute(FIND_ROW) === row.key);
    const found = element && collectRowText(element, row.part);
    const page = found ? found.text.split(FIND_BREAK).map((block) => block.trim()).filter(Boolean).join(" | ") : "";
    const words = [...new Set(["cookie", ...page.match(/[\p{L}\p{N}]+/gu) ?? []])];
    seen.push({ key: row.key, part: row.part, page, words: Object.fromEntries(words.map((word) => {
      const query = parseFindQuery(word)!;
      return [word, [row.source.count(query), found ? findMatches(found, query).length : 0]];
    })) });
  }
  const drawn = [...container.querySelectorAll(`[${FIND_ROW}]`)].map((element) => element.getAttribute(FIND_ROW)!);
  act(() => root.unmount());
  container.remove();
  return { seen, drawn, known: new Set(rows.map(({ key }) => key)) };
}

async function expectSame(events: AgentMessage[], page: string[], children?: Map<string, AgentMessage[]>) {
  const { seen, drawn, known } = await read(events, children);
  expect(seen.map((row) => row.page).filter(Boolean)).toEqual(page);
  for (const { key, part, words } of seen)
    for (const [word, [data, shown]] of Object.entries(words)) expect(`${key} ${part} ${word} ${data}`).toBe(`${key} ${part} ${word} ${shown}`);
  for (const key of drawn) expect(known, key).toContain(key);
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }));
});
afterEach(() => vi.unstubAllGlobals());

describe("the words of a row, in the data and in the page", () => {
  it.each<[string, AgentMessage[], string[]]>([
    ["a command and its output", [tool({ rawInput: { command: "pnpm test auth" }, rawOutput: output("auth.test.ts\nzanzibar passed") })],
      ["Bash", "$ pnpm test auth | auth.test.ts\nzanzibar passed"]],
    ["a failed command", [tool({ status: "failed", rawInput: { command: "pnpm lint" }, rawOutput: { exitCode: 1, output: "2 errors in main.ts" } })],
      ["Error", "$ pnpm lint | 2 errors in main.ts"]],
    ["a search", [tool({ title: "Grep", toolKind: "search", rawInput: { pattern: "set-cookie" }, rawOutput: "src/session.ts\nsrc/cookie.ts" })],
      ["Grep", "set-cookie | src/session.ts\nsrc/cookie.ts"]],
    ["a thought", [text({ role: "thought", text: "The cookie is late.\n\nMove it before the redirect." })],
      ["Thinking", "The cookie is late. | Move it before the redirect."]],
    ["an answer with a list, a table and code", [text({ text: "I kept **both** cookies.\nThe `Session` one:\n\n- lasts 30 days\n- renews\n\n| Name | Days |\n| --- | --- |\n| cookie | 30 |\n\n```ts\nconst cookie = \"a & b\";\n```\n\nDone &amp; dusted." })],
      ["I kept both cookies. | The Session one: | lasts 30 days | renews | Name | Days | cookie | 30 | const cookie = \"a & b\"; | Done & dusted."]],
    // A drawn diagram is its code here, without its name or its buttons.
    ["an answer with a diagram", [text({ text: "The flow:\n\n```mermaid\nflowchart TD\n  A[Set cookie] --> B[Home]\n```\n\nDone." })],
      ["The flow: | flowchart TD\n  A[Set cookie] --> B[Home] | Done."]],
    // A formula's letters are its drawing, so Find leaves it out on both sides.
    ["an answer with formulas", [text({ text: "The cookie of try $n$ waits\n\n\\[\nd_n = 2^{n} \\text{ cookie}\n\\]\n\nand \\cancel stays. A bad one: \\(\\cancel{x}\\), for $5 a cookie." })],
      ["The cookie of try  waits | and \\cancel stays. A bad one: , for $5 a cookie."]],
    ["a tool from a server", [tool({ title: "mcp__linear__create_issue", toolKind: "mcp", rawInput: { title: "Fix cookie" }, rawOutput: "Created issue 12" })],
      ["linear · create issue", "{\n  \"title\": \"Fix cookie\"\n} | Created issue 12"]],
    ["a question", [tool({ title: "Question", toolKind: "question", rawInput: { questions: [{ question: "Which **cookie**?", header: "Pick", options: [{ label: "Session", description: "thirty days" }, { label: "Device" }] }] } })],
      ["User input", "Which cookie? | Session — thirty days | Device"]],
    ["an answered question", [tool({ title: "Question", toolKind: "question", rawInput: { questions: [{ question: "Which **cookie**?", header: "Pick", options: [{ label: "Session" }] }] }, rawOutput: { zerosQuestion: { outcome: "answered", answers: [{ prompt: "Which **cookie**?", value: "Session" }] } } })],
      ["User input", "Which cookie? | Session"]],
    ["a plan", [tool({ title: "ExitPlanMode", toolKind: "switch_mode", rawInput: { plan: "# Cookie plan\n\n1. Save first\n2. Redirect" } })],
      ["Plan approved", "Cookie plan | Save first | Redirect"]],
    ["a rejected plan", [tool({ title: "ExitPlanMode", toolKind: "switch_mode", status: "failed", rawInput: { plan: "Save first" } })],
      ["Plan rejected", "Save first"]],
    ["a to-do list", [tool({ title: "TodoWrite", toolKind: "other", rawInput: { todos: [{ content: "Move the cookie", status: "completed" }, { content: "Add a test", status: "pending" }] } })],
      ["Plan updated", "Move the cookie | Add a test"]],
    ["a task", [tool({ title: "TaskCreate", toolKind: "task_create", rawInput: { subject: "Move the cookie", description: "Before the redirect" }, rawOutput: "Task #4 created" })],
      ["Task Created", "Move the cookie | Before the redirect | 4"]],
    ["a background task", [tool({ title: "Background", toolKind: "background_task", rawInput: { command: "pnpm dev", taskId: "task-7" }, rawOutput: { status: "completed", summary: "Server cookie ready" } })],
      ["Background Task", "pnpm dev | pnpm dev | task-7 | completed | Server cookie ready"]],
    ["a web page", [tool({ title: "WebFetch", toolKind: "fetch", rawInput: { url: "https://example.com/cookies", prompt: "Read about cookies" }, rawOutput: "Cookies are small files." })],
      ["Fetch", "https://example.com/cookies | Cookies are small files."]],
    ["a file", [tool({ title: "Read", toolKind: "read", rawInput: { file_path: "/w/src/cookie.ts" }, rawOutput: "     1\u2192const cookie = 1;\n     2\u2192save(cookie);\n" })],
      ["Read 2 lines | cookie.ts", "/w/src/cookie.ts | const cookie = 1;\nsave(cookie);"]],
    ["a command that reads files", [tool({ rawInput: { command: "cat a.ts b.ts", commandActions: [{ type: "read", path: "src/a.ts" }, { type: "read", path: "src/b.ts" }] }, rawOutput: output("cookie one\ncookie two") })],
      ["Read 2 lines total | a.ts", "$ cat a.ts b.ts | cookie one\ncookie two", "Read 2 lines total | b.ts"]],
    ["what the agent kept after compacting", [tool({ toolCallId: "compact-1", title: "Context compacted", toolKind: "compaction", rawInput: { trigger: "auto", preTokens: 168_000 }, content: [{ type: "content", content: { type: "text", text: "1. **Goal**: fix the cookie\n2. Next: `pnpm test`" } }] })],
      ["Context compacted", "Trigger: auto | Context before: 168k tokens | What Claude kept | Goal: fix the cookie | Next: pnpm test"]],
    ["a failed compaction", [tool({ title: "Context compacted", toolKind: "compaction", status: "failed", rawOutput: { error: "Not enough messages to compact." } })],
      ["Compaction failed", "Not enough messages to compact."]],
    ["another agent's compaction", [tool({ title: "Context compacted", toolKind: "compaction", content: [{ type: "content", content: { type: "text", text: "The cookie story." } }] })],
      ["Context compacted", "The cookie story."]],
    ["a safety review", [tool({ title: "Review", toolKind: "other", rawInput: { command: "rm jar" }, rawOutput: { zerosSafetyReview: { status: "denied", actionType: "command", riskLevel: "high", rationale: "It deletes the cookie jar.", retryId: "secret-id" } } })],
      ["Review", "Status: denied | Action: command | Risk: high | It deletes the cookie jar."]],
    ["an error", [{ kind: "error_notice", id: "e1", message: "The cookie jar is full.", createdAt: 20 } as unknown as AgentMessage],
      ["The cookie jar is full."]],
    ["something unknown", [{ kind: "unknown", id: "u1", rawPayload: { cookie: "jar" }, createdAt: 20 } as unknown as AgentMessage],
      ["Tool", "{\n  \"cookie\": \"jar\"\n}"]],
    ["several steps in a row", [tool({ rawInput: { command: "ls cookies" }, rawOutput: output("jar") }), tool({ id: "t2", toolCallId: "t2", rawInput: { command: "cat jar" }, rawOutput: output("cookie") }), text({ text: "One cookie." })],
      ["Bash", "$ ls cookies | jar", "Bash", "$ cat jar | cookie", "One cookie."]],
  ])("agree for %s", async (_name, events, page) => {
    await expectSame(events, page);
  });

  it("agree for a sub-agent, its own steps and its report", async () => {
    const agent = tool({ id: "a1", toolCallId: "a1", title: "Agent", toolKind: "subagent" as AgentToolMessage["toolKind"],
      rawInput: { description: "Check the limits", prompt: "Compare **cookie** limits.", subagent_type: "general-purpose" }, rawOutput: "Thirty days is common." });
    const step = tool({ id: "a2", toolCallId: "a2", rawInput: { command: "cat limits.md" }, rawOutput: output("wombat"), parentToolId: "a1" });
    await expectSame([agent], ["Agent · general-purpose | Check the limits", "Compare cookie limits.", "Bash", "$ cat limits.md | wombat", "Thirty days is common."],
      new Map([["a1", [step]]]));
  });

  it("does not find a step that opens nothing", async () => {
    const { seen } = await read([tool({ title: "Glob", toolKind: "search", rawInput: { pattern: "**/*.cookie", glob: true }, rawOutput: "" })]);
    for (const { words } of seen) for (const [data, page] of Object.values(words)) expect(data).toBe(page);
  });
});
