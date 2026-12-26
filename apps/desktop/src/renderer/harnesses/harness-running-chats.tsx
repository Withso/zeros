// The real session provider with a scripted engine, and two chats that nobody opens: what the Agents panel, the sidebar,
// "next chat that needs you" and the alerts say about one that another chat's agent began.
import { createRoot } from "react-dom/client";
import { AgentSessionsProvider } from "../features/agent/sessions-provider";
import { startChatUnreadTracking } from "../features/agent/chat-unread";
import { awaitingKindOfChat, useSessionsStore } from "../features/agent/sessions-store";
import { BridgeProvider, useBridge } from "../platform/bridge/use-bridge";
import { RuntimeClient } from "../platform/bridge/ws-client";
import type { BridgeMessage } from "../platform/bridge/messages";
import type { Workspace } from "../platform/git";
import { registerAgentPreferencesFlush } from "../platform/agent-preferences";
import { startNotifyUser } from "../platform/notify-user";
import { useSessionStatuses } from "../shell/workbench/tabs/agents-tab";
import { agentSignalOfChats } from "../shell/use-sidebar-workspace-signals";
import { chatsNeedingYou } from "../shell/next-chat-needs-you";
import { useWorkspaceStore } from "../state/workspace-store";
import type { ChatThread } from "../state/store";

