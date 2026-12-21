import { expect } from "vitest";
import { openCodeRuntime } from "../../../../engine/agents/adapters/opencode/runtime";
import { remoteRouter, setRemoteRouter } from "../../../platform/bridge/remote-router";
import { WorkspaceRuntimeClient } from "../../../platform/bridge/workspace-runtime-client";
import { bridgeChatSummaries, bridgeChatTitleSeeds } from "../../../platform/bridge/workspace-bridge";
import type { RemoteHostBridge } from "../../../platform/bridge/remote-host-bridge";
import { RemoteCreates, startRemoteCreate } from "../remote-create";
import { RemoteCreateDrafts } from "../remote-create-drafts";

export async function createOnInstalledHost(
  bridge: RemoteHostBridge, limited: RemoteHostBridge, hostId: string, marker: string, worktrees: () => number,
) {
  const { agents } = await bridge.agents(hostId);
  const selected = agents.find(agent => agent.provider === "opencode");
  expect(selected).toMatchObject({ allowed: true, signIn: "configured", unavailable: [],
    runtime: { source: "installed", version: openCodeRuntime.version, supported: true } });
  const drafts = new RemoteCreateDrafts(), creates = new RemoteCreates();
  const scope = { account: "Owner", hostId, repositoryId: "web" };
  drafts.set(scope, { text: marker });
  const deps = { ops: bridge, creates, drafts, id: () => crypto.randomUUID() };
  for (const agentId of ["cursor", "codex"] as const) {
    const refused = startRemoteCreate({ ...scope, agentId }, deps);
    if (!refused.ok) throw new Error(refused.reason);
    expect(await refused.flow.run()).toMatchObject({ phase: "failed", steps: { workspace: { reason: "agent-unavailable" } } });
    expect(drafts.get(scope)).toEqual({ text: marker });
    expect(await bridge.workspaces(hostId)).toEqual([]);
    expect(worktrees()).toBe(1);
  }
  const other = { ...scope, account: "Limited" };
  drafts.set(other, { text: "No terminal grant" });
  const restricted = startRemoteCreate({ ...other, agentId: selected!.provider }, { ...deps, ops: limited });
  if (!restricted.ok) throw new Error(restricted.reason);
  expect(await restricted.flow.run()).toMatchObject({ phase: "failed", workspaceId: null });
  expect(await bridge.workspaces(hostId)).toEqual([]);
  drafts.set(scope, { text: marker + "x" });
  expect(startRemoteCreate({ ...scope, agentId: selected!.provider }, deps)).toEqual({ ok: false, reason: "prompt-too-long" });
  expect(drafts.get(scope)?.text).toBe(marker + "x");
  expect(worktrees()).toBe(1);
  drafts.set(scope, { text: marker });
  const started = startRemoteCreate({ ...scope, agentId: selected!.provider }, deps, "Synthetic turn");
  if (!started.ok) throw new Error(started.reason);
  const state = await started.flow.run();
  expect(state.phase).toBe("done");
  expect(drafts.get(scope)).toBeUndefined();
  expect(drafts.get(other)).toEqual({ text: "No terminal grant" });
  const { input: { chatId }, workspaceId, turnId } = state;
  if (!workspaceId || !turnId) throw new Error("The host did not return the workspace and turn");
  return { workspaceId, chatId, turnId };
}

export async function readOnInstalledHost(bridge: RemoteHostBridge, folder: string, chat: string) {
  const previous = remoteRouter();
  const client = new WorkspaceRuntimeClient({ open: async () => { throw new Error("Unexpected Cloud route"); }, workspaces: () => [] });
  setRemoteRouter(bridge);
  try {
    const seeds = await bridgeChatTitleSeeds(client, [chat], folder);
    const summaries = await bridgeChatSummaries(client, folder);
    return { seeds, summaries };
  } finally {
    setRemoteRouter(previous);
    client.dispose();
  }
}
