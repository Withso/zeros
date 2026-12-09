import { describe, expect, it } from "vitest";
import { applyUpdate, type AgentMessage } from "@zeros/protocol/agent-messages";
import { isQuietProviderUpdate } from "@zeros/protocol/provider-notice-policy";
import { ClaudeStreamTranslator } from "../translator";
import { ClaudeStreamTranslator as CloudClaudeTranslator } from "../../../../../../../cloud-worker/src/drivers/claude/translator";
import type { SessionNotification } from "../../../types";

function setup() {
  const events: SessionNotification["update"][] = [];
  const logs: string[] = [];
  const t = new ClaudeStreamTranslator({
    sessionId: "session",
    onLog: message => logs.push(message),
    emit: (n) => events.push(n.update),
  });
  const text = () =>
    events.filter((e) => e.sessionUpdate === "agent_message_chunk");
  return { t, events, text, logs };
}
const system = (
  subtype: string,
  fields: Record<string, unknown> = {},
): Record<string, unknown> => ({
  type: "system",
  subtype,
  session_id: "native-session",
  uuid: `${subtype}-frame`,
  ...fields,
});
const tool = (id: string, parent?: string) => ({
  type: "assistant",
  parent_tool_use_id: parent ?? null,
  message: {
    content: [
      { type: "tool_use", id, name: "Bash", input: { command: "pwd" } },
    ],
  },
});

describe.each([ClaudeStreamTranslator, CloudClaudeTranslator])("%p notice policy", (Translator) => {
  it.each([undefined, "authentication_failed"])("keeps a native synthetic failure (%s) quiet after partial output", error => {
    let messages: AgentMessage[] = [];
    const translator = new Translator({ sessionId: "session", streamPartials: true,
      emit: event => { messages = applyUpdate(messages, event); } });
    const text = "Your organization has disabled Claude subscription access for Claude Code.";
    translator.feed({ type: "assistant", uuid: "normal-frame", message: { id: "normal",
      model: "claude-sonnet-5", content: [{ type: "text", text }] } });
    translator.feed({ type: "stream_event", event: { type: "message_start", message: { id: "native-error" } } });
    translator.feed({ type: "stream_event", event: { type: "content_block_delta",
      delta: { type: "text_delta", text: text.slice(0, 20) } } });
    translator.feed({ type: "assistant", uuid: "error-frame", error, message: { id: "native-error",
      model: error ? "claude-sonnet-5" : "<synthetic>", content: [{ type: "text", text }] } });
    translator.feed({ type: "result", subtype: "error_during_execution", errors: [`Claude Code error: ${text}`] });
    expect(messages.filter(message => message.kind === "text" && !message.retracted)).toEqual([
      expect.objectContaining({ text }),
    ]);
    expect(messages).toContainEqual(expect.objectContaining({ kind: "error_notice", display: "quiet", message: text }));
    expect(translator.terminalError).toContain(text);
  });

  it.each([
    system("informational", { level: "warning", content: "Routine diagnostic" }),
    system("notification", { text: "A provider notification" }),
    system("hook_response", { outcome: "error", stderr: "Hook stderr" }),
    { type: "auth_status", isAuthenticating: true },
    { type: "auth_status", isAuthenticating: false },
    system("plugin_install", { status: "started" }),
    system("plugin_install", { status: "completed" }),
    system("files_persisted", { failed: ["file"] }),
    system("mirror_error", { error: "Sync diagnostic" }),
    system("elicitation_complete", { elicitation_id: "complete" }),
    system("session_writes_lost", { error_code: "ENOSPC", lost: ["transcript", "global_config"] }),
  ])("keeps $type/$subtype in history and logs it once across turns", (frame) => {
    const updates: unknown[] = [];
    const logs: string[] = [];
    const options = { sessionId: "session", emit: (event: unknown) => updates.push(event), onLog: (line: string) => logs.push(line) };
    const translator = new Translator(options);
    translator.feed(frame);
    expect(updates).toEqual([expect.objectContaining({ update: expect.objectContaining({
      sessionUpdate: "error_notice", display: "quiet",
    }) })]);
    translator.beginTurn();
    updates.length = 0;
    translator.feed({ ...frame, uuid: "next-turn-frame" });
    expect(updates).toEqual([expect.objectContaining({ update: expect.objectContaining({
      sessionUpdate: "error_notice", display: "quiet",
    }) })]);
    expect(logs).toHaveLength(1);
  });

  it.each([
    [{ status: "allowed", rateLimitType: "five_hour" }, "Claude rate_limit_event: five_hour allowed"],
    [{ status: "allowed_warning", rateLimitType: "seven_day" }, "Claude rate_limit_event: seven_day allowed_warning"],
    [{ status: "allowed", isUsingOverage: true }, "Claude rate_limit_event: allowed using extra usage"],
  ])("logs a non-blocking usage status %o without a transcript notice", (info, line) => {
    const updates: SessionNotification["update"][] = [];
    const logs: string[] = [];
    const translator = new Translator({ sessionId: "session", emit: (event: SessionNotification) => updates.push(event.update), onLog: (entry: string) => logs.push(entry) });
    translator.feed({ type: "rate_limit_event", uuid: "usage-1", rate_limit_info: info });
    translator.beginTurn();
    translator.feed({ type: "rate_limit_event", uuid: "usage-2", rate_limit_info: info });
    expect(updates.filter(update => update.sessionUpdate === "error_notice")).toEqual([]);
    expect(logs).toEqual([line]);
  });

  it("rewords continuation blockers and plugin failures", () => {
    const updates: Array<{ update: unknown }> = [];
    const translator = new Translator({ sessionId: "session", emit: event => updates.push(event) });
    translator.feed(system("informational", { level: "warning", content: "Needs approval.", prevent_continuation: true }));
    translator.feed(system("plugin_install", { status: "failed", name: "example", error: "Private output" }));
    expect(JSON.stringify(updates)).toContain("A hook stopped Claude: Needs approval.");
    expect(JSON.stringify(updates)).toContain("Couldn't install the example plugin.");
    expect(JSON.stringify(updates)).not.toContain("Private output");
  });
});

