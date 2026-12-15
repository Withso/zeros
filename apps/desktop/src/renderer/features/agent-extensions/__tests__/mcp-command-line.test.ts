import { describe, expect, it } from "vitest";
import { joinCommandLine, splitCommandLine } from "../customize/mcp-connection-form";

describe("the Command field (Cust-MCP-States #3)", () => {
  it("splits a pasted command as a shell would, without expanding anything", () => {
    expect(splitCommandLine("npx -y @playwright/mcp")).toEqual(["npx", "-y", "@playwright/mcp"]);
    expect(splitCommandLine(`uvx mcp-server-postgres "postgres://a b@host/db" '$HOME' a\\ b`)).toEqual(["uvx", "mcp-server-postgres", "postgres://a b@host/db", "$HOME", "a b"]);
    expect(splitCommandLine(`node "" x`)).toEqual(["node", "", "x"]);
    expect(splitCommandLine("  ")).toEqual([]);
  });

  it("joins words back so splitting returns them unchanged", () => {
    const words = ["/Applications/My App/bin/mcp", "--name", "it's", "", "plain"];
    expect(joinCommandLine(words)).toBe(`'/Applications/My App/bin/mcp' --name 'it'\\''s' '' plain`);
    expect(splitCommandLine(joinCommandLine(words))).toEqual(words);
  });
});
