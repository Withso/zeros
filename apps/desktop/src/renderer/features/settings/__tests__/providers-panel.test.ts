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

describe("installed agent versions", () => {
  const agent = (id: string, name: string, installedVersion?: string): BridgeRegistryAgent => ({
    id, name, version: installedVersion ?? "", description: `${name} fixture`, installed: true, installedVersion,
  });
  beforeEach(() => {
    fixture.organization = null;
    fixture.settings.clear();
  });

  it.each([
    [null, "claude", "Claude Code", "2.1.341"],
    ["fixture-org", "codex", "Codex", "0.175.0"],
    [null, "cursor", "Cursor Agent", "1.5.6"],
  ] as const)("shows This Mac's runtime for owner %s on the %s page", (organizationId, id, name, version) => {
    fixture.organization = organizationId ? { id: organizationId, isPersonal: false } : null;
    fixture.agents = [agent(id, name, version)];
    writeScopedSettingsSelection(settingsOwnerKey(fixture.user.id, organizationId), "provider", id);
    const html = renderToStaticMarkup(createElement(ProvidersPanel, { unified: true, surfaceActive: false }));
    expect(html).toContain(`Installed ${version}`);
  });

  it("names a custom executable's path beside its version and shows nothing unknown", () => {
    fixture.settings.set("provider-prefs:codex", { authMethod: "cli", binaryPath: "/opt/fixture/codex" });
    fixture.agents = [agent("codex", "Codex", "0.170.0")];
    writeScopedSettingsSelection(settingsOwnerKey(fixture.user.id, null), "provider", "codex");
    const html = renderToStaticMarkup(createElement(ProvidersPanel, { unified: true, surfaceActive: false }));
    expect(html).toMatch(/Installed 0\.170\.0.*\/opt\/fixture\/codex/s);
    fixture.agents = [agent("claude", "Claude Code")];
    writeScopedSettingsSelection(settingsOwnerKey(fixture.user.id, null), "provider", "claude");
    expect(renderToStaticMarkup(createElement(ProvidersPanel, { unified: true, surfaceActive: false }))).not.toContain("Installed");
  });
});
