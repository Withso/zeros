// @vitest-environment jsdom
import { Terminal } from "@xterm/headless";
import { afterEach, describe, expect, it } from "vitest";
import {
  boundTerminalText,
  clearTerminalOutputForTesting,
  commandFromPromptLine,
  hasTerminalOutput,
  recentTerminalCommands,
  setTerminalRuns,
  terminalOutputText,
  terminalSelectionText,
  TERMINAL_ATTACH_MAX_LINES,
  trackTerminalOutput,
  type OutputTerminal,
} from "../terminal-chat-output";
import { addTerminalOutputToChat, addTerminalSelectionToChat } from "../terminal-chat-attach";
import { useTerminalStore } from "../terminal-store";
import { buildTerminalMentions } from "../../../features/agent/terminal-mentions";
import {
  clearPendingTextAttachmentsForTesting,
  registerLiveChatTextAttachmentStager,
  type LiveTextAttachmentInput,
} from "../../../features/agent/composer-text-attachment-delivery";
import { useWorkspaceStore } from "../../../state/store";

const PROMPT = "\x1b]133;A\x07";
const OUTPUT = "\x1b]133;C\x07";
const terms: Terminal[] = [];
const untrack: Array<() => void> = [];

async function terminal(sessionId: string, data: string) {
  const term = new Terminal({ cols: 80, rows: 10, scrollback: 1_000, allowProposedApi: true });
  terms.push(term);
  untrack.push(trackTerminalOutput(sessionId, term as unknown as OutputTerminal));
  await new Promise<void>((resolve) => term.write(data, resolve));
  return term;
}

afterEach(() => {
  for (const stop of untrack.splice(0)) stop();
  for (const term of terms.splice(0)) term.dispose();
  clearTerminalOutputForTesting();
  clearPendingTextAttachmentsForTesting();
});

describe("terminal output for a chat", () => {
  it("splits a Local shell's output at its prompt marks, newest command first", async () => {
    await terminal("t1", `${PROMPT}user@host repo % echo hi\r\nhi\r\n${PROMPT}user@host repo % pnpm test\r\nFAIL a\r\nok b\r\n${PROMPT}user@host repo % `);
    expect(recentTerminalCommands("t1")).toEqual([
      { command: "pnpm test", text: "$ pnpm test\nFAIL a\nok b" },
      { command: "echo hi", text: "$ echo hi\nhi" },
    ]);
  });

  it("uses a cloud shell's command-start mark and skips empty prompts", async () => {
    await terminal("c1", `${PROMPT}zeros@1000-repo:~$ ls\r\n${OUTPUT}a.txt\r\n${PROMPT}zeros@1000-repo:~$ \r\n${PROMPT}zeros@1000-repo:~$ `);
    expect(recentTerminalCommands("c1")).toEqual([{ command: "ls", text: "$ ls\na.txt" }]);
  });

  it("keeps the latest output within its bounds and says when it was cut", async () => {
    const lines = Array.from({ length: TERMINAL_ATTACH_MAX_LINES + 20 }, (_, index) => `line ${index}`);
    const bounded = boundTerminalText(lines);
    expect(bounded.split("\n")[0]).toMatch(/Earlier output cut/);
    expect(bounded.endsWith(`line ${lines.length - 1}`)).toBe(true);
    expect(boundTerminalText(["one", "two"])).toBe("one\ntwo");
    await terminal("t2", "\x1b[31mred\x1b[0m text\r\n");
    expect(terminalOutputText("t2")).toBe("red text");
    expect(terminalOutputText("missing")).toBeNull();
  });

  it("reads a prompt line's command after the first prompt sign", () => {
    expect(commandFromPromptLine("zeros@1000-repo:~/a$ git status")).toBe("git status");
    expect(commandFromPromptLine("❯ ls > out.txt")).toBe("ls > out.txt");
    expect(commandFromPromptLine("user@host repo % ")).toBe("");
  });

  it("puts the producing command before a selection of its output", async () => {
    const term = await terminal("t3", `${PROMPT}$ pnpm db:check\r\nFAIL 0147\r\n${PROMPT}$ `);
    const asOutput = term as unknown as OutputTerminal;
    expect(terminalSelectionText("t3", asOutput, "FAIL 0147\n", 1)).toEqual({ text: "$ pnpm db:check\nFAIL 0147", command: "pnpm db:check" });
    expect(terminalSelectionText("t3", asOutput, "$ pnpm db:check", 0)).toEqual({ text: "$ pnpm db:check", command: null });
    setTerminalRuns([["run-1", { name: "Dev server", command: "pnpm dev" }]]);
    const run = await terminal("run-1", "ready\r\n");
    expect(terminalOutputText("run-1")).toBe("$ pnpm dev\nready");
    expect(terminalSelectionText("run-1", run as unknown as OutputTerminal, "ready", 0)).toEqual({ text: "$ pnpm dev\nready", command: "pnpm dev" });
  });

  it("stops offering a terminal once its view is gone", async () => {
    await terminal("t4", "x\r\n");
    expect(hasTerminalOutput("t4")).toBe(true);
    untrack.pop()!();
    expect(hasTerminalOutput("t4")).toBe(false);
  });
});

