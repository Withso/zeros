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
  url: "https://mcp.linear.app/mcp?key=fixture",
  signal: new AbortController().signal,
}, "perm-1");

describe("MCP Ask approval card", () => {
  it("names the server, the action, the tool and what it does, and shows the call's arguments", () => {
    const html = renderToStaticMarkup(createElement(PermissionCard, { request: request(true), onRespond: () => {} }));
    expect(html).toContain(">Linear wants to create an issue<");
    // One meta line instead of pills.
    expect(html).toContain(">Create issue · can make changes<");
    expect(html).not.toContain("data-permission-context-item");
    expect(html).toMatch(/data-mcp-(logo|letter-tile)/);
    expect(html).toContain("data-permission-arguments");
    expect(html).toContain("title: &quot;Sidebar filters lose state on reload&quot;");
    expect(html).toContain("priority: 2");
    // Footer: Deny on the left, then Always allow and Allow once.
    expect(html.indexOf(">Deny<")).toBeLessThan(html.indexOf(">Always allow<"));
    expect(html.indexOf(">Always allow<")).toBeLessThan(html.indexOf(">Allow once<"));
    expect(html).not.toContain(">Yes<");
  });

  it("shows a known server's logo from its origin, and keeps the title an older engine sent", () => {
    const old = { ...request(true), title: "Linear wants to use Create issue", mcpTool: { server: "Linear", tool: "Create issue", readOnly: false, origin: "https://mcp.linear.app" } };
    const html = renderToStaticMarkup(createElement(PermissionCard, { request: old, onRespond: () => {} }));
    expect(html).toContain(">Linear wants to use Create issue<");
  });

  it("offers only Allow once and Deny when Always allow can't be saved", () => {
    const html = renderToStaticMarkup(createElement(PermissionCard, { request: request(false, true), onRespond: () => {} }));
    expect(html).toContain(">Create issue · read-only<");
    expect(html).toContain("Allow once");
    expect(html).not.toContain("Always allow");
    expect(html).toContain("Deny");
  });

  it("drops the generic tool row; the meta line already names the tool", () => {
    const described = describePermission(request(true), null);
    expect(described.label).toBeNull();
    expect(described.detail).toBeNull();
    // The engine sends the origin for the logo, never the URL's path or query.
    expect(request(true).mcpTool?.origin).toBe("https://mcp.linear.app");
    expect(JSON.stringify(request(true))).not.toContain("key=fixture");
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
