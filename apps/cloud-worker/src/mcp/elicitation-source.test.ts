import { describe, expect, it } from "vitest";
import type { QuestionRequest } from "@zeros/protocol/agent-events";
import type { RuntimeMcpServer } from "@zeros/protocol/cloud-v2-relay";
import { withMcpFormSource } from "./elicitation-source";

const id = "33333333-3333-4333-8333-333333333333";
const key = "Figma_33333333333343338333333333333333";
const figma: RuntimeMcpServer = { id, name: "Figma", transport: "http", url: "https://mcp.figma.com/mcp" };
const asked = (server?: string): QuestionRequest => ({
  sessionId: "s" as never, questionId: "q", nativeRequestId: "n", toolCallId: "mcp-elicitation:n", source: "native_rpc", blocking: true,
  questions: [], mcpForm: { ...(server ? { server } : {}), message: "Figma needs a file to open" },
});

describe("cloud MCP form source (Cust-MCP-Chat #4)", () => {
  it("names the server and its site from the delivered configuration, never from the request", () => {
    const servers = new Map([[key, { id, name: "Figma" }]]);
    expect(withMcpFormSource(asked(key), servers, [figma]).mcpForm).toEqual({ server: "Figma", host: "figma.com", message: "Figma needs a file to open" });
  });

  it("keeps the name alone for a command server, and leaves anything else as it came", () => {
    const servers = new Map([[key, { id, name: "Figma" }]]);
    const command: RuntimeMcpServer = { id, name: "Figma", transport: "stdio", command: "npx", listen_url: "http://127.0.0.1:3845/mcp" };
    expect(withMcpFormSource(asked(key), servers, [command]).mcpForm).toEqual({ server: "Figma", message: "Figma needs a file to open" });
    const other = asked("Linear");
    expect(withMcpFormSource(other, servers, [figma])).toBe(other);
    const plain = { ...asked(key), mcpForm: undefined };
    expect(withMcpFormSource(plain, servers, [figma])).toBe(plain);
    expect(withMcpFormSource(asked(key), undefined, [figma]).mcpForm?.host).toBeUndefined();
  });
});
