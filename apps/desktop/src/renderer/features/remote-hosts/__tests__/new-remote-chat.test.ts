import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RemoteAgentRow, RemoteAgentsList } from "@zeros/protocol/remote-agents";
import { parseRemoteScopedId } from "@zeros/protocol/remote-host";
import type { RemoteHostBridge } from "../../../platform/bridge/remote-host-bridge";
import { isNewRemoteChat } from "../../../state/remote-new-chats";
import { spawnDefaultChatForWorkspace, spawnNewChatTab } from "../../../state/spawn-default-chat";
import { useWorkspaceStore } from "../../../state/workspace-store";
import { setRemoteRouter, type RemoteRouter } from "../../../platform/bridge/remote-router";
import { setFavoriteModel } from "../../agent/model-favorites";
import { setModelPreference } from "../../agent/model-preferences";
import { readsFromHost } from "../../agent/remote-session";
import { editChat } from "../../../state/cloud-chat-edits";
import { agentForNewChat, createRemoteChat, readyAgents, startChoice, startRemoteChat } from "../new-remote-chat";

const operate = vi.hoisted(() => vi.fn<RemoteHostBridge["operate"]>());
vi.mock("../../../platform/bridge/remote-host-bridge", async original => ({
  ...await original<typeof import("../../../platform/bridge/remote-host-bridge")>(), activeRemoteHostBridge: () => ({ operate }),
}));

const HOST = "11111111-1111-4111-8111-111111111111", WORKSPACE = "22222222-2222-4222-8222-222222222222";
const folder = `remote://${HOST}/${WORKSPACE}`;
const { dispatch } = useWorkspaceStore.getState();
const args = { folder, sessions: {} as never, dispatch };
const row = (provider: RemoteAgentRow["provider"], change: Partial<RemoteAgentRow> = {}): RemoteAgentRow => ({
  provider, installed: null, runtime: { source: "installed", version: "1.0.0", supported: true }, signIn: "signed-in", allowed: true, unavailable: [], ...change,
});
const codex = row("codex"), SOL = { id: "gpt-6.1-sol", name: "GPT-6.1 Sol", efforts: ["low", "high"], speeds: ["fast" as const] };
const chats = () => useWorkspaceStore.getState().chats.filter(chat => chat.folder === folder);

beforeEach(() => {
  vi.stubGlobal("window", globalThis);
  const saved = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => { saved.set(key, value); }, removeItem: (key: string) => { saved.delete(key); } });
  operate.mockReset().mockResolvedValue({ ok: true });
  setRemoteRouter({ claims: () => true } as unknown as RemoteRouter);
});
afterEach(() => {
  for (const chat of chats()) dispatch({ type: "DELETE_CHAT", id: chat.id });
  setRemoteRouter(null);
  vi.unstubAllGlobals();
});

it("starts one chat in a workspace without any, and another for each New chat, with nothing written there", async () => {
  expect(await spawnDefaultChatForWorkspace(args)).toBe(true);
  expect(await spawnDefaultChatForWorkspace(args)).toBe(false);
  expect(chats()).toHaveLength(1);
  const second = await spawnNewChatTab(args);
  expect(chats()).toHaveLength(2);
  expect(useWorkspaceStore.getState().activeChatId).toBe(second.id);
  // This Mac's agents and defaults say nothing about that computer.
  expect(second).toMatchObject({ agentId: null, model: null, title: "Untitled" });
  expect(parseRemoteScopedId(second.id)).toMatchObject({ hostId: HOST, workspaceId: WORKSPACE });
  expect(chats().map(chat => [isNewRemoteChat(chat.id), readsFromHost(chat.id)])).toEqual([[true, false], [true, false]]);
  expect(operate).not.toHaveBeenCalled();
});

it("makes the chat there under one id, however often it is asked", async () => {
  const { id } = await spawnNewChatTab(args), to = { kind: "workspace", hostId: HOST, workspaceId: WORKSPACE }, chatId = parseRemoteScopedId(id)!.id;
  operate.mockResolvedValueOnce({ ok: false, reason: "uncertain" });
  await expect(createRemoteChat(id, codex, "Fix the build", { modeId: "plan" })).rejects.toMatchObject({ reason: "uncertain" });
  expect(isNewRemoteChat(id)).toBe(true);
  await createRemoteChat(id, codex, "Fix the build", { modeId: "plan", modelId: "gpt", effort: "high", speed: "fast" });
  expect(operate.mock.calls).toEqual([
    [to, "chats.upsert", { chat: { chatId, agentId: "codex", title: "Fix the build" } }], [to, "chats.upsert", { chat: { chatId, agentId: "codex", title: "Fix the build" } }],
    [to, "AGENT_SET_MODE", { chatId, modeId: "plan" }], [to, "AGENT_SET_MODEL", { chatId, modelId: "gpt", effort: "high", speed: "fast" }],
  ]);
  expect([isNewRemoteChat(id), readsFromHost(id)]).toEqual([false, true]);
});

it("keeps the name a person gave it before its first message, and saves none there until then", async () => {
  const named = await spawnNewChatTab(args), unnamed = await spawnNewChatTab(args);
  editChat(dispatch, named.id, { title: "Login" });
  const now = (id: string) => chats().find(chat => chat.id === id)!;
  expect(now(named.id).title).toBe("Login");
  expect(operate).not.toHaveBeenCalled();
  for (const { id } of [named, unnamed]) await startRemoteChat(now(id), codex, "Fix the build now", dispatch);
  expect(operate.mock.calls.map(([, operation, params]) => [operation, (params as { chat: { title: string } }).chat.title])).toEqual([["chats.upsert", "Login"], ["chats.upsert", "Fix the build now"]]);
  expect([now(named.id).title, now(unnamed.id).title]).toEqual(["Login", "Fix the build now"]);
});

