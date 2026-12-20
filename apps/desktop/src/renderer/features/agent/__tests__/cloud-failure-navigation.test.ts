// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { applyUpdate } from "@zeros/protocol/agent-messages";
import { cloudFailureMessage, type CloudMcpFailure, type CloudProviderFailure } from "@zeros/protocol/cloud-v2-relay";
import { EventRowRenderer } from "../renderers/event-row-renderer";
import type { RendererContext } from "../renderers/types";
import { TurnFailureCard } from "../turn-failure-card";
import { turnFailureForCard } from "../turn-failure";
import { useCloudFailureRecovery } from "../use-cloud-failure-recovery";
import { captureOrganizationMcpOwner, cloudMcpRecoverySnapshot, consumeCloudMcpRecovery, requestOrganizationMcpConnect } from "../cloud-failure-navigation";
import { activeSettingsOwner, subscribeProviderSettingsTab, subscribeUserSettingsSection } from "../../settings/settings-navigation";
import { readScopedSettingsSelection } from "../../settings/settings-scope";

const fixture = vi.hoisted(() => ({
  account: "account-a", generation: 1, organization: "11111111-1111-4111-8111-111111111111",
  selections: new Set<() => void>(), accounts: new Set<() => void>(), provider: vi.fn(),
}));
vi.mock("../../team/active-team", () => ({ subscribeActiveTeam: (listener: () => void) => { fixture.selections.add(listener); return () => fixture.selections.delete(listener); } }));
vi.mock("../../team/team-store", () => ({
  getTeamStoreState: () => ({ me: { user: { id: fixture.account } } }),
  getOrganizationStoreGeneration: () => fixture.generation,
  getActiveOrganizationIdSnapshot: () => fixture.organization,
  getActiveCloudOrganizationIdSnapshot: () => fixture.organization,
  subscribeOrganizationSnapshots: (listener: () => void) => { fixture.accounts.add(listener); return () => fixture.accounts.delete(listener); },
}));
vi.mock("../../settings/settings-navigation", async importOriginal => {
  const settings = await importOriginal<typeof import("../../settings/settings-navigation")>();
  return { ...settings, requestProviderSettings: (provider: string) => {
    fixture.provider(provider);
    settings.requestProviderSettings(provider);
  } };
});
vi.mock("../renderers/highlighted-code", () => ({ HighlightedCode: () => null, CodeWithGutter: () => null }));
vi.mock("../markdown", () => ({ renderMarkdown: (text: string) => text }));

const organization = "11111111-1111-4111-8111-111111111111";
const folder = `cloud://${organization}/22222222-2222-4222-8222-222222222222`;
const mcp: CloudMcpFailure = { source: "mcp", serverId: "33333333-3333-4333-8333-333333333333", reason: "sign-in-required" };
const provider: CloudProviderFailure = { source: "provider", provider: "claude", reason: "auth-required" };
const notice = (cloud: CloudMcpFailure | CloudProviderFailure, rawMessage?: string) => applyUpdate([], { sessionId: "execution", update: {
  sessionUpdate: "error_notice", noticeId: "failure", severity: cloud.source === "mcp" ? "warning" : "error",
  recoverable: cloud.source === "mcp", cloud, message: cloudFailureMessage(cloud), rawMessage,
} });
let root: Root, container: HTMLDivElement;
let actions: ReturnType<typeof useCloudFailureRecovery>;
let props: Parameters<typeof useCloudFailureRecovery>[0];
let authFailure: { cloud: CloudProviderFailure; rawMessage?: string };
const navigate = vi.fn();
const chooseModel = vi.fn();
const startNewSession = vi.fn();
const retryPreparation = vi.fn();
function Surface() {
  actions = useCloudFailureRecovery(props);
  return createElement("div", null,
    createElement(EventRowRenderer, { message: notice(mcp)[0], ctx: { openMcpConnection: actions.openMcpConnection } as RendererContext }),
    createElement(TurnFailureCard, { failure: turnFailureForCard({ events: notice(authFailure.cloud, authFailure.rawMessage), turnId: "prompt" })!,
      onReconnect: id => { if (id) actions.openProvider(id); } }),
    createElement(TurnFailureCard, { failure: turnFailureForCard({ events: notice({ ...provider, reason: "model-unavailable" }), turnId: "prompt" })!,
      onChooseModel: actions.openModelPicker }),
    createElement(TurnFailureCard, { failure: turnFailureForCard({ events: notice({ ...provider, reason: "session-expired" }), turnId: "prompt",
      fallback: { kind: "session-expired", stage: "loadSession", agentId: "claude", message: "Session missing" } })!,
      onStartNewSession: actions.startNewSession }),
    createElement(TurnFailureCard, { failure: turnFailureForCard({ events: notice({ ...provider, reason: "provider-unavailable" }), turnId: "prompt" })!,
      onRetry: actions.retryPreparation }),
  );
}
const render = () => act(async () => root.render(createElement(Surface)));
const button = (label: string) => [...container.querySelectorAll("button")].find(element => element.textContent?.trim() === label)!;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.account = "account-a"; fixture.organization = organization; fixture.generation++;
  for (const listener of fixture.accounts) listener();
  navigate.mockReset(); fixture.provider.mockReset(); chooseModel.mockReset();
  authFailure = { cloud: provider };
  startNewSession.mockReset(); retryPreparation.mockReset();
  props = { folder, chatId: "chat", executionId: "execution", active: true, navigate, chooseModel, startNewSession, retryPreparation };
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

