import { describe, expect, it } from "vitest";

import { configuredMcpServerUrl, materializeMcpServerRegistration } from "../mcp-registration";

describe("materializeMcpServerRegistration", () => {
  it("resolves engine-owned HTTP headers from the exact session environment", () => {
    expect(
      materializeMcpServerRegistration(
        {
          name: "draft_api",
          transport: "http",
          url: "http://127.0.0.1:43123/mcp",
          headers: { "X-Protocol": "1" },
          headersFromEnv: {
            Authorization: "ZEROS_DESIGN_AGENT_CAPABILITY",
          },
        },
        { ZEROS_DESIGN_AGENT_CAPABILITY: "opaque-secret" },
      ),
    ).toEqual({
      name: "draft_api",
      transport: "http",
      url: "http://127.0.0.1:43123/mcp",
      headers: { Authorization: "opaque-secret", "X-Protocol": "1" },
    });
  });

  it("keeps the server's tool deadline when it resolves credentials", () => {
    expect(
      materializeMcpServerRegistration(
        {
          name: "zeros_local",
          transport: "http",
          url: "http://127.0.0.1:43127/mcp",
          headersFromEnv: { Authorization: "ZEROS_LOCAL_TOOLS_CAPABILITY" },
          toolTimeoutSec: 660,
          defaultToolsApproval: "approve",
        },
        { ZEROS_LOCAL_TOOLS_CAPABILITY: "Bearer opaque" },
      ),
    ).toEqual({
      name: "zeros_local",
      transport: "http",
      url: "http://127.0.0.1:43127/mcp",
      headers: { Authorization: "Bearer opaque" },
      toolTimeoutSec: 660,
      defaultToolsApproval: "approve",
    });
  });

  it("fails closed when a referenced secret is missing", () => {
    expect(() =>
      materializeMcpServerRegistration(
        {
          name: "draft_api",
          transport: "http",
          url: "http://127.0.0.1:43123/mcp",
          headersFromEnv: { Authorization: "MISSING_SECRET" },
        },
        {},
      ),
    ).toThrow(/missing its required session credential/i);
  });
});

describe("configuredMcpServerUrl", () => {
  const figma = { name: "Figma", transport: "http" as const, url: "https://mcp.figma.com/mcp" };
  it("finds the configured address of the server that asked, by its name or its Codex name", () => {
    expect(configuredMcpServerUrl([figma], "Figma")).toBe("https://mcp.figma.com/mcp");
    const spaced = { ...figma, name: "Figma files" };
    expect(configuredMcpServerUrl([spaced], "Figma_files")).toBe("https://mcp.figma.com/mcp");
    expect(configuredMcpServerUrl([spaced, { ...figma, name: "Figma_files", url: "https://other.example/mcp" }], "Figma_files"))
      .toBe("https://other.example/mcp");
  });

  it("uses a gateway route's own server, never the route's loopback address", () => {
    const routed = { name: "Figma", transport: "http" as const, url: "http://127.0.0.1:4100/mcp/r/abc", zerosRoute: true as const, direct: figma };
    expect(configuredMcpServerUrl([routed], "Figma")).toBe("https://mcp.figma.com/mcp");
    const command = { name: "Postgres", transport: "stdio" as const, command: "npx" };
    expect(configuredMcpServerUrl([{ ...routed, name: "Postgres", direct: command }], "Postgres")).toBeUndefined();
    expect(configuredMcpServerUrl([command], "Postgres")).toBeUndefined();
    expect(configuredMcpServerUrl([figma], "Linear")).toBeUndefined();
    expect(configuredMcpServerUrl([figma], undefined)).toBeUndefined();
  });
});
