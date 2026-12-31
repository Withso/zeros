// The Zeros Local CLI reaches providers only through the desktop's own
// handlers. A chat an agent starts binds and prompts exactly like a chat the
// user opens, and the prompt is accepted before the handler first awaits.
// Human messages share links and lift the user's Stop; agent deliveries do
// neither. A user's Stop is recorded, an agent's cancel is not.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { initialAgentControlAvailability } from "@zeros/protocol/agent-control-rollout";
import type { EngineMessage } from "../types";
import { resumedMessageId } from "../../../shared/resumed-message";
import { ZerosEngine } from "../index";
import { setAgentControlAvailability } from "../agent-control/availability";
import { closeZerosDb, setZerosDbPathForTesting } from "../db";
import { upsertChat, type ChatRow } from "../db/chats";
import { AgentFailureError } from "../agents/types";
import { insertLocalLink, upsertLocalFollow, isHumanStopped, localSharesForChats, recordHumanStop } from "../db/local-orchestration";
import { listChatMessagesAfterOrd } from "../db/messages";
import { engineRuntimeDir } from "../db/paths";
import { upsertRepoByRoot } from "../db/projects";
import { stripInheritedLocalCliEnv } from "../local-orchestration/admission";
import type { LocalEnginePorts } from "../local-orchestration/engine-ports";
import type { LocalOrchestrationService } from "../local-orchestration/service";
import { channel, schemeForChannel } from "../runtime";
import type { TransportClient } from "../transport/types";

interface Internals {
  ownerAccountSub: string;
  workingChatCount(): number;
  publishPrivateHostControl(line: string): void;
  pendingQuestionRequests: Map<string, unknown>;
  router: { register(client: TransportClient): void };
  sessionWorkspace: Map<string, string>;
  workspace: { pendingSetup: Map<string, import("../git/setup-runner").PendingSetup> };
  agents: {
    events: {
      onQuestionRequest(agent: string, id: string, request: { sessionId: string; blocking: boolean; questions: [] }): void;
      onPermissionRequest(agent: string, id: string, request: { sessionId: string; toolCall: object; options: [] }): void;
    };
    setupNotice(sessionId: string, turnId: string): string;
    ensureAgent: (...args: unknown[]) => Promise<unknown>;
    newSession: (...args: unknown[]) => Promise<unknown>;
    prompt: (...args: unknown[]) => Promise<unknown>;
    steer: (...args: unknown[]) => Promise<unknown>;
    cancel: (...args: unknown[]) => Promise<void>;
  };
  activeTurnSnapshots: Map<string, unknown>;
  runs: { start: (...args: unknown[]) => Promise<unknown> };
  sessionAgent: Map<string, string>;
  sessionChat: Map<string, string>;
  conversationExecution: Map<string, string>;
  activePromptContexts: Map<string, { turnId: string; startedAt: number; lastActivityAt: number }>;
  localOrchestration: { ports: LocalEnginePorts; service: LocalOrchestrationService } | null;
  localOrchestrationWorkspaces: Set<string>;
  agentSpawnOpts: (...args: unknown[]) => Promise<unknown>;
  finishTurn: (...args: unknown[]) => Promise<void>;
  handleMessage(message: EngineMessage, client: TransportClient): Promise<void>;
  startRunOnCreateActions(workspaceId: string): void;
  clearBusy(): void;
}

const roots: string[] = [];
const engines: Internals[] = [];

function chatRow(id: string, folder: string): ChatRow {
  return {
    id,
    folder,
    agentId: "claude",
    agentName: "Claude Code",
    model: null,
    effort: "high",
    permissionMode: "auto",
    lastModeId: "auto",
    prePlanModeId: null,
    fast: false,
    additionalDirectories: [],
    title: id,
    createdAt: 1,
    updatedAt: 1,
    sessionId: null,
    providerBinding: null,
    providerMetadata: null,
    pinned: false,
    archived: false,
    sourceChatId: null,
    kind: null,
  };
}

function setup(port: number) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-local-engine-"));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-local-engine-repo-"));
  roots.push(root, repo);
  // Finder's Drive folder is a sibling of the workspaces directory.
  vi.stubEnv("ZEROS_WORKSPACES_DIR", path.join(root, "workspaces"));
  setZerosDbPathForTesting(path.join(root, "zeros.db"));
  upsertRepoByRoot({ repoRoot: repo, name: "repo" });
  setAgentControlAvailability({ ...initialAgentControlAvailability(), localOrchestration: true });
  const engine = new ZerosEngine({ root, port });
  const state = engine as unknown as Internals;
  engines.push(state);
  vi.spyOn(state, "agentSpawnOpts").mockResolvedValue({ cwd: repo, env: {} });
  vi.spyOn(state.agents, "ensureAgent").mockResolvedValue({});
  vi.spyOn(state, "finishTurn").mockResolvedValue(undefined);
  return { state, repo };
}

