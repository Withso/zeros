import { describe, expect, it } from "vitest";
import { mcpServerOrigin, mcpToolAskTitle } from "../mcp-tool-ask";

describe("the Ask card's title (Cust-MCP-Chat #1)", () => {
  it("reads a tool that starts with a verb as the action", () => {
    expect(mcpToolAskTitle("Linear", "Create issue")).toBe("Linear wants to create an issue");
    expect(mcpToolAskTitle("Linear", "create_issue")).toBe("Linear wants to create an issue");
    expect(mcpToolAskTitle("GitHub", "createPullRequest")).toBe("GitHub wants to create a pull request");
    expect(mcpToolAskTitle("Figma", "Get file")).toBe("Figma wants to get a file");
    expect(mcpToolAskTitle("Slack", "Send message")).toBe("Slack wants to send a message");
    expect(mcpToolAskTitle("Linear", "Update issue")).toBe("Linear wants to update an issue");
    expect(mcpToolAskTitle("GitHub", "Create new branch")).toBe("GitHub wants to create a new branch");
    expect(mcpToolAskTitle("GitHub", "Merge PR")).toBe("GitHub wants to merge a PR");
  });

  it("leaves plurals, uncounted things, determiners and searches without an article", () => {
    expect(mcpToolAskTitle("Linear", "List issues")).toBe("Linear wants to list issues");
    expect(mcpToolAskTitle("Linear", "Delete issues")).toBe("Linear wants to delete issues");
    expect(mcpToolAskTitle("Notion", "Search documentation")).toBe("Notion wants to search documentation");
    expect(mcpToolAskTitle("Postgres", "Read data")).toBe("Postgres wants to read data");
    expect(mcpToolAskTitle("Linear", "Get my issues")).toBe("Linear wants to get my issues");
    expect(mcpToolAskTitle("Linear", "Get the project")).toBe("Linear wants to get the project");
  });

  it("falls back to using the tool when it isn't a known action", () => {
    expect(mcpToolAskTitle("Postgres", "query")).toBe("Postgres wants to use query");
    expect(mcpToolAskTitle("Sentry", "Issue details")).toBe("Sentry wants to use Issue details");
    expect(mcpToolAskTitle("Docs", "docs_search")).toBe("Docs wants to use docs_search");
  });
});

describe("the Ask card's logo origin", () => {
  it("keeps only the scheme, host and port, never a path or query that can hold a key", () => {
    expect(mcpServerOrigin("https://mcp.linear.app/mcp/secret?key=1")).toBe("https://mcp.linear.app");
    expect(mcpServerOrigin("http://127.0.0.1:8080/mcp")).toBe("http://127.0.0.1:8080");
    expect(mcpServerOrigin("file:///etc/passwd")).toBeNull();
    expect(mcpServerOrigin("not a url")).toBeNull();
    expect(mcpServerOrigin(undefined)).toBeNull();
  });
});
