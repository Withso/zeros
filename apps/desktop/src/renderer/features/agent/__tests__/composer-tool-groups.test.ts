import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { SessionToolInventoryEntry } from "@zeros/protocol/agent-extensions";
import { ComposerToolGroups } from "../composer-tool-groups";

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

  it("keeps failure visible as an accessible retry action", () => {
    const html = render("error");
    expect(html).toContain('aria-label="Authenticate linear"');
    expect(html).toContain('aria-label="Sign-in failed"');
    expect(html).toContain("lucide-x");
    expect(html).not.toContain(">Authenticate<");
  });

  it("preserves initial Authenticate, the request Opening state, and ordinary connection icons", () => {
    expect(render("needs-auth")).toContain(">Authenticate<");
    expect(render("needs-auth", true, "linear")).toContain("Opening…");
    expect(render("connected", false)).toContain('aria-label="Connected"');
    expect(render("connecting", false)).toContain("data-run-stream");
    expect(render("error", false)).toContain('aria-label="Error"');
  });
  it("shows a connected server's tool count before its status, and nothing when unknown", () => {
    const html = renderToStaticMarkup(createElement(ComposerToolGroups, {
      snapshot: { state: "ready", entries: [], groups: [{ kind: "mcp", state: "ready", entries: [
        { id: "linear", name: "linear", status: "connected", toolCount: 12 },
        { id: "docs", name: "docs", status: "connected" },
        { id: "stale", name: "stale", status: "unverified", toolCount: 4 },
      ] }] },
      authBusy: null, onAuthenticate: () => {},
    }));
    expect(html.match(/data-tool-count/g)).toHaveLength(1);
    expect(html).toMatch(/data-tool-count="">12<span class="sr-only"> tools<\/span><\/span><span role="img" aria-label="Connected"/);
  });
  it("lists a server off for this repository without counting it or offering a sign-in (U6)", () => {
    const html = renderToStaticMarkup(createElement(ComposerToolGroups, {
      snapshot: { state: "ready", entries: [], groups: [{ kind: "mcp", state: "ready", entries: [
        { id: "linear", name: "Linear", status: "connected", toolCount: 24 },
        { id: "excluded:notion", name: "Notion", status: "excluded", canAuthenticate: true },
      ] }] },
      authBusy: null, onAuthenticate: () => {},
    }));
    expect(html).toContain('aria-label="MCPs, 1"');
    expect(html).toContain('<span class="text-fg2 shrink-0">Off for this repository</span>');
    expect(html).not.toContain("Authenticate Notion");
  });
  it("says why a server without a sign-in action failed", () => {
    const html = renderToStaticMarkup(createElement(ComposerToolGroups, {
      snapshot: { state: "ready", entries: [], groups: [{ kind: "mcp", state: "ready", entries: [
        { id: "unavailable:listener", name: "listener", status: "error", detail: "The server exited before it started listening." },
      ] }] },
      authBusy: null, onAuthenticate: () => {},
    }));
    expect(html).toContain(">listener<");
    expect(html).toContain('aria-label="Error: The server exited before it started listening."');
    expect(html).not.toContain("Authenticate");
  });
  it("shows a connection the agent cannot verify as unknown, not failed", () => {
    const html = renderToStaticMarkup(createElement(ComposerToolGroups, {
      snapshot: { state: "unsupported", entries: [], groups: [{ kind: "mcp", state: "partial", entries: [
        { id: "linear", name: "linear", status: "unverified", detail: "Cursor does not report whether this server connected." },
      ] }] },
      authBusy: null, onAuthenticate: () => {},
    }));
    expect(html).toContain('aria-label="Not verified: Cursor does not report whether this server connected."');
    expect(html).toContain("lucide-circle-dashed");
    expect(html).not.toContain("lucide-x");
    expect(html).not.toContain("text-red-text");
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
  });
});
