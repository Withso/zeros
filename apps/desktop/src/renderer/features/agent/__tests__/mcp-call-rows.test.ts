import { describe, expect, it } from "vitest";
import { metaForEvent } from "../renderers/event-meta";
import { foldMcpServerCalls } from "../renderers/mcp-server-calls";
import type { AgentMessage, AgentToolMessage } from "../use-agent-session";

let next = 0;
const call = (fields: Partial<AgentToolMessage> & { rawInput?: unknown }): AgentToolMessage => ({
  kind: "tool", id: `call-${++next}`, toolCallId: `tc-${next}`, toolKind: "mcp", status: "completed", title: "", content: [], ...fields,
} as unknown as AgentToolMessage);
const claude = (name: string, extra: Partial<AgentToolMessage> = {}) => call({ title: name, rawInput: {}, ...extra });
const item = (event: AgentMessage) => ({ kind: "event" as const, id: event.id, event });

describe("MCP call labels", () => {
  it("names the server and a short tool name for each provider", () => {
    expect(metaForEvent(claude("mcp__linear__create_issue")).label).toBe("linear · create issue");
    expect(metaForEvent(call({ rawInput: { server: "Linear", tool: "createIssue" } })).label).toBe("Linear · create issue");
    expect(metaForEvent(call({ rawInput: { providerIdentifier: "notion", toolName: "search-pages" } })).label).toBe("notion · search pages");
    // Cloud servers carry their id; Local servers may arrive through the Zeros gateway.
    expect(metaForEvent(claude("mcp__Team_docs_33333333333343338333333333333333__get_doc")).label).toBe("Team docs · get doc");
    expect(metaForEvent(claude("mcp__zeros-gateway__github__list_prs")).mcp?.server).toBe("github");
  });

  it("keeps a provider title that says more than the server and tool as the preview", () => {
    expect(metaForEvent(call({ title: "linear:create_issue", rawInput: { server: "linear", tool: "create_issue" } })).target).toBeUndefined();
    expect(metaForEvent(call({ title: "Inspect the release board", rawInput: { server: "linear", tool: "inspect" } })))
      .toMatchObject({ label: "linear · inspect", target: "Inspect the release board" });
  });

  it("keeps a call without a native identity as today", () => {
    const meta = metaForEvent(call({ title: "Some tool", rawInput: {} }));
    expect(meta).toMatchObject({ label: "MCP", target: "Some tool" });
    expect(meta.mcp).toBeUndefined();
  });

  it("shows the first line of a failure beside the server and tool", () => {
    const failed = claude("mcp__linear__create_issue", {
      status: "failed",
      content: [{ type: "content", content: { type: "text", text: "Error: Title is required\n    at handler (server.js:1)" } }],
    } as Partial<AgentToolMessage>);
    expect(metaForEvent(failed)).toMatchObject({ target: "linear · create issue", trailing: "Title is required" });
    const codex = call({ status: "failed", rawInput: { server: "linear", tool: "get" }, rawOutput: { message: "Not found" } });
    expect(metaForEvent(codex).trailing).toBe("Not found");
    expect(metaForEvent(claude("mcp__linear__get")).trailing).toBeUndefined();
  });
});

describe("folding MCP calls by server", () => {
  it("folds consecutive calls to one server and leaves interleaved servers apart", () => {
    const a1 = claude("mcp__linear__a"), a2 = claude("mcp__linear__b"), b = claude("mcp__notion__c"), a3 = claude("mcp__linear__d");
    const folded = foldMcpServerCalls([a1, a2, b, a3].map(item), new Set());
    expect(folded.map((entry) => entry.kind)).toEqual(["mcp-server", "event", "event"]);
    expect(folded[0]).toMatchObject({ kind: "mcp-server", call: { serverLabel: "linear" }, events: [a1, a2] });
  });

  it("does not fold across narration or a call awaiting the person", () => {
    const a1 = claude("mcp__linear__a"), a2 = claude("mcp__linear__b"), a3 = claude("mcp__linear__c");
    const text = { kind: "text", id: "t", role: "agent", text: "Next" } as unknown as AgentMessage;
    expect(foldMcpServerCalls([a1, text, a2].map(item), new Set()).map((entry) => entry.kind)).toEqual(["event", "event", "event"]);
    expect(foldMcpServerCalls([a1, a2, a3].map(item), new Set([a2.id])).map((entry) => entry.kind)).toEqual(["event", "event", "event"]);
  });
});
