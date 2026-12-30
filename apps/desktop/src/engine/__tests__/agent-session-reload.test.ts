import { setDrivePlatform } from "./drive-platform";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import type {
  ContentBlock,
  LoadSessionResponse,
  RequestPermissionRequest,
  QuestionRequest,
  SessionNotification,
} from "@zeros/protocol/agent-events";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import type { AgentPromptBubble } from "@zeros/protocol/messages";
import type { EngineMessage } from "../types";
import { ZerosEngine } from "../index";
import { MessageRouter } from "../transport/router";
import type { TransportClient } from "../transport/types";
import { closeZerosDb, openZerosDb, setZerosDbPathForTesting } from "../db";
import {
  getChat,
  updateChatProviderIdentity,
  upsertChat,
  type ChatRow,
} from "../db/chats";
import { upsertChatMessagesBulk, windowChatMessages } from "../db/messages";
import { listTurnsForChat } from "../db/turns";
import { AgentFailureError } from "../agents/types";
import type { ExecutionBoundaryStatus } from "@zeros/protocol/containment";

interface ActivePromptRecord {
  sessionId: string;
  agentId: string;
  chatId: string | null;
  turnId: string;
  promptId: string;
  startedAt: number;
  lastActivityAt: number;
}

interface TestEngineInternals {
  persistSessionUpdate(sessionId: string, notification: SessionNotification): void;
  pendingQuestionRequests: Map<string, { agentId: string; request: QuestionRequest }>;
  replayPendingAgentInteractions(sessionId: string, client: TransportClient): void;
  hasPendingAgentInteraction(sessionId: string): boolean;
  clearPendingAgentInteractions(sessionId: string, includeAsync?: boolean): void;
  sessionMessages: Map<string, AgentMessage[]>;
  persistUserPrompt(
    sessionId: string,
    prompt: ContentBlock[],
    bubble?: AgentPromptBubble,
    userMessageId?: string,
    startedAt?: number,
  ): void;
  router: MessageRouter;
  agents: {
    setupNotice(session: string, turn: string): string;
    cancel(agentId: string, sessionId: string): Promise<void>;
    confirmGoOn(caller: { agentId: string; executionId: string }, title: string, signal: AbortSignal): Promise<boolean>;
    setMode(agentId: string, sessionId: string, modeId: string): Promise<void>;
    events: {
      onBoundaryStatusChanged(agentId: string, executionId: string, status: ExecutionBoundaryStatus): void;
      onSessionUpdate: (agentId: string, notification: unknown) => void;
      onAgentExit: (
        agentId: string,
        code: number | null,
        signal: string | null,
        sessionId?: string | null,
      ) => void;
    };
    loadSession: (...args: unknown[]) => Promise<unknown>;
    forkProviderBinding: (...args: unknown[]) => Promise<unknown>;
    prompt: (...args: unknown[]) => Promise<unknown>;
    endSession: (...args: unknown[]) => Promise<unknown>;
  };
  sessionAgent: Map<string, string>;
  sessionChat: Map<string, string>;
  conversationExecution: Map<string, string>;
  conversationBindTokens: Map<string, number>;
  beginConversationBind(id:string):number;
  conversationAdmissionSignal(id:string,token:number):AbortSignal;
  sessionWorkspace: Map<string, string>;
  promptSessions: Set<string>;
  activePromptContexts: Map<string, ActivePromptRecord>;
  sessionLoadResponses: Map<string, LoadSessionResponse>;
  pendingPermissionRequests: Map<
    string,
    { agentId: string; request: RequestPermissionRequest }
  >;
  workspace: { pendingSetup: Map<string, import("../git/setup-runner").PendingSetup>; resolveCwd: (workspaceId: string) => string };
  pty: { isWithinAllowed: (dir: string) => boolean };
  agentSpawnOpts(
    message: unknown,
    client: TransportClient,
    stage: "newSession" | "loadSession" | "forkSession",
  ): Promise<{
    cwd?: string;
    env?: Record<string, string>;
    workspaceId?: string;
    cliBinary?: string;
  }>;
  activePromptIsLive(prompt: ActivePromptRecord): boolean;
  enterPrompt(prompt: ActivePromptRecord): void;
  exitPrompt(prompt: ActivePromptRecord): void;
  handleMessage(message: EngineMessage, client: TransportClient): Promise<void>;
  handleDisconnect(client: TransportClient): void;
}

function testClient(id = "renderer-1", kind: "local" | "cloud" = "local") {
  const messages: EngineMessage[] = [];
  const client: TransportClient = {
    id,
    kind,
    send: (message) => messages.push(message),
    close: vi.fn(),
  };
  return { client, messages };
}

function activePrompt(
  overrides: Partial<ActivePromptRecord> = {},
): ActivePromptRecord {
  return {
    sessionId: "session-1",
    agentId: "codex",
    chatId: "chat-1",
    turnId: "user-1",
    promptId: "prompt-reload-1",
    startedAt: 1_234,
    lastActivityAt: Date.now(),
    ...overrides,
  };
}

function persistedChat(id: string, overrides: Partial<ChatRow> = {}): ChatRow {
  return {
    id,
    folder: process.cwd(),
    agentId: "codex",
    agentName: "Codex",
    model: null,
    effort: "high",
    permissionMode: "auto",
    lastModeId: null,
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
    kind: "chat",
    ...overrides,
  };
}

function internals(engine: ZerosEngine): TestEngineInternals {
  return engine as unknown as TestEngineInternals;
}

