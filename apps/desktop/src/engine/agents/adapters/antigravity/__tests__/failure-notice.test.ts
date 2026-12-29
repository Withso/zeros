import { describe, expect, it, vi } from "vitest";
import type { AcpExtensionContext } from "../../acp/descriptor";
import { antigravityProvider } from "../provider";

// Exact text agy 1.5.23 sends as an agent message when a turn cannot start.
const toolbox = "\n⚠ agent executor error: building toolbox: tool \"mcp_zeros-gateway_Zeros_Internal__github_dev_tester_credential\" advertises an invalid parameter schema: \"schema://tool-parameters.json#\" is not valid against metaschema";
const direct = "\n⚠ agent executor error: building toolbox: tool \"mcp_bad_bad_tool\" advertises an invalid parameter schema: json-pointer in \"schema://tool-parameters.json#/$defs/missing\" not found";
const conflict = "\n⚠ failed to construct executor: tool name conflict: multiple tools resolved with name \"mcp_bad_dup_tool\"";
const declaration = "\n⚠ INVALID_ARGUMENT (code 400): * GenerateContentRequest.tools[0].function_declarations[15].parameters.properties: only allowed for OBJECT type";
const quota = "\n⚠ RESOURCE_EXHAUSTED (code 429): Quota exceeded for this model.";

function deliver(text: string) {
  const emit = vi.fn();
  const context = { sessionId: "route", nativeSessionId: "native", emit } as unknown as AcpExtensionContext;
  const update = { sessionUpdate: "agent_message_chunk", content: { type: "text", text } };
  return { result: antigravityProvider.onSessionUpdate!(update, context), notices: emit.mock.calls.map(([notice]) => notice) };
}

describe("Antigravity turn failures", () => {
  it.each([
    [toolbox, "Antigravity couldn't load the MCP tool \"github_dev_tester_credential\" from Zeros Internal, so it stopped before replying. Turn that tool or its server off in Settings → MCP."],
    [direct, "Antigravity couldn't load the MCP tool \"bad_bad_tool\", so it stopped before replying. Turn that tool or its server off in Settings → MCP."],
    [conflict, "Antigravity found two MCP tools named \"bad_dup_tool\", so it stopped before replying. Turn one of them off in Settings → MCP."],
    [declaration, "Gemini rejected an MCP tool's description, so Antigravity stopped before replying. Turn recently added MCP tools off in Settings → MCP to find it."],

  ])("shows %j as an error, not as the agent's reply", (text, message) => {
    const { result, notices } = deliver(text);
    expect(result).toBe(false);
    expect(notices).toEqual([{ sessionUpdate: "error_notice", noticeId: expect.any(String), severity: "error", message }]);
  });

  it("keeps the provider's limit message without private diagnostics", () => {
    const { notices } = deliver(quota + "\n    at load (/Users/private/agent.js:12)");
    expect(notices).toEqual([{ sessionUpdate: "error_notice", noticeId: expect.any(String), severity: "error",
      message: "Quota exceeded for this model.", failureKind: "rate-limited" }]);
  });

  it.each([
    "MCP-TOOLBOX-OK",
    "⚠ Be careful: this command deletes files.",
    "The log said: ⚠ agent executor error: building toolbox: tool \"x\"",
  ])("keeps the ordinary reply %j", text => {
    const { result, notices } = deliver(text);
    expect(result).not.toBe(false);
    expect(notices).toEqual([]);
  });
});

it("does not retain a private tool name from a startup failure", () => {
  const { notices } = deliver(toolbox.replace(/tool "[^"]+"/, 'tool "/home/fixture/private.json"'));
  expect(JSON.stringify(notices)).not.toContain("private.json");
});
