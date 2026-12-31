// @vitest-environment jsdom
// The waits against the real session provider: a chat nobody looks at has no transcript in memory.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
vi.mock("../../../state/use-projects", () => ({ useLiveWorkspaces: () => ({ workspaces: [] }), useArchivedWorkspaceRows: () => ({ workspaces: [] }), useProjects: () => ({ projects: [] }) }));
import { BridgeContext } from "../../../platform/bridge/use-bridge";
import { registerAgentPreferencesFlush } from "../../../platform/agent-preferences";
import { setActiveBridge } from "../../../platform/bridge/active-bridge";
import { RuntimeClient } from "../../../platform/bridge/ws-client";
import { useWorkspaceStore } from "../../../state/workspace-store";
import { AgentSessionsProvider } from "../sessions-provider";
import { retryAgentTurn } from "../retry-agent-turn";
import { chatUnreadState, startChatUnreadTracking } from "../chat-unread";
import { createMemoryLocalQueueJournal, localQueueJournal, setLocalQueueJournalForTests } from "../local-queue-journal";
import { LimitResumeController } from "../limit-resume-controller";
import { getLimitResumes, LIMIT_RESUME_TICK_MS } from "../limit-resume";
import { setResumeAtLimitReset } from "../../settings/resume-at-limit-reset";
import { useAgentSessions } from "../sessions-hooks";
import { BLANK, useSessionsStore } from "../sessions-store";
import type { SessionsActions } from "../sessions-context";

const START = Date.parse("2026-12-26T02:00:00Z"), RESET = START + 60 * 60_000, FOLDER = "/repo/checkout";
const binding = { version: 1, providerId: "claude", kind: "native", resumeId: "saved-conversation" } as const;
const chat = { id: "chat", folder: FOLDER, agentId: "claude", agentName: "Claude", model: null, effort: "high", permissionMode: "danger", title: "Fix", createdAt: 1, updatedAt: 1, providerBinding: binding };
const stopped: AgentMessage[] = [
  { id: "turn", kind: "text", role: "user", text: "Fix the race", createdAt: START },
  { id: "work", kind: "text", role: "agent", text: "Reading the file", createdAt: START + 1 },
  { id: "notice", kind: "error_notice", severity: "error", recoverable: false, message: "limit", createdAt: START + 1_000, limitResetsAt: RESET,
    turnFailure: { turnId: "turn", kind: "rate-limited" } },
];
type Request = Record<string, unknown> & { type: string; op?: string };
const asked: Request[] = [];
let history: AgentMessage[];
/** What reached the engine for the agent: which conversation, then the message. */
const agent = () => asked.flatMap((request) => request.type === "AGENT_NEW_SESSION" ? ["new conversation"]
  : request.type === "AGENT_LOAD_SESSION" ? [`load ${(request.providerBinding as typeof binding | undefined)?.resumeId}`]
  : request.type === "AGENT_PROMPT" ? [(request.prompt as { text: string }[]).at(-1)!.text] : []);