describe("agent session continuity across a local renderer reload", () => {
  it("retains the provider-confirmed permission mode in acknowledgements and reconnect snapshots",async()=>{
    const engine=new ZerosEngine({root:process.cwd(),port:29880}),state=internals(engine),peer=testClient("mode-client");
    state.router.register(peer.client);state.sessionAgent.set("mode-session","claude");
    state.sessionLoadResponses.set("mode-session",{modes:{currentModeId:"default",availableModes:[]}});
    vi.spyOn(state.agents,"setMode").mockImplementation(async()=>{
      state.agents.events.onSessionUpdate("claude",{sessionId:"mode-session",update:{sessionUpdate:"current_mode_update",currentModeId:"accept-edits"}});
    });
    await state.handleMessage({type:"AGENT_SET_MODE",id:"mode-request",timestamp:Date.now(),source:"browser",agentId:"claude",sessionId:"mode-session",modeId:"auto"},peer.client);
    expect(peer.messages.find(message=>message.type === "AGENT_MODE_CHANGED")).toMatchObject({modeId:"accept-edits"});
    expect(state.sessionLoadResponses.get("mode-session")?.modes?.currentModeId).toBe("accept-edits");
  });
  it("retains optional questions across normal completion without treating them as a parked turn", () => {
    const engine = new ZerosEngine({ root: process.cwd(), port: 29_898 });
    const state = internals(engine);
    const request: QuestionRequest = { sessionId: "session-1", questionId: "ask", nativeRequestId: "native-ask", blocking: false, source: "native_dialog", questions: [{ id: "q0", prompt: "Which format?", options: [], allowOther: true }] };
    state.pendingQuestionRequests.set("ask", { agentId: "codex", request });
    expect(state.hasPendingAgentInteraction("session-1")).toBe(false);
    state.clearPendingAgentInteractions("session-1", false);
    expect(state.pendingQuestionRequests.has("ask")).toBe(true);
    state.clearPendingAgentInteractions("session-1");
    expect(state.pendingQuestionRequests.has("ask")).toBe(false);
  });
  it("keeps the question whether agents may go on beyond the turn it came up in, and takes the person's answer then", async () => {
    const engine = new ZerosEngine({ root: process.cwd(), port: 29_897 });
    const state = internals(engine), { client, messages } = testClient();
    state.router.register(client);
    state.sessionAgent.set("session-1", "codex");
    vi.spyOn(state.agents, "prompt").mockImplementation(async () => {
      void state.agents.confirmGoOn({ agentId: "codex", executionId: "session-1" }, "Continue?", new AbortController().signal).then(yes => { answer = yes; });
      return { stopReason: "end_turn" };
    });
    let answer: boolean | undefined;
    await state.handleMessage({ type: "AGENT_PROMPT", id: "limit", source: "browser", timestamp: 1, agentId: "codex", sessionId: "session-1", prompt: [{ type: "text", text: "hi" }] } as EngineMessage, client);
    expect(messages.some(message => message.type === "AGENT_PROMPT_COMPLETE")).toBe(true);
    const [permissionId, pending] = [...state.pendingPermissionRequests][0]!;
    expect([pending.request.ownAnswers, state.hasPendingAgentInteraction("session-1"), answer]).toEqual([true, true, undefined]);
    // A window that comes anew hears it again.
    const again = testClient("again");
    state.replayPendingAgentInteractions("session-1", again.client);
    expect(again.messages).toEqual([expect.objectContaining({ type: "AGENT_PERMISSION_REQUEST", permissionId })]);
    await state.handleMessage({ type: "AGENT_PERMISSION_RESPONSE", id: "yes", source: "browser", timestamp: 1, permissionId, response: { outcome: { outcome: "selected", optionId: "allow_once" } } } as EngineMessage, client);
    await vi.waitFor(() => expect(answer).toBe(true));
    expect(state.pendingPermissionRequests.size).toBe(0);
  });
  it("passes the original desktop's lifetime to the provider preamble", async () => {
    const engine = new ZerosEngine({ root: process.cwd(), port: 29_899, independent: true });
    Object.assign(engine, { running: true });
    const controller = engine.desktopEndpoint().attach(vi.fn(), {});
    const state = internals(engine);
    const { client } = testClient();
    state.router.register(client);
    state.sessionAgent.set("session-1", "codex");
    const prompt = vi.spyOn(state.agents, "prompt").mockResolvedValue({ stopReason: "end_turn" });
    await state.handleMessage({ type: "AGENT_PROMPT", id: "pending", source: "browser", timestamp: 1,
      agentId: "codex", sessionId: "session-1", prompt: [{ type: "text", text: "hi" }] } as EngineMessage, client);
    const signal = prompt.mock.calls[0]?.at(-1) as AbortSignal | undefined;
    expect(signal?.aborted).toBe(false);
    controller.detach();
    expect(signal?.aborted).toBe(true);
  });

  it("does not dispatch a waiting prompt through the next desktop's provider", async () => {
    const engine = new ZerosEngine({ root: process.cwd(), port: 29_899, independent: true });
    Object.assign(engine, { running: true });
    const endpoint = engine.desktopEndpoint();
    const first = endpoint.attach(vi.fn(), {});
    const state = internals(engine);
    const { client } = testClient();
    state.router.register(client);
    state.sessionAgent.set("session-1", "codex");
    const prompt = vi.spyOn(state.agents, "prompt").mockResolvedValue({ stopReason: "end_turn" });
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const snapshot = vi.spyOn(engine as unknown as { beginTurn(): Promise<null> }, "beginTurn")
      .mockImplementation(async () => { await gate; return null; });
    const pending = state.handleMessage({ type: "AGENT_PROMPT", id: "pending", source: "browser", timestamp: 1,
      agentId: "codex", sessionId: "session-1", prompt: [{ type: "text", text: "hi" }] } as EngineMessage, client);
    await vi.waitFor(() => expect(snapshot).toHaveBeenCalled());
    first.detach();
    const next = endpoint.attach(vi.fn(), {});
    resume();
    try {
      await pending;
      expect(prompt).not.toHaveBeenCalled();
      expect(state.sessionAgent.get("session-1")).toBe("codex");
    } finally { next.detach(); }
  });

  it.each(["end_turn", "cancelled", "failed"] as const)("retains empty-session replay across reload only until a successful prompt: %s", async (outcome) => {
    const engine = new ZerosEngine({ root: process.cwd(), port: 29_899 });
    const state = internals(engine);
    const { client, messages } = testClient();
    state.router.register(client);
    state.sessionAgent.set("session-1", "codex");
    state.sessionLoadResponses.set("session-1", { resumedFresh: true });
    const prompt = vi.spyOn(state.agents, "prompt");
    if (outcome === "failed") prompt.mockRejectedValue(new Error("Sign in required"));
    else prompt.mockResolvedValue({ stopReason: outcome });
    await state.handleMessage({ type: "AGENT_PROMPT", id: "replay-once", source: "browser", timestamp: 1, agentId: "codex", sessionId: "session-1", prompt: [{ type: "text", text: "hi" }] } as EngineMessage, client);
    expect(messages.some(message => message.type === (outcome === "failed" ? "AGENT_PROMPT_FAILED" : "AGENT_PROMPT_COMPLETE"))).toBe(true);
    expect(state.sessionLoadResponses.get("session-1")?.resumedFresh).toBe(outcome !== "end_turn");
  });
  it.each([true, undefined])("carries a replacement thread's optional replay marker through live re-adoption: %s", async (resumedFresh) => {
    const engine = new ZerosEngine({ root: process.cwd(), port: 29_899 });
    const state = internals(engine);
    const { client, messages } = testClient();
    state.router.register(client);
    state.sessionAgent.set("session-1", "codex");
    state.sessionLoadResponses.set("session-1", { modes: { currentModeId: "ask", availableModes: [] } });
    const binding = { version: 1, providerId: "codex", kind: "native", resumeId: "replacement-thread" } as const;
    const load = vi.spyOn(state.agents, "loadSession");
    state.agents.events.onSessionUpdate("codex", {
      executionId: "session-1", sessionId: "session-1",
      update: { sessionUpdate: "provider_binding_update", providerBinding: binding, ...(resumedFresh ? { resumedFresh } : {}) },
    });
    expect(state.sessionLoadResponses.get("session-1")?.resumedFresh).toBe(resumedFresh);
    // A later legacy-shaped binding update must not erase a pending replay.
    state.agents.events.onSessionUpdate("codex", {
      executionId: "session-1", sessionId: "session-1",
      update: { sessionUpdate: "provider_binding_update", providerBinding: binding },
    });
    await state.handleMessage({
      type: "AGENT_LOAD_SESSION", id: "replacement-adopt", source: "browser", timestamp: 1,
      agentId: "codex", sessionId: "session-1",
    }, client);
    expect(load).not.toHaveBeenCalled();
    const loaded = messages.find(message => message.type === "AGENT_SESSION_LOADED");
    expect(loaded).toMatchObject({ response: { providerBinding: binding, modes: { currentModeId: "ask" } } });
    expect(loaded?.type === "AGENT_SESSION_LOADED" ? loaded.response.resumedFresh : null).toBe(resumedFresh);
  });
  it.each([false, true])("does not let an older turn clear a replacement thread's replay (previous replay: %s)", async (previousReplay) => {
    const engine = new ZerosEngine({ root: process.cwd(), port: 29_899 });
    const state = internals(engine);
    const { client } = testClient();
    state.router.register(client);
    state.sessionAgent.set("session-1", "codex");
    const binding = { version: 1, providerId: "codex", kind: "native", resumeId: "old-thread" } as const;
    state.sessionLoadResponses.set("session-1", { providerBinding: binding, resumedFresh: previousReplay });
    const prompt = vi.spyOn(state.agents, "prompt").mockImplementationOnce(async () => {
      // A tool read can restart the now-idle child before the old gateway
      // prompt has finished releasing its borrowed surfaces.
      state.agents.events.onSessionUpdate("codex", {
        executionId: "session-1", sessionId: "session-1",
        update: { sessionUpdate: "provider_binding_update", providerBinding: { ...binding, resumeId: "new-thread" }, resumedFresh: true },
      });
      return { stopReason: "end_turn" };
    }).mockResolvedValue({ stopReason: "end_turn" });
    const request = { type: "AGENT_PROMPT", id: "old-turn", source: "browser", timestamp: 1, agentId: "codex", sessionId: "session-1", prompt: [{ type: "text", text: "hi" }] } as EngineMessage;
    await state.handleMessage(request, client);
    expect(state.sessionLoadResponses.get("session-1")?.resumedFresh).toBe(true);
    await state.handleMessage({ ...request, id: "replay-turn" }, client);
    expect(state.sessionLoadResponses.get("session-1")?.resumedFresh).toBe(false);
    expect(prompt).toHaveBeenCalledTimes(2);
  });
  it.each(["Original message", ""])(
    "continues a saved authentication prompt in place without duplicating its text: %j",
    (text) => {
      const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-auth-retry-"));
      setZerosDbPathForTesting(path.join(dbDir, "zeros.db"));
      try {
        upsertChat(persistedChat("chat-auth-retry", { folder: dbDir }));
        const engine = new ZerosEngine({ root: dbDir, port: 29_904 });
        const state = internals(engine);
        const prompt: AgentMessage = {
          id: "original-turn",
          kind: "text",
          role: "user",
          text,
          createdAt: 1000,
          authRecovery: { text: "expanded original" },
        };
        const attachment = {
          name: "reference.png",
          kind: "image" as const,
          mimeType: "image/png",
          diskPath: ".context-graph/fixture/reference.png",
        };
        state.sessionChat.set("execution-auth-retry", "chat-auth-retry");
        state.sessionMessages.set("execution-auth-retry", [prompt]);
        upsertChatMessagesBulk("chat-auth-retry", [
          {
            msgId: prompt.id,
            kind: prompt.kind,
            payload: JSON.stringify(prompt),
            createdAt: prompt.createdAt,
          },
        ]);

        state.persistUserPrompt(
          "execution-auth-retry",
          [{ type: "text", text: "expanded original" }],
          { displayText: text, attachments: [attachment] },
          prompt.id,
          prompt.createdAt,
        );

        const saved = windowChatMessages("chat-auth-retry", 10);
        expect(saved).toHaveLength(1);
        expect(state.sessionMessages.get("execution-auth-retry")).toHaveLength(
          1,
        );
        const message = JSON.parse(saved[0].payload);
        expect(message).toMatchObject({
          id: prompt.id,
          text,
          createdAt: 1000,
          attachments: [attachment],
        });
        expect(message.authRecovery).toBeUndefined();
      } finally {
        closeZerosDb();
        setZerosDbPathForTesting(null);
        fs.rmSync(dbDir, { recursive: true, force: true });
      }
    },
  );

  it("persists an attachment-only prompt as its own user row", () => {
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-attachment-only-"));
    setZerosDbPathForTesting(path.join(dbDir, "zeros.db"));
    try {
      upsertChat(persistedChat("chat-attachment-only", { folder: dbDir }));
      const engine = new ZerosEngine({ root: dbDir, port: 29_905 });
      const state = internals(engine);
      const attachment = { name: "c1.handoff.txt", kind: "text" as const, mimeType: "text/plain", diskPath: ".context/attachments/c1.handoff.txt" };
      state.sessionChat.set("execution-attachment-only", "chat-attachment-only");
      state.persistUserPrompt(
        "execution-attachment-only",
        [{ type: "text", text: "<handoff transcript>" }],
        { displayText: "", attachments: [attachment] },
        "user-attachment-only",
        2000,
      );
      const saved = windowChatMessages("chat-attachment-only", 10);
      expect(saved).toHaveLength(1);
      expect(JSON.parse(saved[0]!.payload)).toMatchObject({
        id: "user-attachment-only", role: "user", text: "", createdAt: 2000, attachments: [attachment],
      });
      expect(state.sessionMessages.get("execution-attachment-only")).toHaveLength(1);
    } finally {
      closeZerosDb();
      setZerosDbPathForTesting(null);
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  });

  it("checks the chat's first stored prompt at delivery without changing it or replaying the setup note", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-setup-chat-"));
    setZerosDbPathForTesting(path.join(root, "zeros.db"));
    try {
      upsertChat(persistedChat("new-chat", { folder: root }));
      const state = internals(new ZerosEngine({ root, port: 29_904 }));
      state.workspace.pendingSetup.set("new-workspace", { automatic: { command: "make deps" }, requests: 0 });
      const send = (session: string, turnId: string) => {
        state.sessionChat.set(session, "new-chat");
        state.sessionWorkspace.set(session, "new-workspace");
        state.activePromptContexts.set(session, { sessionId: session, chatId: "new-chat", turnId, agentId: "cursor",
          startedAt: 1, lastActivityAt: 1, promptId: turnId });
        state.persistUserPrompt(session, [{ type: "text", text: "run tests" }], undefined, turnId);
        return state.agents.setupNotice(session, turnId);
      };
      expect(send("first", "one")).toContain("about to start");
      expect(send("reconnected", "two")).toBe("");
      const rows = windowChatMessages("new-chat", 10);
      expect(rows.map(row => JSON.parse(row.payload).text)).toEqual(["run tests", "run tests"]);
    } finally {
      closeZerosDb();
      setZerosDbPathForTesting(null);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("persists admission time on both the user bubble and completed turn", async () => {
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-prompt-time-"));
    const workDir = path.join(dbDir, "worktree");
    fs.mkdirSync(workDir);
    setZerosDbPathForTesting(path.join(dbDir, "zeros.db"));
    try {
      upsertChat(persistedChat("chat-prompt-time", { folder: workDir }));
      const engine = new ZerosEngine({ root: workDir, port: 29_903 });
      const state = internals(engine);
      const { client } = testClient();
      state.router.register(client);
      state.sessionAgent.set("execution-prompt-time", "cursor");
      state.sessionChat.set("execution-prompt-time", "chat-prompt-time");
      state.conversationExecution.set(
        "chat-prompt-time",
        "execution-prompt-time",
      );
      vi.spyOn(state.agents, "prompt").mockResolvedValue({
        stopReason: "end_turn",
      });
      const sentAt = Date.now() - 4_000;

      await state.handleMessage(
        {
          type: "AGENT_PROMPT",
          id: "prompt-time",
          source: "browser",
          timestamp: Date.now(),
          agentId: "cursor",
          executionId: "execution-prompt-time",
          sessionId: "execution-prompt-time",
          prompt: [{ type: "text", text: "hi" }],
          userMessageId: "user-prompt-time",
          startedAt: sentAt,
        },
        client,
      );

      expect(listTurnsForChat("chat-prompt-time")[0]?.startedAt).toBe(sentAt);
      const persisted = windowChatMessages("chat-prompt-time", 10)[0];
      expect(persisted?.createdAt).toBe(sentAt);
      expect(JSON.parse(persisted?.payload ?? "{}")).toMatchObject({
        id: "user-prompt-time",
        role: "user",
        createdAt: sentAt,
      });
    } finally {
      closeZerosDb();
      setZerosDbPathForTesting(null);
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  });

  it("re-adopts an active prompt without asking the adapter to load it again", async () => {
    const engine = new ZerosEngine({ root: process.cwd(), port: 29_880 });
    const state = internals(engine);
    const { client, messages } = testClient();
    state.router.register(client);
    state.sessionAgent.set("session-1", "codex");
    state.activePromptContexts.set("session-1", activePrompt());
    state.sessionLoadResponses.set("session-1", {
      modes: { availableModes: [], currentModeId: "auto" },
    });
    state.pendingPermissionRequests.set("permission-1", {
      agentId: "codex",
      request: {
        sessionId: "session-1",
        toolCall: {} as RequestPermissionRequest["toolCall"],
        options: [],
      },
    });
    const loadSession = vi.spyOn(state.agents, "loadSession");

    await state.handleMessage(
      {
        type: "AGENT_LOAD_SESSION",
        id: "load-1",
        source: "browser",
        timestamp: 1,
        agentId: "codex",
        sessionId: "session-1",
        chatId: "chat-1",
      },
      client,
    );

    expect(loadSession).not.toHaveBeenCalled();
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "AGENT_SESSION_LOADED",
          promptActive: true,
          activeTurnStartedAt: 1_234,
          promptId: "prompt-reload-1",
        }),
        expect.objectContaining({
          type: "AGENT_SESSION_UPDATE",
          notification: expect.objectContaining({
            update: expect.objectContaining({
              sessionUpdate: "turn_state",
              state: "running",
            }),
          }),
        }),
        expect.objectContaining({
          type: "AGENT_PERMISSION_REQUEST",
          permissionId: "permission-1",
        }),
      ]),
    );
    expect(state.conversationBindTokens.has("chat-1")).toBe(false);
  });

  it("tells a window that opens which chats work, so that it can attach to those nobody opens", async () => {
    const engine = new ZerosEngine({ root: process.cwd(), port: 29_896 }), state = internals(engine);
    const prompt = (sessionId: string, overrides: Partial<ActivePromptRecord & { terminalPublished: boolean; cancelledByUser: boolean }> = {}) =>
      state.activePromptContexts.set(sessionId, activePrompt({ sessionId, chatId: `chat of ${sessionId}`, turnId: `turn of ${sessionId}`, ...overrides }));
    prompt("works");
    prompt("over", { terminalPublished: true });
    prompt("stopped", { cancelledByUser: true });
    prompt("no-chat", { chatId: null });
    prompt("silent", { lastActivityAt: 0 });
    prompt("asks", { lastActivityAt: 0 });
    state.pendingPermissionRequests.set("p", { agentId: "codex", request: { sessionId: "asks" } as RequestPermissionRequest });
    const connect = async (kind: "local" | "cloud") => {
      const { client, messages } = testClient(kind, kind);
      await (engine as unknown as { handleConnect(client: TransportClient): Promise<void> }).handleConnect(client);
      return messages.map(message => message.type === "AGENT_SESSION_UPDATE" ? [message.chatId, message.executionId, message.notification.update] : message.type);
    };
    expect(await connect("local")).toEqual(["ENGINE_READY", ...["works", "asks"].map(id =>
      [`chat of ${id}`, id, { sessionUpdate: "turn_state", turnId: `turn of ${id}`, state: "running", startedAt: 1_234 }])]);
    expect(await connect("cloud")).toEqual(["ENGINE_READY"]);
  });

  it("prefers the chat's live execution over a stale explicit reload route", async () => {
    const engine = new ZerosEngine({ root: process.cwd(), port: 29_887 });
    const state = internals(engine);
    const { client, messages } = testClient();
    state.router.register(client);
    state.sessionAgent.set("execution-live", "codex");
    state.sessionChat.set("execution-live", "chat-live");
    state.conversationExecution.set("chat-live", "execution-live");
    state.sessionLoadResponses.set("execution-live", {});
    const loadSession = vi.spyOn(state.agents, "loadSession");

    await state.handleMessage(
      {
        type: "AGENT_LOAD_SESSION",
        id: "load-stale-explicit",
        source: "browser",
        timestamp: 1,
        agentId: "codex",
        chatId: "chat-live",
        executionId: "execution-dead",
      },
      client,
    );

    expect(loadSession).not.toHaveBeenCalled();
    expect(messages).toEqual([
      expect.objectContaining({
        type: "AGENT_SESSION_LOADED",
        executionId: "execution-live",
      }),
    ]);
    expect(state.conversationExecution.get("chat-live")).toBe("execution-live");
  });

  it("carries the renderer promptId through re-adoption", async () => {
    const engine = new ZerosEngine({ root: process.cwd(), port: 29_889 });
    const state = internals(engine);
    const { client: owner } = testClient("owner");
    const { client: reloaded, messages } = testClient("reloaded");
    state.router.register(owner);
    state.router.register(reloaded);
    state.sessionAgent.set("session-1", "codex");
    state.activePromptContexts.set(
      "session-1",
      activePrompt({ promptId: "prompt-durable-42" }),
    );
    state.sessionLoadResponses.set("session-1", {});

    await state.handleMessage(
      {
        type: "AGENT_LOAD_SESSION",
        id: "load-2",
        source: "browser",
        timestamp: 1,
        agentId: "codex",
        sessionId: "session-1",
        chatId: "chat-1",
      },
      reloaded,
    );

    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "AGENT_SESSION_LOADED",
          promptActive: true,
          promptId: "prompt-durable-42",
        }),
      ]),
    );
  });

  it("re-adopts by Zeros conversation id without persisting the execution", async () => {
    const engine = new ZerosEngine({ root: process.cwd(), port: 29_897 });
    const state = internals(engine);
    const { client, messages } = testClient();
    state.router.register(client);
    state.sessionAgent.set("execution-1", "codex");
    state.sessionChat.set("execution-1", "conversation-1");
    state.conversationExecution.set("conversation-1", "execution-1");
    state.sessionLoadResponses.set("execution-1", {
      providerBinding: {
        version: 1,
        providerId: "codex",
        kind: "native",
        resumeId: "thread-1",
      },
    });
    const loadSession = vi.spyOn(state.agents, "loadSession");

    await state.handleMessage(
      {
        type: "AGENT_LOAD_SESSION",
        id: "load-by-conversation",
        source: "browser",
        timestamp: 1,
        agentId: "codex",
        chatId: "conversation-1",
        providerBinding: {
          version: 1,
          providerId: "codex",
          kind: "native",
          resumeId: "thread-1",
        },
      },
      client,
    );

    expect(loadSession).not.toHaveBeenCalled();
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "AGENT_SESSION_LOADED",
          executionId: "execution-1",
          sessionId: "execution-1",
          promptActive: false,
        }),
      ]),
    );
  });

  it("refuses to re-adopt another agent's live execution", async () => {
    const engine = new ZerosEngine({ root: process.cwd(), port: 29_899 });
    const state = internals(engine);
    const { client, messages } = testClient();
    state.router.register(client);
    state.sessionAgent.set("execution-1", "codex");
    state.sessionChat.set("execution-1", "conversation-1");
    state.conversationExecution.set("conversation-1", "execution-1");
    const loadSession = vi.spyOn(state.agents, "loadSession");

    await state.handleMessage(
      {
        type: "AGENT_LOAD_SESSION",
        id: "load-with-wrong-agent",
        source: "browser",
        timestamp: 1,
        agentId: "claude",
        chatId: "conversation-1",
      },
      client,
    );

    expect(loadSession).not.toHaveBeenCalled();
    expect(messages).toEqual([
      expect.objectContaining({
        type: "AGENT_ERROR",
        failure: expect.objectContaining({ kind: "protocol-error" }),
        message: expect.stringContaining("different agent"),
      }),
    ]);
    expect(state.sessionAgent.get("execution-1")).toBe("codex");
    expect(state.conversationExecution.get("conversation-1")).toBe(
      "execution-1",
    );
  });

  it("persists corrected text and late child ownership across a database reopen", () => {
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-corrected-transcript-"));
    setZerosDbPathForTesting(path.join(dbDir, "zeros.db"));
    vi.useFakeTimers();
    try {
      upsertChat(persistedChat("chat-corrected", { folder: dbDir }));
      const state = internals(new ZerosEngine({ root: dbDir, port: 29_901 }));
      const legacy: AgentMessage[] = [
        { id: "first", kind: "text", role: "agent", messageId: "native-reply", text: "Draft", createdAt: 1 },
        { id: "fragment", kind: "text", role: "agent", messageId: "native-reply", text: " stale suffix", createdAt: 2 },
      ];
      state.sessionChat.set("execution-corrected", "chat-corrected");
      state.sessionMessages.set("execution-corrected", legacy);
      upsertChatMessagesBulk("chat-corrected", legacy.map((message) => ({
        msgId: message.id, kind: message.kind, payload: JSON.stringify(message), createdAt: message.createdAt,
      })));
      state.persistSessionUpdate("execution-corrected", { sessionId: "execution-corrected", update: {
        sessionUpdate: "agent_message_chunk", messageId: "native-reply", textMode: "replace", phase: "final_answer", content: { type: "text", text: "Corrected answer" },
      } });
      state.persistSessionUpdate("execution-corrected", { sessionId: "execution-corrected", update: {
        sessionUpdate: "message_parent_update", messageIds: ["native-reply"], parentToolId: "spawn",
      } });
      closeZerosDb();
      const saved = windowChatMessages("chat-corrected", 10).map((row) => JSON.parse(row.payload));
      expect(saved).toEqual([
        expect.objectContaining({ id: "first", text: "Corrected answer", phase: "final_answer", parentToolId: "spawn" }),
        expect.objectContaining({ id: "fragment", text: "", parentToolId: "spawn" }),
      ]);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
      closeZerosDb();
      setZerosDbPathForTesting(null);
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  });

  it("classifies a conversation with no live execution or binding as an expected miss", async () => {
    const dbDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "zeros-missing-conversation-"),
    );
    setZerosDbPathForTesting(path.join(dbDir, "zeros.db"));
    try {
      const engine = new ZerosEngine({ root: process.cwd(), port: 29_898 });
      const state = internals(engine);
      const { client, messages } = testClient();
      state.router.register(client);
      const loadSession = vi.spyOn(state.agents, "loadSession");

      await state.handleMessage(
        {
          type: "AGENT_LOAD_SESSION",
          id: "load-missing-conversation",
          source: "browser",
          timestamp: 1,
          agentId: "codex",
          chatId: "conversation-missing",
          cwd: process.cwd(),
        },
        client,
      );

      expect(loadSession).not.toHaveBeenCalled();
      expect(messages).toEqual([
        expect.objectContaining({
          type: "AGENT_ERROR",
          failure: expect.objectContaining({ kind: "session-expired" }),
        }),
      ]);
    } finally {
      closeZerosDb();
      setZerosDbPathForTesting(null);
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  });

  it("never degrades a dead executionId into a provider resume locator", async () => {
    const engine = new ZerosEngine({ root: process.cwd(), port: 29_895 });
    const state = internals(engine);
    const { client, messages } = testClient();
    state.router.register(client);
    const loadSession = vi.spyOn(state.agents, "loadSession");

    await state.handleMessage(
      {
        type: "AGENT_LOAD_SESSION",
        id: "load-dead-execution",
        source: "browser",
        timestamp: 1,
        agentId: "codex",
        executionId: "dead-zeros-route",
        cwd: process.cwd(),
      },
      client,
    );

    expect(loadSession).not.toHaveBeenCalled();
    expect(messages).toEqual([
      expect.objectContaining({
        type: "AGENT_ERROR",
        failure: expect.objectContaining({ kind: "session-expired" }),
      }),
    ]);
  });

  it("registers owner, chat, agent, and workspace before adapter resume emits", async () => {
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-early-route-"));
    setZerosDbPathForTesting(path.join(dbDir, "zeros.db"));
    try {
      const engine = new ZerosEngine({ root: process.cwd(), port: 29_894 });
      const state = internals(engine);
      const { client: owner, messages: ownerMessages } = testClient("owner");
      const { client: observer, messages: observerMessages } = testClient(
        "observer",
        "cloud",
      );
      state.router.register(owner);
      state.router.register(observer);

      let finishLoad!: (response: LoadSessionResponse) => void;
      const loadResult = new Promise<LoadSessionResponse>((resolve) => {
        finishLoad = resolve;
      });
      vi.spyOn(state.agents, "loadSession").mockImplementation(
        async (...args: unknown[]) => {
          const opts = args[2] as {
            onExecutionCreated?: (executionId: string) => void;
          };
          expect(opts.onExecutionCreated).toBeTypeOf("function");
          opts.onExecutionCreated?.("execution-during-load");
          return loadResult;
        },
      );

      const pending = state.handleMessage(
        {
          type: "AGENT_LOAD_SESSION",
          id: "load-with-early-route",
          source: "browser",
          timestamp: 1,
          agentId: "codex",
          chatId: "chat-during-load",
          providerBinding: {
            version: 1,
            providerId: "codex",
            kind: "native",
            resumeId: "thread-during-load",
          },
          cwd: process.cwd(),
        },
        owner,
      );

      await vi.waitFor(() => {
        expect(state.sessionAgent.get("execution-during-load")).toBe("codex");
      });
      expect(state.router.ownerOf("execution-during-load")).toBe(owner.id);
      expect(state.sessionChat.get("execution-during-load")).toBe(
        "chat-during-load",
      );
      expect(state.conversationExecution.get("chat-during-load")).toBe(
        "execution-during-load",
      );
      expect(state.sessionWorkspace.has("execution-during-load")).toBe(true);
      const workspaceId = state.sessionWorkspace.get("execution-during-load")!;
      openZerosDb()
        .prepare(
          "INSERT INTO remote_restricted_workspaces (workspace_id) VALUES (?)",
        )
        .run(workspaceId);

      state.agents.events.onSessionUpdate("codex", {
        executionId: "execution-during-load",
        sessionId: "execution-during-load",
        update: {
          sessionUpdate: "current_mode_update",
          currentModeId: "auto",
        },
      });
      expect(ownerMessages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "AGENT_SESSION_UPDATE" }),
        ]),
      );
      expect(observerMessages).toEqual([]);

      finishLoad({ executionId: "execution-during-load" });
      await pending;
    } finally {
      closeZerosDb();
      setZerosDbPathForTesting(null);
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  });

  it("removes a dead idle execution before a later conversation probe", async () => {
    const engine = new ZerosEngine({ root: process.cwd(), port: 29_893 });
    const state = internals(engine);
    const { client, messages } = testClient();
    state.router.register(client);
    state.router.setOwner("dead-execution", client.id);
    state.sessionAgent.set("dead-execution", "codex");
    state.sessionChat.set("dead-execution", "chat-dead");
    state.conversationExecution.set("chat-dead", "dead-execution");
    const endSession = vi
      .spyOn(state.agents, "endSession")
      .mockResolvedValue(undefined);

    state.agents.events.onAgentExit("codex", 1, null, "dead-execution");

    expect(messages).toEqual(expect.arrayContaining([expect.objectContaining({ type: "AGENT_AGENT_EXITED" })]));
    expect(state.router.ownerOf("dead-execution")).toBeUndefined();
    expect(state.sessionAgent.has("dead-execution")).toBe(false);
    expect(state.sessionChat.has("dead-execution")).toBe(false);
    expect(state.conversationExecution.has("chat-dead")).toBe(false);
    await vi.waitFor(() => {
      expect(endSession).toHaveBeenCalledWith("codex", "dead-execution");
    });
  });

  it("resumes from the chat row when the renderer missed a late provider binding", async () => {
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-bind-reload-"));
    setZerosDbPathForTesting(path.join(dbDir, "zeros.db"));
    const providerBinding = {
      version: 1 as const,
      providerId: "codex",
      kind: "native" as const,
      resumeId: "thread-learned-by-engine",
    };
    try {
      upsertChat({
        id: "db-conversation",
        folder: process.cwd(),
        agentId: "codex",
        agentName: "Codex",
        model: null,
        effort: "high",
        permissionMode: "auto",
        lastModeId: null,
        prePlanModeId: null,
        fast: false,
        additionalDirectories: [],
        title: "Persisted conversation",
        createdAt: 1,
        updatedAt: 1,
        sessionId: providerBinding.resumeId,
        providerBinding,
        providerMetadata: null,
        pinned: false,
        archived: true,
        sourceChatId: null,
        kind: "chat",
      });
      const engine = new ZerosEngine({ root: process.cwd(), port: 29_896 });
      const state = internals(engine);
      const { client, messages } = testClient();
      state.router.register(client);
      const loadSession = vi
        .spyOn(state.agents, "loadSession")
        .mockResolvedValue({
          executionId: "execution-resumed-from-db",
          providerBinding,
        });

      // This is the renderer's conversation-only probe: its React chat row
      // missed the final provider update during unmount, while SQLite has it.
      await state.handleMessage(
        {
          type: "AGENT_LOAD_SESSION",
          id: "load-binding-from-db",
          source: "browser",
          timestamp: 1,
          agentId: "codex",
          chatId: "db-conversation",
          cwd: process.cwd(),
        },
        client,
      );

      expect(loadSession).toHaveBeenCalledWith(
        "codex",
        providerBinding,
        expect.objectContaining({ cwd: process.cwd() }),
      );
      expect(messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "AGENT_SESSION_LOADED",
            executionId: "execution-resumed-from-db",
          }),
        ]),
      );
    } finally {
      closeZerosDb();
      setZerosDbPathForTesting(null);
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  });

  it("publishes a chat invalidation when a definitive resume miss clears its binding", async () => {
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-expired-bind-"));
    setZerosDbPathForTesting(path.join(dbDir, "zeros.db"));
    const providerBinding = {
      version: 1 as const,
      providerId: "codex",
      kind: "native" as const,
      resumeId: "expired-thread",
    };
    try {
      upsertChat({
        id: "expired-conversation",
        folder: process.cwd(),
        agentId: "codex",
        agentName: "Codex",
        model: null,
        effort: "high",
        permissionMode: "auto",
        lastModeId: null,
        prePlanModeId: null,
        fast: false,
        additionalDirectories: [],
        title: "Expired conversation",
        createdAt: 1,
        updatedAt: 1,
        sessionId: providerBinding.resumeId,
        providerBinding,
        providerMetadata: null,
        pinned: false,
        archived: true,
        sourceChatId: null,
        kind: "chat",
      });
      const engine = new ZerosEngine({ root: process.cwd(), port: 29_897 });
      const state = internals(engine);
      const { client, messages } = testClient();
      state.router.register(client);
      vi.spyOn(state.agents, "loadSession").mockRejectedValue(
        new AgentFailureError({
          kind: "session-expired",
          stage: "loadSession",
          message: "Provider thread no longer exists",
        }),
      );

      await state.handleMessage(
        {
          type: "AGENT_LOAD_SESSION",
          id: "load-expired-binding",
          source: "browser",
          timestamp: 1,
          agentId: "codex",
          chatId: "expired-conversation",
          providerBinding,
          cwd: process.cwd(),
        },
        client,
      );

      expect(getChat("expired-conversation")).toMatchObject({
        sessionId: null,
        providerBinding: null,
        providerMetadata: null,
      });
      expect(messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "DB_CHANGED",
            kinds: ["chats"],
          }),
          expect.objectContaining({
            type: "AGENT_ERROR",
            failure: expect.objectContaining({ kind: "session-expired" }),
          }),
        ]),
      );
    } finally {
      closeZerosDb();
      setZerosDbPathForTesting(null);
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  });

  it("prefers the persisted binding and folder over a stale local resume courier", async () => {
    const dbDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "zeros-authoritative-resume-"),
    );
    setZerosDbPathForTesting(path.join(dbDir, "zeros.db"));
    const persistedBinding = {
      version: 1 as const,
      providerId: "codex",
      kind: "native" as const,
      resumeId: "thread-current-in-db",
      scopeId: "session-current",
    };
    const staleBinding = {
      ...persistedBinding,
      resumeId: "thread-stale-in-renderer",
    };
    try {
      upsertChat(
        persistedChat("authoritative-conversation", {
          sessionId: persistedBinding.resumeId,
          providerBinding: persistedBinding,
        }),
      );
      const engine = new ZerosEngine({ root: process.cwd(), port: 29_903 });
      const state = internals(engine);
      const { client } = testClient();
      state.router.register(client);
      const loadSession = vi
        .spyOn(state.agents, "loadSession")
        .mockResolvedValue({
          executionId: "execution-authoritative-resume",
          providerBinding: persistedBinding,
        });

      await state.handleMessage(
        {
          type: "AGENT_LOAD_SESSION",
          id: "load-authoritative-resume",
          source: "browser",
          timestamp: 1,
          agentId: "codex",
          chatId: "authoritative-conversation",
          providerBinding: staleBinding,
          cwd: os.tmpdir(),
        },
        client,
      );

      expect(loadSession).toHaveBeenCalledWith(
        "codex",
        persistedBinding,
        expect.objectContaining({ cwd: process.cwd() }),
      );
      expect(getChat("authoritative-conversation")?.providerBinding).toEqual(
        persistedBinding,
      );
    } finally {
      closeZerosDb();
      setZerosDbPathForTesting(null);
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  });

  it("does not resurrect a detached persisted chat from a stale local binding", async () => {
    const dbDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "zeros-authoritative-detach-"),
    );
    setZerosDbPathForTesting(path.join(dbDir, "zeros.db"));
    const staleBinding = {
      version: 1 as const,
      providerId: "codex",
      kind: "native" as const,
      resumeId: "thread-already-detached",
    };
    try {
      upsertChat(persistedChat("detached-conversation"));
      const engine = new ZerosEngine({ root: process.cwd(), port: 29_904 });
      const state = internals(engine);
      const { client, messages } = testClient();
      state.router.register(client);
      const loadSession = vi.spyOn(state.agents, "loadSession");

      await state.handleMessage(
        {
          type: "AGENT_LOAD_SESSION",
          id: "load-stale-detached-binding",
          source: "browser",
          timestamp: 1,
          agentId: "codex",
          chatId: "detached-conversation",
          providerBinding: staleBinding,
          cwd: os.tmpdir(),
        },
        client,
      );

      expect(loadSession).not.toHaveBeenCalled();
      expect(messages).toEqual([
        expect.objectContaining({
          type: "AGENT_ERROR",
          failure: expect.objectContaining({ kind: "session-expired" }),
        }),
      ]);
      expect(getChat("detached-conversation")?.providerBinding).toBeNull();
    } finally {
      closeZerosDb();
      setZerosDbPathForTesting(null);
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  });

  it("refuses a cold resume when its persisted binding changes during preparation", async () => {
    const dbDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "zeros-authoritative-resume-race-"),
    );
    setZerosDbPathForTesting(path.join(dbDir, "zeros.db"));
    const originalBinding = {
      version: 1 as const,
      providerId: "codex",
      kind: "native" as const,
      resumeId: "thread-before-preparation",
    };
    const replacementBinding = {
      ...originalBinding,
      resumeId: "thread-after-preparation",
    };
    try {
      upsertChat(
        persistedChat("resume-race-conversation", {
          sessionId: originalBinding.resumeId,
          providerBinding: originalBinding,
        }),
      );
      const engine = new ZerosEngine({ root: process.cwd(), port: 29_905 });
      const state = internals(engine);
      const { client, messages } = testClient();
      state.router.register(client);
      vi.spyOn(state, "agentSpawnOpts").mockImplementation(async () => {
        updateChatProviderIdentity(
          "resume-race-conversation",
          "codex",
          replacementBinding,
          null,
        );
        return { cwd: process.cwd() };
      });
      const loadSession = vi.spyOn(state.agents, "loadSession");

      await state.handleMessage(
        {
          type: "AGENT_LOAD_SESSION",
          id: "load-binding-race",
          source: "browser",
          timestamp: 1,
          agentId: "codex",
          chatId: "resume-race-conversation",
          providerBinding: originalBinding,
          cwd: process.cwd(),
        },
        client,
      );

      expect(loadSession).not.toHaveBeenCalled();
      expect(messages).toEqual([
        expect.objectContaining({
          type: "AGENT_ERROR",
          failure: expect.objectContaining({
            kind: "lifecycle-superseded",
            stage: "loadSession",
          }),
        }),
      ]);
      expect(getChat("resume-race-conversation")?.providerBinding).toEqual(
        replacementBinding,
      );
    } finally {
      closeZerosDb();
      setZerosDbPathForTesting(null);
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  });

  it("keeps session-to-agent identity when only the local renderer disconnects", () => {
    const engine = new ZerosEngine({ root: process.cwd(), port: 29_881 });
    const state = internals(engine);
    const { client } = testClient("renderer-to-reload");
    state.router.register(client);
    state.router.setOwner("session-1", client.id);
    state.sessionAgent.set("session-1", "claude");

    state.handleDisconnect(client);

    expect(state.sessionAgent.get("session-1")).toBe("claude");
  });
});

