import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AGENT_HANDOVER_REFUSALS } from "@zeros/protocol/agent-handover";
import { remoteScopedId } from "@zeros/protocol/remote-host";
import { workspaceOperations } from "@zeros/protocol/workspace-tools";
import type { AgentMessage, AgentToolMessage } from "../use-agent-session";
import { TooltipProvider } from "../../../shared/ui/primitives";
import { metaForEvent } from "../renderers/event-meta";
import { EventRowRenderer } from "../renderers/event-row-renderer";
import { handoverRow } from "../renderers/handover-presentation";
import { cloudScopedId } from "../../../platform/bridge/cloud-workspace-key";

const HOST = "11111111-1111-4111-8111-111111111111", CHAT = "33333333-3333-4333-8333-333333333333";
vi.mock("../../remote-hosts/remote-workspaces-sync", async original => {
  const machines = [{ hostId: "11111111-1111-4111-8111-111111111111", pairing: "p", name: "Server", connected: true }];
  return { ...await original<object>(), remoteMachines: () => machines, useRemoteMachines: () => machines };
});

const there = remoteScopedId({ hostId: HOST, workspaceId: "22222222-2222-4222-8222-222222222222" }, CHAT);
const create = { operation: "session.create", input: { computer: HOST, repository: "web", agent: "claude", text: "Run the benchmarks" } };
const send = { operation: "message.send", input: { sessionId: there, text: "Once more" } };
const ok = (data: object) => JSON.stringify({ version: 1, placement: "local", ok: true, data });
const no = (code: string, message: string) => JSON.stringify({ version: 1, placement: "local", ok: false, error: { code, message, retryable: false } });
const call = (args: object, status: AgentToolMessage["status"] = "completed", text?: string, title = "mcp__zeros_local__CallWorkspaceTool", rawInput: unknown = args) =>
  ({ kind: "tool", id: "t", toolCallId: "t", nativeToolCallId: "t", title, toolKind: "mcp", status, rawInput, createdAt: 1, updatedAt: 2,
    content: text ? [{ type: "content", content: { type: "text", text } }] : [] }) as unknown as AgentToolMessage;
const says = (tool: AgentToolMessage) => metaForEvent(tool as unknown as AgentMessage).label;
const html = (tool: AgentToolMessage) => renderToStaticMarkup(createElement(TooltipProvider, { children: createElement(EventRowRenderer as never, { message: tool,
  ctx: { editBaselines: new Map(), writeBaselines: new Map(), pendingPermission: null, pendingQuestionToolCallIds: new Set(), subagentChildren: new Map(), chatId: "here", isStreaming: false } as never }) }));

