// Pure-function coverage for splitting a turn into its working group
// (reasoning + tools, dimmed/collapsible) vs. the final answer (bright).
// The boundary is the trailing run of agent/system TEXT — reasoning
// ("thought") is working content, never the answer.

import { describe, it, expect } from "vitest";
import { applyUpdate } from "@zeros/protocol/agent-messages";
import { ClaudeStreamTranslator } from "../../../../engine/agents/adapters/claude/translator";
import { partitionTurn, partitionTurnSequence } from "../turn-partition";
import type { AgentMessage } from "../use-agent-session";

const tool = (id: string): AgentMessage =>
  ({ kind: "tool", id, toolKind: "read" }) as unknown as AgentMessage;
const agentText = (id: string): AgentMessage =>
  ({ kind: "text", role: "agent", id }) as unknown as AgentMessage;
const phasedAgentText = (
  id: string,
  phase: "commentary" | "partial_answer" | "final_answer",
): AgentMessage =>
  ({ kind: "text", role: "agent", id, phase }) as unknown as AgentMessage;
const systemText = (id: string): AgentMessage =>
  ({ kind: "text", role: "system", id }) as unknown as AgentMessage;
const thought = (id: string): AgentMessage =>
  ({ kind: "text", role: "thought", id }) as unknown as AgentMessage;
const backgroundTask = (
  id: string,
  status: "in_progress" | "completed" | "failed" = "completed",
): AgentMessage =>
  ({
    kind: "tool",
    id,
    toolKind: "background_task",
    status,
  }) as unknown as AgentMessage;
const liveTool = (
  id: string,
  status: "pending" | "in_progress" | "completed" | "failed",
  settledAt: number,
  updatedAt = settledAt,
): AgentMessage =>
  ({
    kind: "tool",
    id,
    toolCallId: id,
    title: "Read",
    rawInput: { path: "src/main.ts" },
    toolKind: "read",
    status,
    createdAt: 1,
    updatedAt,
    ...(status === "completed" || status === "failed" ? { settledAt } : {}),
  }) as unknown as AgentMessage;

const ids = (xs: AgentMessage[]) => xs.map((m) => (m as { id: string }).id);