describe("Claude SDK lifecycle and feedback events", () => {
  it("logs a cloud Chrome setup offer and keeps the tool and notice as quiet records", () => {
    const updates: SessionNotification["update"][] = [];
    const logs: string[] = [];
    const translator = new CloudClaudeTranslator({
      sessionId: "cloud",
      emit: event => updates.push(event.update),
      onLog: line => logs.push(line),
    });
    translator.feed({
      type: "assistant",
      message: { id: "chrome", content: [{ type: "tool_use", id: "chrome-call", name: "OfferChromeSetup", input: {} }] },
    });
    expect(updates).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionUpdate: "error_notice", display: "quiet" }),
      expect.objectContaining({ sessionUpdate: "tool_call", display: "quiet", nativeToolCallId: "chrome-call" }),
    ]));
    expect(logs).toEqual(["Set up Claude in Chrome in Settings to let Claude use your browser."]);
  });
  it.each([
    system("informational", {
      level: "warning",
      content: "A hook prevented continuation.",
      prevent_continuation: true,
    }),
    system("model_refusal_no_fallback", {
      content: "The model declined this response.",
      original_model: "claude-opus-5",
      request_id: null,
    }),
  ])("preserves $subtype as one replay-safe inbetween message", (frame) => {
    const { t, events, text } = setup();
    t.feed(frame);
    t.feed(frame);
    expect(text()).toHaveLength(1);
    expect(text()[0]).toMatchObject({
      phase: "commentary",
      content: { type: "text", text: frame.subtype === "informational" ? "A hook stopped Claude: A hook prevented continuation." : frame.content },
    });
    expect(events.some((e) => e.sessionUpdate === "tool_call")).toBe(false);
    expect(t.sawResult).toBe(false);
  });

  it("logs each distinct notification across turns", () => {
    const { t, logs, text } = setup();
    t.feed(system("notification", { uuid: "n1", key: "download", text: "Downloading…" }));
    t.feed(system("notification", { uuid: "n2", key: "download", text: "Download finished." }));
    t.beginTurn();
    t.feed(system("notification", { uuid: "n3", key: "download", text: "Downloading…" }));
    expect(text()).toEqual([]);
    expect(logs).toEqual(["Claude notification: Downloading…", "Claude notification: Download finished."]);
  });

  it("logs hook errors once without logging routine hook stdout or making a tool", () => {
    const { t, events, text, logs } = setup();
    t.feed(
      system("hook_started", {
        hook_id: "hook",
        hook_name: "Validate",
        hook_event: "Stop",
      }),
    );
    t.feed(
      system("hook_progress", {
        hook_id: "hook",
        stdout: "raw diagnostic",
        output: "raw diagnostic",
      }),
    );
    expect(text()).toHaveLength(0);
    const failed = system("hook_response", {
      hook_id: "hook",
      hook_name: "Validate",
      hook_event: "Stop",
      outcome: "error",
      exit_code: 1,
      output: "Validation failed.",
      stdout: "",
      stderr: "",
    });
    t.feed(failed);
    t.feed(failed);
    expect(text()).toEqual([]);
    expect(logs).toEqual(["Claude hook_response: Validate: Validation failed."]);
    expect(events.some((e) => e.sessionUpdate === "tool_call")).toBe(false);
  });

  it("keeps a native denial inside the owning child without deciding the tool outcome", () => {
    const { t, events, text } = setup();
    t.feed(tool("child-tool", "parent"));
    const denied = system("permission_denied", {
      tool_use_id: "child-tool",
      tool_name: "Bash",
      agent_id: "child",
      message: "Permission denied by a rule.",
    });
    t.feed(denied);
    t.feed(denied);
    t.feed(tool("parent"));
    const parent = events.find(
      (e) => e.sessionUpdate === "tool_call" && e.nativeToolCallId === "parent",
    );
    expect(text()).toHaveLength(1);
    expect(
      events.some(
        (e) =>
          e.sessionUpdate === "message_parent_update" &&
          e.parentToolId === (parent as { toolCallId: string }).toolCallId,
      ),
    ).toBe(true);
    expect(
      events.some(
        (e) => e.sessionUpdate === "tool_call_update" && e.status === "failed",
      ),
    ).toBe(false);
  });

  it("does not guess a child owner from a reused native tool ID", () => {
    const { t, text } = setup();
    t.feed(tool("same", "a"));
    t.feed(tool("same", "b"));
    t.feed(
      system("permission_denied", {
        tool_use_id: "same",
        agent_id: "unknown-child",
        message: "Denied",
      }),
    );
    expect(text()).toHaveLength(0);
  });

  it("uses an explicit root scope instead of borrowing the only known child's tool", () => {
    const { t, text } = setup();
    t.feed(tool("same", "child"));
    t.feed({
      type: "tool_progress",
      uuid: "root-retry",
      tool_use_id: "same",
      parent_tool_use_id: null,
      subagent_retry: { agent_id: "root-agent", attempt: 1 },
    });
    expect(text()).toHaveLength(0);
    t.feed(tool("same"));
    expect(text()).toHaveLength(1);
    expect(text()[0].parentToolId).toBe(t.toolCallIdFor("same"));
  });

  it("does not publish deferred feedback after Stop or for a completed tool", () => {
    const { t, text } = setup();
    t.feed(
      system("permission_denied", { tool_use_id: "unseen", message: "Denied" }),
    );
    t.endActivity();
    t.beginTurn();
    t.feed(tool("unseen"));
    expect(text()).toHaveLength(0);
    t.feed({
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "unseen", content: "Done" },
        ],
      },
    });
    t.feed({
      type: "tool_progress",
      uuid: "late-retry",
      tool_use_id: "unseen",
      parent_tool_use_id: null,
      subagent_retry: { agent_id: "agent", attempt: 1 },
    });
    expect(text()).toHaveLength(0);
  });

  it("keeps subagent retry feedback in its Agent group without restarting its parent", () => {
    const { t, events, text } = setup();
    t.beginTurn();
    t.feed({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "agent",
            name: "Agent",
            input: { description: "Inspect" },
          },
        ],
      },
    });
    const parent = events.find((e) => e.sessionUpdate === "tool_call") as {
      toolCallId: string;
    };
    t.feed(system("session_state_changed", { state: "idle" }));
    t.feed({
      type: "tool_progress",
      uuid: "retry-1",
      tool_use_id: "agent",
      tool_name: "Agent",
      parent_tool_use_id: null,
      elapsed_time_seconds: 5,
      subagent_retry: {
        agent_id: "child",
        attempt: 1,
        max_retries: 3,
        retry_delay_ms: 1000,
        error_status: 503,
        error_category: "server_error",
      },
    });
    expect(text()).toHaveLength(1);
    expect(text()[0]).toMatchObject({
      parentToolId: parent.toolCallId,
      phase: "commentary",
    });
    expect(
      events
        .filter((e) => e.sessionUpdate === "background_tasks_update")
        .at(-1),
    ).toMatchObject({ activity: { state: "idle" } });
  });

  it("does not narrate a late retry after the native task has finished", () => {
    const { t, text } = setup();
    t.feed({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "agent",
            name: "Agent",
            input: { description: "Inspect" },
          },
        ],
      },
    });
    t.feed(
      system("task_started", {
        task_id: "child",
        tool_use_id: "agent",
        description: "Inspect",
        task_type: "local_agent",
      }),
    );
    t.feed({
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "agent", content: "Launched" },
        ],
      },
      tool_use_result: { status: "async_launched", agentId: "child" },
    });
    t.feed(
      system("task_notification", {
        task_id: "child",
        tool_use_id: "agent",
        status: "completed",
        output_file: "",
        summary: "Done",
      }),
    );
    const before = text().length;
    t.feed({
      type: "tool_progress",
      uuid: "late-child-retry",
      tool_use_id: "agent",
      parent_tool_use_id: null,
      subagent_retry: { agent_id: "child", attempt: 1 },
    });
    expect(text()).toHaveLength(before);
  });

  it("does not open another parent retry burst for request state or telemetry", () => {
    const { t, events } = setup();
    const retry = system("api_retry", { max_retries: 3, error_status: 503 });
    t.feed(retry);
    t.feed(system("status", { status: "requesting" }));
    t.feed({ type: "tool_progress", tool_use_id: "unknown", heartbeat: true });
    t.feed({
      type: "rate_limit_event",
      rate_limit_info: { status: "allowed" },
    });
    t.feed(retry);
    expect(
      events.filter((e) => e.sessionUpdate === "error_notice" && !isQuietProviderUpdate(e)),
    ).toHaveLength(1);
  });

  it("shows only authentication failure without publishing raw authentication material", () => {
    const { t, events, text } = setup();
    t.feed({
      type: "auth_status",
      uuid: "auth-1",
      isAuthenticating: true,
      output: ["private callback fixture"],
    });
    t.feed({
      type: "auth_status",
      uuid: "auth-2",
      isAuthenticating: false,
      error: "private callback fixture",
      output: [],
    });
    expect(text()).toHaveLength(1);
    expect(text()[0].content).toMatchObject({ text: "Claude authentication failed. Check Settings → Providers → Claude." });
    expect(JSON.stringify(events)).not.toContain("private callback fixture");
    expect(t.sawResult).toBe(false);
  });

  it("shows actionable rate-limit transitions once without classifying the whole turn as failed", () => {
    const { t, events } = setup();
    const notices = () => events.filter(e => e.sessionUpdate === "error_notice" && !isQuietProviderUpdate(e));
    const frame = {
      type: "rate_limit_event",
      uuid: "limit-1",
      rate_limit_info: {
        status: "allowed_warning",
        rateLimitType: "five_hour",
      },
    };
    t.feed(frame);
    t.feed({ ...frame, uuid: "limit-2" });
    expect(notices()).toHaveLength(0);
    t.feed({
      ...frame,
      uuid: "limit-3",
      rate_limit_info: { ...frame.rate_limit_info, status: "rejected" },
    });
    t.feed({ ...frame, uuid: "limit-4", rate_limit_info: { ...frame.rate_limit_info, status: "rejected" } });
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toMatchObject({ code: "claude-rate-limit:five_hour",
      message: "Claude has reached its usage limit. Wait for the limit to reset before retrying." });
    expect(t.sawResult).toBe(false);
  });

  it("does not advise stopping when subscription usage is exhausted but extra usage remains available", () => {
    const { t, events } = setup();
    t.feed({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", overageStatus: "allowed", isUsingOverage: true },
    });
    expect(events.find(e => e.sessionUpdate === "error_notice")).toMatchObject({
      message: "Claude has reached its included usage limit. Extra usage is available.",
    });
    expect(events.find(e => e.sessionUpdate === "error_notice")).not.toHaveProperty("display");
    expect(t.sawResult).toBe(false);
  });

  it("keeps plugin installation failure separate from the overall completion", () => {
    const { t, text } = setup();
    t.feed(system("plugin_install", { uuid: "p1", status: "started" }));
    t.feed(
      system("plugin_install", {
        uuid: "p2",
        status: "failed",
        name: "Fixture plugin",
        error: "Package unavailable.",
      }),
    );
    t.feed(system("plugin_install", { uuid: "p3", status: "completed" }));
    expect(text()).toHaveLength(1);
    expect(text()[0].content).toMatchObject({ text: "Couldn't install the Fixture plugin plugin." });
  });

  it("bounds logged feedback and ignores malformed payloads", () => {
    const { t, logs, text } = setup();
    t.feed(
      system("informational", {
        level: "warning",
        content: "x".repeat(100_000),
      }),
    );
    expect(text()).toEqual([]);
    expect(logs[0].length).toBeLessThan(20_000);
    t.feed(system("informational", { uuid: "bad", content: { text: "bad" } }));
    expect(logs).toHaveLength(1);
  });

  it("rejects feedback with the wrong envelope and retains a valid refusal explanation", () => {
    const { t, text } = setup();
    t.feed({
      type: "informational",
      content: "Not an SDK informational event",
    });
    expect(text()).toHaveLength(0);
    t.feed(
      system("model_refusal_no_fallback", {
        content: {},
        api_refusal_explanation: "The request was declined.",
      }),
    );
    expect(text()[0].content).toMatchObject({
      text: "The request was declined.",
    });
  });

  it("keeps file persistence and external request feedback bounded, private, and nonterminal", () => {
    const { t, events, text } = setup();
    t.feed(system("files_persisted", { files: [], failed: [] }));
    expect(text()).toHaveLength(0);
    t.feed(
      system("files_persisted", {
        uuid: "failed-files",
        failed: [
          { filename: "private fixture path", error: "private fixture" },
        ],
      }),
    );
    t.feed(
      system("mirror_error", {
        error: "private fixture",
        key: { projectKey: "private fixture" },
      }),
    );
    t.feed(
      system("elicitation_complete", {
        mcp_server_name: "Workspace tools",
        elicitation_id: "request",
      }),
    );
    t.feed(system("session_writes_lost", { error_code: "EDQUOT", lost: ["transcript"], transcript_session_ids: ["private fixture"] }));
    expect(text()).toEqual([]);
    expect(events.filter(isQuietProviderUpdate)).toEqual(expect.arrayContaining([
      expect.objectContaining({ message: "Claude mirror_error: private fixture" }),
      expect.objectContaining({ message: "Claude session_writes_lost: EDQUOT lost transcript", code: "claude-session-writes-lost" }),
    ]));
    expect(JSON.stringify(events)).not.toContain("private fixture path");
    expect(t.sawResult).toBe(false);
    expect(events.some((e) => e.sessionUpdate === "tool_call")).toBe(false);
  });

  it.each(["result", "stop"])(
    "does not call unfinished compaction successful at %s",
    (ending) => {
      const { t, events } = setup();
      t.feed(system("status", { status: "compacting" }));
      if (ending === "result")
        t.feed({
          type: "result",
          uuid: "r",
          subtype: "error_during_execution",
          is_error: true,
        });
      else t.endActivity();
      expect(
        events.filter((e) => e.sessionUpdate === "tool_call_update").at(-1),
      ).toMatchObject({ status: "failed", title: "Compaction incomplete" });
      expect(
        events.some(
          (e) =>
            e.sessionUpdate === "tool_call_update" &&
            e.title === "Context compacted",
        ),
      ).toBe(false);
    },
  );

  it("does not replay a compaction boundary or let a late boundary revive stopped work", () => {
    const { t, events } = setup();
    const boundary = system("compact_boundary", {
      compact_metadata: { trigger: "auto", pre_tokens: 500 },
    });
    t.feed(boundary);
    t.feed(boundary);
    expect(events.filter((e) => e.sessionUpdate === "tool_call")).toHaveLength(
      1,
    );
    t.endActivity();
    t.feed({ ...boundary, uuid: "late" });
    expect(events.filter((e) => e.sessionUpdate === "tool_call")).toHaveLength(
      1,
    );
  });
});

