import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { setZerosDbPathForTesting } from "../../db";
import { insertMcpServer, listPendingMcpChatNotices, softDeleteMcpServer } from "../../db/mcp-servers";
import { classifyMcpToolFailure, noteMcpToolFailure } from "../mcp-chat-notices";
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

  it("names a removed This computer server with the id Undo restores", () => {
    freshDb();
    const linear = insertMcpServer({ name: "Linear", transport: "http", url: "https://mcp.example.test/mcp", source: "added" });
    softDeleteMcpServer(linear.id);
    expect(noteMcpToolFailure("chat-1", failed("Linear", "MCP error -32603: unknown tool: Linear__create_issue"))).toBe(true);
    expect(listPendingMcpChatNotices("chat-1")).toEqual([
      expect.objectContaining({ serverKey: "Linear", reason: "removed", payload: { serverName: "Linear", restoreId: linear.id } }),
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
