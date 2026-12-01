import { describe, expect, it } from "vitest";
import { applyUpdate, type AgentMessage } from "@zeros/protocol/agent-messages";
import type { SessionNotification } from "@zeros/protocol/agent-events";
import { ClaudeStreamTranslator } from "@/engine/agents/adapters/claude/translator";
import { CodexAppServerTranslator } from "@/engine/agents/adapters/codex/app-server-translator";
import { CursorSdkTranslator } from "@/engine/agents/adapters/cursor-sdk/translator";
import { ClaudeStreamTranslator as CloudClaude } from "../../../../../../cloud-worker/src/drivers/claude/translator";
import { CodexEventMapper } from "../../../../../../cloud-worker/src/drivers/codex/event-mapper";
import { CursorSdkTranslator as CloudCursor } from "../../../../../../cloud-worker/src/drivers/cursor/translator";
import { fromPersistedMessage } from "../agent-history-client";
import { formatTranscript } from "../transcript-format";

describe("provider transcript copies from Local and Cloud history", () => {
  function replay(provider: "claude" | "codex" | "cursor", source: "local" | "cloud") {
    let messages: AgentMessage[] = [
      { kind: "text", id: "prompt", role: "user", text: "Inspect and update the project.", createdAt: 1 },
    ];
    const options = {
      sessionId: "provider-copy",
      emit: (event: SessionNotification) => { messages = applyUpdate(messages, event); },
    };
    if (provider === "claude") {
      const translator = source === "local" ? new ClaudeStreamTranslator(options) : new CloudClaude(options);
      const calls = [
        ["Read", { file_path: "/repo/README.md" }],
        ["Edit", { file_path: "/repo/README.md", old_string: "draft", new_string: "ready" }],
        ["Bash", { command: "pnpm test" }],
        ["Grep", { pattern: "ready", path: "/repo" }],
        ["Agent", { description: "Review README", prompt: "Check the README." }],
      ] as const;
      translator.feed({ type: "assistant", message: { id: "claude-tools", content: calls.map(([name, input], index) => ({
        type: "tool_use", id: `tool-${index}`, name, input,
      })) } });
    } else if (provider === "codex") {
      const translator = source === "local" ? new CodexAppServerTranslator(options) : new CodexEventMapper(options);
      const calls = [
        { type: "commandExecution", command: "cat README.md",
          commandActions: [{ type: "read", name: "README.md", path: "/repo/README.md" }] },
        { type: "fileChange", changes: [{ path: "/repo/README.md" }] },
        { type: "commandExecution", command: "pnpm test" },
        { type: "commandExecution", command: "rg ready",
          commandActions: [{ type: "search", query: "ready", path: "/repo" }] },
        { type: "collabAgentToolCall", tool: "spawnAgent", status: "inProgress", prompt: "Check the README.",
          senderThreadId: "thread", receiverThreadIds: [], agentsStates: {} },
      ];
      calls.forEach((item, index) => translator.handle("item/started", {
        item: { ...item, id: `tool-${index}` }, threadId: "thread", turnId: "prompt", startedAtMs: 0,
      }));
    } else {
      const translator = source === "local" ? new CursorSdkTranslator(options) : new CloudCursor(options);
      const calls = [
        ["read", { path: "/repo/README.md" }],
        ["edit", { path: "/repo/README.md", oldString: "draft", newString: "ready" }],
        ["shell", { command: "pnpm test" }],
        ["grep", { pattern: "ready", path: "/repo" }],
        ["task", { description: "Review README", prompt: "Check the README." }],
      ] as const;
      calls.forEach(([name, args], index) => translator.feed({
        type: "tool_call", call_id: `tool-${index}`, name, args, status: "running",
      }));
    }
    expect(messages.filter(message => message.kind === "tool").map(message => message.toolKind)).toEqual([
      "read", "edit", "execute", "search", provider === "cursor" ? "task" : "subagent",
    ]);
    messages.push(
      { kind: "question", id: "question", source: "native_tool", blocking: true, createdAt: 3,
        questions: [{ id: "approval", prompt: "Apply the edit?", inputType: "choice",
          options: [{ id: "approve", label: "Approve" }], answer: { selectedOptionIds: ["approve"] } }] },
      { kind: "text", id: "answer", role: "agent", phase: "final_answer", text: "README updated.", createdAt: 4 },
    );
    return messages.flatMap(message => fromPersistedMessage({
      kind: message.kind, msgId: message.id, createdAt: message.createdAt, payload: JSON.stringify(message),
    }, source) ?? []);
  }

  it.each(["claude", "codex", "cursor"] as const)("preserves %s tools and the surrounding interactions", provider => {
    const local = replay(provider, "local");
    const cloud = replay(provider, "cloud");
    for (const mode of ["full", "concise"] as const) {
      const output = formatTranscript(local, mode).text;
      expect(formatTranscript(cloud, mode).text).toEqual(output);
      expect(output).toMatchSnapshot(mode);
    }
  });
});
