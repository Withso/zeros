import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BridgeRegistryAgent } from "../../../platform/bridge/messages";
import { ProvidersPanel } from "../providers-panel";
import { settingsOwnerKey, writeScopedSettingsSelection } from "../settings-scope";

const fixture = vi.hoisted(() => ({
  agents: null as BridgeRegistryAgent[] | null,
  organization: null as { id: string; isPersonal: boolean } | null,
  user: { id: "fixture-user" },
  settings: new Map<string, unknown>(),
}));

vi.mock("../../agent/agents-cache", async original => ({
  ...(await original<typeof import("../../agent/agents-cache")>()),
  useAgentsSnapshot: () => fixture.agents,
}));
vi.mock("../../team/team-store", () => ({
  getActiveOrganizationIdSnapshot: () => fixture.organization?.id ?? null,
  getTeamStoreState: () => ({ me: { user: fixture.user } }),
  useActiveOrganization: () => fixture.organization,
  useTeams: () => ({ me: { user: fixture.user } }),
}));
vi.mock("../../../config/release-channel", async original => ({
  ...(await original<typeof import("../../../config/release-channel")>()),
  isFeatureEnabled: () => true,
}));
vi.mock("../../../platform/bridge/use-bridge", () => ({
  useBridge: () => null,
  useBridgeStatus: () => "unconnected",
}));
vi.mock("../../../platform/settings", async original => ({
  ...(await original<typeof import("../../../platform/settings")>()),
  getSetting: (key: string, fallback: unknown) => fixture.settings.get(key) ?? fallback,
  setSetting: (key: string, value: unknown) => fixture.settings.set(key, value),
}));
vi.mock("../antigravity-settings", () => ({
  AntigravitySettings: () => "Antigravity account fixture",
}));
vi.mock("../cloud-provider-connections", () => ({
  CloudAgentConnection: ({ agentId }: { agentId: string }) => `${agentId} cloud fixture`,
  CloudProviderConnections: () => "Cloud settings fixture",
}));

const antigravity: BridgeRegistryAgent = {
  id: "antigravity",
  name: "Antigravity",
  version: "",
  description: "Antigravity fixture",
};

describe("Antigravity Settings registration", () => {
  beforeEach(() => {
    fixture.agents = [antigravity];
    fixture.organization = null;
    fixture.settings.clear();
  });

  it.each([null, "fixture-org"])("mounts This Mac settings for owner %s", organizationId => {
    fixture.organization = organizationId ? { id: organizationId, isPersonal: false } : null;
    writeScopedSettingsSelection(settingsOwnerKey(fixture.user.id, organizationId), "provider", "antigravity");
    const html = renderToStaticMarkup(createElement(ProvidersPanel, { unified: true, surfaceActive: false }));
    expect(html).toContain("Antigravity account fixture");
    expect(html).not.toContain("antigravity cloud fixture");
  });

  it("reserves cloud tabs for supported providers while Local inventory loads", () => {
    fixture.organization = { id: "fixture-org", isPersonal: false };
    fixture.agents = null;
    writeScopedSettingsSelection(settingsOwnerKey(fixture.user.id, fixture.organization.id), "provider", "antigravity");
    const html = renderToStaticMarkup(createElement(ProvidersPanel, { unified: true, surfaceActive: false }));
    expect(html).toContain("claude cloud fixture");
    expect(html).not.toContain("Antigravity");
  });
});