function renderer(id = "renderer-1") {
  const messages: EngineMessage[] = [];
  const client: TransportClient = { id, kind: "local", send: (m) => messages.push(m), close: vi.fn() };
  return { client, messages };
}

afterEach(() => {
  for (const state of engines.splice(0)) state.clearBusy();
  setAgentControlAvailability(initialAgentControlAvailability());
  closeZerosDb();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (roots.length > 0) {
    const dir = roots.pop()!;
    fs.rmSync(engineRuntimeDir(dir), { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Zeros Local CLI in the engine", () => {
  it.each([false, true])("checks setup for an agent-started chat unless it waited already (waited %s)", async waited => {
    const { state, repo } = setup(31_100);
    upsertChat(chatRow("child", repo));
    vi.spyOn(state.agents, "newSession").mockResolvedValue({ executionId: "exec-child", sessionId: "exec-child" });
    let note: string | undefined;
    vi.spyOn(state.agents, "prompt").mockImplementation(async () => {
      state.sessionWorkspace.set("exec-child", "existing");
      state.workspace.pendingSetup.set("existing", { automatic: { command: "make deps" }, requests: 0 });
      note = state.agents.setupNotice("exec-child", "first");
      return { stopReason: "end_turn" };
    });
    await state.localOrchestration!.ports.startTurn({
      chatId: "child", agentId: "claude", folder: repo, env: {}, text: "work", turnId: "first",
      presentation: { displayText: "work", ...(waited && { waitedForSetup: true }) },
    });
    await vi.waitFor(() => expect(note).toBeDefined());
    const rows = listChatMessagesAfterOrd("child", 0, 10);
    expect(rows.map(row => JSON.parse(row.payload).text)).toEqual(["work"]);
    if (waited) expect(note).toBe("");
    else expect(note).toContain("about to start");
  });

  it.each(["opencode", "antigravity"])("recognizes %s before the first registry refresh", async agent => {
    const { state, repo } = setup(31_101);
    const { ports, service } = state.localOrchestration!;
    upsertChat(chatRow("caller", repo));
    vi.spyOn(ports, "currentInitialize").mockResolvedValue({ protocolVersion: 1,
      _meta: { models: [{ value: "live-model", label: "Live model" }] } });
    vi.spyOn(ports, "agentConnection").mockReturnValue({ connected: true });
    const result = await service.call({ chatId: "caller", executionId: "exec", agentId: "claude", surface: "cli" },
      { protocol: 1, command: "models", args: { agent } });
    expect(result).toMatchObject({ ok: true, result: { models: [{ agent, model: "live-model" }] } });
  });

  it("binds and prompts an agent-started chat through the desktop's own handlers", async () => {
    const { state, repo } = setup(31_101);
    upsertChat(chatRow("child", repo));
    upsertChat(chatRow("other", repo));
    vi.spyOn(state.agents, "newSession").mockResolvedValue({ executionId: "exec-child", sessionId: "exec-child" });
    let finish!: (value: unknown) => void;
    const prompt = vi.spyOn(state.agents, "prompt").mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    const local = state.localOrchestration!;
    const terminal = vi.spyOn(local.service, "onTurnTerminal");

    const link = `${schemeForChannel(channel())}://chat/other`;
    const outcome = await local.ports.startTurn({
      chatId: "child",
      agentId: "claude",
      folder: repo,
      env: { ZEROS_PERMISSION_MODE: "auto" },
      text: `Coordinate with ${link}`,
      turnId: "user-child-1",
    });

    expect(outcome).toEqual({ kind: "accepted", executionId: "exec-child", turnId: "user-child-1" });
    expect(state.conversationExecution.get("child")).toBe("exec-child");
    expect(state.activePromptContexts.get("exec-child")?.turnId).toBe("user-child-1");
    expect(local.ports.liveChat("child").activeTurn?.turnId).toBe("user-child-1");
    const persisted = listChatMessagesAfterOrd("child", 0, 10).map((row) => JSON.parse(row.payload) as { role?: string; text?: string });
    expect(persisted).toEqual([expect.objectContaining({ role: "user", text: `Coordinate with ${link}` })]);
    // An agent's delivery is not a person sharing a link.
    expect(localSharesForChats(["child"])).toEqual([]);

    // A second start while the turn runs is refused as busy, not queued.
    expect((await local.ports.startTurn({ chatId: "child", agentId: "claude", folder: repo, env: {}, text: "again", turnId: "user-child-2" })).kind).toBe("busy");

    // The provider sees the prompt once the pre-turn snapshot is recorded.
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(1));
    finish({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(terminal).toHaveBeenCalledWith({ chatId: "child", turnId: "user-child-1", status: "completed" }));
    expect(state.activePromptContexts.has("exec-child")).toBe(false);
    expect(local.ports.liveChat("child").activeTurn).toBeNull();
  });

  it("streams an agent's message into a running chat at once, under its sender", async () => {
    const { state, repo } = setup(31_108);
    upsertChat({ ...chatRow("lead", repo), title: "Lead" });
    upsertChat(chatRow("c", repo));
    state.sessionAgent.set("exec-c", "claude");
    state.sessionChat.set("exec-c", "c");
    state.conversationExecution.set("c", "exec-c");
    state.activeTurnSnapshots.set("exec-c", { turnId: "user-c-1" });
    vi.spyOn(state.agents, "steer").mockResolvedValue("delivered");
    const { client, messages } = renderer();
    state.router.register(client);
    const localFrom = { chatId: "lead", title: "Lead", agentId: "claude", link: "zeros-dev://chat/lead" };
    const outcome = await state.localOrchestration!.ports.steer({
      chatId: "c",
      executionId: "exec-c",
      agentId: "claude",
      text: '[Zeros] From agent "Lead" (zeros-dev://chat/lead):\n\nuse option B',
      messageId: "m-1",
      presentation: { displayText: "use option B", localFrom },
    });
    expect(outcome).toEqual({ kind: "delivered" });
    // Every open view gets the whole row now, not after the turn ends.
    const updates = messages
      .filter((m) => m.type === "AGENT_SESSION_UPDATE")
      .map((m) => (m as unknown as { chatId?: string; notification: { update: unknown } }));
    expect(updates).toContainEqual(expect.objectContaining({
      chatId: "c",
      notification: expect.objectContaining({
        update: {
          sessionUpdate: "user_message_recorded",
          message: expect.objectContaining({ id: "m-1", role: "user", text: "use option B", steeredTurnId: "user-c-1", localFrom }),
        },
      }),
    }));
    // The transcript stores the sender's words and who sent them; the
    // provider got the labelled text.
    const rows = listChatMessagesAfterOrd("c", 0, 10).map((row) => JSON.parse(row.payload) as Record<string, unknown>);
    expect(rows).toEqual([expect.objectContaining({ id: "m-1", text: "use option B", localFrom })]);
    // Another agent's message is not a Send now: it moves nothing to the background.
    expect(state.agents.steer).toHaveBeenCalledWith("claude", "exec-c", [{ type: "text", text: '[Zeros] From agent "Lead" (zeros-dev://chat/lead):\n\nuse option B' }], expect.any(Function), false);
  });

  it("records a note that starts an idle chat's turn as a note row", async () => {
    const { state, repo } = setup(31_109);
    upsertChat(chatRow("f", repo));
    vi.spyOn(state.agents, "newSession").mockResolvedValue({ executionId: "exec-f", sessionId: "exec-f" });
    vi.spyOn(state.agents, "prompt").mockImplementation(() => new Promise(() => {}));
    const { client, messages } = renderer();
    state.router.register(client);
    const localNote = { chatId: "w", title: "Worker", agentId: "codex", link: "zeros-dev://chat/w", event: "done" as const, status: "completed" };
    const outcome = await state.localOrchestration!.ports.startTurn({
      chatId: "f",
      agentId: "claude",
      folder: repo,
      env: {},
      text: '[Zeros] Chat "Worker" (zeros-dev://chat/w) finished its turn: completed.\nRead it with: …',
      turnId: "user-note-1",
      presentation: { displayText: 'Chat "Worker" finished its turn: completed.', localNote },
    });
    expect(outcome.kind).toBe("accepted");
    const rows = listChatMessagesAfterOrd("f", 0, 10).map((row) => JSON.parse(row.payload) as Record<string, unknown>);
    expect(rows).toEqual([expect.objectContaining({ id: "user-note-1", role: "user", text: 'Chat "Worker" finished its turn: completed.', localNote })]);
    expect(messages.some((m) => m.type === "AGENT_SESSION_UPDATE" &&
      (m as unknown as { notification: { update: { sessionUpdate?: string } } }).notification.update.sessionUpdate === "user_message_recorded")).toBe(true);
  });

  it.each(["Look at these", ""])("shows what another computer sent as its words (%j) and its files, and never where they lie", async words => {
    const { state, repo } = setup(31_110);
    upsertChat(chatRow("shared", repo));
    vi.spyOn(state.agents, "newSession").mockResolvedValue({ executionId: "exec-shared", sessionId: "exec-shared" });
    const prompt = vi.spyOn(state.agents, "prompt").mockImplementation(() => new Promise(() => {}));
    const { client, messages } = renderer();
    state.router.register(client);
    const [picture, table] = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
    const text = [words, `[Attachment] Path: ".context/attachments/${picture}/plan.png"`].filter(Boolean).join("\n\n");
    const outcome = await state.localOrchestration!.ports.startTurn({
      chatId: "shared", agentId: "claude", folder: repo, env: {}, text, turnId: "from-device",
      presentation: { displayText: words, files: [
        { attachmentId: picture!, name: "plan.png", mimeType: "image/png", size: 5 },
        { attachmentId: table!, name: "Zahlen 1.csv", mimeType: "text/csv", size: 0 },
      ] },
    });
    expect(outcome.kind).toBe("accepted");
    const attachments = [
      { attachmentId: picture, name: "plan.png", mimeType: "image/png", size: 5, kind: "image", delivery: "reference", diskPath: `.context/attachments/${picture}/plan.png` },
      { attachmentId: table, name: "Zahlen 1.csv", mimeType: "text/csv", size: 0, kind: "file", delivery: "reference", diskPath: `.context/attachments/${table}/Zahlen_1.csv` },
    ];
    const row = { id: "from-device", role: "user", text: words, attachments,
      segments: [...attachments.map(file => ({ ...file, type: "attachment" })), ...(words ? [{ type: "text", text: words }] : [])] };
    expect(listChatMessagesAfterOrd("shared", 0, 10).map(item => JSON.parse(item.payload) as unknown)).toEqual([expect.objectContaining(row)]);
    expect(messages.flatMap(m => m.type === "AGENT_SESSION_UPDATE" ? [(m as unknown as { notification: { update: { message?: unknown } } }).notification.update.message] : []))
      .toContainEqual(expect.objectContaining(row));
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledOnce());
    expect(JSON.stringify(prompt.mock.calls[0])).toContain(`${picture}/plan.png`);
  });

  it.each(["open", "send"])("a restored chat receives its interruption only on %s", async action => {
    const { state, repo } = setup(31_115);
    for (const chatId of ["p", "worker"]) upsertChat(chatRow(chatId, repo));
    state.sessionAgent.set("exec-p", "claude");
    state.sessionChat.set("exec-p", "p");
    state.conversationExecution.set("p", "exec-p");
    const prompt = vi.spyOn(state.agents, "prompt").mockResolvedValue({ stopReason: "end_turn" });
    const { client } = renderer();
    state.router.register(client);
    upsertLocalFollow({ followerChatId: "p", targetChatId: "worker", turnId: "work", events: ["done"] });
    state.localOrchestration!.service.onTurnInterrupted({ chatId: "worker", turnId: "work" });
    expect(prompt).not.toHaveBeenCalled();
    const open = { type: "WORKSPACE_REQUEST", id: "open", source: "browser", timestamp: 1, op: "local.chatOpened",
      params: { chatId: "p", folder: repo } } as EngineMessage;
    await state.handleMessage(action === "open" ? open : {
      type: "AGENT_PROMPT", id: "human", source: "browser", timestamp: 1, sessionId: "exec-p", agentId: "claude",
      userMessageId: "user-p", prompt: [{ type: "text", text: "Next task" }],
    } as EngineMessage, client);
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledOnce());
    await state.handleMessage(open, client);
    expect(prompt).toHaveBeenCalledOnce();
    const body = JSON.stringify(prompt.mock.calls[0]![2]);
    expect(body).toContain("Zeros closed");
    if (action === "send") expect(body).toContain("Next task");
    const messages = listChatMessagesAfterOrd("p", 0, 10).map(row => JSON.parse(row.payload));
    expect(messages.filter(row => row.localNote)).toMatchObject([{ localNote: { status: "interrupted", chatId: "worker" } }]);
  });

  it("publishes alert hints before delivering the limit and resumed completion notes", async () => {
    const { state, repo } = setup(31_117);
    const { client, messages } = renderer();
    state.router.register(client);
    for (const id of ["lead", "worker"]) upsertChat(chatRow(id, repo));
    insertLocalLink({ chatId: "worker", parentChatId: "lead", requestId: "create" });
    upsertLocalFollow({ followerChatId: "lead", targetChatId: "worker", turnId: "work", events: ["done"] });
    state.sessionAgent.set("exec-lead", "claude");
    state.sessionChat.set("exec-lead", "lead");
    state.conversationExecution.set("lead", "exec-lead");
    state.activePromptContexts.set("exec-lead", { turnId: "busy", startedAt: Date.now(), lastActivityAt: Date.now() });
    const { service, ports } = state.localOrchestration!;
    const steer = vi.spyOn(ports, "steer").mockResolvedValue({ kind: "delivered" });
    const terminal = vi.spyOn(service, "onTurnTerminal");
    const reset = Date.now() + 60_000;
    vi.spyOn(state.agents, "newSession").mockResolvedValue({ executionId: "child", sessionId: "child" });
    vi.spyOn(state.agents, "prompt")
      .mockRejectedValueOnce(new AgentFailureError({ kind: "rate-limited", message: "Usage limit", limitResetsAt: reset }))
      .mockResolvedValue({ stopReason: "end_turn" });
    const run = async (turnId: string, status: "failed" | "completed") => {
      await ports.startTurn({ chatId: "worker", agentId: "claude", folder: repo, env: {}, text: "work", turnId });
      await vi.waitFor(() => expect(terminal).toHaveBeenCalledWith(expect.objectContaining({ turnId, status })));
      expect(messages).toContainEqual(expect.objectContaining({
        type: "AGENT_SESSION_UPDATE", chatId: "worker",
        notification: expect.objectContaining({ update: expect.objectContaining({
          sessionUpdate: "turn_state", turnId, state: status, agentStarted: true, reportsToAgent: true,
        }) }),
      }));
    };

    await run("work", "failed");
    const resumed = resumedMessageId("work");
    expect(service.reportsToAgent("worker", "done", resumed)).toBe(false);
    await state.handleMessage({ type: "WORKSPACE_REQUEST", id: "wait", source: "browser", timestamp: 1,
      op: "local.limitWait", params: { folder: repo, chatId: "worker", turnId: "work", reset } } as EngineMessage, client);
    expect(steer.mock.calls[0]?.[0]).toMatchObject({ chatId: "lead", text: expect.stringContaining("automatically"),
      presentation: { localNote: { status: "failed", reason: "Usage limit", failureKind: "usage_limit" } } });
    expect(service.reportsToAgent("worker", "done", "work")).toBe(false);
    await run(resumed, "completed");
    expect(steer).toHaveBeenCalledTimes(2);
    expect(steer.mock.calls[1]?.[0]).toMatchObject({ chatId: "lead", presentation: { localNote: { status: "completed" } } });
    expect(service.localAlertHints("worker", "done", resumed)).toEqual({ agentStarted: true });
  });

  it("keeps the worker note and the lead's own error when both hit the same limit", async () => {
    const { state, repo } = setup(31_116);
    for (const chatId of ["p", "worker"]) upsertChat(chatRow(chatId, repo));
    vi.spyOn(state.agents, "newSession").mockResolvedValueOnce({ executionId: "child", sessionId: "child" })
      .mockResolvedValueOnce({ executionId: "parent", sessionId: "parent" });
    const limit = "Codex rate limit: You’ve hit your usage limit. Try again at 4:30 PM.";
    const prompt = vi.spyOn(state.agents, "prompt").mockRejectedValue(new AgentFailureError({ kind: "rate-limited", message: limit }));
    upsertLocalFollow({ followerChatId: "p", targetChatId: "worker", turnId: "work", events: ["done"] });
    await state.localOrchestration!.ports.startTurn({ chatId: "worker", agentId: "claude", folder: repo, env: {}, text: "work", turnId: "work" });
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(2));
    const messages = listChatMessagesAfterOrd("p", 0, 10).map(row => JSON.parse(row.payload));
    expect(messages).toContainEqual(expect.objectContaining({ localNote: expect.objectContaining({ reason: limit }) }));
    expect(messages).toContainEqual(expect.objectContaining({ kind: "error_notice", message: limit }));
  });

  it("shares links the user writes and lifts the user's Stop", async () => {
    const { state, repo } = setup(31_102);
    upsertChat(chatRow("p", repo));
    upsertChat(chatRow("x", repo));
    state.sessionAgent.set("exec-p", "claude");
    state.sessionChat.set("exec-p", "p");
    state.conversationExecution.set("p", "exec-p");
    vi.spyOn(state.agents, "prompt").mockResolvedValue({ stopReason: "end_turn" });
    recordHumanStop("p");
    const queue = vi.fn();
    state.localOrchestration!.ports.ownerQueue = queue;
    const { client } = renderer();
    state.router.register(client);
    await state.handleMessage(
      {
        type: "AGENT_PROMPT",
        id: "prompt-1",
        source: "browser",
        timestamp: 1,
        agentId: "claude",
        sessionId: "exec-p",
        prompt: [{ type: "text", text: `Look at ${schemeForChannel(channel())}://chat/x` }],
        userMessageId: "user-p-1",
      } as EngineMessage,
      client,
    );
    expect(localSharesForChats(["p"])).toEqual([expect.objectContaining({ holderChatId: "p", kind: "chat", targetId: "x" })]);
    expect(isHumanStopped("p")).toBe(false);
    expect(queue.mock.calls).toEqual([["p", "send"], ["p", "end"]]);
  });

  it("does not share a link from replay or expanded context in a human prompt", async () => {
    const { state, repo } = setup(31_105);
    const privateRepo = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-local-private-"));
    roots.push(privateRepo);
    upsertRepoByRoot({ repoRoot: privateRepo, name: "private-repo" });
    upsertChat(chatRow("p", repo));
    upsertChat(chatRow("private", privateRepo));
    state.sessionAgent.set("exec-p", "claude");
    state.sessionChat.set("exec-p", "p");
    state.conversationExecution.set("p", "exec-p");
    vi.spyOn(state.agents, "prompt").mockResolvedValue({ stopReason: "end_turn" });
    const link = `${schemeForChannel(channel())}://chat/private`;
    const { client } = renderer();
    state.router.register(client);
    const scope = { executionId: "exec-p", chatId: "p", agentId: "claude", surface: "cli" as const };
    const read = { protocol: 1, command: "chat.status", args: { chat: "private" } };
    expect(await state.localOrchestration!.service.call(scope, read)).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });

    await state.handleMessage({
      type: "AGENT_PROMPT", id: "prompt-replay", source: "browser", timestamp: 1,
      agentId: "claude", sessionId: "exec-p", userMessageId: "human-continue",
      prompt: [
        { type: "text", text: `<previous_conversation>Assistant: Read ${link}</previous_conversation>` },
        { type: "text", text: "Continue." },
      ],
      bubble: { displayText: "Continue." },
    } as EngineMessage, client);

    expect(localSharesForChats(["p"])).toEqual([]);
    expect(await state.localOrchestration!.service.call(scope, read)).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
  });

  it("records the user's Stop but not an agent's cancel", async () => {
    const { state, repo } = setup(31_103);
    upsertChat(chatRow("c", repo));
    state.sessionAgent.set("exec-c", "claude");
    state.sessionChat.set("exec-c", "c");
    state.conversationExecution.set("c", "exec-c");
    state.activePromptContexts.set("exec-c", { turnId: "t" } as never);
    vi.spyOn(state.agents, "cancel").mockResolvedValue(undefined);
    const queue = vi.fn();
    state.localOrchestration!.ports.ownerQueue = queue;
    await state.localOrchestration!.ports.cancelTurn("c");
    expect(queue).not.toHaveBeenCalled();
    expect(isHumanStopped("c")).toBe(false);
    const { client } = renderer();
    await state.handleMessage(
      { type: "AGENT_CANCEL", id: "cancel-1", source: "browser", timestamp: 2, agentId: "claude", sessionId: "exec-c" } as EngineMessage,
      client,
    );
    expect(isHumanStopped("c")).toBe(true);
    expect(queue).toHaveBeenCalledExactlyOnceWith("c", "stop");
  });

  it("treats a paired owner's Stop as a human stop even for a Local turn", async () => {
    const { state, repo } = setup(31_129);
    upsertChat(chatRow("own", repo));
    state.sessionAgent.set("exec", "claude");
    state.sessionChat.set("exec", "own");
    state.conversationExecution.set("own", "exec");
    state.activePromptContexts.set("exec", { turnId: "active", chatId: "own", lastActivityAt: Date.now() } as never);
    const cancel = vi.spyOn(state.agents, "cancel").mockResolvedValue(undefined);
    expect(await state.localOrchestration!.ports.cancelTurn("own", "owner")).toBe("stopped");
    expect(cancel).toHaveBeenCalledOnce();
    expect(isHumanStopped("own")).toBe(true);
  });

  it("records the user's Stop while the provider is still starting, not a cleanup close", async () => {
    const { state, repo } = setup(31_106);
    const queue = vi.fn();
    state.localOrchestration!.ports.ownerQueue = queue;
    upsertChat(chatRow("warming", repo));
    upsertChat(chatRow("closing", repo));
    const { client } = renderer();
    await state.handleMessage(
      { type: "AGENT_CLOSE_SESSION", id: "close-cleanup", source: "browser", timestamp: 1, agentId: "claude", chatId: "closing" } as EngineMessage,
      client,
    );
    expect(isHumanStopped("closing")).toBe(false);
    await state.handleMessage(
      { type: "AGENT_CLOSE_SESSION", id: "stop-admission", source: "browser", timestamp: 2, agentId: "claude", chatId: "warming", userStop: true } as EngineMessage,
      client,
    );
    expect(isHumanStopped("warming")).toBe(true);
    expect(queue).toHaveBeenCalledExactlyOnceWith("warming", "stop");
  });

  it.each(["finished", "failed", "blocking_limit", "prompt_too_long", "cancelled", "reporting", "stopped", "archived", "remote"] as const)("publishes Local alerts for %s turns", async outcome => {
    const { state, repo } = setup(31_101);
    const chatId = "notice-" + outcome;
    upsertChat(chatRow(chatId, repo));
    state.ownerAccountSub = "original";
    const notices: unknown[] = [];
    vi.spyOn(state, "publishPrivateHostControl").mockImplementation(line => {
      const frame = JSON.parse(line);
      if (frame.type === "agent.notice") notices.push(frame);
    });
    if (outcome === "reporting" || outcome === "stopped" || outcome === "archived") {
      const { insertLocalLink, upsertLocalFollow } = await import("../db/local-orchestration");
      upsertChat({ ...chatRow("parent", repo), archived: outcome === "archived" });
      if (outcome === "stopped") recordHumanStop("parent");
      insertLocalLink({ chatId, parentChatId: "parent", requestId: "start" });
      upsertLocalFollow({ followerChatId: "parent", targetChatId: chatId, events: ["done", "question"], turnId: "turn" });
    }
    const sessionId = "exec-" + chatId;
    vi.spyOn(state.agents, "newSession").mockResolvedValue({ executionId: sessionId, sessionId });
    let finish!: () => void;
    vi.spyOn(state.agents, "prompt").mockImplementation(async () => {
      await new Promise<void>(resolve => { finish = resolve; });
      if (outcome === "failed") throw new Error("failed");
      return { stopReason: outcome === "cancelled" || outcome === "blocking_limit" || outcome === "prompt_too_long" ? outcome : "end_turn" };
    });
    const terminal = vi.spyOn(state.localOrchestration!.service, "onTurnTerminal").mockImplementation(() => {});
    await state.localOrchestration!.ports.startTurn({
      chatId, agentId: "claude", folder: repo, env: {}, text: "work", turnId: "turn",
    }, outcome === "remote" ? { current: () => true, dispatch: () => true } : undefined);
    await vi.waitFor(() => expect(finish).toBeDefined());
    state.ownerAccountSub = "next";
    expect(state.workingChatCount()).toBe(1);
    const notice = { type: "agent.notice", chatId, chatTitle: chatId, turnId: "turn", subject: "original", workspaceName: path.basename(repo) };
    if (outcome === "reporting") {
      vi.useFakeTimers();
      try {
        const ask = (id: string) => state.agents.events.onQuestionRequest("claude", id, { sessionId, blocking: true, questions: [] });
        ask("answered");
        state.pendingQuestionRequests.delete("answered");
        ask("open");
        await vi.advanceTimersByTimeAsync(59_999);
        expect(notices).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        expect(notices).toEqual([{ ...notice, kind: "answer", agentStarted: true, followedQuestion: true }]);
        state.pendingQuestionRequests.clear();
      } finally { vi.useRealTimers(); }
    }
    if (outcome === "stopped" || outcome === "archived") {
      state.agents.events.onQuestionRequest("claude", "q", { sessionId, blocking: true, questions: [] });
      expect.soft(notices).toEqual([{ ...notice, kind: "answer" }]);
      state.pendingQuestionRequests.clear();
    }
    if (outcome === "finished") {
      state.agents.events.onPermissionRequest("claude", "p", { sessionId, toolCall: {}, options: [] });
      expect(notices).toEqual([{ ...notice, kind: "approval" }]);
    }
    notices.length = 0;
    finish();
    await vi.waitFor(() => expect(terminal).toHaveBeenCalled());
    const silent = outcome === "cancelled" || outcome === "remote" || outcome === "reporting";
    const helper = outcome === "stopped" || outcome === "archived";
    const failed = ["failed", "blocking_limit", "prompt_too_long"].includes(outcome);
    expect(notices).toEqual(silent ? [] : [{ ...notice, kind: failed ? "failed" : "finished",
      ...(helper && { agentStarted: true }) }]);
  });

  it("tells every renderer which agent answered a card, once", () => {
    const { state } = setup(31_107);
    const internals = state as unknown as {
      pendingPermissionRequests: Map<string, { agentId: string; request: { sessionId: string } }>;
      agents: { answerPermission: (...args: unknown[]) => boolean };
      localAnsweredBy(id: string): { answeredBy?: unknown };
    };
    internals.pendingPermissionRequests.set("perm-9", { agentId: "claude", request: { sessionId: "exec-9" } });
    vi.spyOn(internals.agents, "answerPermission").mockReturnValue(true);
    const answeredBy = { kind: "agent" as const, chatId: "lead", title: "Lead", link: "zeros://chat/lead" };
    const handled = state.localOrchestration!.ports.answerPermission(
      { id: "perm-9", type: "permission", chatId: "c", executionId: "exec-9", agentId: "claude" },
      { outcome: { outcome: "selected", optionId: "allow" } } as never,
      answeredBy,
    );
    expect(handled).toBe(true);
    expect(internals.pendingPermissionRequests.has("perm-9")).toBe(false);
    expect(internals.localAnsweredBy("perm-9")).toEqual({ answeredBy });
    expect(internals.localAnsweredBy("perm-9")).toEqual({});
  });

  it("gives a workspace an agent created its setup but not the user's auto-run processes", () => {
    const { state } = setup(31_104);
    const start = vi.spyOn(state.runs, "start");
    state.localOrchestrationWorkspaces.add("ws_agent");
    state.startRunOnCreateActions("ws_agent");
    expect(start).not.toHaveBeenCalled();
    expect(state.localOrchestrationWorkspaces.has("ws_agent")).toBe(false);
  });

  it("strips an outer chat's Local CLI access from the engine environment", () => {
    const env: Record<string, string | undefined> = {
      ZEROS_LOCAL_URL: "http://127.0.0.1:1",
      ZEROS_LOCAL_TOKEN: "outer",
      ZEROS_LOCAL_TOOLS_CAPABILITY: "Bearer outer",
      ZEROS_LOCAL_CLI: "/x/zeros",
      ZEROS_LOCAL_WAIT_MS: "1",
      ZEROS_LOCAL_SKILL: "/x/SKILL.md",
      PATH: "/usr/bin",
    };
    stripInheritedLocalCliEnv(env);
    expect(env).toEqual({ PATH: "/usr/bin" });
  });
});

