import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { enrichAntigravityUpdate, markAntigravityMcpCall } from "../updates";
import { mcpToolIdentity } from "../../../../../../shared/mcp-tool-identity";

const nativeId = "13500da3-bfbf-4fe3-9fa1-4917c165cfbd";
const home = "/fixture/home";
const target = join(
  home,
  ".gemini",
  "antigravity-cli",
  "brain",
  nativeId,
  "implementation_plan.md",
);
function plan(path = target) {
  return {
    sessionUpdate: "tool_call_update",
    name: "write_file",
    status: "completed",
    rawInput: {
      Path: path,
      Content: "# Native plan",
      ArtifactMetadata: { UserFacing: true },
    },
    content: [{ type: "diff", path, newText: "# Final plan" }],
  };
}

describe("Antigravity tool enrichment", () => {
  it("preserves the diff and embeds the final Markdown from the bound session's completed write", () => {
    const update = plan();
    enrichAntigravityUpdate(update, nativeId, home);
    expect(update.content).toEqual([
      { type: "diff", path: target, newText: "# Final plan" },
      {
        type: "content",
        content: {
          type: "resource",
          resource: {
            uri: pathToFileURL(target).href,
            mimeType: "text/markdown",
            text: "# Final plan",
          },
        },
      },
    ]);
  });
  it("rejects sibling sessions, other roots, path traversal, failed writes and arbitrary files", () => {
    for (const update of [
      plan(target.replace(nativeId, "e34d95c1-d0fe-4e64-a9c9-e136bc2d3c90")),
      plan(target.replace(home, "/other")),
      plan(target.replace(nativeId, "other/../" + nativeId)),
      plan(target + ".txt"),
      { ...plan(), status: "failed" },
      { ...plan(), name: "read_file" },
    ]) {
      const before = structuredClone(update);
      enrichAntigravityUpdate(update, nativeId, home);
      expect(update).toEqual(before);
    }
  });
  it("labels child calls from their native role and keeps unbound rows free of navigation IDs", () => {
    const update = {
      sessionUpdate: "tool_call",
      name: "invoke_subagent",
      kind: "other",
      title: "Run invoke_subagent",
      rawInput: { Role: "Review notes" },
    };
    enrichAntigravityUpdate(update, nativeId, home);
    expect(update).toMatchObject({ kind: "subagent", title: "Review notes" });
    expect(update).not.toHaveProperty("childSessionId");
  });

  it("marks an MCP call by the server it reached, so its row reads as one and a failure earns the chat's notice (B1)", () => {
    const servers = ["zeros-gateway", "fixture", "fixture-http"];
    const gateway = {
      sessionUpdate: "tool_call",
      name: "mcp_zeros-gateway_Linear__list_issues",
      kind: "other",
      title: "Run mcp_zeros-gateway_Linear__list_issues",
      rawInput: { team: "ZER" },
    };
    markAntigravityMcpCall(gateway, servers);
    expect(gateway).toMatchObject({ kind: "mcp", title: "mcp__zeros-gateway__Linear__list_issues", rawInput: { team: "ZER" } });
    expect(mcpToolIdentity({ toolKind: gateway.kind, title: gateway.title, rawInput: gateway.rawInput })).toEqual({ server: "Linear", tool: "list_issues" });
    // A server it reaches directly, by the longest name this chat gave it.
    const direct = { sessionUpdate: "tool_call_update", name: "mcp_fixture-http_who_am_i", kind: "other", status: "failed" };
    markAntigravityMcpCall(direct, servers);
    expect(mcpToolIdentity({ toolKind: direct.kind, title: (direct as { title?: string }).title })).toEqual({ server: "fixture-http", tool: "who_am_i" });
    // Antigravity 1.6 calls each by one tool.
    const named = { sessionUpdate: "tool_call_update", name: "call_mcp_tool", kind: "execute", title: "MCP Tool Linear__list_issues", status: "failed", rawInput: { ServerName: "zeros-gateway", ToolName: "Linear__list_issues", Arguments: { team: "ZER" } } };
    markAntigravityMcpCall(named, servers);
    expect(named).toMatchObject({ kind: "mcp", title: "mcp__zeros-gateway__Linear__list_issues", rawInput: { team: "ZER" } });
    // A name no server of this chat has, and other tools, stay as they are.
    for (const update of [
      { sessionUpdate: "tool_call", name: "call_mcp_tool", kind: "execute", title: "MCP Tool x", rawInput: { ServerName: "other", ToolName: "x", Arguments: {} } },
      { sessionUpdate: "tool_call", name: "call_mcp_tool", kind: "execute", title: "MCP Tool", rawInput: { ServerName: "fixture" } },
      { sessionUpdate: "tool_call", name: "mcp_other_tool", kind: "other", title: "Run mcp_other_tool" },
      { sessionUpdate: "tool_call", name: "read_file", kind: "read", title: "Read notes.md" },
      { sessionUpdate: "agent_message_chunk", name: "mcp_fixture_x" },
    ]) {
      const before = structuredClone(update);
      markAntigravityMcpCall(update, servers);
      expect(update).toEqual(before);
    }
  });
});
