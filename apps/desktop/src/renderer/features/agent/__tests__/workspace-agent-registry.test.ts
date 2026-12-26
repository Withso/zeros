// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { AgentAgentsListMessage, BridgeRegistryAgent } from "../../../platform/bridge/messages";
import { isSelectableAgent } from "../agent-runnable";
const mock = vi.hoisted(() => ({ status: null as string | null, request: vi.fn(), fetch: vi.fn(), refreshListeners: new Set<(scope?: ReadonlySet<string>) => void>() }));
vi.mock("../../../platform/bridge/active-bridge", () => ({
  getActiveBridge: () => ({ request: mock.request }),
}));
vi.mock("../../../state/cloud-workspace-catalog", () => ({
  cloudWorkspaceDocument: () => mock.status && { status: mock.status },
  subscribeCloudWorkspaces: () => () => {},
  subscribeCloudWorkspaceRefresh: (listener: (scope?: ReadonlySet<string>) => void) => { mock.refreshListeners.add(listener); return () => mock.refreshListeners.delete(listener); },
}));
import {
  clearCloudAgentRegistry,
  creatorRevisionInvalidations,
  hasConfirmedWorkspaceAgents,
  useWorkspaceAgents,
  useWorkspaceAgentsRead,
  warmCloudAgentRegistry,
  workspaceAgentsSnapshot,
} from "../workspace-agent-registry";
import { refreshAgents } from "../agents-cache";
import {
  accountPresentationOwner,
  bindAccountPresentationOwner,
  CLOUD_AGENT_REGISTRY_PRESENTATION_KEY,
  isolateAccountPresentationStorageForTests,
  writeAccountPresentation,
} from "../../../platform/account-presentation-cache";
import { agentFamily, modelCatalogInitialize, modelsForAgent } from "../model-catalog";
const a =
  "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const b =
  "cloud://11111111-1111-4111-8111-111111111111/33333333-3333-4333-8333-333333333333";
