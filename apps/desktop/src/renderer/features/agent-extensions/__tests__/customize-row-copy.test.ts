import { describe, expect, it } from "vitest";

import { importOfferText, rowStatusText } from "../customize/customize-redesign";
import { attentionText, statusPill } from "../customize/mcp-drawer-model";
import type { McpConnectionView } from "../mcp-connection-view";
import type { RawServer } from "../mcp-server-model";

const http: RawServer = { name: "docs", transport: "http", url: "https://docs.example/mcp" };
const view = (tone: McpConnectionView["tone"], extra: Partial<McpConnectionView> = {}): McpConnectionView =>
  ({ label: "x", hint: "", tone, ...extra });
const row = (status: McpConnectionView, server: RawServer = http, toolCount?: number) =>
  ({ status, tone: status.tone, server, ...(toolCount ? { toolCount } : {}) });

describe("row and drawer copy (Cust-MCP-Signin #3, Set-Prop-customize-mcp)", () => {
  it("names each kind of problem once", () => {
    expect(attentionText(row(view("warning", { action: "connect" })))).toBe("Sign-in needed");
    expect(attentionText(row(view("error", { problem: "rejected" })))).toBe("API key rejected");
    expect(attentionText(row(view("error", { problem: "tools" })))).toBe("Connected, but tools didn’t load");
    expect(attentionText(row(view("error", { problem: "unreachable" })))).toBe("Couldn’t reach the server");
    expect(attentionText(row(view("error")))).toBe("Couldn’t reach the server");
  });

  it("gives the drawer header a one or two word pill", () => {
    expect(statusPill(row(view("success")))).toBe("Connected");
    expect(statusPill(row(view("error", { problem: "protocol" })))).toBe("Error");
    expect(statusPill(row(view("warning", { action: "connect" })))).toBe("Not signed in");
    expect(statusPill(row(view("neutral"), { name: "fs", command: "npx" }))).toBe("Starts with each chat");
    expect(statusPill(row(view("neutral"), { ...http, enabled: false }))).toBe("Off");
  });

  it("says a command server starts with each chat, with its last tool count", () => {
    const stdio: RawServer = { name: "fs", command: "npx" };
    expect(rowStatusText(row(view("neutral"), stdio))).toBe("Starts with each chat");
    expect(rowStatusText(row(view("neutral"), stdio, 6))).toBe("6 tools · starts with each chat");
    expect(rowStatusText(row(view("warning", { action: "connect" })))).toBe("Sign-in needed");
    expect(rowStatusText(row(view("success", { label: "Connected" }), http, 1))).toBe("1 tool");
  });

  it("offers what other tools have on first run", () => {
    const found = (name: string, tool: string) => ({ server: { name }, source: `Found in ${tool}` });
    expect(importOfferText([found("figma", "Cursor"), found("sentry", "Claude Code"), found("postgres", "Cursor"), found("context7", "Claude Code")]))
      .toEqual({ title: "4 servers found in Cursor and Claude Code", names: "figma, sentry, postgres, context7" });
    expect(importOfferText([found("a", "Cursor")]).title).toBe("1 server found in Cursor");
  });
});