describe("Zeros-owned conversation fork and provider detachment", () => {
  it("attaches an opaque fork binding to a pre-existing destination conversation", async () => {
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-fork-bind-"));
    setZerosDbPathForTesting(path.join(dbDir, "zeros.db"));
    const sourceBinding = {
      version: 1 as const,
      providerId: "codex",
      kind: "native" as const,
      resumeId: "thread-source",
      scopeId: "session-source",
    };
    const forkBinding = {
      ...sourceBinding,
      resumeId: "thread-fork",
    };
    try {
      upsertChat(
        persistedChat("source-conversation", {
          title: "Zeros source title",
          sessionId: sourceBinding.resumeId,
          providerBinding: sourceBinding,
          pinned: true,
        }),
      );
      upsertChat(
        persistedChat("destination-conversation", {
          title: "Zeros destination title",
          createdAt: 2,
          updatedAt: 2,
          archived: true,
          sourceChatId: "source-conversation",
        }),
      );
      const engine = new ZerosEngine({ root: process.cwd(), port: 29_898 });
      const state = internals(engine);
      const { client, messages } = testClient();
      state.router.register(client);
      const fork = vi
        .spyOn(state.agents, "forkProviderBinding")
        .mockResolvedValue(forkBinding);

      await state.handleMessage(
        {
          type: "AGENT_FORK_CONVERSATION",
          id: "fork-conversation",
          source: "browser",
          timestamp: 1,
          agentId: "codex",
          sourceChatId: "source-conversation",
          destinationChatId: "destination-conversation",
        },
        client,
      );

      expect(fork).toHaveBeenCalledWith(
        "codex",
        sourceBinding,
        expect.objectContaining({
          cwd: process.cwd(),
        }),
      );
      expect(getChat("destination-conversation")).toMatchObject({
        title: "Zeros destination title",
        pinned: false,
        archived: true,
        sourceChatId: "source-conversation",
        providerBinding: forkBinding,
        providerMetadata: null,
      });
      expect(getChat("source-conversation")?.providerBinding).toEqual(
        sourceBinding,
      );
      expect(messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "DB_CHANGED",
            kinds: ["chats"],
          }),
          expect.objectContaining({
            type: "AGENT_CONVERSATION_FORKED",
            sourceChatId: "source-conversation",
            destinationChatId: "destination-conversation",
            providerBinding: forkBinding,
          }),
        ]),
      );
      expect(state.sessionAgent.size).toBe(0);
      expect(state.conversationExecution.size).toBe(0);
    } finally {
      closeZerosDb();
      setZerosDbPathForTesting(null);
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  });

  it("turns an exact provider deletion into binding detachment only", () => {
    const dbDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "zeros-provider-detach-"),
    );
    setZerosDbPathForTesting(path.join(dbDir, "zeros.db"));
    const binding = {
      version: 1 as const,
      providerId: "codex",
      kind: "native" as const,
      resumeId: "thread-delete-me",
      scopeId: "session-tree",
    };
    try {
      upsertChat(
        persistedChat("conversation-kept", {
          title: "Zeros remains authoritative",
          sessionId: binding.resumeId,
          providerBinding: binding,
          providerMetadata: {
            version: 1,
            git: { sha: "legacy", branch: "legacy", originUrl: null },
          },
          pinned: true,
          archived: true,
        }),
      );
      const engine = new ZerosEngine({ root: process.cwd(), port: 29_899 });
      const state = internals(engine);
      const { client, messages } = testClient();
      state.router.register(client);
      state.router.setOwner("execution-current", client.id);
      state.sessionAgent.set("execution-current", "codex");
      state.sessionChat.set("execution-current", "conversation-kept");
      state.conversationExecution.set("conversation-kept", "execution-current");
      state.sessionLoadResponses.set("execution-current", {
        executionId: "execution-current",
        providerBinding: binding,
        providerMetadata: {
          version: 1,
          git: { sha: "legacy", branch: "legacy", originUrl: null },
        },
      });

      state.agents.events.onSessionUpdate("codex", {
        executionId: "execution-current",
        sessionId: "execution-current",
        update: {
          sessionUpdate: "provider_binding_detached",
          providerBinding: binding,
          reason: "provider_deleted",
        },
      });

      expect(getChat("conversation-kept")).toMatchObject({
        title: "Zeros remains authoritative",
        pinned: true,
        archived: true,
        sessionId: null,
        providerBinding: null,
        providerMetadata: null,
      });
      expect(
        state.sessionLoadResponses.get("execution-current")?.providerBinding,
      ).toBeUndefined();
      expect(
        state.sessionLoadResponses.get("execution-current")?.providerMetadata,
      ).toBeUndefined();
      expect(messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "DB_CHANGED", kinds: ["chats"] }),
          expect.objectContaining({
            type: "AGENT_SESSION_UPDATE",
            notification: expect.objectContaining({
              update: expect.objectContaining({
                sessionUpdate: "provider_binding_detached",
              }),
            }),
          }),
        ]),
      );

      const messageCountAfterDetach = messages.length;
      state.agents.events.onSessionUpdate("codex", {
        executionId: "execution-current",
        sessionId: "execution-current",
        update: {
          sessionUpdate: "provider_binding_update",
          providerBinding: binding,
        },
      });
      expect(getChat("conversation-kept")?.providerBinding).toBeNull();
      expect(
        state.sessionLoadResponses.get("execution-current")?.providerBinding,
      ).toBeUndefined();
      expect(messages).toHaveLength(messageCountAfterDetach);

      const replacement = { ...binding, resumeId: "thread-replacement" };
      state.agents.events.onSessionUpdate("codex", {
        executionId: "execution-current",
        sessionId: "execution-current",
        update: {
          sessionUpdate: "provider_binding_update",
          providerBinding: replacement,
        },
      });
      expect(getChat("conversation-kept")?.providerBinding).toEqual(
        replacement,
      );
      state.agents.events.onSessionUpdate("codex", {
        executionId: "execution-current",
        sessionId: "execution-current",
        update: {
          sessionUpdate: "provider_binding_detached",
          providerBinding: binding,
          reason: "provider_deleted",
        },
      });
      expect(getChat("conversation-kept")?.providerBinding).toEqual(
        replacement,
      );
    } finally {
      closeZerosDb();
      setZerosDbPathForTesting(null);
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  });

  it("does not resurrect a binding deleted while native resume is resolving", async () => {
    const dbDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "zeros-provider-detach-race-"),
    );
    setZerosDbPathForTesting(path.join(dbDir, "zeros.db"));
    const binding = {
      version: 1 as const,
      providerId: "codex",
      kind: "native" as const,
      resumeId: "thread-deleted-during-resume",
      scopeId: "session-tree",
    };
    try {
      upsertChat(
        persistedChat("conversation-resuming", {
          sessionId: binding.resumeId,
          providerBinding: binding,
          providerMetadata: {
            version: 1,
            git: { sha: "legacy", branch: "legacy", originUrl: null },
          },
        }),
      );
      const engine = new ZerosEngine({ root: process.cwd(), port: 29_901 });
      const state = internals(engine);
      const { client, messages } = testClient();
      state.router.register(client);
      vi.spyOn(state.agents, "loadSession").mockImplementation(
        async (...args: unknown[]) => {
          const opts = args[2] as {
            onExecutionCreated?: (executionId: string) => void;
          };
          const executionId = "execution-detached-during-resume";
          opts.onExecutionCreated?.(executionId);
          state.agents.events.onSessionUpdate("codex", {
            executionId,
            sessionId: executionId,
            update: {
              sessionUpdate: "provider_binding_detached",
              providerBinding: binding,
              reason: "provider_deleted",
            },
          });
          return {
            executionId,
            providerBinding: binding,
            providerMetadata: {
              version: 1,
              git: { sha: "late", branch: "late", originUrl: null },
            },
          };
        },
      );

      await state.handleMessage(
        {
          type: "AGENT_LOAD_SESSION",
          id: "load-detached-during-resume",
          source: "browser",
          timestamp: 1,
          agentId: "codex",
          chatId: "conversation-resuming",
          providerBinding: binding,
          cwd: process.cwd(),
        },
        client,
      );

      expect(getChat("conversation-resuming")).toMatchObject({
        sessionId: null,
        providerBinding: null,
        providerMetadata: null,
      });
      const loaded = messages.find(
        (message) => message.type === "AGENT_SESSION_LOADED",
      );
      expect(loaded).toMatchObject({
        type: "AGENT_SESSION_LOADED",
        response: { executionId: "execution-detached-during-resume" },
      });
      if (loaded?.type !== "AGENT_SESSION_LOADED") {
        throw new Error("Expected a loaded-session receipt");
      }
      expect(loaded.response.providerBinding).toBeUndefined();
      expect(loaded.response.providerMetadata).toBeUndefined();
    } finally {
      closeZerosDb();
      setZerosDbPathForTesting(null);
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  });

  it("does not start a new source turn while a latest-state fork is in flight", async () => {
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-fork-lock-"));
    setZerosDbPathForTesting(path.join(dbDir, "zeros.db"));
    const sourceBinding = {
      version: 1 as const,
      providerId: "codex",
      kind: "native" as const,
      resumeId: "thread-source-lock",
      scopeId: "session-source-lock",
    };
    const forkBinding = {
      ...sourceBinding,
      resumeId: "thread-fork-lock",
    };
    try {
      upsertChat(
        persistedChat("source-lock", {
          sessionId: sourceBinding.resumeId,
          providerBinding: sourceBinding,
        }),
      );
      upsertChat(
        persistedChat("destination-lock", {
          sourceChatId: "source-lock",
        }),
      );
      const engine = new ZerosEngine({ root: process.cwd(), port: 29_902 });
      const state = internals(engine);
      const { client, messages } = testClient();
      state.router.register(client);
      state.sessionAgent.set("execution-source-lock", "codex");
      state.sessionChat.set("execution-source-lock", "source-lock");
      state.conversationExecution.set("source-lock", "execution-source-lock");
      let resolveFork!: (binding: typeof forkBinding) => void;
      const fork = vi
        .spyOn(state.agents, "forkProviderBinding")
        .mockReturnValue(
          new Promise((resolve) => {
            resolveFork = resolve;
          }),
        );
      const prompt = vi.spyOn(state.agents, "prompt");

      const forkRequest = state.handleMessage(
        {
          type: "AGENT_FORK_CONVERSATION",
          id: "fork-lock",
          source: "browser",
          timestamp: 1,
          agentId: "codex",
          sourceChatId: "source-lock",
          destinationChatId: "destination-lock",
        },
        client,
      );
      await vi.waitFor(() => expect(fork).toHaveBeenCalledOnce());

      await state.handleMessage(
        {
          type: "AGENT_PROMPT",
          id: "prompt-during-fork",
          source: "browser",
          timestamp: 1,
          agentId: "codex",
          executionId: "execution-source-lock",
          prompt: [{ type: "text", text: "race the fork" }],
        } as EngineMessage,
        client,
      );

      expect(prompt).not.toHaveBeenCalled();
      expect(messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "AGENT_PROMPT_FAILED",
            error: expect.stringContaining("fork to finish"),
          }),
        ]),
      );
      resolveFork(forkBinding);
      await forkRequest;
      expect(getChat("destination-lock")?.providerBinding).toEqual(forkBinding);
    } finally {
      closeZerosDb();
      setZerosDbPathForTesting(null);
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  });

  it("requires a remote fork to name the exact persisted workspace", async () => {
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-remote-fork-"));
    setZerosDbPathForTesting(path.join(dbDir, "zeros.db"));
    const binding = {
      version: 1 as const,
      providerId: "codex",
      kind: "native" as const,
      resumeId: "thread-source",
    };
    try {
      upsertChat(
        persistedChat("remote-source", {
          sessionId: binding.resumeId,
          providerBinding: binding,
        }),
      );
      upsertChat(
        persistedChat("remote-destination", {
          sourceChatId: "remote-source",
        }),
      );
      const engine = new ZerosEngine({ root: process.cwd(), port: 29_900 });
      const state = internals(engine);
      const { client, messages } = testClient("relay", "cloud");
      state.router.register(client);
      const fork = vi
        .spyOn(state.agents, "forkProviderBinding")
        .mockResolvedValue({ ...binding, resumeId: "must-not-fork" });

      await state.handleMessage(
        {
          type: "AGENT_FORK_CONVERSATION",
          id: "remote-fork-without-workspace",
          source: "browser",
          timestamp: 1,
          agentId: "codex",
          sourceChatId: "remote-source",
          destinationChatId: "remote-destination",
        },
        client,
      );

      expect(fork).not.toHaveBeenCalled();
      expect(getChat("remote-destination")?.providerBinding).toBeNull();
      expect(messages).toEqual([
        expect.objectContaining({
          type: "AGENT_ERROR",
          code: "AGENT_PROTOCOL_ERROR",
        }),
      ]);
    } finally {
      closeZerosDb();
      setZerosDbPathForTesting(null);
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  });
});