describe("an agent's work for another computer in the chat that sent it", () => {
  it("says what it did, by each provider's own shape, with the chat there", () => {
    const done = ok({ sessionId: there, workspaceId: "w", name: "Benchmarks", agent: "claude", link: null });
    for (const tool of [call(create, "completed", done), call(create, "completed", done, "zeros_local:CallWorkspaceTool", { server: "zeros_local", tool: "CallWorkspaceTool", arguments: create }),
      call(create, "completed", done, "MCP CallWorkspaceTool", { providerIdentifier: "zeros_local", toolName: "CallWorkspaceTool", args: create })]) {
      expect(says(tool)).toBe("Handed work to Server");
      expect(handoverRow(tool)).toMatchObject({ chatId: there, name: "Benchmarks", agentId: "claude" });
    }
    const row = html(call(create, "completed", done));
    expect(row).toMatch(/Handed work to Server.*data-local-link-label[^>]*>Benchmarks</s);
    expect(row).not.toMatch(/CallWorkspaceTool|zeros_local/);
    // The chat's pill is a button of its own, beside the row's.
    expect(row).not.toMatch(/<button(?:(?!<\/button>).)*<button/s);
    expect(says(call(create, "in_progress"))).toBe("Asking to hand work to Server");
  });

  it("tells a further message, one that waits there, and looking after the work apart", () => {
    expect(handoverRow(call(send, "completed", ok({ sessionId: there, messageId: "m", delivery: "starting" })))).not.toHaveProperty("after");
    expect(html(call(send, "completed", ok({ sessionId: there, messageId: "m", delivery: "queued" })))).toMatch(/Message sent to Server.*Waiting there/s);
    for (const [operation, words] of [["session.status", "Checked Server"], ["session.wait", "Waited for Server"], ["message.list", "Read chat on Server"]] as const) {
      expect(Object.keys(workspaceOperations)).toContain(operation);
      expect(says(call({ operation, input: { sessionId: there } }, "completed", ok({})))).toBe(words);
    }
    expect(says(call({ operation: "computer.list", input: {} }, "completed", ok({ items: [] })))).toBe("Computers listed");
  });

  it.each([
    ["The user didn't agree to this work on Server. Do it here, or say what is open and end your turn.", " · You said no"],
    [AGENT_HANDOVER_REFUSALS.busy, " · 8 chats already work there"], [AGENT_HANDOVER_REFUSALS["stopped-by-person"], " · You stopped that chat"],
    [AGENT_HANDOVER_REFUSALS["not-possible"], " · Not possible there"], [AGENT_HANDOVER_REFUSALS.disabled, " · Turned off there"],
    ["Server isn't connected right now.", " · Not connected"], ["Server needs a newer Zeros before it can take work from agents.", " · Needs a newer Zeros"],
    ["Zeros stopped this message: agents have handed work on 20 times within a minute without a person.", ""],
  ])("says that nothing began, and why in a few words: %s", (message, why) => {
    for (const args of [create, send]) {
      const tool = call(args, "failed", no("UNAVAILABLE", message));
      expect([says(tool), handoverRow(tool)?.chatId]).toEqual([`Work not handed to Server${why}`, undefined]);
    }
  });

  it("never claims that nothing began when no answer came, and names no chat then", () => {
    const unknown = "Work may have started on Server. Look there before sending it again.";
    for (const tool of [call(create, "failed", no("OUTCOME_UNKNOWN", "No answer came.")), call(create, "failed", "The tool call timed out."), call(send, "completed")])
      expect([says(tool), handoverRow(tool)?.chatId]).toEqual([unknown, undefined]);
  });

  it("leaves every other call alone: in Local, of another server, or with a title that only looks like it", () => {
    for (const tool of [call({ operation: "session.create", input: { workspaceId: "w", text: "Work" } }), call({ operation: "message.send", input: { sessionId: "local-chat", text: "Hi" } }),
      call(create, "completed", undefined, "mcp__other__CallWorkspaceTool"), call(create, "completed", undefined, "zeros_local", { server: "other", tool: "CallWorkspaceTool", arguments: create })])
      expect(handoverRow(tool)).toBeNull();
    expect(says(call({ ...create, input: { ...create.input, computer: "99999999-9999-4999-8999-999999999999" } }, "in_progress"))).toBe("Asking to hand work to another computer");
  });

  it("names Cloud, and has the chat there", () => {
    const at = { organizationId: "44444444-4444-4444-8444-444444444444", workspaceId: "22222222-2222-4222-8222-222222222222" }, cloud = cloudScopedId(at, CHAT);
    const start = { ...create, input: { ...create.input, computer: "cloud" } }, again = { operation: "message.send", input: { sessionId: cloud, text: "Once more" } };
    const begun = call(start, "completed", ok({ sessionId: cloud, workspaceId: at.workspaceId, name: "Benchmarks", agent: "claude", link: null }));
    expect([says(call(start, "in_progress")), says(begun), handoverRow(begun)]).toMatchObject(["Asking to hand work to Cloud", "Handed work to Cloud", { computer: "cloud", chatId: cloud }]);
    expect(html(begun)).toMatch(/Handed work to Cloud.*data-local-link-label[^>]*>Benchmarks</s);
    expect(html(begun)).not.toContain("another computer");
    expect(says(call(again, "completed", ok({ sessionId: cloud, messageId: "m", delivery: "queued" })))).toBe("Message sent to Cloud");
    expect(says(call(start, "completed", no("UNAVAILABLE", "The user didn't agree to this work on Cloud. Do it here, or say what is open and end your turn.")))).toBe("Work not handed to Cloud · You said no");
    expect(says(call({ operation: "session.wait", input: { sessionId: cloud } }, "completed", ok({ state: "idle" })))).toBe("Waited for Cloud");
    expect(says(call({ operation: "message.list", input: { sessionId: cloud } }, "completed", ok({ items: [] })))).toBe("Read chat in Cloud");
    expect(says(call(start, "failed", no("OUTCOME_UNKNOWN", "No answer came.")))).toBe("Work may have started in Cloud. Look there before sending it again.");
  });
});
