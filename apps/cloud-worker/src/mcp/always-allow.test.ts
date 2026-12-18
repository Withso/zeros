import { describe, expect, it } from "vitest";
import { mcpToolDecision, mcpToolPermissionRequest, type McpToolApprovalRequest } from "./tool-permissions";

const request: McpToolApprovalRequest = { serverId: "11111111-1111-4111-8111-111111111111", server: "Linear", tool: "create_issue",
  readOnly: false, arguments: { title: "Bug" }, url: "https://mcp.linear.app/mcp" };
const selected = (optionId: string) => ({ outcome: { outcome: "selected" as const, optionId } });

describe("Always allow on a cloud Ask card (mcp-always-allow-v1)", () => {
  it("offers it only where the turn's person may change the server's rules", () => {
    expect(mcpToolPermissionRequest(request, "execution").options).toEqual([{ optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "reject_once" }]);
    expect(mcpToolPermissionRequest(request, "execution", { alwaysAllow: false }).options.map(option => option.optionId)).toEqual(["allow_once", "deny"]);
    expect(mcpToolPermissionRequest(request, "execution", { alwaysAllow: true }).options).toEqual([{ optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      { optionId: "allow_always", name: "Always allow", kind: "allow_always" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]);
  });
  it("counts Always allow only where the card offered it", () => {
    expect(mcpToolDecision(selected("allow_always"), { alwaysAllow: true })).toBe("allow_always");
    expect(mcpToolDecision(selected("allow_always"))).toBe("deny");
    expect(mcpToolDecision(selected("allow_once"), { alwaysAllow: true })).toBe("allow");
    expect(mcpToolDecision(selected("deny"), { alwaysAllow: true })).toBe("deny");
    expect(mcpToolDecision({ outcome: { outcome: "cancelled" } }, { alwaysAllow: true })).toBe("expired");
  });
});
