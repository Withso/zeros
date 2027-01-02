// What a step says, with the shapes the five agents really send.

import { describe, expect, it, vi } from "vitest";
vi.mock("dompurify", () => ({ default: { addHook: vi.fn(), sanitize: (value: string) => value } }));
import type { AgentToolMessage } from "../../../use-agent-session";
import { stepWords, thoughtWords, type StepWordsOptions } from "../steps/step-words";

const tool = (over: Partial<AgentToolMessage>): AgentToolMessage => ({
  kind: "tool", id: "t", toolCallId: "t", title: "Tool", toolKind: "other", status: "completed", createdAt: 1, updatedAt: 2, ...over,
});
/** One line as somebody reads it. */
const line = (over: Partial<AgentToolMessage>, options?: StepWordsOptions) => {
  const { name, files, folder, refs, what, more } = stepWords(tool(over), options);
  return [name, files?.join(" "), folder && `[${folder}]`, refs?.map((ref) => `(${ref.name ?? ref.href ?? ref.chatId ?? ref.id})`).join(" "), what, more].filter(Boolean).join(" | ");
};
const reply = (data: unknown) => ({ structuredContent: { version: 1, ok: true, data } });

describe("the same words for all five agents", () => {
  it.each<[string, Partial<AgentToolMessage>, string]>([
    ["Claude reads", { toolKind: "read", title: "Reading src/a.ts", rawInput: { file_path: "src/a.ts" } }, "Read | src/a.ts"],
    ["Codex reads", { toolKind: "read", title: "Read a.ts", rawInput: { command: "cat src/a.ts", file_path: "src/a.ts" } }, "Read | src/a.ts"],
    ["Cursor reads", { toolKind: "read", title: "Reading src/a.ts", rawInput: { path: "src/a.ts" } }, "Read | src/a.ts"],
    ["OpenCode reads", { toolKind: "read", title: "src/a.ts", rawInput: { filePath: "src/a.ts" } }, "Read | src/a.ts"],
    ["Antigravity reads", { toolKind: "read", title: "Read a.ts", rawInput: { AbsolutePath: "src/a.ts", toolSummary: "Reading" } }, "Read | src/a.ts"],
    ["a reading on another computer", { toolKind: "read", title: "Reading src/a.ts" }, "Read | src/a.ts"],
    ["Claude says what a command is for", { toolKind: "execute", title: "Running pnpm test", rawInput: { command: "pnpm test", description: "Run the tests" } }, "Run the tests | pnpm test"],
    ["Codex doesn't", { toolKind: "execute", title: "Running pnpm test", rawInput: { command: ["/bin/zsh", "-lc", "pnpm test"] } }, "Ran | pnpm test"],
    ["Cursor doesn't", { toolKind: "execute", title: "Running pnpm test", rawInput: { command: "pnpm test" } }, "Ran | pnpm test"],
    ["OpenCode says it", { toolKind: "execute", title: "pnpm test", rawInput: { command: "pnpm test", description: "Run the tests" } }, "Run the tests | pnpm test"],
    ["Antigravity says one sentence", { toolKind: "execute", title: "Run pnpm test", rawInput: { toolSummary: "Testing" } }, "Ran | pnpm test"],
    ["Antigravity's own field", { toolKind: "execute", title: "Testing", rawInput: { CommandLine: "pnpm test" } }, "Ran | pnpm test"],
    ["a command on another computer", { toolKind: "execute", title: "Running pnpm test" }, "Ran | pnpm test"],
    ["Claude searches", { toolKind: "search", title: "Grep isDue(", rawInput: { pattern: "isDue(" } }, "Searched | isDue("],
    ["Codex searches", { toolKind: "search", title: "Grep isDue(", rawInput: { query: "isDue(", command: "rg 'isDue('" } }, "Searched | isDue("],
    ["Claude looks for files", { toolKind: "search", title: "Searching for **/*.ts", rawInput: { pattern: "**/*.ts" } }, "Looked for files | **/*.ts"],
    ["Cursor looks for files", { toolKind: "search", title: "Searching for **/*.ts", rawInput: { globPattern: "**/*.ts" } }, "Looked for files | **/*.ts"],
    ["Codex lists", { toolKind: "list", title: "List src", rawInput: { path: "src", command: "ls src" } }, "Looked in | [src]"],
    ["a list of the folder it's in", { toolKind: "list", title: "List files", rawInput: { path: "", command: "ls" } }, "Looked for files"],
    ["Claude on the web", { toolKind: "web_search", title: "WebSearch", rawInput: { query: "time zones" } }, "Searched the web | time zones"],
    ["Codex opens a page", { toolKind: "web_search", title: "Open web page", rawInput: { action: { type: "open_page", url: "https://docs.example.org/dates/" } } }, "Read | docs.example.org/dates"],
    ["Codex searches a page", { toolKind: "web_search", title: "Find in web page", rawInput: { action: { type: "find_in_page", url: "https://docs.example.org", pattern: "midnight" } } }, "Searched a page | midnight · docs.example.org"],
    ["Claude fetches", { toolKind: "fetch", title: "Fetching https://docs.example.org", rawInput: { url: "https://docs.example.org/dates" } }, "Read | docs.example.org/dates"],
    ["Codex makes a picture", { title: "Generating image", rawInput: { revisedPrompt: "x" }, rawOutput: { savedPath: "/w/docs/a.png" } }, "Made a picture | /w/docs/a.png"],
    ["Claude uses a skill", { toolKind: "skill", title: "Skill /pdf", rawInput: { skill: "release-notes", args: "2.15" } }, "Used | /release-notes 2.15"],
    ["Claude starts something in the background", { toolKind: "execute", title: "Bash", rawInput: { command: "pnpm dev", run_in_background: true } }, "Started in the background | pnpm dev"],
    ["it runs on", { toolKind: "background_task", title: "Background task", rawInput: { taskId: "b1", command: "pnpm dev" } }, "Started in the background | pnpm dev"],
    ["Cursor deletes", { toolKind: "delete", title: "Deleting a.ts", rawInput: { path: "a.ts" } }, "Deleted | a.ts"],
    ["Codex waits for agents", { rawInput: { tool: "wait", senderThreadId: "a", receiverThreadIds: ["b", "c"] } }, "Waited for 2 agents"],
    ["Claude writes to a helper", { title: "SendMessage", rawInput: { to: "test-reader", message: "Please also look." } }, "Message sent to | (test-reader) | Please also look."],
    ["Chrome's sign-in", { title: "OfferChromeSetup", rawInput: { reason: "x" } }, "Chrome needs your sign-in"],
    ["a tool nobody knows", { title: "ScheduleWakeup" }, "Schedule wakeup"],
  ])("%s", (_, over, words) => expect(line(over)).toBe(words));

  it("says what a background task is called, never its number", () => {
    const names = { taskName: (id: string) => (id === "b7" ? "test server" : undefined) };
    expect(line({ title: "TaskStop", rawInput: { task_id: "b7" } }, names)).toBe("Stopped | test server");
    expect(line({ title: "TaskStop", rawInput: { task_id: "b8" } }, names)).toBe("Stopped | a background task");
    expect(line({ title: "BashOutput", rawInput: { bash_id: "b7" } }, names)).toBe("Looked at | test server");
  });

  it("names a thought by whether it goes on", () => {
    const thought = { kind: "text", role: "thought", id: "x", text: "Both dates matter.\n\nMore.", createdAt: 1 } as never;
    expect(thoughtWords(thought).name).toBe("Thought");
    expect(thoughtWords(thought, { streaming: true }).name).toBe("Thinking");
  });
});