it("routes the real transcript action to its server before publishing the MCP page", async () => {
  navigate.mockImplementation(page => {
    expect(page).toBe("customize");
    expect(cloudMcpRecoverySnapshot(organization)).toMatchObject({ folder, organizationId: organization, serverId: mcp.serverId });
  });
  await render();
  await act(async () => button("Connect").click());
  expect(navigate).toHaveBeenCalledOnce();
});

it.each([
  ["claude", "Use API key", "Your organization has disabled Claude subscription access for Claude Code."],
  ["codex", "Sign in", undefined],
  ["cursor", "Use API key", "Invalid API key"],
] as const)("selects the %s provider and Providers section before routing to Settings", async (providerId, label, rawMessage) => {
  authFailure = { cloud: { ...provider, provider: providerId }, rawMessage };
  const owner = activeSettingsOwner(), tab = vi.fn(), section = vi.fn();
  const stopTab = subscribeProviderSettingsTab(tab, owner), stopSection = subscribeUserSettingsSection(section, owner);
  try {
    navigate.mockImplementation(() => {
      expect(tab).toHaveBeenCalledExactlyOnceWith(providerId);
      expect(section).toHaveBeenCalledExactlyOnceWith("providers");
      expect(readScopedSettingsSelection(owner, "provider", "")).toBe(providerId);
      expect(readScopedSettingsSelection(owner, "section", "")).toBe("user:providers");
    });
    await render();
    await act(async () => button(label).click());
    expect(navigate).toHaveBeenCalledExactlyOnceWith("settings");
  } finally { stopTab(); stopSection(); }
});

it("keeps provider Settings unavailable when the workspace Creator must connect", async () => {
  authFailure = { cloud: { ...provider, loginRequiredFrom: "creator" }, rawMessage: "Invalid API key" };
  await render();
  expect(button("Use API key")).toBeUndefined();
  expect(button("Sign in")).toBeUndefined();
  expect(fixture.provider).not.toHaveBeenCalled();
});

it("opens the owning model picker without retrying or navigating away", async () => {
  await render();
  await act(async () => button("Choose another model").click());
  expect(chooseModel).toHaveBeenCalledOnce();
  expect(navigate).not.toHaveBeenCalled();
});

it("starts fresh or retries preparation only for the owning cloud session", async () => {
  await render();
  await act(async () => button("Start a new session").click());
  expect(startNewSession).toHaveBeenCalledOnce();
  expect(retryPreparation).not.toHaveBeenCalled();
  await act(async () => button("Retry").click());
  expect(retryPreparation).toHaveBeenCalledOnce();
  expect(navigate).not.toHaveBeenCalled();
});

