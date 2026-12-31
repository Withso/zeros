import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionNotification } from "@zeros/protocol/agent-events";
import { closeZerosDb, openZerosDb, setZerosDbPathForTesting } from "../db";
import { getChat, listChats, upsertChat, type ChatRow } from "../db/chats";
import { searchMessages } from "../db/messages";
import { upsertRepoByRoot } from "../db/projects";
import * as turnsGit from "../git/turns-git";
import type { TransportClient } from "../transport/types";
import type { EngineMessage } from "../types";
import type { WorkspaceService } from "../workspace/service";
import { ZerosEngine } from "../zeros-engine";

interface Internals {
  workspace: WorkspaceService;
  router: { register(client: TransportClient): void };
  sessionAgent: Map<string, string>;
  sessionChat: Map<string, string>;
  conversationExecution: Map<string, string>;
  agents: {
    endSession(agentId: string, executionId: string): Promise<void>;
    cancel(agentId: string, executionId: string): Promise<void>;
    prompt(...args: unknown[]): Promise<unknown>;
    loadSession(...args: unknown[]): Promise<unknown>;
    newSession(...args: unknown[]): Promise<unknown>;
    ensureAgent(...args: unknown[]): Promise<unknown>;
    events: { onSessionUpdate(agentId: string, notification: SessionNotification): void };
  };
  handleMessage(message: unknown, client: TransportClient): Promise<void>;
}

let base: string, root: string, state: Internals, replies: EngineMessage[], client: TransportClient;
const chat = (id: string, folder: string): ChatRow => ({
  id, folder, agentId: "claude", agentName: "Claude", model: null, effort: "", permissionMode: "auto", lastModeId: null,
  prePlanModeId: null, fast: false, additionalDirectories: [], title: id, createdAt: 1, updatedAt: 1, sessionId: null,
  pinned: false, archived: false, sourceChatId: null, kind: "chat",
});
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const say = (execution: string, text: string) => state.agents.events.onSessionUpdate("claude", {
  sessionId: execution, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
} as SessionNotification);
const prompt = (execution: string, id: string) => state.handleMessage({
  type: "AGENT_PROMPT", source: "browser", id, timestamp: Date.now(), agentId: "claude", sessionId: execution, userMessageId: id,
  prompt: [{ type: "text", text: `zebrafish ${id}` }],
}, client);
function route(chatId: string) {
  const execution = `execution-${chatId}`;
  state.sessionAgent.set(execution, "claude");
  state.sessionChat.set(execution, chatId);
  state.conversationExecution.set(chatId, execution);
  return execution;
}
async function removeFolder() {
  await state.handleMessage({ type: "WORKSPACE_REQUEST", source: "browser", id: "remove", timestamp: 1, op: "project.remove",
    params: { repoRoot: root, deleteChats: true } }, client);
  return replies.find(item => "requestId" in item && item.requestId === "remove");
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "zeros-removed-folder-")));
  root = path.join(base, "repo");
  execFileSync("git", ["init", "-q", root]);
  writeFileSync(path.join(root, "a.txt"), "before\n");
  // Finder's Drive folder is a sibling of the workspaces directory.
  vi.stubEnv("ZEROS_WORKSPACES_DIR", path.join(base, "workspaces"));
  setZerosDbPathForTesting(path.join(base, "zeros.db"));
  upsertRepoByRoot({ repoRoot: root });
  state = new ZerosEngine({ root, port: 29919 }) as unknown as Internals;
  replies = [];
  client = { id: "desktop", kind: "local", send: (message: EngineMessage) => replies.push(message), close: vi.fn() } as never;
  state.router.register(client);
  vi.spyOn(state.agents, "endSession").mockResolvedValue();
});
afterEach(async () => {
  await state.workspace.chatErasures.stop();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  closeZerosDb();
  setZerosDbPathForTesting(null);
  rmSync(base, { recursive: true, force: true });
});

