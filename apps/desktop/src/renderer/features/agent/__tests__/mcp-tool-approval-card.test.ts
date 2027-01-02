// A tool set to Ask in Customize is asked by Zeros' gateway in the chat that
// called it, with the ordinary PermissionCard in the composer's place
// (Cust-MCP-Chat #1). Saved chat policies never answer it (D51).

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { describePermission, mcpArgumentLines, PermissionCard } from "../permission-card";
import { permissionPolicyOption } from "../policies";
import { mcpToolApprovalRequest } from "../../../../engine/agents/gateway/tool-approvals";

const request = (canAlwaysAllow: boolean, readOnly = false, account?: string) => mcpToolApprovalRequest({
  ...(account ? { account } : {}),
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
    // A long text on its own line, quoted; short values together on one (Cust-MCP-Chat #1).
    expect(html).toContain("title: &quot;Sidebar filters lose state on reload&quot;\nteam: ZER · priority: 2<");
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

  it("names the account the call runs as in the meta line (Cust-MCP-Chat #1)", () => {
    const html = renderToStaticMarkup(createElement(PermissionCard, { request: request(true, false, "ada@acme.example"), onRespond: () => {} }));
    expect(html).toContain(">Create issue · can make changes · as ada@acme.example<");
    // Bounded, and left out when the engine names none.
    expect(request(true, false, "a".repeat(400)).mcpTool?.account).toHaveLength(128);
    expect(request(true).mcpTool).not.toHaveProperty("account");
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

  it("groups short values on one line and keeps text, lists and objects on their own", () => {
    expect(mcpArgumentLines({ team: "ZER", priority: 2, done: false, note: "two words", labels: ["a"], id: "x".repeat(40) })).toEqual([
      "team: ZER · priority: 2 · done: false",
      'note: "two words"',
      'labels: ["a"]',
      `id: "${"x".repeat(40)}"`,
    ]);
  });

  it("starts a new line before a group would be clipped, and counts what it leaves out", () => {
    const args = { ...Object.fromEntries(Array.from({ length: 7 }, (_, index) => [`k${index + 1}`, "y".repeat(24)])), permanent: true };
    const lines = mcpArgumentLines(args);
    expect(lines.every((line) => line.length <= 200 && !line.endsWith("…"))).toBe(true);
    expect(lines.join(" · ")).toContain("permanent: true");
    const many = mcpArgumentLines(Object.fromEntries(Array.from({ length: 80 }, (_, index) => [`key${index}`, "z".repeat(24)])));
    expect(many.length).toBe(9);
    const kept = many.slice(0, 8).join(" · ").split(" · ").length;
    expect(many.at(-1)).toBe(`… ${80 - kept} more`);
  });

  it("shows an object with a field called toString", () => {
    expect(mcpArgumentLines({ settings: { toString: "off", valueOf: 1 }, team: "ledger" })).toEqual(['settings: {"toString":"off","valueOf":1}', "team: ledger"]);
  });

  it("keeps long or many arguments short", () => {
    const lines = mcpArgumentLines(Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`k${index}`, "x".repeat(500)])));
    expect(lines.length).toBeLessThanOrEqual(9);
    expect(lines.at(-1)).toBe("… 12 more");
    expect(lines[0]!.length).toBeLessThanOrEqual(200);
  });
});
