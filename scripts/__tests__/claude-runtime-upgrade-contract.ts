import type { ModelUsage, SDKPermissionDenial, TerminalReason } from "@anthropic-ai/claude-agent-sdk";
import type { AgentOutput, BashInput, ProjectsOutput, ReadMcpResourceDirOutput } from "@anthropic-ai/claude-agent-sdk/sdk-tools";
import type { SessionNotification, TurnUsage } from "@zeros/protocol/agent-events";
import { applyUpdate, type AgentMessage, type AgentToolMessage } from "@zeros/protocol/agent-messages";
import { describe, expect, it } from "vitest";

interface Translator {
  feed(frame: unknown): boolean;
  beginProcess(): void;
  beginTurn(): void;
  readonly turnUsage: TurnUsage | undefined;
  readonly stopReason: string;
  readonly terminalFailure: { message: string; code?: string } | null;
  readonly lastResultUncheckedOnly: boolean;
}

/** Run the same native-field assertions against each placement's translator. */
export function claudeRuntimeUpgradeContract(create: (emit: (event: SessionNotification) => void) => Translator): void {
  const setup = () => {
    const events: SessionNotification[] = [];
    const translator = create(event => events.push(event));
    translator.beginProcess();
    translator.beginTurn();
    const tools = () => events.reduce<AgentMessage[]>((messages, event) => applyUpdate(messages, event), [])
      .filter((message): message is AgentToolMessage => message.kind === "tool");
    return { translator, tools };
  };

  describe("Claude SDK 0.3.311 additive fields", () => {
    it("retains Agent toolsUsed through replay and settlement without inventing child calls", () => {
      const { translator, tools } = setup();
      translator.feed({ type: "assistant", uuid: "parent-start", message: { role: "assistant", content: [
        { type: "tool_use", id: "parent", name: "Agent", input: { description: "Inspect fixtures", prompt: "Review tests", subagent_type: "Explore" } },
      ] } });
      translator.feed({ type: "assistant", uuid: "child-start", parent_tool_use_id: "parent", message: { role: "assistant", content: [
        { type: "tool_use", id: "child", name: "Read", input: { file_path: "/fixture/test.ts" } },
      ] } });
      translator.feed({ type: "user", uuid: "child-end", parent_tool_use_id: "parent", message: { role: "user", content: [
        { type: "tool_result", tool_use_id: "child", content: "Fixture body" },
      ] } });
      const output = {
        status: "completed", agentId: "native-child", prompt: "Review tests",
        content: [{ type: "text", text: "Fixtures checked." }], toolsUsed: ["Read", "Grep"],
        totalToolUseCount: 2, totalDurationMs: 100, totalTokens: 30,
        usage: { input_tokens: 20, output_tokens: 10, cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0, server_tool_use: null, service_tier: null, cache_creation: null },
      } satisfies AgentOutput;
      const frame = { type: "user", uuid: "parent-end", message: { role: "user", content: [
        { type: "tool_result", tool_use_id: "parent", content: "Fixtures checked." },
      ] }, tool_use_result: output };
      translator.feed(frame);
      translator.feed(frame);
      translator.feed({ type: "system", subtype: "task_notification", uuid: "task-end", task_id: "native-child",
        tool_use_id: "parent", status: "completed", output_file: "/fixture/report.txt", summary: "Fixtures checked." });
      const rows = tools();
      expect(rows.map(row => row.nativeToolCallId)).toEqual(["parent", "child"]);
      const parent = rows[0];
      expect(parent.status).toBe("completed");
      expect(parent.rawOutput).toMatchObject({ toolsUsed: ["Read", "Grep"] });
      expect(JSON.parse(JSON.stringify(parent)).rawOutput.toolsUsed).toEqual(["Read", "Grep"]);
      expect(parent.content).toContainEqual({ type: "content", content: { type: "text", text: "Fixtures checked." } });
    });

    it.each([undefined, "/fixture/project-info.json"])("keeps Projects output readable with local_file=%s", localFile => {
      const { translator, tools } = setup();
      translator.feed({ type: "assistant", uuid: "project-start", message: { role: "assistant", content: [
        { type: "tool_use", id: "project", name: "Projects", input: { method: "project_info" } },
      ] } });
      const output = { method: "project_info", name: "Fixture project", description: "Fixture", instructions: "Review fixtures",
        docs: [], knowledge: { knowledge_size: 0, max_knowledge_size: 100 },
        ...(localFile ? { local_file: localFile } : {}),
      } satisfies ProjectsOutput;
      translator.feed({ type: "user", uuid: "project-end", message: { role: "user", content: [
        { type: "tool_result", tool_use_id: "project", content: "Project details remain visible." },
      ] }, tool_use_result: output });
      expect(tools()).toHaveLength(1);
      expect(tools()[0]).toMatchObject({ status: "completed", rawOutput: "Project details remain visible.",
        content: [{ type: "content", content: { type: "text", text: "Project details remain visible." } }] });
    });

    it.each([
      { name: "absent", first: {}, next: {} },
      { name: "complete", first: { cacheCreationEphemeral5mInputTokens: 10, cacheCreationEphemeral1hInputTokens: 20 },
        next: { cacheCreationEphemeral5mInputTokens: 20, cacheCreationEphemeral1hInputTokens: 30 } },
      { name: "partial", first: { cacheCreationEphemeral5mInputTokens: 5, cacheCreationEphemeral1hInputTokens: 10 },
        next: { cacheCreationEphemeral5mInputTokens: 7, cacheCreationEphemeral1hInputTokens: 15 } },
    ])("keeps aggregate usage and estimated cost with $name cache-lifetime counters", ({ first, next }) => {
      const { translator } = setup();
      const initial: ModelUsage = { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 40, cacheCreationInputTokens: 30,
        costUSD: 2.5, webSearchRequests: 0, contextWindow: 200_000, maxOutputTokens: 8192, ...first };
      translator.feed({ type: "result", subtype: "success", uuid: "first-result", total_cost_usd: 2.5, modelUsage: { fixture: initial } });
      expect(translator.turnUsage).toMatchObject({ inputTokens: 170, outputTokens: 10, cacheReadTokens: 40,
        cacheWriteTokens: 30, totalCostUsd: 2.5 });
      translator.beginTurn();
      const cumulative: ModelUsage = { ...initial, inputTokens: 150, outputTokens: 15, cacheReadInputTokens: 60,
        cacheCreationInputTokens: 50, costUSD: 3.75, ...next };
      const frame = { type: "result", subtype: "success", uuid: "next-result", total_cost_usd: 3.75, modelUsage: { fixture: cumulative } };
      translator.feed(frame);
      const usage = translator.turnUsage;
      expect(usage).toMatchObject({ inputTokens: 90, outputTokens: 5, cacheReadTokens: 20, cacheWriteTokens: 20, totalCostUsd: 1.25 });
      expect(translator.feed(frame)).toBe(false);
      expect(translator.turnUsage).toEqual(usage);
    });
  });

  describe("Claude SDK 0.3.341 additive fields", () => {
    const run = (id: string, name: string, input: Record<string, unknown>, text: string, output: unknown) => {
      const { translator, tools } = setup();
      translator.feed({ type: "assistant", uuid: `${id}-start`, message: { role: "assistant", content: [
        { type: "tool_use", id, name, input },
      ] } });
      translator.feed({ type: "user", uuid: `${id}-end`, message: { role: "user", content: [
        { type: "tool_result", tool_use_id: id, content: text },
      ] }, tool_use_result: output });
      expect(tools()).toHaveLength(1);
      return tools()[0];
    };

    it("keeps a sandboxed Bash command's requested hosts in its input", () => {
      const input = { command: "pnpm install", description: "Install", allowed_domains: ["registry.npmjs.org"] } satisfies BashInput;
      const row = run("bash", "Bash", input, "done", { stdout: "done", stderr: "", interrupted: false });
      expect(row).toMatchObject({ status: "completed", rawInput: { command: "pnpm install", allowed_domains: ["registry.npmjs.org"] } });
    });

    it.each([undefined, 12])("keeps an MCP directory listing readable with leftOut=%s", leftOut => {
      const output = { resources: [{ uri: "fixture://docs/a", name: "a" }], ...(leftOut ? { leftOut } : {}) } satisfies ReadMcpResourceDirOutput;
      const row = run("dir", "ReadMcpResourceDir", { server: "fixture", uri: "fixture://docs" }, "a", output);
      expect(row).toMatchObject({ status: "completed", content: [{ type: "content", content: { type: "text", text: "a" } }] });
    });

    it("keeps Projects output readable with update dates", () => {
      const output = { method: "project_read", path: "notes.md", content: "Notes", created_at: null,
        updated_at: "2026-12-01T00:00:00Z", dates_notice: "Dates are approximate." } satisfies ProjectsOutput;
      const row = run("read", "Projects", { method: "project_read", path: "notes.md" }, "Notes", output);
      expect(row).toMatchObject({ status: "completed", content: [{ type: "content", content: { type: "text", text: "Notes" } }] });
    });
  });

  describe("Claude SDK 0.3.337 results and tasks", () => {
    const setupMessages = () => {
      let messages: AgentMessage[] = [];
      const translator = create(event => { messages = applyUpdate(messages, event); });
      translator.beginProcess();
      translator.beginTurn();
      return { translator, messages: () => messages };
    };
    const denial = (command: string, reason: NonNullable<SDKPermissionDenial["auto_mode_unchecked"]> = "no_verdict") => ({
      tool_name: "Bash", tool_use_id: `tool-${command}`, tool_input: { command }, auto_mode_unchecked: reason,
    }) satisfies SDKPermissionDenial;
    const notices = (messages: AgentMessage[]) => messages.filter(message => message.kind === "error_notice");

    it.each([true, false])("keeps the reply and adds one Switch to Manual notice (is_error=%s)", isError => {
      const { translator, messages } = setupMessages();
      translator.feed({ type: "assistant", uuid: "reply", message: { id: "reply", role: "assistant", content: [{ type: "text", text: "Build cleaned up." }] } });
      translator.feed({ type: "result", subtype: "success", uuid: "result-1", is_error: isError, result: "Build cleaned up.",
        stop_reason: "end_turn", permission_denials: [denial("rm -rf build")] });
      expect(translator.stopReason).toBe("end_turn");
      expect(translator.terminalFailure).toBeNull();
      expect(translator.lastResultUncheckedOnly).toBe(isError);
      expect(notices(messages())).toEqual([expect.objectContaining({
        code: "claude-auto-unchecked", severity: "warning", recoverable: true,
        message: "Auto mode couldn't check rm -rf build, so Claude didn't run it.",
      })]);
      expect(JSON.stringify(messages())).toContain("Build cleaned up.");
    });

    it("says nobody could approve a call outside Auto mode, without Switch to Manual", () => {
      const { translator, messages } = setupMessages();
      translator.feed({ type: "result", subtype: "success", uuid: "result-1", is_error: true, result: "Done.",
        permission_denials: [denial("rm -rf build", "nobody_to_ask")] });
      expect(translator.terminalFailure).toBeNull();
      expect(notices(messages())).toEqual([expect.objectContaining({
        code: "claude-approval-unavailable", severity: "warning", recoverable: true,
        message: "rm -rf build needed approval and nobody could be asked, so Claude didn't run it.",
      })]);
    });

    it.each([
      { reason: "five_hour_line_reached", stop: "blocking_limit" },
      { reason: "conversation_ended", stop: "refusal" },
    ] as const)("never treats SDK 0.3.353's $reason ending as a finished turn", ({ reason, stop }) => {
      const { translator } = setupMessages();
      translator.feed({ type: "result", subtype: "success", uuid: `result-${reason}`, is_error: false, result: "",
        terminal_reason: reason satisfies TerminalReason });
      expect(translator.stopReason).toBe(stop);
    });

    it("shows one notice per turn and counts several actions", () => {
      const { translator, messages } = setupMessages();
      translator.feed({ type: "result", subtype: "success", uuid: "result-1", is_error: true, result: "Done.",
        permission_denials: [denial("rm -rf build"), denial("git clean -fdx", "no_check_in_session")] });
      translator.feed({ type: "result", subtype: "success", uuid: "result-2", is_error: true, result: "Done again.",
        permission_denials: [denial("rm -rf dist")] });
      expect(notices(messages()).map(message => message.kind === "error_notice" && message.message)).toEqual([
        "Auto mode couldn't check 2 actions, so Claude didn't run them.",
      ]);
      translator.beginTurn();
      translator.feed({ type: "result", subtype: "success", uuid: "result-3", is_error: true, result: "Next turn.",
        permission_denials: [denial("rm -rf dist")] });
      expect(notices(messages())).toHaveLength(2);
    });

    it.each([
      { name: "top-level duration_ms", fields: { duration_ms: 1234 }, duration: 1234 },
      { name: "usage.duration_ms, which still wins", fields: { duration_ms: 1234, usage: { duration_ms: 99 } }, duration: 99 },
    ])("keeps a shell task's run time from $name", ({ fields, duration }) => {
      const { translator, messages } = setupMessages();
      translator.feed({ type: "system", subtype: "task_started", task_id: "shell", run_id: "run-1", description: "Run tests", is_backgrounded: true, task_type: "local_bash" });
      translator.feed({ type: "system", subtype: "task_notification", task_id: "shell", run_id: "run-1", status: "completed",
        output_file: "/fixture/output", summary: "Tests passed", task_type: "local_bash", ...fields });
      expect(messages().filter(message => message.kind === "tool" && (message.rawOutput as { durationMs?: number } | null)?.durationMs === duration)).toHaveLength(1);
    });

    it("still fails a run with native errors or a checked denial", () => {
      const failed = setupMessages();
      failed.translator.feed({ type: "result", subtype: "success", uuid: "failed", is_error: true, errors: ["The API failed."],
        permission_denials: [denial("rm -rf build")] });
      expect(failed.translator.stopReason).toBe("refusal");
      expect(failed.translator.terminalFailure?.message).toBe("The API failed.");
      expect(failed.translator.lastResultUncheckedOnly).toBe(false);

      const checked = setupMessages();
      checked.translator.feed({ type: "result", subtype: "success", uuid: "checked", is_error: true, result: "Refused.",
        permission_denials: [{ tool_name: "Bash", tool_use_id: "checked", tool_input: { command: "rm -rf /" } }] });
      expect(checked.translator.stopReason).toBe("refusal");
      expect(notices(checked.messages())).toHaveLength(0);
    });
  });
}