it.each(["hidden", "workspace", "execution"])("invalidates a captured action when its %s changes", async change => {
  await render(); const previous = actions;
  props = { ...props, ...(change === "hidden" ? { active: false } : change === "workspace"
    ? { folder: folder.replace("22222222", "44444444") } : { executionId: "replacement" }) };
  await render();
  previous.openMcpConnection!(mcp); previous.openProvider("claude"); previous.openModelPicker!();
  previous.startNewSession?.(); previous.retryPreparation?.();
  expect(navigate).not.toHaveBeenCalled(); expect(fixture.provider).not.toHaveBeenCalled();
  expect(chooseModel).not.toHaveBeenCalled();
  expect(startNewSession).not.toHaveBeenCalled(); expect(retryPreparation).not.toHaveBeenCalled();
  if (change === "hidden") expect(button("Connect")).toBeUndefined();
});

it.each(["hidden", "workspace", "execution"])("does not revive a captured action after its %s returns", async change => {
  await render(); const previous = actions, original = props;
  props = { ...props, ...(change === "hidden" ? { active: false } : change === "workspace"
    ? { folder: folder.replace("22222222", "44444444") } : { executionId: "replacement" }) };
  await render(); props = original; await render();
  previous.openMcpConnection!(mcp); previous.openProvider("claude"); previous.openModelPicker!();
  previous.startNewSession?.(); previous.retryPreparation?.();
  expect(navigate).not.toHaveBeenCalled(); expect(fixture.provider).not.toHaveBeenCalled();
  expect(chooseModel).not.toHaveBeenCalled();
  expect(startNewSession).not.toHaveBeenCalled(); expect(retryPreparation).not.toHaveBeenCalled();
});

it("retires actions when their chat surface unmounts", async () => {
  await render(); const previous = actions;
  await act(async () => root.unmount());
  previous.openMcpConnection!(mcp); previous.openProvider("claude"); previous.openModelPicker!();
  previous.startNewSession?.(); previous.retryPreparation?.();
  expect(navigate).not.toHaveBeenCalled(); expect(fixture.provider).not.toHaveBeenCalled();
  expect(chooseModel).not.toHaveBeenCalled();
  expect(startNewSession).not.toHaveBeenCalled(); expect(retryPreparation).not.toHaveBeenCalled();
});

it.each(["account", "organization"])("does not revive an action after %s A → B → A", async owner => {
  await render(); const previous = actions;
  for (const value of ["b", "a"]) {
    if (owner === "account") { fixture.account = `account-${value}`; fixture.generation++; for (const listener of fixture.accounts) listener(); }
    else { fixture.organization = value === "a" ? organization : "55555555-5555-4555-8555-555555555555"; for (const listener of fixture.selections) listener(); }
  }
  previous.openMcpConnection!(mcp); previous.openProvider("claude"); previous.openModelPicker!();
  previous.startNewSession?.(); previous.retryPreparation?.();
  expect(cloudMcpRecoverySnapshot(organization)).toBeNull();
  expect(navigate).not.toHaveBeenCalled(); expect(fixture.provider).not.toHaveBeenCalled();
  expect(chooseModel).not.toHaveBeenCalled();
  expect(startNewSession).not.toHaveBeenCalled(); expect(retryPreparation).not.toHaveBeenCalled();
});

it.each(["/local/personal", "/local/organization"])("does not route Local %s to cloud recovery", async local => {
  props = { ...props, folder: local }; await render();
  expect(button("Connect")).toBeUndefined();
  expect(button("Choose another model")).toBeUndefined();
  expect(button("Start a new session")).toBeUndefined();
  expect(button("Retry")).toBeUndefined();
  actions.openProvider("claude");
  expect(navigate).not.toHaveBeenCalled(); expect(fixture.provider).not.toHaveBeenCalled();
});

it("opens a server from the sign-in toast only for the organization that showed it", () => {
  const owner = captureOrganizationMcpOwner(organization);
  expect(owner).not.toBeNull();
  expect(requestOrganizationMcpConnect(organization, "not-a-server", owner)).toBe(false);
  expect(requestOrganizationMcpConnect(organization, mcp.serverId, owner)).toBe(true);
  const request = cloudMcpRecoverySnapshot(organization);
  expect(request).toMatchObject({ folder: null, organizationId: organization, serverId: mcp.serverId });
  consumeCloudMcpRecovery(request!);
  fixture.organization = "44444444-4444-4444-8444-444444444444";
  expect(requestOrganizationMcpConnect(organization, mcp.serverId, owner)).toBe(false);
  expect(captureOrganizationMcpOwner(organization)).toBeNull();
});
