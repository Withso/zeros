// @vitest-environment jsdom
// The connection fields: editing a saved server keeps its type (Cust-MCP-Edit-flows #1).
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { connectionDraftFrom, McpConnectionForm } from "../customize/mcp-connection-form";
import { secureDraftFromServer } from "../mcp-server-model";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const value = connectionDraftFrom({ ...secureDraftFromServer({ name: "docs", type: "http", url: "https://docs.example/mcp" }), transport: "http" });

describe("the connection form", () => {
  it("offers Type for a new server", async () => {
    await act(async () => root.render(createElement(McpConnectionForm, { value, onChange: () => {} })));
    expect(host.querySelector("[aria-label='Server type']")).not.toBeNull();
  });

  it("keeps an existing server's type, without a Type control", async () => {
    await act(async () => root.render(createElement(McpConnectionForm, { value, onChange: () => {}, legacyTransport: "http" })));
    expect(host.querySelector("[aria-label='Server type']")).toBeNull();
    expect(host.textContent).not.toContain("Type");
    expect(host.querySelector<HTMLInputElement>("input[placeholder='https://mcp.example.com/mcp']")!.value).toBe("https://docs.example/mcp");
  });
});