describe("@terminal and ⌘L", () => {
  it("lists the active terminal, its recent commands and other terminals for @te", async () => {
    await terminal("a", `${PROMPT}$ pnpm test\r\nok\r\n${PROMPT}$ `);
    await terminal("b", "idle\r\n");
    useTerminalStore.setState({
      sessions: [
        { id: "a", folder: "/repo", title: "Terminal 1", createdAt: 1, alive: true, agentId: null },
        { id: "b", folder: "/repo", title: "Terminal 2", createdAt: 2, alive: true, agentId: null },
        { id: "c", folder: "/other", title: "Elsewhere", createdAt: 3, alive: true, agentId: null },
      ],
      activeTerminalTabByFolder: { "/repo": "a" },
    });
    expect(buildTerminalMentions("/repo", "te").map((row) => [row.kind, row.label])).toEqual([
      ["terminal", "Terminal 1"], ["terminal-command", "pnpm test"], ["terminal", "Terminal 2"],
    ]);
    expect(buildTerminalMentions("/repo", "terminal 2").map((row) => row.label)).toEqual(["Terminal 2"]);
    expect(buildTerminalMentions("/repo", "pnpm")[0]).toMatchObject({ kind: "terminal-command", expansion: "$ pnpm test\nok" });
    expect(buildTerminalMentions("/repo", "")).toEqual([]);
    expect(buildTerminalMentions("/repo", "t")).toEqual([]);
  });

  it("names a run's output after its action, also where its tab came back with the app", async () => {
    await terminal("run-1", "ready\r\n");
    useTerminalStore.setState({ sessions: [{ id: "run-1", folder: "/repo", title: "Run", createdAt: 1, alive: true, agentId: null }] });
    useWorkspaceStore.setState({ activeChatId: "chat-1" });
    setTerminalRuns([["run-1", { name: "Dev server", command: "pnpm dev" }]]);
    const staged: LiveTextAttachmentInput[] = [];
    registerLiveChatTextAttachmentStager("chat-1", (input) => { staged.push(input); return true; });
    expect(addTerminalOutputToChat("run-1")).toBe(true);
    expect(staged).toMatchObject([{ name: "dev-server-output.txt", label: "Dev server", text: "$ pnpm dev\nready" }]);
  });

  it("adds a selection to the active chat as a labelled text pill", async () => {
    const term = await terminal("s", `${PROMPT}$ pnpm lint\r\nerror x\r\n${PROMPT}$ `);
    useTerminalStore.setState({ sessions: [{ id: "s", folder: "/repo", title: "Terminal 3", createdAt: 1, alive: true, agentId: null }] });
    useWorkspaceStore.setState({ activeChatId: "chat-1" });
    const staged: LiveTextAttachmentInput[] = [];
    registerLiveChatTextAttachmentStager("chat-1", (input) => { staged.push(input); return true; });
    const selecting = Object.assign(term, {
      getSelection: () => "error x",
      getSelectionPosition: () => ({ start: { x: 0, y: 1 }, end: { x: 7, y: 1 } }),
    });
    expect(addTerminalSelectionToChat("s", selecting as never)).toBe(true);
    expect(staged).toEqual([expect.objectContaining({
      name: "terminal-3-output.txt", label: "pnpm lint", text: "$ pnpm lint\nerror x",
      sourceKey: expect.stringMatching(/^terminal:/),
    })]);
  });
});
