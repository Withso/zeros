import { expect, it } from "vitest";
import { cursorBlockedMcpMessage, cursorBlockedMcpReason, cursorBlockedMcpServers } from "../cursor-mcp-policy";

const blocked = Object.assign(new Error("Inline mcpServers were rejected by team MCP policy"), {
  name: "InlineMcpServersBlockedError",
  servers: [{ name: "linear", reason: "server_not_allowed", message: "Not allowed" }, { name: " ", reason: "x" }, { name: "github", reason: "server_not_allowed" }],
});

it("reads the blocked servers from the SDK error, a host copy, or a cause", () => {
  expect(cursorBlockedMcpServers(blocked)).toEqual([
    { name: "linear", reason: "server_not_allowed", message: "Not allowed" }, { name: "github", reason: "server_not_allowed" },
  ]);
  expect(cursorBlockedMcpServers({ message: "wrapped", cause: blocked })).toHaveLength(2);
  expect(cursorBlockedMcpServers(new Error("Inline mcpServers were rejected"))).toBeUndefined();
  expect(cursorBlockedMcpServers({ name: "InlineMcpServersBlockedError", servers: [] })).toBeUndefined();
});

it("names each server and what Retry does", () => {
  expect(cursorBlockedMcpMessage(cursorBlockedMcpServers(blocked)!, true)).toBe(
    "Your Cursor team blocks these MCP servers: linear and github (not on your team's allowlist). Retry sends without them; manage servers in Settings → Integrations.");
  expect(cursorBlockedMcpMessage([{ name: "a", message: "Remote MCP is off." }], false)).toBe(
    "Your Cursor team blocks this MCP server: a (Remote MCP is off). Manage servers in Settings → Integrations.");
});

it("trims a provider reason's trailing periods and whitespace in one pass", () => {
  expect(cursorBlockedMcpReason({ name: "linear", message: "Remote MCP is off. \n" })).toBe("Remote MCP is off");
  expect(cursorBlockedMcpReason({ name: "linear", message: `Off${"\t".repeat(50_000)}x` })).toMatch(/x$/);
  expect(cursorBlockedMcpReason({ name: "linear", message: " .. " })).toBe("blocked by your team's MCP policy");
});