type Message = Record<string, unknown> & { type: string };
const workspace = { id: "w", path: "/repo/w", repoRoot: "/repo", repoSlug: "repo", branch: "w", baseBranch: "main", status: "in-progress", createdAt: 1, archivedAt: null, stashRef: null, prUrl: null, agentId: null, lastActiveAt: null } as unknown as Workspace;
const chat: ChatThread = { id: "begun", folder: workspace.path, kind: "chat", agentId: "codex", agentName: "Codex", model: "gpt-6-sol", effort: "high", permissionMode: "auto", lastModeId: "auto-edit", title: "List files", createdAt: 1, updatedAt: 1 };
const asked: Message[] = [], alerts: string[] = [], clients = new Set<RuntimeClient>();
let running = false, overMeanwhile = false, pending: Message[] = [], held: Promise<void> | null = null, release = () => {};
window.__ZEROS_NATIVE__ = {
  invoke: async <T,>(command: string, args?: unknown) => {
    if (command === "notify_user_agent") alerts.push((args as { kind: string }).kind);
    return (command === "notify_user_agent" ? true : undefined) as T;
  },
  on: () => () => {},
};
const emit = (message: Message) => { if (!clients.size) throw Error("No window listens."); for (const client of clients) (client as unknown as { handleIncoming(message: unknown): void }).handleIncoming({ id: crypto.randomUUID(), source: "engine", timestamp: Date.now(), agentId: chat.agentId, ...message }); };
const turnState = (state: string) => emit({ type: "AGENT_SESSION_UPDATE", chatId: chat.id, executionId: "e1", notification: { sessionId: "e1", executionId: "e1", update: { sessionUpdate: "turn_state", turnId: "t1", state, startedAt: 1, ...(state === "running" ? {} : { stopReason: state === "failed" ? "error" : "end_turn" }) } } });
Object.defineProperty(RuntimeClient.prototype, "status", { get: () => "connected" });
RuntimeClient.prototype.connect = () => Promise.resolve();
RuntimeClient.prototype.send = () => {};
RuntimeClient.prototype.request = async function <T extends BridgeMessage = BridgeMessage>(message: Partial<BridgeMessage> & { type: string }): Promise<T> {
  const request = message as Message & { op?: string };
  asked.push(request);
  if (request.type === "AGENT_LOAD_SESSION") {
    await held;
    // As the engine does: the session, then what its turn still waits for. Nothing runs, so there is nothing to adopt.
    if (!running) return { type: "AGENT_ERROR", message: "none", failure: { kind: "session-expired", stage: "loadSession", message: "none" } } as unknown as T;
    setTimeout(() => { if (running) turnState("running"); for (const card of pending) emit(card); });
    return { type: "AGENT_SESSION_LOADED", agentId: chat.agentId, executionId: "e1", sessionId: "e1", response: { modes: { currentModeId: overMeanwhile ? "ask" : "auto-edit", availableModes: [{ id: "ask", name: "Ask" }, { id: "auto-edit", name: "Approve" }] } }, promptActive: true, activeTurnStartedAt: 1 } as unknown as T;
  }
  if (request.type === "AGENT_SET_MODE") { running = false; turnState("completed"); return { type: "AGENT_MODE_CHANGED", agentId: chat.agentId, sessionId: "e1", modeId: "auto-edit" } as unknown as T; }
  return { type: "WORKSPACE_RESPONSE", op: request.op, result: request.op === "workspace.list" ? { workspaces: [workspace] } : { doc: {}, raw: "", exists: true } } as unknown as T;
};
useWorkspaceStore.setState({ chats: [], activeChatId: null });
Object.assign(window, { runningChats: {
  /** The engine tells the window about a new chat only after its turn has begun. */
  known: () => useWorkspaceStore.setState({ chats: [chat] }),
  begin: () => { running = true; turnState("running"); },
  ask: (kind: "approval" | "plan" | "question") => {
    const card: Message = kind === "question"
      ? { type: "AGENT_QUESTION_REQUEST", questionId: "q1", request: { sessionId: "e1", blocking: true, questions: [{ id: "a", question: "Which one?", options: [] }] } }
      : { type: "AGENT_PERMISSION_REQUEST", permissionId: "p1", request: { sessionId: "e1", toolCall: { toolCallId: "c1", title: "ls", kind: kind === "plan" ? "switch_mode" : "execute", ...(kind === "plan" ? { rawInput: { plan: "1. List" } } : {}) }, options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }] } };
    pending = [card];
    emit(card);
  },
  answered: () => { pending = []; emit({ type: "AGENT_PERMISSION_SETTLED", permissionId: "p1", sessionId: "e1" }); },
  end: (state: string) => { running = false; pending = []; turnState(state); },
  /** The turn ends while the window, attached already, still sends the chat's mode. */
  overMeanwhile: () => { overMeanwhile = true; },
  hold: () => { held = new Promise<void>(resolve => { release = () => { held = null; resolve(); }; }); }, release: () => release(),
  says: () => {
    const state = useSessionsStore.getState(), { awaiting, working } = agentSignalOfChats([chat.id], state);
    return { panel: document.querySelector("output")!.textContent, sidebar: awaiting ?? (working ? "working" : null), next: chatsNeedingYou({ workspaces: [workspace], chats: [chat], awaiting: id => awaitingKindOfChat(state, id) !== null, unread: () => false }).length, alerts: [...alerts] };
  },
  /** Words of the agent, and what this window keeps of the chat. */
  writes: (text: string) => emit({ type: "AGENT_SESSION_UPDATE", chatId: chat.id, executionId: "e1", notification: { sessionId: "e1", executionId: "e1", turnId: "t1", update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text } } } }),
  keeps: () => { const slot = useSessionsStore.getState().sessions[chat.id]; return slot && { transcript: slot.transcriptState, messages: slot.messages.length }; },
  loads: () => asked.filter(({ type }) => type === "AGENT_LOAD_SESSION" || type === "AGENT_NEW_SESSION").map(({ type, chatId, adoptOnly }) => ({ type, chatId, adoptOnly })),
} });
registerAgentPreferencesFlush(async () => {});
startNotifyUser();
startChatUnreadTracking();
const ids = [chat.id];
function Panel() {
  const bridge = useBridge();
  if (bridge) clients.add(bridge);
  return <output>{useSessionStatuses(ids).join()}</output>;
}
createRoot(document.getElementById("root")!).render(<BridgeProvider><AgentSessionsProvider><Panel /></AgentSessionsProvider></BridgeProvider>);