const workerAgents: BridgeRegistryAgent[] = ["codex", "claude", "cursor"].map(id => ({
  id, name: id, version: "1", description: `${id} cloud agent`, installed: true, authenticated: id !== "cursor",
}));
beforeEach(() => {
  vi.clearAllMocks();
  clearCloudAgentRegistry();
  vi.stubGlobal("fetch", mock.fetch);
});
afterEach(() => { vi.unstubAllGlobals(); });
describe("workspace agent registry", () => {
  // Regression: cloud discovery also called the retired v1 credential route,
  // so the whole read failed and a v2 workspace had no agents to send to.
  it("lists a cloud workspace's agents from its worker without any control-plane credential read", async () => {
    mock.request.mockResolvedValue({ type: "AGENT_AGENTS_LIST", agents: workerAgents });
    const agents = await warmCloudAgentRegistry(a);
    expect(agents).toEqual(workerAgents);
    expect(agents.map(agent => agent.authenticated)).toEqual([true, true, false]);
    expect(mock.request).toHaveBeenCalledWith({ type: "AGENT_LIST_AGENTS", cwd: a }, 30_000);
    expect(mock.fetch).not.toHaveBeenCalled();
  });
  it("refreshes only the signaled organization while retaining another owner's confirmed discovery", async () => {
    const c = "cloud://44444444-4444-4444-8444-444444444444/55555555-5555-4555-8555-555555555555";
    mock.request.mockResolvedValue({ type: "AGENT_AGENTS_LIST", agents: [{ id: "codex", installed: true }] });
    await Promise.all([warmCloudAgentRegistry(a), warmCloudAgentRegistry(c)]);
    const retained = workspaceAgentsSnapshot(c), before = workspaceAgentsSnapshot(a);
    for (const listener of mock.refreshListeners) listener(new Set(["11111111-1111-4111-8111-111111111111"]));
    expect(workspaceAgentsSnapshot(a)).toBe(before); expect(workspaceAgentsSnapshot(c)).toBe(retained);
    await Promise.all([warmCloudAgentRegistry(a), warmCloudAgentRegistry(c)]);
    expect(mock.request).toHaveBeenCalledTimes(3);
    expect(workspaceAgentsSnapshot(c)).toBe(retained);
  });
  it("preserves local registry and model choices while a cloud workspace is discovered", async () => {
    const local: BridgeRegistryAgent[] = ["claude", "codex", "cursor", "opencode"].map(id => ({
      id, name: id, version: "1", description: "Local provider",
      installed: true, authenticated: id === "claude" || id === "codex",
      ...(id === "opencode" ? { credentialOptional: true } : {}),
    }));
    await refreshAgents(async () => local);
    const models = local.filter(isSelectableAgent).map(agent => modelsForAgent(agent.id, null));
    let finish!: (value: unknown) => void;
    mock.request.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const cloud = warmCloudAgentRegistry(a);
    expect(workspaceAgentsSnapshot(a)).toBeNull();
    for (const folder of [null, "/local/personal", "/local/organization"]) {
      expect(workspaceAgentsSnapshot(folder)).toBe(local);
      expect(hasConfirmedWorkspaceAgents(folder)).toBe(true);
      let rendered: BridgeRegistryAgent[] | null = null;
      function LocalComposerRegistry() {
        rendered = useWorkspaceAgents(folder);
        return null;
      }
      renderToStaticMarkup(createElement(LocalComposerRegistry));
      expect(rendered).toBe(local);
      expect(workspaceAgentsSnapshot(folder)!.filter(isSelectableAgent).map(agent => agent.id)).toContain("opencode");
      expect(workspaceAgentsSnapshot(folder)!.filter(isSelectableAgent).map(agent => modelsForAgent(agent.id, null))).toEqual(models);
    }
    finish({ type: "AGENT_AGENTS_LIST", agents: [...workerAgents, local[3]] });
    expect(await cloud).toEqual(workerAgents);
    expect(workspaceAgentsSnapshot("/local/organization")).toBe(local);
    clearCloudAgentRegistry();
    expect(workspaceAgentsSnapshot("/local/personal")).toBe(local);
    expect(mock.request).toHaveBeenCalledOnce();
  });
  it("offers Antigravity's dynamic models in both Local placements across a cloud registry read", async () => {
    const local: BridgeRegistryAgent[] = ["claude", "codex", "cursor", "antigravity"].map(id => ({
      id, name: id, version: "1", description: "Local provider",
      installed: true, authenticated: id !== "cursor",
    }));
    await refreshAgents(async () => local);
    const models = [{ value: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" }];
    const initialize = { protocolVersion: 1, _meta: { models, modelsAccountScoped: true, modelsDynamic: true } };
    const rows = (agents: BridgeRegistryAgent[] | null) => (agents ?? []).filter(isSelectableAgent).map(agent => ({
      provider: agentFamily(agent.id),
      models: modelsForAgent(agent.id, modelCatalogInitialize(agent.id, "antigravity", initialize)),
    }));
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const root = createRoot(document.createElement("div"));
    let rendered: BridgeRegistryAgent[] | null = null;
    function ComposerRegistry({ folder }: { folder: string | null }) {
      rendered = useWorkspaceAgents(folder);
      return null;
    }
    function renderRegistry(folder: string | null) {
      act(() => root.render(createElement(ComposerRegistry, { folder })));
      return rendered;
    }

    try {
      type Reply = Pick<AgentAgentsListMessage, "type" | "agents">;
      let resolveCloud!: (reply: Reply) => void;
      mock.request.mockReturnValue(new Promise<Reply>(resolve => { resolveCloud = resolve; }));
      const pending = warmCloudAgentRegistry(a);
      const expected = { provider: "antigravity", models };
      expect(renderRegistry(a)).toBeNull();
      for (const folder of [null, "/local/personal", "/local/organization"]) {
        expect(workspaceAgentsSnapshot(folder)).toBe(local);
        expect(hasConfirmedWorkspaceAgents(folder)).toBe(true);
        expect(rows(renderRegistry(folder))).toContainEqual(expected);
      }

      resolveCloud({ type: "AGENT_AGENTS_LIST", agents: workerAgents });
      await pending;
      expect(rows(rendered)).toContainEqual(expected);
      expect(rows(renderRegistry(a)).map(group => group.provider)).toEqual(["codex", "claude"]);
      expect(rows(renderRegistry("/local/personal"))).toContainEqual(expected);
      expect(rows(renderRegistry("/local/organization"))).toContainEqual(expected);
      expect(mock.request).toHaveBeenCalledOnce();
    } finally {
      act(() => root.unmount());
    }
  });
  it("deduplicates exact workspace reads and keeps each workspace's registry separate", async () => {
    mock.request.mockImplementation(async (request: { cwd: string }) => ({
      type: "AGENT_AGENTS_LIST",
      agents: [{ id: "codex", installed: true, authenticated: request.cwd === a }],
    }));
    await Promise.all([warmCloudAgentRegistry(a), warmCloudAgentRegistry(a), warmCloudAgentRegistry(b)]);
    expect(mock.request.mock.calls.map(([request]) => request.cwd)).toEqual([a, b]);
    expect(workspaceAgentsSnapshot(a)?.map(agent => agent.authenticated)).toEqual([true]);
    expect(workspaceAgentsSnapshot(b)?.map(agent => agent.authenticated)).toEqual([false]);
  });
  it("rejects a malformed registry reply", async () => {
    mock.request.mockResolvedValue({ type: "AGENT_AGENTS_LIST" });
    await expect(warmCloudAgentRegistry(a)).rejects.toThrow("Cloud agent registry is unavailable");
    expect(workspaceAgentsSnapshot(a)).toBeNull();
  });
  it("does not publish a late snapshot after sign-out", async () => {
    let resolve!: (value: unknown) => void;
    mock.request.mockReturnValue(new Promise((done) => { resolve = done; }));
    const pending = warmCloudAgentRegistry(a);
    clearCloudAgentRegistry();
    resolve({ type: "AGENT_AGENTS_LIST", agents: [{ id: "codex", installed: true }] });
    await pending;
    expect(workspaceAgentsSnapshot(a)).toBeNull();
  });
});

describe("a cloud workspace's agents before its first answer", () => {
  it("tells a waking workspace, a read on its way and one that failed apart, and reads again when asked", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const root = createRoot(document.createElement("div"));
    let read!: ReturnType<typeof useWorkspaceAgentsRead>;
    function Probe({ folder }: { folder: string }) { read = useWorkspaceAgentsRead(folder); return null; }
    const show = async (folder: string) => { await act(async () => root.render(createElement(Probe, { folder }))); return read; };
    const replies: { resolve(value: unknown): void; reject(error: Error): void }[] = [];
    mock.request.mockImplementation(() => new Promise((resolve, reject) => replies.push({ resolve, reject })));
    try {
      mock.status = "starting";
      expect(await show(b)).toMatchObject({ agents: null, waking: true, failed: false });
      expect(replies).toHaveLength(0);
      mock.status = "ready";
      expect(await show(b)).toMatchObject({ agents: null, waking: false, failed: false });
      await act(async () => replies[0]!.reject(new Error("unreachable")));
      expect(read).toMatchObject({ agents: null, waking: false, failed: true });
      // The failure stands until the next read has answered.
      await act(async () => read.retry());
      expect([replies.length, read.failed]).toEqual([2, true]);
      await act(async () => replies[1]!.resolve({ type: "AGENT_AGENTS_LIST", agents: workerAgents }));
      expect(read).toMatchObject({ agents: workerAgents, waking: false, failed: false });
      expect(await show("/local/personal")).toMatchObject({ waking: false, failed: false });
    } finally {
      mock.status = null;
      act(() => root.unmount());
    }
  });
});

describe("a cloud workspace's agents across a relaunch", () => {
  const owner = accountPresentationOwner("https://api.example.test", "account-1");
  beforeEach(() => { isolateAccountPresentationStorageForTests(); bindAccountPresentationOwner(owner); });
  afterEach(() => { bindAccountPresentationOwner(null); });
  const relaunch = () => clearCloudAgentRegistry();

  // Regression (B11): a relaunch dropped the memory-only registry, and a workspace that was still waking could not
  // be read, so the model picker said "No connected agents" until the worker answered.
  it("paints the last confirmed registry before the worker answers, then still revalidates it", async () => {
    mock.request.mockResolvedValue({ type: "AGENT_AGENTS_LIST", agents: workerAgents });
    await warmCloudAgentRegistry(a);
    relaunch();
    expect(workspaceAgentsSnapshot(a)).toEqual(workerAgents);
    // A chat bound from it stays provisional, so the worker's answer can still repair the binding.
    expect(hasConfirmedWorkspaceAgents(a)).toBe(false);
    expect(workspaceAgentsSnapshot(b)).toBeNull();
    const fresh = workerAgents.map(agent => ({ ...agent, authenticated: true }));
    mock.request.mockResolvedValue({ type: "AGENT_AGENTS_LIST", agents: fresh });
    await expect(warmCloudAgentRegistry(a)).resolves.toEqual(fresh);
    expect(mock.request).toHaveBeenCalledTimes(2);
    expect(hasConfirmedWorkspaceAgents(a)).toBe(true);
  });
  it("never restores another account's registry or a reply that lands after the account changed", async () => {
    mock.request.mockResolvedValue({ type: "AGENT_AGENTS_LIST", agents: workerAgents });
    await warmCloudAgentRegistry(a);
    bindAccountPresentationOwner(accountPresentationOwner("https://api.example.test", "account-2"));
    relaunch();
    expect(workspaceAgentsSnapshot(a)).toBeNull();
    let resolve!: (value: unknown) => void;
    mock.request.mockReturnValue(new Promise((done) => { resolve = done; }));
    const pending = warmCloudAgentRegistry(b);
    await vi.waitFor(() => expect(mock.request).toHaveBeenCalledTimes(2));
    bindAccountPresentationOwner(accountPresentationOwner("https://api.example.test", "account-3"));
    resolve({ type: "AGENT_AGENTS_LIST", agents: workerAgents });
    await pending;
    relaunch();
    expect(workspaceAgentsSnapshot(b)).toBeNull();
  });
  it("drops malformed saved rows and agents that cannot run in the cloud", () => {
    writeAccountPresentation(CLOUD_AGENT_REGISTRY_PRESENTATION_KEY, owner, {
      [`${a}#v2`]: [workerAgents[0], { id: "opencode", name: "opencode", version: "1", description: "" }, { id: 7 }, null],
      [`${b}#v2`]: "codex",
      "cloud://not-a-workspace#v2": workerAgents,
    }, 64 * 1024);
    relaunch();
    expect(workspaceAgentsSnapshot(a)).toEqual([workerAgents[0]]);
    expect(workspaceAgentsSnapshot(b)).toBeNull();
  });
});

describe("3B: the picker follows the current Creator", () => {
  it("re-lists a workspace's agents once its Creator revision changes, never on the first sight or an unchanged one", () => {
    const seen = new Map<string, string>(), keys = [`${a}#v2`, `${b}#v2`];
    const revisions: Record<string, string | undefined> = { [a]: "7", [b]: undefined };
    const read = (key: string) => revisions[key.slice(0, key.indexOf("#"))];
    expect(creatorRevisionInvalidations(seen, keys, read)).toEqual([]);
    expect(creatorRevisionInvalidations(seen, keys, read)).toEqual([]);
    revisions[a] = "8";
    expect(creatorRevisionInvalidations(seen, keys, read)).toEqual([`${a}#v2`]);
    revisions[b] = "1";
    expect(creatorRevisionInvalidations(seen, keys, read)).toEqual([]);
  });
});