describe("An owner sending from another device through Local", () => {
  const input = (folder: string) => ({
    folder, agentId: "claude", chatId: "chat-existing", env: {}, text: "Continue", turnId: "11111111-1111-4111-8111-111111111111",
  });

  it("shares only links the sending device may read", async () => {
    const { state, repo } = setup(31_124);
    const request = { ...input(repo), chatId: "link-holder" };
    for (const id of [request.chatId, "visible", "private"]) upsertChat(chatRow(id, repo));
    state.sessionAgent.set("live", request.agentId);
    state.sessionChat.set("live", request.chatId);
    state.conversationExecution.set(request.chatId, "live");
    vi.spyOn(state.agents, "prompt").mockResolvedValue({ stopReason: "end_turn" });
    const scheme = schemeForChannel(channel());
    const text = `${scheme}://chat/private and ${scheme}://chat/visible`;
    const claim = { current: () => true, dispatch: () => true, settled: vi.fn(), allowsLink: (_: string, id?: string) => id === "visible" };
    expect((await state.localOrchestration!.ports.startTurn({ ...request, text }, claim)).kind).toBe("accepted");
    await vi.waitFor(() => expect(claim.settled).toHaveBeenCalledOnce());
    expect(localSharesForChats([request.chatId]).map(row => row.targetId)).toEqual(["visible"]);
  });

  it("rechecks sharing after the provider binds before taking a queued message", async () => {
    const { state, repo } = setup(31_121);
    upsertChat(chatRow("chat-existing", repo));
    let shared = true;
    vi.spyOn(state.agents, "newSession").mockImplementation(async () => {
      shared = false;
      return { executionId: "bound", sessionId: "bound" };
    });
    const prompt = vi.spyOn(state.agents, "prompt").mockResolvedValue({ stopReason: "end_turn" });
    const dispatch = vi.fn(() => true);
    const result = await state.localOrchestration!.ports.startTurn(input(repo), { current: () => shared, dispatch });
    expect(result.kind).toBe("failed");
    expect(dispatch).not.toHaveBeenCalled();
    expect(prompt).not.toHaveBeenCalled();
    expect(listChatMessagesAfterOrd("chat-existing", 0, 10)).toHaveLength(0);
  });

  it("leaves busy work queued, and only a committed dispatch can persist or lift Stop", async () => {
    const { state, repo } = setup(31_122);
    const request = input(repo);
    upsertChat(chatRow(request.chatId, repo));
    state.sessionAgent.set("live", request.agentId);
    state.sessionChat.set("live", request.chatId);
    state.conversationExecution.set(request.chatId, "live");
    let finish!: () => void;
    const prompt = vi.spyOn(state.agents, "prompt").mockImplementation(() => new Promise(resolve => {
      finish = () => resolve({ stopReason: "end_turn" });
    }));
    const { client, messages } = renderer();
    state.router.register(client);
    const { ports } = state.localOrchestration!;
    const activity = vi.fn();
    ports.ownerActivity = activity;
    const dispatch = vi.fn(() => true).mockReturnValueOnce(false);
    const claim = { current: () => true, dispatch, settled: vi.fn() };
    expect((await ports.startTurn(request, claim)).kind).toBe("failed");
    expect(dispatch).toHaveBeenCalledOnce();
    expect(listChatMessagesAfterOrd(request.chatId, 0, 10)).toHaveLength(0);
    expect(prompt).not.toHaveBeenCalled();
    recordHumanStop(request.chatId);
    expect((await ports.startTurn(request)).kind).toBe("failed");
    expect(await ports.startTurn(request, claim)).toMatchObject({ kind: "accepted", turnId: request.turnId });
    expect(isHumanStopped(request.chatId)).toBe(false);
    expect(ports.activeChatIds()).toEqual([request.chatId]);
    expect((await ports.startTurn({ ...request, turnId: "another" }, claim)).kind).toBe("busy");
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(listChatMessagesAfterOrd(request.chatId, 0, 10).map(row => row.msgId)).toEqual([request.turnId]);
    expect(messages.filter(message => message.type === "AGENT_SESSION_UPDATE" &&
      message.notification.update.sessionUpdate === "user_message_recorded")).toHaveLength(1);
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledOnce());
    finish();
    await vi.waitFor(() => expect(claim.settled).toHaveBeenCalledExactlyOnceWith("completed"));
    expect(activity).toHaveBeenCalledTimes(2);
    expect(ports.activeChatIds()).toEqual([]);
  });
});
