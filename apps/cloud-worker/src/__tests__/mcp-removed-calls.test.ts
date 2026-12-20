import { describe, expect, it } from "vitest";
import { mcpCallServerId, mcpKeyName } from "../mcp/removed-calls";

const id = "44444444-4444-4444-8444-444444444444", key = `Old_docs_${id.replaceAll("-", "")}`;

describe("the Zeros server a cloud tool call names", () => {
  it.each([
    ["Claude's qualified title", { title: `mcp__${key}__search`, rawInput: { query: "x" } }],
    ["Codex's server", { title: "search", rawInput: { server: key, tool: "search", arguments: {} } }],
    // The cloud Cursor driver's row: a bare providerIdentifier and toolName, titled by the tool.
    ["Cursor's bare providerIdentifier", { title: "MCP search", rawInput: { providerIdentifier: key, toolName: "search", args: { query: "x" } } }],
    ["Cursor's qualified providerIdentifier", { title: "MCP search", rawInput: { providerIdentifier: `mcp__${key}__search`, toolName: "search" } }],
  ])("reads %s", (_shape, update) => {
    expect(mcpCallServerId(update)).toBe(id);
    expect(mcpKeyName(update, id)).toBe("Old docs");
  });

  it("names no server for a tool that isn't a Zeros server's", () => {
    expect(mcpCallServerId({ title: "MCP search", rawInput: { providerIdentifier: "linear", toolName: "search" } })).toBeUndefined();
    expect(mcpCallServerId({ title: "Read file", rawInput: { path: `/tmp/${key}` } })).toBeUndefined();
    expect(mcpCallServerId({ title: "MCP search", rawInput: { providerIdentifier: ` ${key}x`, toolName: "search" } })).toBeUndefined();
  });
});
