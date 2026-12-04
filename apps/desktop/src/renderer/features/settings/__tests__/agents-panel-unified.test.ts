import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BridgeContext } from "../../../platform/bridge/use-bridge";
import type { RuntimeClient } from "../../../platform/bridge/ws-client";

const f = vi.hoisted(() => ({
  organization: null as null | { id: string; isPersonal: boolean },
  agents: [] as Array<{ id: string; name: string }>,
  terminalAgents: false,
  savedProvider: "codex",
  owner: "local",
  cloud: vi.fn(),
}));
vi.mock("../../../config/release-channel", async (original) => ({
  ...(await original<typeof import("../../../config/release-channel")>()),
  isFeatureEnabled: () => true,
}));
vi.mock("../../team/team-store", async (original) => ({
  ...(await original<typeof import("../../team/team-store")>()),
  useActiveOrganization: () => f.organization,
  useTeams: () => ({ me: { user: { id: "member" } } }),
  getActiveOrganizationIdSnapshot: () => f.organization?.id ?? null,
}));
vi.mock("../../agent/agents-cache", async (original) => ({
  ...(await original<typeof import("../../agent/agents-cache")>()),
  useAgentsSnapshot: () => f.agents,
  loadAgents: vi.fn(async () => []),
  refreshAgents: vi.fn(async () => []),
  invalidateAgentsCache: vi.fn(),
}));
vi.mock("../cloud-provider-connections", () => ({
  CloudProviderConnections: () => "legacy-cloud-fixture",
  CloudAgentConnection: ({ agentId, organizationId, title }: { agentId: string; organizationId: string; title: unknown }) => {
    f.cloud(agentId, organizationId);
    return createElement("section", null, title as never, `cloud-${agentId}-fixture`);
  },
}));
vi.mock("../terminal-agents-section", () => ({ TerminalAgentsSection: () => "terminal-agents-fixture" }));
vi.mock("../experimental-features", async (original) => ({
  ...(await original<typeof import("../experimental-features")>()),
  useExperimentalFeature: () => [f.terminalAgents, () => {}],
}));
vi.mock("../settings-navigation", async original => ({
  ...await original<typeof import("../settings-navigation")>(),
  activeSettingsOwner: () => f.owner,
  subscribeProviderSettingsTab: () => () => {},
}));
vi.mock("../settings-scope", async (original) => ({
  ...(await original<typeof import("../settings-scope")>()),
  readScopedSettingsSelection: (owner: string, kind: string, fallback: string) =>
    owner === f.owner && kind === "provider" ? f.savedProvider : fallback,
}));

import { ProvidersPanel } from "../providers-panel";

const render = (runtime: RuntimeClient | null = null) =>
  renderToStaticMarkup(createElement(BridgeContext.Provider, { value: runtime },
    createElement(ProvidersPanel, { surfaceActive: true, unified: true })));

beforeEach(() => {
  f.organization = null;
  f.agents = [];
  f.terminalAgents = false;
  f.savedProvider = "codex";
  f.owner = "local";
  f.cloud.mockClear();
});

describe("unified Agents page", () => {
  it("lists every agent in a cloud organization with the saved agent's This Mac and Cloud parts", () => {
    f.organization = { id: "org-a", isPersonal: false };
    f.owner = JSON.stringify(["member", "org-a"]);
    const html = render();
    for (const name of ["Claude Code", "Codex", "Cursor"]) expect(html).toContain(name);
    expect(html).toMatch(/aria-selected="true"[^>]*>Codex/);
    expect(html.indexOf("This Mac")).toBeLessThan(html.indexOf("cloud-codex-fixture"));
    expect(html).toContain('aria-busy="true"');
    expect(f.cloud).toHaveBeenCalledWith("codex", "org-a");
    expect(html).not.toContain("legacy-cloud-fixture");
  });

  it("shows no cloud part under the Personal owner and waits for this Mac's agents", () => {
    const html = render();
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toContain('role="tablist"');
    expect(f.cloud).not.toHaveBeenCalled();
  });

  it.each([
    { id: "personal", isPersonal: true },
    { id: "org-a", isPersonal: false },
  ])("shows OpenCode's Mac settings for $id without a cloud connection", organization => {
    f.organization = organization;
    f.owner = organization.isPersonal ? "local" : JSON.stringify(["member", organization.id]);
    f.savedProvider = "opencode";
    f.agents = [{ id: "opencode", name: "OpenCode" }];
    const html = render();
    expect(html).toMatch(/aria-selected="true"[^>]*>OpenCode/);
    expect(html).toContain("OpenCode executable path");
    expect(html).toContain("This Mac");
    expect(f.cloud).not.toHaveBeenCalled();
  });

  it("does not add OpenCode to a cloud runtime's registry tabs or cloud settings", () => {
    f.organization = { id: "org-a", isPersonal: false };
    f.owner = JSON.stringify(["member", "org-a"]);
    f.savedProvider = "opencode";
    f.agents = [{ id: "opencode", name: "OpenCode" }];
    const cloud = { executionIdentity: { kind: "cloud" }, status: "connected" } as unknown as RuntimeClient;
    expect(render(cloud)).not.toContain("OpenCode");
    expect(f.cloud).toHaveBeenCalledWith("claude", "org-a");
  });

  it("folds Terminal Agents in after the agents when that feature is on", () => {
    expect(render()).not.toContain("terminal-agents-fixture");
    f.terminalAgents = true;
    const html = render();
    expect(html).toContain("Terminal Agents");
    expect(html).toContain("terminal-agents-fixture");
  });
});
