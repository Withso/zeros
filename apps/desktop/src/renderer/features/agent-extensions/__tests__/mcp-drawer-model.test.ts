import { describe, expect, it } from "vitest";

import { mcpRowIds, mcpServerMetadata } from "../customize/mcp-drawer-model";

describe("the MCP drawer's metadata", () => {
  it("ends with source, transport, address, availability and identifier", () => {
    expect(mcpServerMetadata({ name: "docs", transport: "http", url: "https://docs.example/mcp" }, "Added by you")).toEqual([
      { label: "Source", value: "Added by you" },
      { label: "Transport", value: "Streamable HTTP" },
      { label: "URL", value: "https://docs.example/mcp", mono: true },
      { label: "Available to", value: "This computer" },
      { label: "Identifier", value: "docs", mono: true },
    ]);
  });

  it("shows a command for STDIO servers", () => {
    const facts = mcpServerMetadata({ name: "fs", command: "npx", args: ["server", "--root", "."] }, "Managed");
    expect(facts[1]).toEqual({ label: "Transport", value: "STDIO" });
    expect(facts[2]).toEqual({ label: "Command", value: "npx server --root .", mono: true });
  });
});

describe("MCP row ids", () => {
  it("are names, disambiguated by occurrence, so removal above keeps an open row", () => {
    expect(mcpRowIds([{ name: "a" }, { name: "b" }, { name: "a" }], "user")).toEqual(["user:a", "user:b", "user:a~1"]);
    expect(mcpRowIds([{ name: "b" }, { name: "a" }], "user")).toEqual(["user:b", "user:a"]);
  });
});