const RESUMED = ["load saved-conversation", expect.stringMatching(/^Continue the interrupted request below\.[^]*Fix the race$/)];
const saved = () => JSON.parse(localStorage.getItem("zeros-limit-resumes-v1")!) as { waits: Record<string, { turnId: string }> };
let actions!: SessionsActions;
const Grab = () => { actions = useAgentSessions(); return null; };
const roots: Root[] = [], stops: Array<() => void> = [];
let notify: (message: never) => void;
const mount = async () => {
  const client = new RuntimeClient();
  const on = vi.spyOn(client, "on");
  setActiveBridge(client);
  const root = createRoot(document.createElement("div")); roots.push(root);
  await act(async () => root.render(createElement(BridgeContext.Provider, { value: client },
    createElement(AgentSessionsProvider, null, createElement(Grab), createElement(LimitResumeController)))));
  notify = on.mock.calls.find(([name]) => name === "AGENT_SESSION_UPDATE")![1];
};
const close = () => act(async () => { for (const root of roots.splice(0)) root.unmount(); });
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers({ now: START }); localStorage.clear(); asked.length = 0;
  history = stopped;
  setLocalQueueJournalForTests(createMemoryLocalQueueJournal());
  stops.push(() => setLocalQueueJournalForTests(null));
  stops.push(registerAgentPreferencesFlush(async () => {}));
  vi.spyOn(RuntimeClient.prototype, "status", "get").mockReturnValue("connected");
  vi.spyOn(RuntimeClient.prototype, "connect").mockResolvedValue(undefined as never);
  vi.spyOn(RuntimeClient.prototype, "send").mockImplementation(() => {});
  vi.spyOn(RuntimeClient.prototype, "request").mockImplementation(async (message) => {
    const request = message as unknown as Request; asked.push(request);
    const live = { sessionId: "live", executionId: "live" };
    if (request.type === "AGENT_LOAD_SESSION") return { type: "AGENT_SESSION_LOADED", agentId: "claude", ...live, response: { ...live, providerBinding: binding } } as never;
    if (request.type === "AGENT_NEW_SESSION") return { type: "AGENT_SESSION_CREATED", agentId: "claude", initialize: { protocolVersion: 1 }, session: { sessionId: "fresh", executionId: "fresh" } } as never;
    if (request.type === "AGENT_PROMPT") return { type: "AGENT_PROMPT_COMPLETE", agentId: "claude", sessionId: request.sessionId, executionId: request.sessionId, stopReason: "end_turn", response: { stopReason: "end_turn" } } as never;
    if (request.op === "attachment.write") {
      const { base64, totalBytes, filename } = request.params as { base64: string; totalBytes: number; filename: string };
      const relativePath = `.context/attachments/assets/transcript/${filename}`;
      return { type: "WORKSPACE_RESPONSE", op: request.op, result: base64
        ? { bytes: totalBytes, mimeType: "text/plain", relativePath, absolutePath: `${FOLDER}/${relativePath}` } : { pending: true } } as never;
    }
    const result = request.op === "messages.window" ? { messages: history.map((m) => ({ msgId: m.id, kind: m.kind, payload: JSON.stringify(m), createdAt: m.createdAt })) }
      : request.op === "workspace.list" ? { workspaces: [] } : request.op === "turns.get" ? null : { doc: {}, raw: "", exists: true };
    return { type: "WORKSPACE_RESPONSE", op: request.op, result } as never;
  });
  useWorkspaceStore.setState({ chats: [chat] as never });
  useSessionsStore.getState().clearAll();
});
afterEach(async () => { await close(); for (const stop of stops.splice(0)) stop(); vi.useRealTimers(); vi.restoreAllMocks(); setActiveBridge(null); });
const live = { ...BLANK, agentId: "claude", cwd: FOLDER, status: "failed" as const, transcriptState: "resident" as const, messages: stopped, sessionId: "live", executionId: "live", providerBinding: binding };
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

it("resumes the agent's own saved conversation after a restart", async () => {
  useSessionsStore.setState({ sessions: { chat: live } });
  await mount();
  expect(getLimitResumes()!.wait("chat")).toBe(true);
  await close();
  useSessionsStore.getState().clearAll();
  vi.setSystemTime(RESET + 60_000);
  await mount();
  await pass(3 * LIMIT_RESUME_TICK_MS);
  expect(agent()).toEqual(RESUMED);
  expect(asked.find(request => request.type === "AGENT_PROMPT")?.userMessageId).toBe("resume-1-turn");
  await pass(60 * 60_000);
  expect(agent()).toHaveLength(2);
});

it("restores a paused queue on restart and resumes the saved turn first", async () => {
  setResumeAtLimitReset(true);
  await failWithQueue("rate-limited");
  await pass(LIMIT_RESUME_TICK_MS);
  expect(saved().waits.chat).toBeDefined();
  await close();
  useSessionsStore.getState().clearAll();
  vi.setSystemTime(RESET + 60_000);
  await mount();
  await pass(3 * LIMIT_RESUME_TICK_MS);
  expect(agent()).toEqual(["Fix the race", ...RESUMED, "Second", "Third"]);
});