describe("Claude slow-hook heartbeats", () => {
  it.each([["local", ClaudeStreamTranslator], ["cloud", CloudClaudeTranslator]] as const)("records them in %s diagnostics without a transcript row", (_placement, Translator) => {
    const updates: unknown[] = [];
    const logs: string[] = [];
    const translator = new Translator({ sessionId: "hooks", emit: event => updates.push(event), onLog: line => logs.push(line) });
    translator.feed({ type: "tool_progress", uuid: "beat-1", tool_use_id: "hook-pre-1", tool_name: "PreToolUse", parent_tool_use_id: null, elapsed_time_seconds: 30 });
    translator.feed({ type: "tool_progress", uuid: "beat-2", tool_use_id: "hook-pre-1", tool_name: "PreToolUse", parent_tool_use_id: null, elapsed_time_seconds: 60.4 });
    translator.feed({ type: "tool_progress", uuid: "tool-beat", tool_use_id: "toolu_1", tool_name: "Bash", parent_tool_use_id: null, elapsed_time_seconds: 30 });
    expect(logs).toEqual([
      "Claude hook PreToolUse still running after 30s",
      "Claude hook PreToolUse still running after 60s",
    ]);
    expect(updates).toEqual([]);
  });
});

describe("Claude tagged informational warnings", () => {
  const placements = [["local", ClaudeStreamTranslator], ["cloud", CloudClaudeTranslator]] as const;
  function translatorFor(Translator: (typeof placements)[number][1]) {
    const updates: SessionNotification["update"][] = [], logs: string[] = [];
    const translator = new Translator({ sessionId: "tags", emit: event => updates.push(event.update), onLog: line => logs.push(line) });
    const chunks = () => updates.filter(update => update.sessionUpdate === "agent_message_chunk") as Array<{ parentToolId?: string; content: { text: string } }>;
    return { translator, updates, logs, chunks };
  }

  it.each(placements)("attaches hook_no_verdict to the tool call it explains in %s", (_placement, Translator) => {
    const { translator, logs, chunks } = translatorFor(Translator);
    translator.feed(tool("toolu_hook"));
    translator.feed(system("informational", { level: "warning", tag: "hook_no_verdict",
      content: "A hook gave no usable answer, so it didn't check this action.",
      hook_no_verdict: { hook_event: "PreToolUse", tool_use_id: "toolu_hook", timed_out: false } }));
    expect(chunks()).toEqual([expect.objectContaining({
      content: expect.objectContaining({ text: "A hook gave no usable answer, so it didn't check this action." }),
    })]);
    expect(logs.join("\n")).toContain("hook_no_verdict");
  });

  it.each(placements)("records settings and managed-setting tags in %s diagnostics only", (_placement, Translator) => {
    const { translator, logs, chunks, updates } = translatorFor(Translator);
    for (const tag of ["settings_not_in_effect", "managed_hooks_not_loaded", "managed_mcp_arrived"])
      translator.feed(system("informational", { uuid: `info-${tag}`, level: "warning", tag, content: `${tag} detail` }));
    expect(chunks()).toEqual([]);
    expect(updates.every(update => isQuietProviderUpdate(update as never))).toBe(true);
    expect(logs).toEqual(expect.arrayContaining([
      expect.stringContaining("settings_not_in_effect"),
      expect.stringContaining("managed_hooks_not_loaded"),
      expect.stringContaining("managed_mcp_arrived"),
    ]));
  });

  it("waits for the call answered with Allow for this project before showing an unsaved rule", () => {
    const { translator, chunks } = translatorFor(ClaudeStreamTranslator);
    (translator as ClaudeStreamTranslator).noteProjectRuleTool("toolu_rule");
    translator.feed(system("informational", { level: "warning", tag: "permission_rule_not_saved",
      content: "Claude couldn't save the rule to .claude/settings.local.json, so it applies to this session only." }));
    expect(chunks()).toEqual([]);
    translator.feed(tool("toolu_rule"));
    expect(chunks()).toEqual([expect.objectContaining({ content: expect.objectContaining({
      text: "Claude couldn't save the rule to .claude/settings.local.json, so it applies to this session only." }) })]);
  });

  it.each(placements)("shows an unsaved rule in %s even when no tool call is known", (_placement, Translator) => {
    const { translator, chunks } = translatorFor(Translator);
    translator.feed(system("informational", { level: "warning", tag: "permission_rule_not_saved", content: "" }));
    expect(chunks()).toEqual([expect.objectContaining({ content: expect.objectContaining({
      text: "Claude couldn't save this rule, so it applies to this chat only." }) })]);
  });
});