describe("partitionTurn", () => {
  it.each([true, false])("keeps partial answers visible between working segments, including reloaded history (live=%s)", (live) => {
    const events = [
      phasedAgentText("progress", "commentary"),
      phasedAgentText("first-finding", "partial_answer"),
      tool("more-work"),
      phasedAgentText("second-finding", "partial_answer"),
      phasedAgentText("checking", "commentary"),
      phasedAgentText("answer", "final_answer"),
    ];
    for (const messages of [events, JSON.parse(JSON.stringify(events)) as AgentMessage[]]) {
      expect(partitionTurnSequence(messages, { live }).map((segment) => [segment.kind, ids(segment.events)])).toEqual([
        ["working", ["progress"]], ["output", ["first-finding"]],
        ["working", ["more-work"]], ["output", ["second-finding"]],
        ["working", ["checking"]], ["output", ["answer"]],
      ]);
    }
  });

  it("promotes a late partial-answer phase while preserving subsequent event references", () => {
    const events = [tool("before"), phasedAgentText("report", "commentary"), tool("after")];
    const previous = partitionTurnSequence(events, { live: true });
    const corrected = [events[0], phasedAgentText("report", "partial_answer"), events[2]];
    const next = partitionTurnSequence(corrected, { live: true }, previous);
    expect(next.map((segment) => [segment.kind, ids(segment.events)])).toEqual([
      ["working", ["before"]], ["output", ["report"]], ["working", ["after"]],
    ]);
    expect(next[0].key).toBe(previous[0].key);
    expect(next[2].events[0]).toBe(events[2]);
    // Stop/failure can end work without a final message. The report is durable.
    expect(partitionTurn(corrected).finalOutput).toEqual([corrected[1]]);
  });

  it("keeps a working subtree's key when older history extends the same group", () => {
    const retained = [tool("retained"), tool("last")];
    const previous = partitionTurnSequence(retained);
    const paged = partitionTurnSequence([tool("older"), ...retained], undefined, previous);

    expect(paged[0].key).toBe(previous[0].key);
    expect(ids(paged[0].events)).toEqual(["older", "retained", "last"]);
    expect(ids(previous[0].events)).toEqual(["retained", "last"]);
  });

  it("preserves independent groups when a prepend reveals an earlier report boundary", () => {
    const retained = tool("retained");
    const answer = phasedAgentText("answer", "final_answer");
    const previous = partitionTurnSequence([retained, answer]);
    const paged = partitionTurnSequence([
      tool("older"), phasedAgentText("earlier-report", "final_answer"),
      tool("prefix"), retained, answer,
    ], undefined, previous);

    expect(paged.map((segment) => [segment.kind, segment.key])).toEqual([
      ["working", "older"], ["output", "earlier-report"],
      ["working", previous[0].key], ["output", "answer"],
    ]);
  });

  it("keeps the original anchor's subtree when a newly confirmed report splits prepended work", () => {
    const original = partitionTurnSequence([tool("retained"), tool("last")]);
    const paged = partitionTurnSequence([
      tool("prefix"), phasedAgentText("new-report", "commentary"), tool("retained"), tool("last"),
    ], undefined, original);
    const split = partitionTurnSequence([
      tool("prefix"), phasedAgentText("new-report", "final_answer"), tool("retained"), tool("last"),
    ], undefined, paged);

    expect(split.map((segment) => [segment.kind, segment.key])).toEqual([
      ["working", "prefix"], ["output", "new-report"], ["working", original[0].key],
    ]);
    expect(new Set(split.map((segment) => `${segment.kind}:${segment.key}`)).size).toBe(split.length);
  });

  it("retains a working key when its first event retires or becomes an output row", () => {
    const narration = phasedAgentText("narration", "commentary");
    const retained = tool("retained");
    const previous = partitionTurnSequence([narration, retained]);
    const retired = partitionTurnSequence([{ ...narration, text: "" } as AgentMessage, retained], undefined, previous);
    const output = partitionTurnSequence([phasedAgentText("narration", "final_answer"), retained], undefined, previous);

    expect(retired[0].key).toBe(previous[0].key);
    expect(output[1].key).toBe(previous[0].key);
    expect(new Set(output.map((segment) => `${segment.kind}:${segment.key}`)).size).toBe(output.length);
    expect(partitionTurnSequence([tool("unrelated")], undefined, previous)[0].key).toBe("unrelated");
    expect(partitionTurnSequence([], undefined, previous)).toEqual([]);
  });

  it.each([true, false])("retains report/work/report order with independent working groups (live=%s)", (live) => {
    const events = [
      tool("first-tool"), phasedAgentText("first-report", "final_answer"),
      phasedAgentText("update", "commentary"), tool("second-tool"),
      phasedAgentText("second-report", "final_answer"),
    ];
    const sequence = partitionTurnSequence(events, { live });
    expect(sequence.map((segment) => [segment.kind, ids(segment.events)])).toEqual([
      ["working", ["first-tool"]], ["output", ["first-report"]],
      ["working", ["update", "second-tool"]], ["output", ["second-report"]],
    ]);
    expect(sequence.map((segment) => segment.key)).toEqual(events.filter((event) => event.id !== "second-tool").map((event) => event.id));
  });
  it.each([true, false])("omits retired empty text without breaking the answer boundary (live %s)", (live) => {
    const answer = phasedAgentText("answer", "final_answer");
    const empty = { ...phasedAgentText("retired", "commentary"), text: "" } as AgentMessage;
    const partition = partitionTurn([tool("t"), answer, empty], { live });
    expect(ids(partition.working)).toEqual(["t"]);
    expect(partition.finalOutput).toEqual([answer]);
  });
  it("pulls the trailing agent text out as the final answer", () => {
    const { working, finalOutput } = partitionTurn([tool("a"), agentText("b")]);
    expect(ids(working)).toEqual(["a"]);
    expect(ids(finalOutput)).toEqual(["b"]);
  });

  it("keeps Codex commentary in working history and shows only its final answer", () => {
    const { working, finalOutput } = partitionTurn([
      phasedAgentText("interim", "commentary"),
      phasedAgentText("answer", "final_answer"),
    ]);
    expect(ids(working)).toEqual(["interim"]);
    expect(ids(finalOutput)).toEqual(["answer"]);
  });

  it("keeps in-between narration in the working group", () => {
    const { working, finalOutput } = partitionTurn([
      agentText("intro"),
      tool("t1"),
      agentText("answer"),
    ]);
    expect(ids(working)).toEqual(["intro", "t1"]);
    expect(ids(finalOutput)).toEqual(["answer"]);
  });

  it("treats a turn of only text as a pure answer (no working group)", () => {
    const { working, finalOutput } = partitionTurn([agentText("only")]);
    expect(working).toEqual([]);
    expect(ids(finalOutput)).toEqual(["only"]);
  });

  it("groups a trailing run of consecutive answer texts together", () => {
    const { working, finalOutput } = partitionTurn([
      tool("t1"),
      agentText("a"),
      systemText("b"),
    ]);
    expect(ids(working)).toEqual(["t1"]);
    expect(ids(finalOutput)).toEqual(["a", "b"]);
  });

  it("yields no final answer when the turn ends on a tool", () => {
    const { working, finalOutput } = partitionTurn([tool("t1"), tool("t2")]);
    expect(ids(working)).toEqual(["t1", "t2"]);
    expect(finalOutput).toEqual([]);
  });

  it("never treats trailing thinking as the answer", () => {
    const { working, finalOutput } = partitionTurn([tool("t1"), thought("th")]);
    expect(ids(working)).toEqual(["t1", "th"]);
    expect(finalOutput).toEqual([]);
  });

  it("keeps a late settled background task in the working group without hiding the answer", () => {
    const { working, finalOutput } = partitionTurn([
      tool("t1"),
      agentText("answer"),
      backgroundTask("background-settled"),
    ]);
    expect(ids(working)).toEqual(["t1", "background-settled"]);
    expect(ids(finalOutput)).toEqual(["answer"]);
  });

  it("keeps a settled background task grouped when it is the only event", () => {
    const { working, finalOutput } = partitionTurn([
      backgroundTask("background-settled"),
    ]);
    expect(ids(working)).toEqual(["background-settled"]);
    expect(finalOutput).toEqual([]);
  });

  it("extracts the complete answer across multiple late background settlements", () => {
    const budgetStop = {
      kind: "tool",
      id: "budget-stop",
      toolKind: "budget_stop",
    } as unknown as AgentMessage;
    const { working, finalOutput } = partitionTurn([
      tool("t1"),
      agentText("answer-a"),
      backgroundTask("background-a"),
      systemText("answer-b"),
      backgroundTask("background-b", "failed"),
      budgetStop,
    ]);
    expect(ids(working)).toEqual(["t1", "background-a", "background-b"]);
    expect(ids(finalOutput)).toEqual(["answer-a", "answer-b", "budget-stop"]);
  });

  it("does not promote a still-running background task into final output", () => {
    const { working, finalOutput } = partitionTurn([
      agentText("provisional"),
      backgroundTask("background-running", "in_progress"),
    ], { live: true });
    expect(ids(working)).toEqual(["provisional", "background-running"]);
    expect(finalOutput).toEqual([]);
  });

  it("keeps the settled parent output visible when a background task starts after it", () => {
    const { working, finalOutput } = partitionTurn([
      agentText("answer"), backgroundTask("background-running", "in_progress"),
    ], { live: false });
    expect(ids(working)).toEqual(["background-running"]);
    expect(ids(finalOutput)).toEqual(["answer"]);
  });

  it("keeps the parent output above a later background failure card", () => {
    const { finalOutput } = partitionTurn([
      agentText("answer"),
      { id: "background-error", kind: "error_notice", createdAt: 100, code: "claude-background-transport-closed", severity: "error", recoverable: false, message: "Claude disconnected." },
    ]);
    expect(ids(finalOutput)).toEqual(["answer"]);
  });

  it("handles an empty turn", () => {
    expect(partitionTurn([])).toEqual({ working: [], finalOutput: [] });
  });

  describe("live turns expose progress", () => {
    it("shows prose and unfinished tools in source order", () => {
      const events = [
        agentText("provisional"),
        liveTool("pending", "pending", 10),
        liveTool("running", "in_progress", 20),
      ];
      const { working, finalOutput } = partitionTurn(events, { live: true });
      expect(working).toEqual(events);
      expect(finalOutput).toEqual([]);
    });

    it("keeps tool positions stable as concurrent calls finish", () => {
      // Concurrent calls are stored in start order. If the second one finishes
      // first, the first completed row must stay put when the earlier call
      // later settles; otherwise the live list visibly jumps.
      const events = [
        liveTool("finished-second", "completed", 30, 40),
        liveTool("finished-first", "failed", 20, 100),
        agentText("still-provisional"),
      ];
      const { working, finalOutput } = partitionTurn(events, { live: true });
      expect(ids(working)).toEqual(["finished-second", "finished-first", "still-provisional"]);
      expect(finalOutput).toEqual([]);
    });

    it("matches the settled split once live is false", () => {
      const events = [tool("a"), agentText("b")];
      expect(partitionTurn(events, { live: false })).toEqual(
        partitionTurn(events),
      );
    });

    it("shows phase-less live text as working narration", () => {
      const { working, finalOutput } = partitionTurn([agentText("only")], {
        live: true,
      });
      expect(ids(working)).toEqual(["only"]);
      expect(finalOutput).toEqual([]);
    });
  });

  it.each([true, false])("keeps an explicit final answer visible across late tools (live=%s)", (live) => {
    const commentary = phasedAgentText("progress", "commentary");
    const reasoning = thought("reasoning");
    const answer = phasedAgentText("answer", "final_answer");
    const late = liveTool("subagent-finished", "completed", 20);
    const partition = partitionTurn([commentary, reasoning, answer, late], { live });
    expect(partition.working).toEqual([commentary, reasoning, late]);
    expect(partition.finalOutput).toEqual([answer]);
    expect(partition.working[0]).toBe(commentary);
    expect(partition.finalOutput[0]).toBe(answer);
  });

  describe("compaction rows", () => {
    const compaction = (id: string, trigger?: string): AgentMessage =>
      ({
        kind: "tool",
        id,
        toolKind: "compaction",
        ...(trigger ? { rawInput: { trigger } } : {}),
      }) as unknown as AgentMessage;

    it("a MANUAL compaction row renders standalone (final output), not in the chip", () => {
      const { working, finalOutput } = partitionTurn([
        tool("t1"),
        agentText("answer"),
        compaction("c1", "manual"),
      ]);
      expect(ids(working)).toEqual(["t1"]);
      expect(ids(finalOutput)).toEqual(["answer", "c1"]);
    });

    it("a manual compaction alone (Compact now on an idle chat) is standalone", () => {
      const { working, finalOutput } = partitionTurn([
        agentText("hello reply"),
        compaction("c1", "manual"),
      ]);
      expect(working).toEqual([]);
      expect(ids(finalOutput)).toEqual(["hello reply", "c1"]);
    });

    it("an AUTO compaction stays in the working group like any tool call", () => {
      const { working, finalOutput } = partitionTurn([
        tool("t1"),
        compaction("c1", "auto"),
        agentText("answer"),
      ]);
      expect(ids(working)).toEqual(["t1", "c1"]);
      expect(ids(finalOutput)).toEqual(["answer"]);
    });

    it("a trigger-less compaction (older persisted rows) stays grouped", () => {
      const { working, finalOutput } = partitionTurn([
        tool("t1"),
        compaction("c1"),
      ]);
      expect(ids(working)).toEqual(["t1", "c1"]);
      expect(finalOutput).toEqual([]);
    });
  });
});

