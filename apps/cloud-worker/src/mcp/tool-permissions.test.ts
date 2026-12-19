import { describe, expect, it } from "vitest";
import { mcpToolDecision, mcpToolPermissionRequest, type McpToolApprovalRequest } from "./tool-permissions";

const request: McpToolApprovalRequest = { serverId: "11111111-1111-4111-8111-111111111111", server: "Linear", tool: "create_issue",
  readOnly: false, arguments: { title: "Bug" }, url: "https://mcp.linear.app/mcp" };

describe("mcpToolPermissionRequest", () => {
  it("offers Allow once and Deny only", () => {
    expect(mcpToolPermissionRequest(request, "execution").options.map(option => option.optionId)).toEqual(["allow_once", "deny"]);
  });
  it("names the account the call runs as, bounded to 128 characters (Cust-MCP-Chat #1)", () => {
    expect(mcpToolPermissionRequest({ ...request, account: " ada@acme.example " }, "execution").mcpTool)
      .toEqual({ server: "Linear", tool: "create_issue", readOnly: false, origin: "https://mcp.linear.app", account: "ada@acme.example" });
    expect(mcpToolPermissionRequest({ ...request, account: "x".repeat(200) }, "execution").mcpTool?.account).toBe("x".repeat(128));
    for (const account of [undefined, "", "   "]) expect(mcpToolPermissionRequest({ ...request, ...(account === undefined ? {} : { account }) }, "execution").mcpTool).not.toHaveProperty("account");
  });
  it("runs a call only on Allow once", () => {
    expect(mcpToolDecision({ outcome: { outcome: "selected", optionId: "allow_once" } })).toBe("allow");
    expect(mcpToolDecision({ outcome: { outcome: "selected", optionId: "allow_always" } })).toBe("deny");
    expect(mcpToolDecision({ outcome: { outcome: "cancelled" } })).toBe("expired");
  });
});
