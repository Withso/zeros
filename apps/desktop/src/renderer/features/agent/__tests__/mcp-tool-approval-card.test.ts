// A tool set to Ask in Customize is asked by Zeros' gateway in the chat that
// called it, with the ordinary PermissionCard in the composer's place
// (Cust-MCP-Chat #1). Saved chat policies never answer it (D51).

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { describePermission, mcpArgumentLines, PermissionCard } from "../permission-card";
import { permissionPolicyOption } from "../policies";
import { mcpToolApprovalRequest } from "../../../../engine/agents/gateway/tool-approvals";

const request = (canAlwaysAllow: boolean, readOnly = false) => mcpToolApprovalRequest({
  caller: { agentId: "claude", executionId: "exec-1" },
  server: "Linear",
  tool: "create_issue",
  title: "Create issue",
  readOnly,
  arguments: { title: "Sidebar filters lose state on reload", team: "ZER", priority: 2 },
  canAlwaysAllow,
  signal: new AbortController().signal,
}, "perm-1");

describe("MCP Ask approval card", () => {
  it("names the server, the tool and what it does, and shows the call's arguments", () => {
    const html = renderToStaticMarkup(createElement(PermissionCard, { request: request(true), onRespond: () => {} }));
    expect(html).toContain("Linear wants to use Create issue");
    expect(html).toContain("Can make changes");
    expect(html).toContain("data-permission-arguments");
    expect(html).toContain("title: &quot;Sidebar filters lose state on reload&quot;");
    expect(html).toContain("priority: 2");
    expect(html.indexOf("Allow once")).toBeLessThan(html.indexOf("Always allow"));
    expect(html.indexOf("Always allow")).toBeLessThan(html.indexOf("Deny"));
    expect(html).not.toContain(">Yes<");
  });

  it("offers only Allow once and Deny when Always allow can't be saved", () => {
    const html = renderToStaticMarkup(createElement(PermissionCard, { request: request(false, true), onRespond: () => {} }));
    expect(html).toContain("Read-only");
    expect(html).toContain("Allow once");
    expect(html).not.toContain("Always allow");
    expect(html).toContain("Deny");
  });

  it("drops the generic tool row; the pills already name the tool", () => {
    const described = describePermission(request(true), null);
    expect(described.label).toBeNull();
    expect(described.detail).toBeNull();
  });

  it("is never answered by a saved chat policy, whatever the chat allowed before", () => {
    const rules = [{ id: "p", chatId: "c", toolKind: "other", toolTitle: "Create issue", decision: "allow" as const, createdAt: 0 }];
    expect(permissionPolicyOption(rules, request(true))).toBeNull();
  });

  it("keeps long or many arguments short", () => {
    const lines = mcpArgumentLines(Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`k${index}`, "x".repeat(500)])));
    expect(lines.length).toBeLessThanOrEqual(9);
    expect(lines.at(-1)).toBe("… 12 more");
    expect(lines[0]!.length).toBeLessThanOrEqual(200);
  });
});
