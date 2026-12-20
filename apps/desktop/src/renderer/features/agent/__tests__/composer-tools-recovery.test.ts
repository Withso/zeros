import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ localStatus: "connected", status: "connected", error: new Error("transient tool read") as Error | null, data: undefined as unknown }));
vi.mock("react", async original => ({ ...await original<typeof import("react")>(), useLayoutEffect: () => {} }));
vi.mock("../../../platform/bridge/use-bridge", () => ({
  useBridge: () => ({ status: state.localStatus }),
  useBridgeStatus: () => state.status,
}));
vi.mock("../../../state/use-cached-read", () => ({
  useCachedRead: (_cache: unknown, key: string | null) => ({ data: key ? state.data : undefined, error: state.error, loading: false, refreshing: false, refresh: () => {} }),
}));
vi.mock("../session-tools-cache", async original => {
  const actual = await original<typeof import("../session-tools-cache")>();
  const resource = { ...actual.createSessionToolsResource(async () => ({})), identity: () => "session", subscribe: () => () => {} };
  return { ...actual, sessionToolsResource: () => resource };
});
vi.mock("../../../shared/ui/primitives", async original => {
  const actual = await original<typeof import("../../../shared/ui/primitives")>();
  const content = ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children);
  return { ...actual, Popover: content, PopoverContent: content, PopoverTrigger: content, Tooltip: content };
});
import { ComposerTools } from "../composer-tools";

afterEach(() => { state.localStatus = state.status = "connected"; state.error = new Error("transient tool read"); state.data = undefined; });
const render = (workspaceId: string) => renderToStaticMarkup(React.createElement(ComposerTools, {
  agentId: "codex", sessionId: "session", workspaceId, concealed: false,
}));
it.each(["/personal/a", "/organization/a"])("does not flash a tools error for the first read in %s", folder => {
  expect(render(folder)).not.toContain("Could not load tools");
});
it("uses the cloud workspace connection when Local is still connecting", () => {
  state.localStatus = "connecting"; state.error = null;
  expect(render("cloud://org/workspace")).not.toContain("Connect to the workspace");
});
it("offers Manage in Customize for the chat's MCP servers when the chat can open it", () => {
  expect(render("/personal/a")).not.toContain("Manage in Customize");
  expect(renderToStaticMarkup(React.createElement(ComposerTools, {
    agentId: "codex", sessionId: "session", workspaceId: "/personal/a", concealed: false, onManageMcp: () => {},
  }))).toContain("Manage in Customize");
});
it("shows the tools trigger as the Customize icon alone, named Tools", () => {
  const trigger = /<button[^>]*data-composer-tools-trigger[^>]*>([\s\S]*?)<\/button>/.exec(render("/personal/a"));
  expect(trigger?.[0]).toContain('aria-label="Tools"');
  // The button holds the glyph alone: no "Tools" text and no count.
  expect(trigger?.[1]).toMatch(/^<svg [^>]*data-customize-icon=""[^>]*>(<path [^>]*><\/path>)+<\/svg>$/);
});
it("lists the chat's servers with no Refresh, as the frame does; the open list refreshes itself (Cust-MCP-Chat #3)", () => {
  state.error = null;
  state.data = { state: "ready", entries: [], groups: [{ kind: "mcp", state: "ready", entries: [{ id: "linear", name: "Linear", status: "connected", toolCount: 24 }] }] };
  const html = render("/personal/a");
  expect(html).toContain("MCP servers in this chat");
  expect(html).not.toContain('aria-label="Refresh tools"');
});
it("offers Refresh where there is something to retry", () => {
  state.error = null;
  state.data = { state: "ready", entries: [], groups: [] };
  expect(render("/personal/a")).toContain('aria-label="Refresh tools"');
  state.data = undefined;
  expect(renderToStaticMarkup(React.createElement(ComposerTools, {
    agentId: "codex", sessionId: "session", workspaceId: "/personal/a", concealed: false, preparationError: "The agent could not start. Refresh tools to retry.",
  }))).toContain('aria-label="Refresh tools"');
});