it("stops an agent that writes in the removed folder, and nothing of its chat comes back", async () => {
  upsertChat(chat("gone", root));
  const execution = route("gone");
  let started!: () => void, stop!: () => void;
  const working = new Promise<void>(resolve => { started = resolve; });
  vi.spyOn(state.agents, "prompt").mockImplementation(async () => {
    say(execution, "zebrafish answer");
    writeFileSync(path.join(root, "a.txt"), "after\n");
    started();
    await new Promise<void>(resolve => { stop = resolve; });
    say(execution, "zebrafish while stopping");
    return { stopReason: "cancelled" };
  });
  const cancel = vi.spyOn(state.agents, "cancel").mockImplementation(async () => { stop(); });
  const turn = prompt(execution, "question");
  await working;
  expect(searchMessages("zebrafish").length).toBeGreaterThan(0);
  expect(git("for-each-ref", "refs/zeros/turns/gone/")).not.toBe("");

  expect(await removeFolder()).toMatchObject({ type: "WORKSPACE_RESPONSE", result: { ok: true, chats: 1 } });
  expect(cancel).toHaveBeenCalledOnce();
  expect(state.agents.endSession).toHaveBeenCalledWith("claude", execution);
  say(execution, "zebrafish after the end");
  await turn;
  await state.workspace.chatErasures.start();
  await new Promise(resolve => setTimeout(resolve, 200));

  expect(searchMessages("zebrafish")).toEqual([]);
  expect(listChats()).toEqual([]);
  for (const table of ["chat_messages", "turns"]) expect(openZerosDb().prepare(`SELECT count(*) n FROM ${table}`).get()).toEqual({ n: 0 });
  expect(git("for-each-ref", "refs/zeros/")).toBe("");

  const load = vi.spyOn(state.agents, "loadSession");
  await state.handleMessage({ type: "AGENT_LOAD_SESSION", id: "again", timestamp: 1, source: "browser", agentId: "claude", chatId: "gone", cwd: root }, client);
  expect(load).not.toHaveBeenCalled();
});

it("starts no agent in the folder while the others are stopped", async () => {
  upsertChat(chat("working", root));
  route("working");
  let release!: () => void, stopping!: () => void;
  const reached = new Promise<void>(resolve => { stopping = resolve; }), stopped = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(state.agents.endSession).mockImplementation(async () => { stopping(); await stopped; });
  let started!: () => void, ready!: () => void;
  const starting = new Promise<void>(resolve => { started = resolve; }), initialized = new Promise<void>(resolve => { ready = resolve; });
  vi.spyOn(state.agents, "ensureAgent").mockImplementation(async () => { started(); await initialized; return {}; });
  const newSession = vi.spyOn(state.agents, "newSession").mockResolvedValue({ executionId: "x", sessionId: "x" });
  const start = (id: string) => state.handleMessage({ type: "AGENT_NEW_SESSION", id: `start-${id}`, timestamp: 1, source: "browser",
    agentId: "claude", chatId: id, cwd: root }, client);
  // This one began before the removal, and its chat is saved only later.
  const early = start("early");
  await starting;
  const removal = removeFolder();
  await reached;
  for (const id of ["early", "late"]) upsertChat(chat(id, root));
  await start("late");
  ready();
  await early;
  release();
  expect(await removal).toMatchObject({ result: { ok: true, chats: 3 } });
  expect(newSession).not.toHaveBeenCalled();
  for (const id of ["early", "late"]) expect(replies.find(item => "requestId" in item && item.requestId === `start-${id}`))
    .toMatchObject({ type: "AGENT_ERROR", failure: { kind: "lifecycle-superseded" } });
  expect(listChats()).toEqual([]);
});

it("removes a file copy that Git finishes only after the chat was deleted", async () => {
  upsertChat(chat("gone", root));
  const execution = route("gone"), capture = turnsGit.snapshotWorkingTree;
  let reached!: () => void, release!: () => void;
  const taking = new Promise<void>(resolve => { reached = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(turnsGit, "snapshotWorkingTree").mockImplementation(async (cwd, ref, options) => {
    if (ref.endsWith("__post")) { reached(); await held; }
    return capture(cwd, ref, options);
  });
  vi.spyOn(state.agents, "cancel").mockResolvedValue();
  vi.spyOn(state.agents, "prompt").mockImplementation(async () => {
    writeFileSync(path.join(root, "a.txt"), "after\n");
    return { stopReason: "end_turn" };
  });
  const turn = prompt(execution, "question");
  await taking;
  await removeFolder();
  await state.workspace.chatErasures.start();
  release();
  await turn;
  await vi.waitFor(() => expect(git("for-each-ref", "refs/zeros/")).toBe(""));
  expect(getChat("gone")).toBeNull();
  expect(openZerosDb().prepare("SELECT count(*) n FROM turns").get()).toEqual({ n: 0 });
}, 20_000);