describe("Claude usage status in the working feed", () => {
  const usage = (id: string, message = "Claude is nearing its usage limit."): AgentMessage =>
    ({ kind: "error_notice", id, severity: "warning", recoverable: true, code: "claude-rate-limit:five_hour", message, createdAt: 1 }) as AgentMessage;

  it.each([true, false])("keeps a status change in source order inside the working group (live=%s)", (live) => {
    const segments = partitionTurnSequence([tool("before"), usage("usage"), tool("after"), phasedAgentText("answer", "final_answer")], { live });
    expect(segments.map((segment) => [segment.kind, ids(segment.events)])).toEqual([
      ["working", ["before", "usage", "after"]],
      ["output", ["answer"]],
    ]);
  });

  it("hides a status already shown by an earlier segment of the provider turn", () => {
    const segment = [usage("repeated"), tool("after-steer")];
    expect(ids(partitionTurn(segment).working)).toEqual(["repeated", "after-steer"]);
    expect(ids(partitionTurn(segment, { usageEvents: [usage("earlier"), ...segment] }).working)).toEqual(["after-steer"]);
  });

  it("keeps a settled phase-less answer as output when a repeated status follows it", () => {
    const { working, finalOutput } = partitionTurn([usage("first"), tool("work"), agentText("answer"), usage("repeat")]);
    expect(ids(working)).toEqual(["first", "work"]);
    expect(ids(finalOutput)).toEqual(["answer"]);
  });

  it("presents a saved usage stop in its arrival position", () => {
    const legacy = { kind: "text", role: "agent", phase: "commentary", id: "row", messageId: "claude-feedback-old",
      text: "Claude has reached its usage limit. Wait for the limit to reset before retrying.", createdAt: 1 } as unknown as AgentMessage;
    const [segment] = partitionTurnSequence([tool("before"), legacy, tool("after")], { live: true });
    expect(ids(segment.events)).toEqual(["before", "row", "after"]);
    expect(segment.events[1]).toMatchObject({ kind: "error_notice", code: "claude-rate-limit:legacy" });
  });

  it("keeps the producer's notice between the tool calls it arrived between", () => {
    let messages: AgentMessage[] = [];
    const translator = new ClaudeStreamTranslator({ sessionId: "usage-order", emit: (note) => { messages = applyUpdate(messages, note); } });
    const bash = (id: string, command: string) => ({ type: "assistant", parent_tool_use_id: null,
      message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } });
    const warning = { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour" } };
    translator.beginTurn();
    translator.feed(bash("toolu_before", "pwd"));
    translator.feed({ ...warning, uuid: "usage-first" });
    translator.feed(bash("toolu_after", "ls"));
    translator.feed({ ...warning, uuid: "usage-repeat" });
    translator.feed(bash("toolu_last", "git status"));
    const [segment] = partitionTurnSequence(messages, { live: true });
    expect(segment.events.map((event) => event.kind === "tool" ? event.rawInput : event.kind === "error_notice" ? event.message : event.kind))
      .toEqual([{ command: "pwd" }, "Claude has reached its usage limit. Wait for the limit to reset before retrying.", { command: "ls" }, { command: "git status" }]);
  });
});

describe("creation cards", () => {
  const local = (id: string, command: string, status = "completed"): AgentMessage =>
    ({ kind: "tool", id, toolCallId: id, title: "Bash", toolKind: "execute", status,
      createdAt: 1, updatedAt: 2, rawInput: { command } }) as unknown as AgentMessage;

  it("keeps created chats and workspaces as their own segments between working runs", () => {
    const sequence = partitionTurnSequence([
      tool("a"),
      local("chat", "zeros local chat create --message Test"),
      tool("b"),
      local("ws", "zeros local workspace create --name next"),
      tool("c"),
      local("list", "zeros local chat list"),
    ]);
    expect(sequence.map((segment) => [segment.events.map((event) => event.id), !!segment.standalone]))
      .toEqual([[["a"], false], [["chat"], true], [["b"], false], [["ws"], true], [["c", "list"], false]]);
  });

  it("folds a failed creation into the working run", () => {
    const sequence = partitionTurnSequence([
      tool("a"),
      local("chat", "zeros local chat create --message Test", "failed"),
    ]);
    expect(sequence.map((segment) => segment.events.map((event) => event.id))).toEqual([["a", "chat"]]);
  });
});