it("resumes a chat that is no longer among the views kept in memory", async () => {
  useSessionsStore.setState({ sessions: { chat: live } });
  await mount();
  await act(async () => actions.setRetainedChatIds(["chat"]));
  expect(getLimitResumes()!.wait("chat")).toBe(true);
  await act(async () => actions.setRetainedChatIds([]));
  expect(useSessionsStore.getState().sessions.chat!.transcriptState).toBe("cold");
  await pass(RESET - START + 3 * LIMIT_RESUME_TICK_MS);
  expect(agent()).toEqual(RESUMED);
  expect(saved().waits).toEqual({});
});

it("waits by itself for a chat that stopped while nobody looked at it", async () => {
  setResumeAtLimitReset(true);
  useSessionsStore.setState({ sessions: { chat: { ...live, status: "streaming", messages: stopped.slice(0, 2), activeTurnStartedAt: START } } });
  await mount();
  await pass(1_000);
  await act(async () => useSessionsStore.getState().patchSession("chat", { status: "failed", activeTurnStartedAt: null, messages: stopped }));
  expect(useSessionsStore.getState().sessions.chat!.transcriptState).toBe("cold");
  await pass(1_000);
  expect(saved().waits).toMatchObject({ chat: { turnId: "turn" } });
  await pass(RESET - START + 3 * LIMIT_RESUME_TICK_MS);
  expect(agent()).toEqual(RESUMED);
});

/** The native terminal event arrives before the failed prompt reply. Only
 * the latter marks the session as needing a new execution on Retry. */
async function failWithQueue(kind: "rate-limited" | "session-expired" | "transport-closed" | "auth-required") {
  useSessionsStore.setState({ sessions: { chat: { ...live, status: "ready", messages: [] } } });
  await mount();
  await act(async () => actions.setRetainedChatIds(["chat"]));
  const answer = vi.mocked(RuntimeClient.prototype.request).getMockImplementation()!;
  vi.mocked(RuntimeClient.prototype.request).mockImplementation(async (message, ...rest) => {
    const request = message as unknown as Request;
    if (request.type !== "AGENT_PROMPT") return answer(message, ...rest);
    vi.mocked(RuntimeClient.prototype.request).mockImplementation(answer);
    asked.push(request);
    const store = useSessionsStore.getState();
    const turnId = store.pendingLocalTurns.chat!;
    await actions.sendPrompt("chat", "Second");
    await actions.sendPrompt("chat", "Third");
    if (kind === "rate-limited") {
      const notice = { ...stopped[2]!, turnFailure: { turnId, kind } };
      history = [store.sessions.chat!.messages[0]!, stopped[1]!, notice];
      store.patchSession("chat", { messages: [...store.sessions.chat!.messages, stopped[1]!, notice] });
    }
    notify({ type: "AGENT_SESSION_UPDATE", chatId: "chat", agentId: "claude",
      notification: { sessionId: "live", update: { sessionUpdate: "turn_state", turnId, state: "failed" } } } as never);
    return { type: "AGENT_PROMPT_FAILED", agentId: "claude", sessionId: "live", executionId: "live", error: kind,
      failure: { agentId: "claude", kind, stage: "prompt", message: kind } } as never;
  });
  await act(async () => actions.sendPrompt("chat", "Fix the race"));
}

async function retryFirst(newChat = false) {
  const [prompt] = actions.getSession("chat")!.messages;
  if (prompt?.kind !== "text") throw new Error("Missing failed prompt");
  await act(async () => retryAgentTurn({ chatId: "chat", prompt, events: [], newChat }, {
    sessions: actions, getChat: id => useWorkspaceStore.getState().chats.find(row => row.id === id), askAutoFix: vi.fn(),
    publishChat: destination => useWorkspaceStore.setState(state => ({ chats: [...state.chats, destination], activeChatId: destination.id })),
  }));
  await pass(1);
}