// The re-adoption fast path returns before agentSpawnOpts, which is the choke
// point that refuses an untrusted client naming no managed workspace. Nothing is
// spawned here, but ownership of a LIVE turn — its stream, its replayed
// permission cards, and the chat its transcript is written to — still moves.
describe("re-adoption keeps the remote trust boundary", () => {
  it("adopts the latest background snapshot after the foreground prompt has settled", async () => {
    const engine = new ZerosEngine({ root: process.cwd(), port: 29_880 });
    const state = internals(engine);
    const { client, messages } = testClient();
    state.router.register(client);
    state.sessionAgent.set("session-bg", "claude");
    state.sessionChat.set("session-bg", "chat-bg");
    state.sessionLoadResponses.set("session-bg", {});
    const snapshot = {
      sessionUpdate: "background_tasks_update" as const,
      tasks: [{ taskId: "task-1", name: "Tests", startedAt: 100, updatedAt: 200 }],
      waiting: true, activity: { state: "idle" as const, startedAt: 50 },
    };
    state.agents.events.onSessionUpdate("claude", { sessionId: "session-bg", update: snapshot });
    await state.handleMessage({ type: "AGENT_LOAD_SESSION", id: "load-bg", source: "browser", timestamp: 1, agentId: "claude", sessionId: "session-bg", chatId: "chat-bg" }, client);
    expect(messages).toContainEqual(expect.objectContaining({ type: "AGENT_SESSION_LOADED", promptActive: false, response: expect.objectContaining({ backgroundTasks: snapshot }) }));
    state.agents.events.onSessionUpdate("claude", { sessionId: "session-bg", update: { ...snapshot, tasks: [], waiting: false, activity: null } });
    expect(state.sessionLoadResponses.get("session-bg")?.backgroundTasks).toMatchObject({ tasks: [], waiting: false, activity: null });
  });
  it("refuses a raw provider binding that is not attached to an accessible chat", async () => {
    const engine = new ZerosEngine({ root: process.cwd(), port: 29_888 });
    const state = internals(engine);
    const { client: relay, messages } = testClient("relay-1", "cloud");
    state.router.register(relay);
    vi.spyOn(state.workspace, "resolveCwd").mockReturnValue(process.cwd());
    vi.spyOn(state.pty, "isWithinAllowed").mockReturnValue(true);
    const loadSession = vi
      .spyOn(state.agents, "loadSession")
      .mockResolvedValue({ executionId: "should-not-load" });

    await state.handleMessage(
      {
        type: "AGENT_LOAD_SESSION",
        id: "raw-remote-binding",
        source: "browser",
        timestamp: 1,
        agentId: "codex",
        workspaceId: "workspace-1",
        providerBinding: {
          version: 1,
          providerId: "codex",
          kind: "native",
          resumeId: "thread-from-another-workspace",
        },
      },
      relay,
    );

    expect(loadSession).not.toHaveBeenCalled();
    expect(messages).toEqual([
      expect.objectContaining({
        type: "AGENT_ERROR",
        code: "AGENT_PROTOCOL_ERROR",
      }),
    ]);
  });

  it("refuses a remote client that names no managed workspace", async () => {
    const engine = new ZerosEngine({ root: process.cwd(), port: 29_882 });
    const state = internals(engine);
    const { client: owner } = testClient("renderer-1");
    const { client: relay, messages } = testClient("relay-1", "cloud");
    state.router.register(owner);
    state.router.register(relay);
    state.router.setOwner("session-1", owner.id);
    state.sessionAgent.set("session-1", "codex");
    state.sessionChat.set("session-1", "chat-1");
    state.activePromptContexts.set("session-1", activePrompt());

    await state.handleMessage(
      {
        type: "AGENT_LOAD_SESSION",
        id: "load-1",
        source: "browser",
        timestamp: 1,
        agentId: "codex",
        sessionId: "session-1",
        chatId: "chat-1",
      },
      relay,
    );

    expect(messages).toEqual([
      expect.objectContaining({
        type: "AGENT_ERROR",
        code: "AGENT_PROTOCOL_ERROR",
      }),
    ]);
    // Ownership never moved, so the live stream still reaches the desktop.
    expect(state.router.ownerOf("session-1")).toBe(owner.id);
  });

  it("refuses a remote client naming a workspace that isn't the session's", async () => {
    const engine = new ZerosEngine({ root: process.cwd(), port: 29_890 });
    const state = internals(engine);
    const { client: owner } = testClient("renderer-1");
    const { client: relay, messages } = testClient("relay-1", "cloud");
    state.router.register(owner);
    state.router.register(relay);
    state.router.setOwner("session-1", owner.id);
    state.sessionAgent.set("session-1", "codex");
    state.sessionWorkspace.set("session-1", "workspace-1");
    // Reachable workspace, wrong one: satisfying the clamp with any workspace
    // the caller can name must not let it adopt another workspace's live turn.
    vi.spyOn(state.workspace, "resolveCwd").mockReturnValue(process.cwd());
    vi.spyOn(state.pty, "isWithinAllowed").mockReturnValue(true);
    state.activePromptContexts.set("session-1", activePrompt());

    await state.handleMessage(
      {
        type: "AGENT_LOAD_SESSION",
        id: "load-1",
        source: "browser",
        timestamp: 1,
        agentId: "codex",
        sessionId: "session-1",
        workspaceId: "workspace-2",
      },
      relay,
    );

    expect(messages).toEqual([
      expect.objectContaining({
        type: "AGENT_ERROR",
        code: "AGENT_PROTOCOL_ERROR",
        message: expect.stringContaining("different workspace"),
      }),
    ]);
    expect(state.router.ownerOf("session-1")).toBe(owner.id);
  });

  it("refuses a remote client trying to rebind a running turn to another chat", async () => {
    const engine = new ZerosEngine({ root: process.cwd(), port: 29_883 });
    const state = internals(engine);
    const { client: owner } = testClient("renderer-1");
    const { client: relay, messages } = testClient("relay-1", "cloud");
    state.router.register(owner);
    state.router.register(relay);
    state.router.setOwner("session-1", owner.id);
    state.sessionAgent.set("session-1", "codex");
    state.sessionChat.set("session-1", "chat-1");
    // Get PAST the workspace clamp — same managed workspace, resolvable, inside
    // the allowlist — so this pins the chat guard specifically.
    state.sessionWorkspace.set("session-1", "workspace-1");
    vi.spyOn(state.workspace, "resolveCwd").mockReturnValue(process.cwd());
    vi.spyOn(state.pty, "isWithinAllowed").mockReturnValue(true);
    const prompt = activePrompt();
    state.activePromptContexts.set("session-1", prompt);

    await state.handleMessage(
      {
        type: "AGENT_LOAD_SESSION",
        id: "load-1",
        source: "browser",
        timestamp: 1,
        agentId: "codex",
        sessionId: "session-1",
        workspaceId: "workspace-1",
        chatId: "attacker-chat",
      },
      relay,
    );

    expect(messages).toEqual([
      expect.objectContaining({
        type: "AGENT_ERROR",
        code: "AGENT_PROTOCOL_ERROR",
        message: expect.stringContaining("cannot rebind a running turn"),
      }),
    ]);
    // Transcript persistence and push routing stay on the original chat.
    expect(state.sessionChat.get("session-1")).toBe("chat-1");
    expect(prompt.chatId).toBe("chat-1");
    expect(state.router.ownerOf("session-1")).toBe(owner.id);
  });

  it("still lets the local renderer re-adopt and re-state its own binding", async () => {
    const engine = new ZerosEngine({ root: process.cwd(), port: 29_884 });
    const state = internals(engine);
    const { client, messages } = testClient("renderer-2");
    state.router.register(client);
    state.sessionAgent.set("session-1", "codex");
    state.sessionChat.set("session-1", "chat-1");
    state.sessionWorkspace.set("session-1", "workspace-1");
    state.activePromptContexts.set("session-1", activePrompt());

    await state.handleMessage(
      {
        type: "AGENT_LOAD_SESSION",
        id: "load-1",
        source: "browser",
        timestamp: 1,
        agentId: "codex",
        sessionId: "session-1",
        chatId: "chat-1",
      },
      client,
    );

    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "AGENT_SESSION_LOADED",
          promptActive: true,
        }),
      ]),
    );
    expect(state.router.ownerOf("session-1")).toBe(client.id);
  });
});

