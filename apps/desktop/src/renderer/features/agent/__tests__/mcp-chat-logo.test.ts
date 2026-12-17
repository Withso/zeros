import { describe, expect, it } from "vitest";

import { mcpChatLogoServer } from "../mcp-chat-logo";
import { mcpLogoIdentity } from "../../agent-extensions/customize/mcp-logo-catalog";

describe("the chat's MCP logo descriptor", () => {
  it("reads a server known by its origin or its product name as remote, so a cached logo is found", () => {
    expect(mcpLogoIdentity(mcpChatLogoServer("Linear", "https://mcp.linear.app")).key).not.toBeNull();
    expect(mcpLogoIdentity(mcpChatLogoServer("Linear")).key).not.toBeNull();
    expect(mcpLogoIdentity(mcpChatLogoServer("linear")).key).toBe(mcpLogoIdentity(mcpChatLogoServer("Linear")).key);
  });

  it("keeps an unknown server without a URL as its letter", () => {
    const identity = mcpLogoIdentity(mcpChatLogoServer("Acme internal"));
    expect(identity.key).toBeNull();
    expect(identity.letter).toBe("A");
  });
});