describe("what Zeros gives an agent", () => {
  const own = (name: string, args: Record<string, unknown>, more: Partial<AgentToolMessage> = {}) => line({ toolKind: "mcp", title: `mcp__zeros_workspace__${name}`, rawInput: args, ...more });
  it.each<[string, string]>([
    [own("NotifyUser", { title: "Ready for review" }), "Notified you | Ready for review"],
    [own("NotifyUser", { title: "Ready for review" }, { status: "failed" }), "Notify you | Ready for review"],
    [own("GetTerminalOutput", { terminalId: "server" }), "Read the terminal | server"],
    [own("GetWorkspaceDiff", {}), "Looked at the changes"],
    [own("GetWorkspaceDiff", {}, { status: "in_progress" }), "Looking at the changes"],
    [line({ toolKind: "mcp", title: "x", rawInput: { server: "design-draft", tool: "design_frame_create" } }), "Made a frame"],
    [line({ toolKind: "mcp", title: "x", rawInput: { server: "design-draft", tool: "design_lint" } }), "Looked at the design"],
    [line({ toolKind: "mcp", title: "x", rawInput: { server: "design-draft", tool: "code_review_create", arguments: { anchor: { path: "src/a.ts" } } } }), "Commented on | src/a.ts"],
    [own("visualize_create", {}, { status: "in_progress" }), "Drawing a chart"],
  ])("%s", (is, words) => expect(is).toBe(words));

  it("hides what is only about the agent itself", () => {
    expect(stepWords(tool({ toolKind: "tool_search", title: "Loading x", rawInput: { query: "select:WebFetch" }, status: "failed" }))).toMatchObject({ itself: true, name: "Load the tool WebFetch", state: "failed" });
    expect(stepWords(tool({ title: "TaskList" })).itself).toBe(true);
    expect(stepWords(tool({ toolKind: "mcp", title: "mcp__zeros_workspace__CallWorkspaceTool", rawInput: { operation: "workspace.list", input: {} } })).itself).toBe(true);
  });
});