it("starts in the mode this person's chats start in there, unless they chose another, and asks where that one isn't allowed", async () => {
  const auto = row("codex", { startModeId: "auto-edit" }), chosen = { modeId: "plan", modelId: "gpt" };
  expect([startChoice(auto, {}), startChoice(auto, chosen), startChoice(codex, {})]).toEqual([{ modeId: "auto-edit", modelId: null }, chosen, { modeId: null, modelId: null }]);
  const { id } = await spawnNewChatTab(args), sent = () => operate.mock.calls.flatMap(([, operation, params]) => operation === "AGENT_SET_MODE" ? [(params as { modeId: string }).modeId] : []);
  operate.mockImplementation(async (_to, operation) => operation === "AGENT_SET_MODE" ? { ok: false, reason: "isolation-unavailable" } : { ok: true });
  await createRemoteChat(id, auto, null, {});
  expect([sent(), isNewRemoteChat(id)]).toEqual([["auto-edit"], false]);
  const other = await spawnNewChatTab(args);
  await expect(createRemoteChat(other.id, auto, null, { modeId: "full-access" })).rejects.toMatchObject({ reason: "isolation-unavailable" });
  expect(sent()).toEqual(["auto-edit", "full-access"]);
});

it("starts with the person's own model for new chats, as they last had it, and what they picked counts first", async () => {
  const sol = row("codex", { models: [{ id: "other", name: "Other" }, SOL] }), own = { modeId: null, modelId: SOL.id, effort: "low", speed: "fast" };
  setModelPreference("codex", SOL.id, { effort: "low", fast: true });
  expect(startChoice(sol, {})).toEqual(own);
  // "Default model" is a choice too.
  expect([startChoice(sol, { modelId: null }), startChoice(sol, { modeId: "plan" }), startChoice(sol, { modelId: "other" })]).toEqual([
    { modeId: null, modelId: null }, { ...own, modeId: "plan" }, { modeId: null, modelId: "other" }]);
  setFavoriteModel("codex", "gpt-6-luna");
  // That computer doesn't have this one.
  expect(startChoice(sol, {})).toEqual({ modeId: null, modelId: null });
  setFavoriteModel("codex", SOL.id);
  const { id } = await spawnNewChatTab(args), sent = () => operate.mock.calls.flatMap(([, operation, params]) => operation === "AGENT_SET_MODEL" ? [(params as { modelId: string }).modelId] : []);
  operate.mockImplementation(async (_to, operation) => operation === "AGENT_SET_MODEL" ? { ok: false, reason: "refused" } : { ok: true });
  await createRemoteChat(id, sol, null, {});
  const other = await spawnNewChatTab(args);
  await expect(createRemoteChat(other.id, sol, null, { modelId: "other" })).rejects.toMatchObject({ reason: "refused" });
  expect([sent(), isNewRemoteChat(id), isNewRemoteChat(other.id)]).toEqual([[SOL.id, "other"], false, true]);
});

it("stays unsent when its computer refuses it", async () => {
  const { id } = await spawnNewChatTab(args);
  operate.mockResolvedValue({ ok: false, reason: "capability-not-granted" });
  await expect(createRemoteChat(id, codex, null, {})).rejects.toMatchObject({ reason: "capability-not-granted" });
  expect(isNewRemoteChat(id)).toBe(true);
  expect(operate.mock.lastCall![2]).toEqual({ chat: { chatId: parseRemoteScopedId(id)!.id, agentId: "codex" } });
});

it("offers only agents that can work there, the person's own default first", () => {
  const list = (...agents: RemoteAgentRow[]) => ({ checkedAt: 1, agents }) as RemoteAgentsList;
  expect(readyAgents(undefined)).toEqual([]);
  expect(readyAgents(list(
    row("claude", { signIn: "signed-out" }), row("codex", { allowed: false }), row("cursor", { runtime: null }), row("antigravity", { unavailable: ["not-installed"] as never }), row("opencode", { signIn: "configured" }),
  )).map(({ provider }) => provider)).toEqual(["opencode"]);
  const ready = [row("claude"), row("codex")];
  expect(agentForNewChat(ready, null, null)?.provider).toBe("claude");
  expect(agentForNewChat(ready, null, "codex")?.provider).toBe("codex");
  expect(agentForNewChat(ready, "claude", "codex")?.provider).toBe("claude");
  // One that was signed out meanwhile.
  expect(agentForNewChat(ready, "opencode", "codex")?.provider).toBe("codex");
  expect(agentForNewChat([], "codex", "codex")).toBeNull();
  // One whose program is still to come: when it was chosen, or when no other can start.
  const comes = row("claude", { runtime: null, signIn: "unavailable", unavailable: ["not-installed"], coming: {} });
  expect(readyAgents(list(comes, row("codex"))).map(({ provider }) => provider)).toEqual(["claude", "codex"]);
  expect(agentForNewChat([comes, row("codex")], null, "claude")?.provider).toBe("codex");
  expect(agentForNewChat([comes, row("codex")], "claude", "codex")?.provider).toBe("claude");
  expect(agentForNewChat([row("cursor", { coming: {} }), comes], null, "claude")?.provider).toBe("claude");
});
