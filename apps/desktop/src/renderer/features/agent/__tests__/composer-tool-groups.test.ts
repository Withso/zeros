import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { SessionToolInventoryEntry } from "@zeros/protocol/agent-extensions";
import { ComposerToolGroups, countedMcpServers } from "../composer-tool-groups";

// Keep the disclosure open for static status assertions; the browser smoke
// covers its actual controls, focus, and retry behavior.
vi.mock("../../../shared/ui/primitives/elements/collapsible", () => ({
  Collapsible: ({ children }: { children: React.ReactNode }) => children,
  CollapsibleTrigger: ({ children }: { children: React.ReactNode }) => children,
  CollapsibleContent: ({ children }: { children: React.ReactNode }) => children,
}));

const render = (status: SessionToolInventoryEntry["status"], canAuthenticate = true, authBusy: string | null = null) =>
  renderToStaticMarkup(createElement(ComposerToolGroups, {
    snapshot: { state: "ready", entries: [], groups: [{ kind: "mcp", state: "ready", entries: [{ id: "linear", name: "linear", status, canAuthenticate }] }] },
    authBusy, onAuthenticate: () => {},
  }));

describe("MCP sign-in rows", () => {
  it("shows Opening until the latest native attempt completes", () => {
    const html = render("connecting");
    expect(html).toContain("Opening…");
    expect(html).toContain("disabled");
    expect(html).not.toContain("lucide-loader-circle");
  });

  it("keeps a failed sign-in visible with Sign in to retry (Cust-MCP-Chat #3)", () => {
    const html = render("error");
    expect(html).toContain('aria-label="Sign in to linear"');
    expect(html).toContain(">Sign-in failed<");
    expect(html).toContain(">Sign in<");
    expect(html).toContain("bg-yellow-text");
  });

  it("offers Sign in before the first sign-in, Opening while it runs, and status words otherwise", () => {
    expect(render("needs-auth")).toContain(">Needs sign-in<");
    expect(render("needs-auth")).toContain(">Sign in<");
    expect(render("needs-auth", true, "linear")).toContain("Opening…");
    expect(render("connected", false)).toContain(">Connected<");
    expect(render("connecting", false)).toContain(">Connecting<");
    expect(render("deferred", false)).toContain(">Starts with this chat<");
    expect(render("error", false)).toContain(">Couldn’t connect<");
    expect(render("error", false)).not.toContain("Sign in");
  });

  it("lists the servers flat under the chat's heading, with logos and tool counts", () => {
    const html = renderToStaticMarkup(createElement(ComposerToolGroups, {
      snapshot: { state: "ready", entries: [], groups: [{ kind: "mcp", state: "ready", entries: [
        { id: "linear", name: "linear", status: "connected", toolCount: 24 },
        { id: "docs", name: "docs", status: "connected", toolCount: 1 },
        { id: "stale", name: "stale", status: "unverified", toolCount: 4 },
      ] }] },
      authBusy: null, onAuthenticate: () => {},
    }));
    expect(html).toContain('aria-label="MCP servers in this chat"');
    expect(html).not.toContain("MCPs");
    expect(html.match(/data-tool-count=""/g)).toHaveLength(2);
    expect(html).toContain(">24 tools<");
    expect(html).toContain(">1 tool<");
    expect(html).toContain(">Not verified<");
    expect(html.match(/data-mcp-letter-tile|data-mcp-logo/g)?.length).toBe(3);
  });
  it("lists a server off for this repository without counting it or offering a sign-in (U6)", () => {
    const entries = [
      { id: "linear", name: "Linear", status: "connected", toolCount: 24 },
      { id: "excluded:notion", name: "Notion", status: "excluded", canAuthenticate: true },
    ] as const;
    const html = renderToStaticMarkup(createElement(ComposerToolGroups, {
      snapshot: { state: "ready", entries: [], groups: [{ kind: "mcp", state: "ready", entries: [...entries] }] },
      authBusy: null, onAuthenticate: () => {},
    }));
    expect(html).toContain(">Off for this repository<");
    expect(html).not.toContain("Sign in to Notion");
    expect(countedMcpServers(entries)).toBe(1);
  });

  it("lists the agent's own servers after Zeros' ones, marked local", () => {
    const html = renderToStaticMarkup(createElement(ComposerToolGroups, {
      snapshot: { state: "ready", entries: [], groups: [{ kind: "mcp", state: "ready", entries: [
        { id: "repo-tools", name: "repo-tools", status: "connected", toolCount: 4, source: "local" },
        { id: "calendar", name: "Calendar", status: "connected", toolCount: 4 },
      ] }] },
      authBusy: null, onAuthenticate: () => {},
    }));
    expect(html.indexOf("Calendar")).toBeLessThan(html.indexOf("repo-tools"));
    expect(html).toContain(">local · 4 tools<");
  });
  it("does not apply an MCP attempt to a plugin or app with the same id", () => {
    const html = renderToStaticMarkup(createElement(ComposerToolGroups, {
      snapshot: { state: "ready", entries: [], groups: [
        { kind: "plugins", state: "ready", entries: [{ id: "linear", name: "Linear plugin", status: "enabled" }] },
        { kind: "apps", state: "ready", entries: [{ id: "linear", name: "Linear app", status: "available" }] },
        { kind: "mcp", state: "ready", entries: [{ id: "linear", name: "linear", status: "needs-auth", canAuthenticate: true }] },
      ] }, authBusy: "linear", authFailed: "linear", onAuthenticate: () => {},
    }));
    expect(html.match(/Opening…/g)).toHaveLength(1);
    expect(html).toContain('aria-label="Enabled"');
    expect(html).toContain('aria-label="Available"');
  });
});