describe("other chats, workspaces and computers", () => {
  const call = (operation: string, input: Record<string, unknown>, over: Partial<AgentToolMessage> = {}) =>
    line({ toolKind: "mcp", title: "mcp__zeros_workspace__CallWorkspaceTool", rawInput: { operation, input }, ...over });
  it.each<[string, string]>([
    [call("session.create", { name: "Repair the test", text: "x" }, { rawOutput: reply({ sessionId: "s1", agent: "claude" }) }), "Started | (Repair the test)"],
    [call("session.wait", { sessionId: "s1" }, { status: "in_progress" }), "Waiting for | (s1)"],
    [call("message.send", { sessionId: "s1", text: "The repair is merged." }, { rawOutput: reply({ sessionId: "s1" }) }), "Message sent to | (s1) | The repair is merged."],
    [call("workspace.sleep", { workspaceId: "w1" }, { rawOutput: reply({ workspaceId: "w1", name: "ledger-web" }) }), "Put to sleep | (ledger-web)"],
  ])("%s", (is, words) => expect(is).toBe(words));

  it("is red when the answer says that it didn't work", () => {
    expect(stepWords(tool({ toolKind: "mcp", title: "mcp__zeros_workspace__CallWorkspaceTool", rawInput: { operation: "session.status", input: { sessionId: "s1" } },
      rawOutput: { structuredContent: { ok: false, error: { code: "NOT_FOUND", message: "This chat was deleted" } } } })))
      .toMatchObject({ state: "failed", name: "Look at", why: "This chat was deleted" });
  });

  it("says what was written, not the command", () => {
    const sent = { toolKind: "execute", rawInput: { command: 'zeros local message send zeros://chat/c1 --message "The repair is merged."' } };
    expect(line(sent, { scheme: "zeros" })).toBe("Message sent to | (zeros://chat/c1) | The repair is merged.");
    const long = { toolKind: "execute", rawInput: { command: "zeros local message send zeros://chat/c1 --message-file - <<'EOF'\nThe repair\nis merged.\nEOF" } };
    expect(line(long, { scheme: "zeros" })).toBe("Message sent to | (zeros://chat/c1) | The repair is merged.");
    // Without chats to lead to, such as in a preview, it stays the command it is.
    expect(line(sent)).toContain("Ran | zeros local message send");
  });

  it("names the computer that is asked", () => {
    const away = "4a3c1f52-94e1-4b52-8d0e-1c9a4c7e2f11";
    const asked = (over: Partial<AgentToolMessage>) => stepWords(tool({ toolKind: "mcp", title: "mcp__zeros_local__CallWorkspaceTool", rawInput: { operation: "session.create", input: { computer: away, text: "x" } }, ...over }));
    expect(asked({ status: "in_progress" })).toMatchObject({ name: "Asking {computer}", state: "works" });
    expect(asked({ rawOutput: { structuredContent: { ok: false, error: { code: "UNAVAILABLE", message: "Studio Mac isn't connected right now." } } } })).toMatchObject({ name: "Ask {computer}", state: "failed", why: "Offline" });
  });
});

