import { describe, expect, it } from "vitest";

import { macOnlyCommandPath, mcpMacOnlyCommand } from "../../../../../shared/mcp-mac-only-command";

describe("a command server only this Mac can run (D77)", () => {
  it.each([
    "/usr/local/bin/server", "~/bin/server", "~", "./server", "../tools/server", ".", "..", "bin/server",
    "C:\\tools\\server.exe", "c:/tools/server.exe", "D:server.exe", "\\\\host\\share\\server.exe", "$HOME/bin/server", "  ./server  ",
  ])("treats %s as a file on this Mac", (command) => {
    expect(macOnlyCommandPath(command)).toBe(true);
    expect(mcpMacOnlyCommand({ transport: "stdio", command })).toBe("command");
  });

  it.each(["npx", "uvx", "node", "docker", "python", "python3", "bunx", "deno", ""])("lets the bare command %j move", (command) => {
    expect(macOnlyCommandPath(command)).toBe(false);
    expect(mcpMacOnlyCommand({ transport: "stdio", command })).toBeNull();
  });

  it("keeps a server with a working folder here, and names the command first", () => {
    expect(mcpMacOnlyCommand({ transport: "stdio", command: "npx", cwd: "/Users/me/app" })).toBe("cwd");
    expect(mcpMacOnlyCommand({ transport: "stdio", command: "npx", cwd: "app" })).toBe("cwd");
    expect(mcpMacOnlyCommand({ transport: "stdio", command: "npx", cwd: "  " })).toBeNull();
    expect(mcpMacOnlyCommand({ transport: "stdio", command: "./server", cwd: "/Users/me/app" })).toBe("command");
    // Settings entries without a transport are command servers.
    expect(mcpMacOnlyCommand({ command: "/bin/server" })).toBe("command");
  });

  it("never applies to remote servers", () => {
    expect(mcpMacOnlyCommand({ transport: "http", command: "/bin/server", cwd: "/tmp" })).toBeNull();
    expect(mcpMacOnlyCommand({ transport: "sse", command: "./server" })).toBeNull();
  });
});