it.each([false, true])("retries a crash with two follow-ups paused by reload (new chat: %s)", async newChat => {
  // Reading the fork transcript attachment uses FileReader's real immediate callbacks.
  vi.useFakeTimers({ now: START, toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  history = [stopped[0]!, { kind: "error_notice", id: "notice-local-interruption-turn", severity: "error", recoverable: false,
    message: "Zeros closed before this turn finished.", createdAt: START + 1, turnFailure: { kind: "transport-closed", turnId: "turn" } }];
  await localQueueJournal().write("chat", ["Second", "Third"].map((text, i) => ({ bubbleId: text, text, createdAt: START + 2 + i })));
  await mount();
  await act(async () => {
    actions.setRetainedChatIds(["chat"]);
    await actions.hydrateChat("chat");
  });
  expect(actions.getSession("chat")?.queuePauseReason).toBe("reload");
  expect(agent()).toEqual([]);
  await retryFirst(newChat);
  const sent = asked.filter(row => row.type === "AGENT_PROMPT");
  expect(sent[0]?.prompt).toContainEqual({ type: "text", text: "Fix the race" });
  expect(sent.slice(1).map(row => row.prompt)).toEqual(newChat ? [] : [
    [{ type: "text", text: "Second" }], [{ type: "text", text: "Third" }],
  ]);
  expect(actions.getCloseActivity("chat").queuedCount).toBe(newChat ? 2 : 0);
  if (newChat) expect(actions.getSession("chat")?.queuePauseReason).toBe("reload");
});

it("marks a background turn that fails after reload and retries it before the restored follow-up", async () => {
  await localQueueJournal().write("chat", [{ bubbleId: "next", text: "Second", createdAt: START + 2 }]);
  useSessionsStore.setState({ sessions: { chat: {
    ...live, status: "streaming", foregroundTurnId: "turn", messages: stopped.slice(0, 2),
  } } });
  await mount();
  await act(async () => {
    actions.setRetainedChatIds(["chat"]);
    await actions.hydrateChat("chat");
  });
  expect(actions.getSession("chat")?.queuePauseReason).toBe("reload");
  stops.push(startChatUnreadTracking());
  await act(async () => notify({ type: "AGENT_SESSION_UPDATE", chatId: "chat", agentId: "claude",
    notification: { sessionId: "live", update: { sessionUpdate: "turn_state", turnId: "turn", state: "failed" } } } as never));
  expect(actions.getSession("chat")?.queuePauseReason).toBe("turn-failed");
  expect(chatUnreadState("chat")).toBe("failed");
  expect(agent()).toEqual([]);
  await retryFirst();
  expect(agent()).toEqual(["Fix the race", "Second"]);
});

it("resumes at the limit reset after the failed prompt reply requires a rebind", async () => {
  setResumeAtLimitReset(true);
  await failWithQueue("rate-limited");
  expect(actions.getSession("chat")).toMatchObject({ status: "failed", queuePauseReason: "turn-failed" });
  await pass(RESET - START + 3 * LIMIT_RESUME_TICK_MS);
  expect(agent()).toEqual(["Fix the race", ...RESUMED, "Second", "Third"]);
});

it.each(["rate-limited", "auth-required"] as const)("retries after %s before the waiting messages", async kind => {
  await failWithQueue(kind);
  expect(actions.getSession("chat")?.queuePauseReason).toBe("turn-failed");
  await retryFirst();
  expect(agent()).toEqual(["Fix the race", "load saved-conversation", "Fix the race", "Second", "Third"]);
});

it.each(["session-expired", "transport-closed"] as const)("releases the queue after automatic recovery from %s", async kind => {
  await failWithQueue(kind);
  await pass(1);
  expect(agent()).toEqual(["Fix the race", "new conversation", "Fix the race", "Second", "Third"]);
  expect(actions.getSession("chat")?.queuePaused).toBeFalsy();
});

it("keeps the queue recoverable when Retry fails to start while editing a follow-up", async () => {
  await failWithQueue("rate-limited");
  actions.holdQueue("chat");
  const answer = vi.mocked(RuntimeClient.prototype.request).getMockImplementation()!;
  vi.mocked(RuntimeClient.prototype.request).mockImplementation(async (message, ...rest) => {
    if ((message as unknown as Request).type !== "AGENT_LOAD_SESSION") return answer(message, ...rest);
    return { type: "AGENT_ERROR", agentId: "claude", message: "Sign in",
      failure: { agentId: "claude", kind: "auth-required", stage: "loadSession", message: "Sign in" } } as never;
  });
  await retryFirst();
  expect(actions.getSession("chat")).toMatchObject({ status: "auth-required", queuePauseReason: "turn-failed" });
  expect(actions.getCloseActivity("chat")).toEqual({ running: false, queuedCount: 2 });
  actions.releaseQueue("chat");
  vi.mocked(RuntimeClient.prototype.request).mockImplementation(answer);
  await act(async () => actions.sendPrompt("chat", "New message"));
  await pass(1);
  expect(agent().slice(-3)).toEqual(["New message", "Second", "Third"]);
});

it.each(["failed", "blocking_limit"])("pauses on %s and resumes the failed turn before both waiting messages at reset", async ending => {
  const automatic = ending === "failed";
  setResumeAtLimitReset(automatic);
  useSessionsStore.setState({ sessions: { chat: { ...live, status: "streaming" } } });
  await mount();
  await act(async () => {
    actions.setRetainedChatIds(["chat"]);
    await actions.sendPrompt("chat", "Second");
    await actions.sendPrompt("chat", "Third");
    const store = useSessionsStore.getState();
    store.patchSession("chat", { foregroundTurnId: "turn" });
    const end = (turnId: string) => notify({ type: "AGENT_SESSION_UPDATE", chatId: "chat", agentId: "claude",
      notification: { sessionId: "live", update: { sessionUpdate: "turn_state", turnId,
        ...(ending === "failed" ? { state: "failed" } : { state: "completed", stopReason: ending }) } } } as never);
    end("previous");
    expect(actions.getSession("chat")?.queuePaused).toBeFalsy();
    end("turn");
  });
  expect(actions.getSession("chat")?.queuePauseReason).toBe("turn-failed");
  expect(agent()).toEqual([]);
  if (!automatic) expect(getLimitResumes()!.wait("chat")).toBe(true);
  await pass(RESET - START + 3 * LIMIT_RESUME_TICK_MS);
  expect(agent()).toEqual([RESUMED[1], "Second", "Third"]);
});

it("resumes the chat on screen", async () => {
  useSessionsStore.setState({ sessions: { chat: live } });
  await mount();
  await act(async () => actions.setRetainedChatIds(["chat"]));
  expect(getLimitResumes()!.wait("chat")).toBe(true);
  await pass(RESET - START + 3 * LIMIT_RESUME_TICK_MS);
  expect(agent()).toEqual(RESUMED);
});

/** Another chat ended while this one worked, and its note joined the running turn. */
const joinedNote = (steeredTurnId: string): AgentMessage => ({ id: "note", kind: "text", role: "user", text: "Chat finished", createdAt: START + 2, steeredTurnId,
  localNote: { chatId: "child", title: "Research", agentId: "codex", link: "zeros://chat/child", event: "done", status: "completed" } });

it("keeps a turn's failure with the person's own message when another chat's note joined it", async () => {
  useSessionsStore.setState({ sessions: { chat: { ...live, status: "ready", messages: [] } } });
  await mount();
  await act(async () => actions.setRetainedChatIds(["chat"]));
  vi.mocked(RuntimeClient.prototype.request).mockImplementationOnce(async (message) => {
    const { messages } = useSessionsStore.getState().sessions.chat!;
    expect((message as unknown as Request).type).toBe("AGENT_PROMPT");
    useSessionsStore.getState().patchSession("chat", { messages: [...messages, joinedNote(messages[0]!.id)] });
    return { type: "AGENT_PROMPT_FAILED", agentId: "claude", sessionId: "live", executionId: "live", error: "The agent stopped" } as never;
  });
  await act(async () => actions.sendPrompt("chat", "Fix the race"));
  const [own, note] = useSessionsStore.getState().sessions.chat!.messages;
  expect(own).toMatchObject({ text: "Fix the race", recoveryFailure: { message: expect.stringContaining("The agent stopped") } });
  expect(note).toEqual(joinedNote(own!.id));
});

it("resumes the person's own message when another chat's note joined the turn", async () => {
  useSessionsStore.setState({ sessions: { chat: { ...live, messages: [...stopped.slice(0, 2), joinedNote("turn"), stopped[2]!] } } });
  await mount();
  await act(async () => actions.setRetainedChatIds(["chat"]));
  expect(getLimitResumes()!.wait("chat")).toBe(true);
  await pass(RESET - START + 3 * LIMIT_RESUME_TICK_MS);
  expect(agent()).toEqual(RESUMED);
});

it("ends the wait when the person stops the chat, also after a restart", async () => {
  useSessionsStore.setState({ sessions: { chat: live } });
  await mount();
  expect(getLimitResumes()!.wait("chat")).toBe(true);
  await act(async () => actions.cancel("chat"));
  expect(saved()).toMatchObject({ waits: {}, cancelled: ["turn"] });
  await close();
  useSessionsStore.getState().clearAll();
  vi.setSystemTime(RESET + 60_000);
  await mount();
  await pass(3 * LIMIT_RESUME_TICK_MS);
  expect(agent()).toEqual([]);
});

it("sends nothing when the person stops the chat while its agent starts for the resume", async () => {
  useSessionsStore.setState({ sessions: { chat: live } });
  await mount();
  expect(getLimitResumes()!.wait("chat")).toBe(true);
  await close();
  useSessionsStore.getState().clearAll();
  vi.setSystemTime(RESET + 60_000);
  const answer = vi.mocked(RuntimeClient.prototype.request).getMockImplementation()!;
  let started!: () => void;
  vi.mocked(RuntimeClient.prototype.request).mockImplementation(async (message, ...rest) => {
    if ((message as unknown as Request).type === "AGENT_LOAD_SESSION") await new Promise<void>((resolve) => { started = resolve; });
    return answer(message, ...rest);
  });
  await mount();
  await pass(3 * LIMIT_RESUME_TICK_MS);
  expect(started).toBeTypeOf("function");
  await act(async () => { void actions.cancel("chat"); });
  await act(async () => started());
  await pass(10 * LIMIT_RESUME_TICK_MS);
  expect(agent().filter((entry) => !entry.startsWith("load"))).toEqual([]);
});

it("keeps follow-ups paused and retry available after a transport loss mid-answer", async () => {
  useSessionsStore.setState({ sessions: { chat: { ...live, status: "ready", messages: [] } } });
  await mount();
  await act(async () => actions.setRetainedChatIds(["chat"]));
  vi.mocked(RuntimeClient.prototype.request).mockImplementationOnce(async () => {
    notify({ type: "AGENT_SESSION_UPDATE", chatId: "chat", agentId: "claude", notification: { sessionId: "live",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Looking" } } } } as never);
    await actions.sendPrompt("chat", "Next");
    return { type: "AGENT_PROMPT_FAILED", agentId: "claude", sessionId: "live", executionId: "live", error: "Disconnected",
      failure: { agentId: "claude", kind: "transport-closed", stage: "prompt", message: "Disconnected" } } as never;
  });
  await act(async () => actions.sendPrompt("chat", "Start"));
  expect(actions.getSession("chat")).toMatchObject({ status: "ready", queuePaused: true, queuePauseReason: "turn-failed" });
  expect(actions.getCloseActivity("chat")).toEqual({ running: false, queuedCount: 1 });
  expect(agent()).toEqual([]);
});
