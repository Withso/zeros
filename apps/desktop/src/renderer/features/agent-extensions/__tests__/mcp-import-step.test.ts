// @vitest-environment jsdom
// Import from other tools as a step of the Add drawer (Cust-MCP-Add-flows #4):
// a group per tool with its count, a box per server, servers already here
// greyed, a free name when a clashing one is ticked, and "Import N".
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SideDrawer } from "../../../shared/ui/primitives/side-drawer";
import type { DiscoveredMcpSourceWire } from "../../../platform/bridge/workspace-bridge";
import { freeImportName, importRowHint, McpImportStep } from "../customize/mcp-import-step";

const state = vi.hoisted(() => ({
  sources: null as DiscoveredMcpSourceWire[] | null,
  selected: new Set<string>(),
  names: {} as Record<string, string>,
  existing: new Set<string>(),
  existingServers: [] as Record<string, unknown>[],
  handleImport: (() => {}) as () => void,
}));

vi.mock("../mcp-import-dialog", () => ({
  importKeyOf: (source: string, name: string) => `${source}\u0000${name}`,
  useMcpImport: () => ({
    sources: state.sources,
    hasAny: !!state.sources?.some((source) => source.servers.length),
    importError: null,
    recovery: { error: null },
    retry: async () => {},
    refreshSettings: () => {},
    selected: state.selected,
    toggle: (key: string) => { if (state.selected.has(key)) state.selected.delete(key); else state.selected.add(key); rerender(); },
    imported: new Set<string>(),
    existingNames: state.existing,
    existingServers: state.existingServers,
    nameErrors: new Map<string, string>(),
    names: state.names,
    setNames: (next: (prior: Record<string, string>) => Record<string, string>) => { state.names = next(state.names); rerender(); },
    busy: false,
    loading: false,
    selectedCount: state.selected.size,
    canImport: state.selected.size > 0,
    handleImport: () => state.handleImport(),
  }),
}));

let host: HTMLDivElement;
let root: Root;
const onBack = vi.fn();
const onDone = vi.fn();
const tree = () => createElement(SideDrawer, { open: true, mode: "side", onClose: () => {} }, createElement(McpImportStep, { onBack, onDone }));
let rerender = () => {};
const render = () => act(async () => root.render(tree()));
const button = (name: string) => [...host.querySelectorAll("button")].find((node) => node.textContent?.trim() === name);
const box = (label: string) => host.querySelector<HTMLElement>(`[aria-label='${label}']`);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.sources = [
    { source: "cursor", label: "Cursor", path: "~/.cursor/mcp.json", exists: true, servers: [
      { name: "linear", transport: "http", url: "https://mcp.linear.app/sse", oauth: {} },
      { name: "files", transport: "stdio", command: "npx" },
    ] },
    { source: "claude", label: "Claude Code", path: "~/.claude.json", exists: true, servers: [] },
  ] as DiscoveredMcpSourceWire[];
  state.selected = new Set();
  state.names = {};
  state.existing = new Set(["files"]);
  state.existingServers = [{ name: "files", transport: "stdio", command: "npx" }];
  onBack.mockClear(); onDone.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  rerender = () => root.render(tree());
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("the import step", () => {
  it("groups servers by tool with a count and skips empty tools", async () => {
    await render();
    expect(host.querySelector("h2")!.textContent).toBe("Import from other tools");
    const group = host.querySelector("section[aria-label='Cursor']")!;
    expect(group.querySelector("h3")!.textContent).toBe("Cursor2");
    expect(host.querySelector("section[aria-label='Claude Code']")).toBeNull();
    expect(group.textContent).toContain("mcp.linear.app/sse · Sign in");
    expect(group.textContent).toContain("Already added");
    expect(host.textContent).toContain("Imported servers go to This computer; API keys stay in this computer’s Keychain.");
  });

  it("says when a server by that name here points at another URL, and why it gets a new name (Cust-MCP-Add-flows #4)", async () => {
    state.existing = new Set(["files", "linear"]);
    state.existingServers = [...state.existingServers, { name: "linear", transport: "http", url: "https://linear.example.dev/mcp", auth: "oauth" }];
    await render();
    const group = host.querySelector("section[aria-label='Cursor']")!;
    expect(group.textContent).toContain("mcp.linear.app/sse · other URL");
    expect(group.textContent).toContain("Already added");
    await act(async () => box("Import linear from Cursor")!.click());
    expect(host.querySelector<HTMLInputElement>("input[aria-label='Import name for linear from Cursor']")!.value).toBe("linear-2");
    expect(host.textContent).toContain("This Linear points at another URL and its name is in use, so it gets a new name. Imported servers go to This computer; API keys stay in this computer’s Keychain.");
    expect(host.textContent).not.toContain("A name already in use gets a new one.");
  });

  it("gives a clashing server a free name when ticked, and counts the pick", async () => {
    await render();
    await act(async () => box("Import files from Cursor")!.click());
    expect(host.querySelector<HTMLInputElement>("input[aria-label='Import name for files from Cursor']")!.value).toBe("files-2");
    expect(button("Import 1")).toBeDefined();
    expect(host.textContent).toContain("A name already in use gets a new one.");
  });

  it("goes back and cancels", async () => {
    await render();
    await act(async () => host.querySelector<HTMLButtonElement>("button[aria-label='Back']")!.click());
    expect(onBack).toHaveBeenCalledOnce();
    await act(async () => button("Cancel")!.click());
    expect(onDone).toHaveBeenCalledOnce();
  });
});

describe("import helpers", () => {
  it("describes a row and finds a free name", () => {
    expect(importRowHint({ name: "a", transport: "stdio", command: "uvx" })).toBe("uvx · Command");
    expect(importRowHint({ name: "b", transport: "http", url: "https://x.dev/mcp", headers: { Authorization: "x" } })).toBe("x.dev/mcp · API key");
    expect(importRowHint({ name: "c", transport: "sse", url: "http://localhost:3000/sse" })).toBe("localhost:3000/sse · No sign-in");
    expect(freeImportName("files", new Set(["files", "files-2"]))).toBe("files-3");
  });
});