describe("a connection", () => {
  const made = { toolKind: "mcp", title: "mcp__issues__create_issue", rawInput: { title: "The test fails", project: "LED" } };
  it("says its name, what it did and the first thing it sent", () => {
    expect(line(made)).toBe("Issues · Create issue | The test fails");
    expect(line({ toolKind: "mcp", title: "issues:create_issue", rawInput: { server: "issues", tool: "create_issue", arguments: { id: "LED-204" } } })).toBe("Issues · Create issue | LED-204");
    expect(line({ toolKind: "mcp", title: "MCP create_issue", rawInput: { providerIdentifier: "issues", toolName: "createIssue", args: { title: "x" } } })).toBe("Issues · Create issue | x");
  });
  it("never puts a key on the line", () => {
    expect(line({ ...made, rawInput: { apiKey: "sk-secret", region: "eu" } })).toBe("Issues · Create issue | eu");
    expect(line({ ...made, rawInput: { access_token: "abc" } })).toBe("Issues · Create issue");
  });
});

describe("how it ended", () => {
  const run = (over: Partial<AgentToolMessage>, options?: StepWordsOptions) => {
    const { state, why, name } = stepWords(tool({ toolKind: "execute", title: "Running pnpm build", rawInput: { command: "pnpm build" }, ...over }), options);
    return [name, state, why].filter(Boolean).join(" | ");
  };
  it.each<[string, string]>([
    ["works", run({ status: "in_progress" })],
    ["broke", run({ status: "failed", rawOutput: { exitCode: 2, output: "" } })],
    ["broke without a word", run({ status: "failed" })],
    ["Claude: you said no", run({ status: "failed", rawOutput: "User denied this tool call." })],
    ["Codex: you said no", run({ status: "failed", rawOutput: { status: "declined" } })],
    ["stopped", run({ rawOutput: { _zerosToolCompletion: "stopped", output: "" } })],
    ["Codex: interrupted", run({ status: "failed", rawOutput: { status: "interrupted" } })],
    ["nobody said how", run({ status: "pending", rawOutput: { _zerosToolCompletion: "unreported" } })],
    ["the turn is over and it never ended", run({ status: "in_progress" }, { live: false })],
  ].map(([label, is]) => [label!, is!]))("%s", (label, is) => expect(is).toBe({
    works: "Running | works",
    broke: "Run | failed | Ended with code 2",
    "broke without a word": "Run | failed | Failed",
    "Claude: you said no": "Run | refused | You said no",
    "Codex: you said no": "Run | refused | You said no",
    stopped: "Ran | done | Stopped",
    "Codex: interrupted": "Ran | done | Interrupted",
    "nobody said how": "Ran | done | Nobody knows if it worked",
    "the turn is over and it never ended": "Ran | done | Nobody knows if it worked",
  }[label]));
});