describe("same-named MCP servers", () => {
  it("shows the owner's name instead of a scope once owners tell them apart", () => {
    const html = renderToStaticMarkup(createElement(ComposerToolGroups, {
      snapshot: { state: "ready", entries: [], groups: [{ kind: "mcp", state: "ready", entries: [
        { id: "Linear_a", name: "Linear", status: "connected" }, { id: "Linear_b", name: "Linear", status: "connected" }] }] },
      authBusy: null, onAuthenticate: () => {}, displayNames: new Map([["Linear_b", "Linear · Acme"]]),
    }));
    expect(html).toContain("Linear · Acme");
    expect(html).not.toContain("(Thread)");
    // Cust-MCP-Edit-flows #4: yours and the organization's, each with its own status.
    expect(html).toContain(">yours · Connected<");
    expect(html).toContain(">shared · Connected<");
  });

  it("shows a server's label instead of the generated name it runs under (D21, D49)", () => {
    const html = renderToStaticMarkup(createElement(ComposerToolGroups, {
      snapshot: { state: "ready", entries: [], groups: [{ kind: "mcp", state: "ready", entries: [
        { id: "linear", name: "linear", status: "connected" },
        { id: "linear-this-computer", name: "linear-this-computer", status: "connected", label: "linear · This computer" }] }] },
      authBusy: null, onAuthenticate: () => {},
    }));
    expect(html).toContain("linear · This computer");
    expect(html).not.toContain(">linear-this-computer<");
    expect(html).not.toContain("shared ·");
  });
});

describe("MCP server order (Cust-MCP-Chat #3, Edit-flows #4)", () => {
  const order = (entries: SessionToolInventoryEntry[], extra: { displayNames?: Map<string, string>; customizeOrder?: Map<string, number> } = {}) => {
    const html = renderToStaticMarkup(createElement(ComposerToolGroups, {
      snapshot: { state: "ready", entries: [], groups: [{ kind: "mcp", state: "ready", entries }] }, authBusy: null, onAuthenticate: () => {}, ...extra,
    }));
    return [...html.matchAll(/data-tool-id="([^"]+)"/g)].map((match) => match[1]);
  };

  it("lists working servers first, then those that start with the chat, connect, need attention, and are off, each in Customize order", () => {
    // The inventory comes sorted by name.
    expect(order([
      { id: "figma", name: "Figma", status: "error", canAuthenticate: true },
      { id: "github", name: "GitHub", status: "connected", toolCount: 41 },
      { id: "linear", name: "Linear", status: "connected", toolCount: 24 },
      { id: "notion", name: "Notion", status: "excluded" },
      { id: "postgres", name: "Postgres", status: "deferred" },
      { id: "sentry", name: "Sentry", status: "connecting" },
    ], { customizeOrder: new Map([["linear", 0], ["github", 1], ["sentry", 2], ["figma", 3], ["notion", 4]]) }))
      .toEqual(["linear", "github", "postgres", "sentry", "figma", "notion"]);
  });

  it("keeps a server's copies together, yours first, at the place of the first in Customize", () => {
    expect(order([
      { id: "github", name: "GitHub", status: "connected", toolCount: 41 },
      { id: "linear-a", name: "Linear", status: "connected", toolCount: 24 },
      { id: "linear-b", name: "Linear", status: "connected", toolCount: 24 },
    ], { displayNames: new Map([["linear-b", "Linear · Acme"]]), customizeOrder: new Map([["linear-b", 0], ["github", 1], ["linear-a", 2]]) }))
      .toEqual(["linear-a", "linear-b", "github"]);
  });

  it("orders by name within a state where Customize's order is unknown, the agent's own servers last", () => {
    expect(order([
      { id: "repo-tools", name: "repo-tools", status: "connected", source: "local" },
      { id: "linear", name: "Linear", status: "connected" },
      { id: "github", name: "GitHub", status: "connected" },
      { id: "docs", name: "docs", status: "disabled" },
    ])).toEqual(["github", "linear", "repo-tools", "docs"]);
  });
});