// The concurrency guard refuses a second AGENT_PROMPT while a record exists, and
// that record is only retired when the adapter's prompt promise settles. A
// promise that never settles would otherwise wedge the chat for the life of the
// process — the renderer's own watchdog aborts client-side only.
describe("in-flight prompt staleness", () => {
  it("treats a silent prompt as live until the staleness bound passes", () => {
    const engine = new ZerosEngine({ root: process.cwd(), port: 29_885 });
    const state = internals(engine);

    expect(
      state.activePromptIsLive(
        activePrompt({ lastActivityAt: Date.now() - 40 * 60_000 }),
      ),
    ).toBe(true);
    expect(
      state.activePromptIsLive(
        activePrompt({ lastActivityAt: Date.now() - 50 * 60_000 }),
      ),
    ).toBe(false);
  });

  it("does not count sleep or a clock jump as silence", () => {
    vi.useFakeTimers();
    try {
      const state = internals(new ZerosEngine({ root: process.cwd(), port: 29_888 }));
      const prompt = activePrompt();
      state.enterPrompt(prompt);
      vi.advanceTimersByTime(5 * 60_000);

      vi.setSystemTime(Date.now() + 8 * 60 * 60_000);
      expect(state.activePromptIsLive(prompt)).toBe(true);
      vi.advanceTimersByTime(30 * 60_000);
      expect(state.activePromptIsLive(prompt)).toBe(true);
      vi.advanceTimersByTime(11 * 60_000);
      expect(state.activePromptIsLive(prompt)).toBe(false);
      state.exitPrompt(prompt);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a long-idle prompt live while a permission gate awaits the user", () => {
    const engine = new ZerosEngine({ root: process.cwd(), port: 29_886 });
    const state = internals(engine);
    state.pendingPermissionRequests.set("permission-1", {
      agentId: "codex",
      request: {
        sessionId: "session-1",
        toolCall: {} as RequestPermissionRequest["toolCall"],
        options: [],
      },
    });

    expect(
      state.activePromptIsLive(
        activePrompt({ lastActivityAt: Date.now() - 5 * 60 * 60_000 }),
      ),
    ).toBe(true);
  });

  it("refuses a concurrent send while the prompt still looks live", async () => {
    const engine = new ZerosEngine({ root: process.cwd(), port: 29_887 });
    const state = internals(engine);
    const { client, messages } = testClient();
    state.router.register(client);
    state.activePromptContexts.set("session-1", activePrompt());

    await state.handleMessage(
      {
        type: "AGENT_PROMPT",
        id: "prompt-2",
        source: "browser",
        timestamp: 1,
        agentId: "codex",
        executionId: "session-1",
        prompt: [{ type: "text", text: "again" }],
      } as EngineMessage,
      client,
    );

    expect(messages).toEqual([
      expect.objectContaining({
        type: "AGENT_PROMPT_FAILED",
        error: "The agent is already responding to this chat.",
        // The sender queues behind this exact turn instead of failing.
        activeTurn: { turnId: "user-1", startedAt: 1_234 },
      }),
    ]);
    expect(state.activePromptContexts.has("session-1")).toBe(true);
  });

  it("keeps the execution's provider authoritative over a stale client label", async () => {
    const engine = new ZerosEngine({ root: process.cwd(), port: 29_900 });
    const state = internals(engine);
    const { client, messages } = testClient();
    state.router.register(client);
    state.sessionAgent.set("session-1", "codex");
    state.activePromptContexts.set("session-1", activePrompt());

    await state.handleMessage(
      {
        type: "AGENT_PROMPT",
        id: "prompt-with-stale-agent",
        source: "browser",
        timestamp: 1,
        agentId: "claude",
        executionId: "session-1",
        prompt: [{ type: "text", text: "again" }],
      } as EngineMessage,
      client,
    );

    expect(messages).toEqual([
      expect.objectContaining({
        type: "AGENT_PROMPT_FAILED",
        agentId: "codex",
      }),
    ]);
    expect(state.sessionAgent.get("session-1")).toBe("codex");
  });

  it("releases a ghost record instead of refusing the chat forever", async () => {
    const engine = new ZerosEngine({ root: process.cwd(), port: 29_888 });
    const state = internals(engine);
    const { client, messages } = testClient();
    state.router.register(client);
    const ghost = activePrompt({
      lastActivityAt: Date.now() - 2 * 60 * 60_000,
    });
    state.activePromptContexts.set("session-1", ghost);
    state.promptSessions.add("session-1");
    const prompt = vi
      .spyOn(state.agents, "prompt")
      .mockRejectedValue(new Error("session is gone"));

    await state.handleMessage(
      {
        type: "AGENT_PROMPT",
        id: "prompt-2",
        source: "browser",
        timestamp: 1,
        agentId: "codex",
        sessionId: "session-1",
        prompt: [{ type: "text", text: "again" }],
      } as EngineMessage,
      client,
    );

    // The send got past the guard and ran on its own merits — it must never be
    // answered with "already responding", which no retry path recovers from.
    expect(prompt).toHaveBeenCalled();
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "AGENT_PROMPT_FAILED",
          error: "session is gone",
        }),
      ]),
    );
    expect(
      messages.filter(
        (message) =>
          (message as { error?: string }).error ===
          "The agent is already responding to this chat.",
      ),
    ).toEqual([]);
    expect(state.activePromptContexts.has("session-1")).toBe(false);
    expect(state.promptSessions.has("session-1")).toBe(false);
  });

  it("a late settle from a released ghost leaves the live turn's state alone", async () => {
    setDrivePlatform("darwin");
    const engine = new ZerosEngine({ root: process.cwd(), port: 29_889 });
    const state = internals(engine);
    const { client } = testClient();
    state.router.register(client);
    state.activePromptContexts.set(
      "session-1",
      activePrompt({ lastActivityAt: Date.now() - 2 * 60 * 60_000 }),
    );
    // The ghost's prompt settles only after the replacement turn has taken the
    // session over — its cleanup must not strip the live turn's barrier or drop
    // its unanswered gate.
    let settleGhost = (): void => {};
    const replacement = activePrompt({ turnId: "user-2" });
    vi.spyOn(state.agents, "prompt").mockImplementation(
      () =>
        new Promise((_, reject) => {
          settleGhost = () => reject(new Error("late"));
        }),
    );

    const inFlight = state.handleMessage(
      {
        type: "AGENT_PROMPT",
        id: "prompt-2",
        source: "browser",
        timestamp: 1,
        agentId: "codex",
        sessionId: "session-1",
        prompt: [{ type: "text", text: "again" }],
      } as EngineMessage,
      client,
    );
    await vi.waitFor(() => expect(state.agents.prompt).toHaveBeenCalledOnce());
    state.activePromptContexts.set("session-1", replacement);
    state.promptSessions.add("session-1");
    state.pendingPermissionRequests.set("permission-live", {
      agentId: "codex",
      request: {
        sessionId: "session-1",
        toolCall: {} as RequestPermissionRequest["toolCall"],
        options: [],
      },
    });
    settleGhost();
    await inFlight;

    expect(state.activePromptContexts.get("session-1")).toBe(replacement);
    expect(state.promptSessions.has("session-1")).toBe(true);
    expect(state.pendingPermissionRequests.has("permission-live")).toBe(true);
  });
});
