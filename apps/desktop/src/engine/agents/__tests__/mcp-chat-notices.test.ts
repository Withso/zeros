import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { setZerosDbPathForTesting } from "../../db";
import { insertMcpServer, listPendingMcpChatNotices, softDeleteMcpServer } from "../../db/mcp-servers";
import { classifyMcpToolFailure, noteMcpToolFailure, retryMcpChatServer } from "../mcp-chat-notices";
import { WorkspaceService } from "../../workspace/service";

const dirs: string[] = [];
function freshDb(): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-mcp-notices-"));
  dirs.push(dir);
  setZerosDbPathForTesting(path.join(dir, "zeros.db"));
}
afterEach(() => {
  setZerosDbPathForTesting(null);
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A failed Claude call through Zeros' Local gateway. */
function failed(server: string, text: string, status = "failed") {
  return {
    toolKind: "mcp",
    status,
    title: `mcp__zeros-gateway__${server}__create_issue`,
    content: [{ type: "content", content: { type: "text", text } }],
  };
}

describe("classifyMcpToolFailure", () => {
  it("tells sign-in, a missing tool and a failed server from a tool's own error", () => {
    expect(classifyMcpToolFailure("MCP error -32603: Linear needs sign-in. Sign in to it in Zeros, then try again.")).toBe("sign-in");
    expect(classifyMcpToolFailure("Error POSTing to endpoint (HTTP 401): unauthorized")).toBe("sign-in");
    expect(classifyMcpToolFailure("MCP error -32603: unknown tool: Linear__create_issue")).toBe("missing-tool");
    expect(classifyMcpToolFailure("MCP error -32000: Connection closed")).toBe("failed");
    expect(classifyMcpToolFailure("Request timed out")).toBe("failed");
    expect(classifyMcpToolFailure("MCP error -32603: Sentry is unavailable right now. Try again later.")).toBe("failed");
    // A header server's key, not a sign-in (B8), even beside a 401.
    expect(classifyMcpToolFailure("MCP error -32603: Sentry's API key was rejected. Update it in Zeros, then try again.")).toBe("key-rejected");
    // OpenCode's own words for a server it has no connection to (B6).
    expect(classifyMcpToolFailure("lost its connection: socket hang up. It reconnects on the next call; try again shortly.")).toBe("failed");
    expect(classifyMcpToolFailure("needs authentication: invalid_grant. Sign in from /mcps.")).toBe("sign-in");
    // A server that left with the account or organization (D91): neither sign-in nor removed.
    expect(classifyMcpToolFailure("MCP error -32603: The MCP account or workspace changed. Reopen the session.")).toBe("account-changed");
    expect(classifyMcpToolFailure("MCP error -32603: Linear stopped because your account or organization changed. Start a new chat to use it.")).toBe("account-changed");
    // The tool ran and answered: no notice.
    expect(classifyMcpToolFailure("Issue ZER-9 not found")).toBeNull();
    expect(classifyMcpToolFailure("MCP error -32602: Invalid arguments for tool create_issue")).toBeNull();
  });
});

describe("noteMcpToolFailure", () => {
  it("records only a failed call, once per server per chat, and never for other chats", () => {
    freshDb();
    expect(noteMcpToolFailure("chat-1", failed("Sentry", "needs sign-in", "in_progress"))).toBe(false);
    expect(noteMcpToolFailure("chat-1", failed("Sentry", "Error POSTing to endpoint (HTTP 401)"))).toBe(true);
    expect(noteMcpToolFailure("chat-1", failed("Sentry", "MCP error -32000: Connection closed"))).toBe(false);
    expect(noteMcpToolFailure("chat-1", failed("Linear", "Issue not found"))).toBe(false);
    expect(listPendingMcpChatNotices("chat-1")).toEqual([
      expect.objectContaining({ serverKey: "Sentry", reason: "sign-in-needed", payload: { serverName: "Sentry" } }),
    ]);
    expect(listPendingMcpChatNotices("chat-2")).toEqual([]);
    expect(noteMcpToolFailure("chat-2", failed("Sentry", "MCP error -32000: Connection closed"))).toBe(true);
    expect(listPendingMcpChatNotices("chat-2")).toEqual([expect.objectContaining({ reason: "failed" })]);
  });

  it("says a server left with the account or organization, not that it was removed (D91)", () => {
    freshDb();
    expect(noteMcpToolFailure("chat-1", failed("Linear", "MCP error -32603: Linear stopped because your account or organization changed. Start a new chat to use it."))).toBe(true);
    expect(listPendingMcpChatNotices("chat-1")).toEqual([
      expect.objectContaining({ serverKey: "Linear", reason: "account-changed", payload: { serverName: "Linear" } }),
    ]);
  });

  it("names a removed This computer server with the id Undo restores", () => {
    freshDb();
    const linear = insertMcpServer({ name: "Linear", transport: "http", url: "https://mcp.example.test/mcp", source: "added" });
    softDeleteMcpServer(linear.id);
    expect(noteMcpToolFailure("chat-1", failed("Linear", "MCP error -32603: unknown tool: Linear__create_issue"))).toBe(true);
    expect(listPendingMcpChatNotices("chat-1")).toEqual([
      expect.objectContaining({ serverKey: "Linear", reason: "removed", payload: { serverName: "Linear", restoreId: linear.id } }),
    ]);
  });

  it("tells a header server's rejected API key from a sign-in (B8)", () => {
    freshDb();
    expect(noteMcpToolFailure("chat-1", failed("Sentry", "MCP error -32603: Sentry's API key was rejected. Update it in Zeros, then try again."))).toBe(true);
    expect(listPendingMcpChatNotices("chat-1")).toEqual([
      expect.objectContaining({ serverKey: "Sentry", reason: "key-rejected", payload: { serverName: "Sentry" } }),
    ]);
  });

  it("names a server as the chat's Tools list does, and finds a renamed This computer server to add back (B9)", () => {
    freshDb();
    const linear = insertMcpServer({ name: "Linear", transport: "http", url: "https://mcp.example.test/mcp", source: "added" });
    softDeleteMcpServer(linear.id);
    // Both run (D49): This computer's Linear runs as Linear-this-computer, the
    // organization's as Linear-acme.
    const names = (serverKey: string) => serverKey === "Linear-this-computer" ? { label: "Linear · This computer", localName: "Linear" }
      : serverKey === "Linear-acme" ? { label: "Linear · Acme", serverId: "srv_linear" } : undefined;
    expect(noteMcpToolFailure("chat-1", failed("Linear-acme", "MCP error -32000: Connection closed"), names)).toBe(true);
    expect(noteMcpToolFailure("chat-1", failed("Linear-this-computer", "MCP error -32603: unknown tool: Linear-this-computer__create_issue"), names)).toBe(true);
    expect(listPendingMcpChatNotices("chat-1")).toEqual(expect.arrayContaining([
      expect.objectContaining({ serverKey: "Linear-acme", reason: "failed", payload: { serverName: "Linear · Acme", serverId: "srv_linear" } }),
      expect.objectContaining({ serverKey: "Linear-this-computer", reason: "removed", payload: { serverName: "Linear", restoreId: linear.id } }),
    ]));
    // A removed Zeros server under its generated name carries its id for Add back.
    expect(noteMcpToolFailure("chat-2", failed("Linear-acme", "MCP error -32603: unknown tool: Linear-acme__create_issue"), names)).toBe(true);
    expect(listPendingMcpChatNotices("chat-2")).toEqual([
      expect.objectContaining({ serverKey: "Linear-acme", reason: "removed", payload: { serverName: "Linear · Acme", serverId: "srv_linear" } }),
    ]);
  });

  it("treats a gateway's unknown tool as removed only when no This computer server keeps the name", () => {
    freshDb();
    insertMcpServer({ name: "Docs", transport: "http", url: "https://mcp.example.test/mcp", source: "added" });
    expect(noteMcpToolFailure("chat-1", failed("Docs", "MCP error -32603: unknown tool: Docs__search"))).toBe(false);
    // A provider's own "no such tool" says nothing about who removed it.
    expect(noteMcpToolFailure("chat-1", failed("Acme_Wiki", "No such tool available: mcp__zeros-gateway__Acme_Wiki__read"))).toBe(false);
    expect(noteMcpToolFailure("chat-1", failed("Acme_Wiki", "MCP error -32603: unknown tool: Acme_Wiki__read"))).toBe(true);
    expect(listPendingMcpChatNotices("chat-1")).toEqual([
      expect.objectContaining({ serverKey: "Acme_Wiki", reason: "removed", payload: { serverName: "Acme_Wiki" } }),
    ]);
  });
});

describe("mcp.chatNotices ops", () => {
  it("lists a chat's waiting notices on this device only, and an ack keeps them from coming back", async () => {
    freshDb();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-mcp-notices-root-"));
    dirs.push(root);
    const service = new WorkspaceService(root);
    noteMcpToolFailure("chat-1", failed("Sentry", "HTTP 401"));
    await expect(service.handle("mcp.chatNotices.list", { chatId: "chat-1" }, { remote: true, hostLocalResources: true })).rejects.toThrow("this device");
    await expect(service.handle("mcp.chatNotices.list", { chatId: "chat-1" }, { hostLocalResources: false })).rejects.toThrow("this device");
    await expect(service.handle("mcp.chatNotices.list", { chatId: "chat-1" }, { hostLocalResources: true })).resolves
      .toEqual({ notices: [expect.objectContaining({ serverKey: "Sentry", reason: "sign-in-needed" })] });
    await expect(service.handle("mcp.chatNotices.ack", { chatId: "chat-1", keys: [{ serverKey: "Sentry", reason: "sign-in-needed" }] }, { hostLocalResources: true }))
      .resolves.toEqual({ acked: 1 });
    await expect(service.handle("mcp.chatNotices.list", { chatId: "chat-1" }, { hostLocalResources: true })).resolves.toEqual({ notices: [] });
    expect(noteMcpToolFailure("chat-1", failed("Sentry", "HTTP 401"))).toBe(false);
  });
});

describe("Retry on a Local chat's toast (C5)", () => {
  /** A gateway as Retry sees it: the servers it fronts and its reconnect. */
  function gateway(...names: string[]) {
    const calls: number[] = [];
    return { backends: names.map((name) => ({ name })), reconnect: async () => { calls.push(1); }, calls };
  }

  it("reconnects every gateway fronting the failed server, whatever its placement", async () => {
    // This computer (the app-wide gateway), a project's own servers, and a
    // workspace's organization and Myself servers, one renamed beside a This computer copy (D21).
    const thisComputer = gateway("Linear", "Figma");
    const project = gateway("Docs");
    const organization = gateway("Sentry", "Linear-acme-inc");
    expect(await retryMcpChatServer([thisComputer, project, organization], "Sentry")).toBe(true);
    expect([thisComputer.calls.length, project.calls.length, organization.calls.length]).toEqual([0, 0, 1]);
    expect(await retryMcpChatServer([thisComputer, project, organization], "Linear-acme-inc")).toBe(true);
    expect(organization.calls.length).toBe(2);
    expect(thisComputer.calls.length).toBe(0);
    // A key is the gateway's own: "Acme Wiki" fronts as Acme_Wiki.
    const wiki = gateway("Acme Wiki");
    expect(await retryMcpChatServer([wiki], "Acme_Wiki")).toBe(true);
    expect(await retryMcpChatServer([thisComputer], "Gone")).toBe(false);
    expect(thisComputer.calls.length).toBe(0);
  });

  it("is an op of this device only, and finds the engine's gateways", async () => {
    freshDb();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-mcp-retry-"));
    dirs.push(root);
    const service = new WorkspaceService(root);
    const organization = gateway("Sentry");
    service.setMcpGateways(async () => [gateway("Linear"), organization] as never);
    await expect(service.handle("mcp.chatNotices.retry", { serverKey: "Sentry" }, { remote: true, hostLocalResources: true })).rejects.toThrow("this device");
    await expect(service.handle("mcp.chatNotices.retry", { serverKey: "Sentry" }, { hostLocalResources: true })).resolves.toEqual({ retried: true });
    expect(organization.calls.length).toBe(1);
    await expect(service.handle("mcp.chatNotices.retry", { serverKey: "Gone" }, { hostLocalResources: true })).resolves.toEqual({ retried: false });
    await expect(service.handle("mcp.chatNotices.retry", { serverKey: "" }, { hostLocalResources: true })).rejects.toThrow();
  });
});

/** OpenCode 2.4.4's `execute` result when an MCP call inside its script failed
 * (captured from `opencode acp`): the script itself reports completed. */
function openCodeScript(text: string, status = "completed") {
  return {
    toolKind: "other",
    status,
    title: "execute",
    content: [{ type: "content", content: { type: "text", text } }],
    rawOutput: { metadata: { toolCalls: [{ tool: "zeros-gateway.Linear__list_issues", status: "error" }], error: true } },
  };
}

describe("noteMcpToolFailure for script tools", () => {
  it("records each failed MCP call an OpenCode script reports, by the server the gateway fronts", () => {
    freshDb();
    const text = [
      'Error: MCP tool "Linear__list_issues" on server "zeros-gateway" failed: MCP error -32603: Linear needs sign-in. Sign in to it in Zeros, then try again.',
      "    at <program>:2:19",
      "",
      'Failed call: zeros-gateway.Linear__list_issues({})',
      'Error: MCP tool "query" on server "Sentry" failed: MCP error -32001: Request timed out',
      // Through a Zeros per-server route (mcp_gateway_all on), as the Mac pass saw it.
      'Error: MCP tool "whoami" on server "fixture-http" failed: MCP error -32603: Zeros could not reach this MCP server. Check its settings, then try again.',
      // Straight to the server (flag off).
      'Error: MCP tool "whoami" on server "fixture-cmd" failed: ECONNREFUSED',
    ].join("\n");
    expect(noteMcpToolFailure("chat-1", openCodeScript(text))).toBe(true);
    expect(listPendingMcpChatNotices("chat-1")).toEqual(expect.arrayContaining([
      expect.objectContaining({ serverKey: "Linear", reason: "sign-in-needed" }),
      expect.objectContaining({ serverKey: "Sentry", reason: "failed" }),
      expect.objectContaining({ serverKey: "fixture-http", reason: "failed" }),
      expect.objectContaining({ serverKey: "fixture-cmd", reason: "failed" }),
    ]));
    // Once per server per chat.
    expect(noteMcpToolFailure("chat-1", openCodeScript(text))).toBe(false);
  });

  it("reads OpenCode's other failure texts (B6)", () => {
    freshDb();
    const text = [
      'Error: MCP tool "search" on client "Docs" failed: MCP error -32000: Connection closed',
      'Error: MCP server "Figma" needs authentication: invalid_grant. Sign in from /mcps.',
      'Error: MCP server "Sentry" lost its connection: socket hang up. It reconnects on the next call; try again shortly.',
      'Error: MCP server "Notes" is not connected: fetch failed. Reconnect it from /mcps.',
      'Error: MCP server "Drafts" is not connected.',
      // Its own setup, not a server Zeros gave it that failed.
      'Error: MCP server "Wiki" is disabled.',
      'Error: MCP server "Ghost" is not available',
    ].join("\n");
    expect(noteMcpToolFailure("chat-1", openCodeScript(text, "failed"))).toBe(true);
    const pending = listPendingMcpChatNotices("chat-1").map(({ serverKey, reason }) => `${serverKey}:${reason}`).sort();
    expect(pending).toEqual(["Docs:failed", "Drafts:failed", "Figma:sign-in-needed", "Notes:failed", "Sentry:failed"]);
  });

  it("names the servers behind Zeros' gateway when OpenCode has no connection to the gateway (B6)", () => {
    freshDb();
    const tool = {
      ...openCodeScript('Error: MCP server "zeros-gateway" is not connected: fetch failed. Reconnect it from /mcps.', "failed"),
      // The script's calls: only the ones that failed name a server.
      rawOutput: { metadata: { error: true, toolCalls: [
        { tool: "zeros-gateway.Linear__list_issues", status: "error" },
        { tool: "zeros-gateway.Figma__get_file", status: "completed" },
        { tool: "Docs.search", status: "error" },
      ] } },
    };
    expect(noteMcpToolFailure("chat-1", tool)).toBe(true);
    expect(listPendingMcpChatNotices("chat-1")).toEqual([expect.objectContaining({ serverKey: "Linear", reason: "failed" })]);
  });

  it("ignores a script whose MCP call answered with the tool's own error, and a running script", () => {
    freshDb();
    expect(noteMcpToolFailure("chat-1", openCodeScript('Error: MCP tool "get_issue" on server "Linear" failed: Issue ZER-9 not found'))).toBe(false);
    expect(noteMcpToolFailure("chat-1", openCodeScript('Error: MCP tool "q" on server "Sentry" failed: Request timed out', "in_progress"))).toBe(false);
    expect(noteMcpToolFailure("chat-1", openCodeScript("Error: x is not defined"))).toBe(false);
    expect(listPendingMcpChatNotices("chat-1")).toEqual([]);
  });
});
