// A chat in Cloud whose agent hands work to one of the person's computers: the real chat page, bridge and marks.
// Only what the main process would send is a fixture, and presses are recorded.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import "./isolated-editor-drafts";
import { createRoot } from "react-dom/client";
import type { AgentHandoverAnswerRefusal } from "@zeros/protocol/agent-handover-server";
import { AGENT_HANDOVER_OVER_ACTION, AGENT_HANDOVER_OVER_LABEL, agentHandoverOver } from "@zeros/protocol/agent-handover-result";
import { formatComputerLink } from "@zeros/protocol/computer-link";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import type { HandoutPressed } from "../../../shared/agent-handout";
import { AgentChat } from "../features/agent/agent-chat";
import { ActionsCtx, type SessionsActions } from "../features/agent/sessions-context";
import { useChatSession } from "../features/agent/sessions-hooks";
import { BLANK, useAnyChatAwaitingKind, useAnyChatWorkingActivity, useSessionsStore } from "../features/agent/sessions-store";
import { closeActivityForSession } from "../features/agent/session-close-lifecycle";
import { loadAgents } from "../features/agent/agents-cache";
import { CloudHandoutHost } from "../features/remote-hosts/cloud-handouts";
import { startRemoteWorkspaces } from "../features/remote-hosts/remote-workspaces-sync";
import { activeRemoteHostBridge } from "../platform/bridge/remote-host-bridge";
import { setActiveBridge } from "../platform/bridge/active-bridge";
import { onLocalNavigation, resolveLocalLinkScheme } from "../platform/local-links";
import { cloudScopedId, cloudWorkspaceKey } from "../platform/bridge/cloud-workspace-key";
import type { RuntimeClient } from "../platform/bridge/ws-client";
import { acceptOrganizationSnapshot } from "../features/team/team-store";
import { setInternalFeatureEnabled } from "../features/settings/internal-features";
import { cloudV2Document, CloudV2WorkspaceSchema } from "../platform/cloud-v2";
import { TooltipProvider } from "../shared/ui/primitives";
import { Toaster } from "../shared/ui/primitives/elements/toast";
import { restoreCloudWorkspaceCatalog } from "../state/cloud-workspace-catalog";
import { useWorkspaceStore } from "../state/workspace-store";

const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
const TOWER = "55555555-5555-4555-8555-555555555555", THERE = "66666666-6666-4666-8666-666666666666", chatId = cloudScopedId(target, "chat"), folder = cloudWorkspaceKey(target);
const agents = [{ id: "claude", name: "Claude", installed: true, authenticated: true, version: "1", description: "" }];
const calls: string[] = [], alerts: string[] = [], opened: unknown[] = [];
void onLocalNavigation(link => { opened.push(link); });
let next: HandoutPressed | null = "taken", held: ((pressed: HandoutPressed) => void) | null = null;

window.__ZEROS_NATIVE__ = { on: () => () => {}, invoke: async <T,>(command: string, args?: Record<string, unknown>) => {
  if (command === "notify_user_agent") alerts.push(`${args?.kind}:${args?.turnId}`);
  return null as T;
} };
setActiveBridge({ executionIdentity: { kind: "local", sidecar: "active" }, status: "connected", on: () => () => {}, onStatusChange: () => () => {}, send: () => {},
  request: async () => ({ type: "WORKSPACE_RESPONSE", result: {} }) } as unknown as RuntimeClient);
restoreCloudWorkspaceCatalog([cloudV2Document(CloudV2WorkspaceSchema.parse({ id: target.workspaceId, organizationId: target.organizationId,
  creatorUserId: "33333333-3333-4333-8333-333333333333", name: "w-7", repository: "example/website", branch: "zeros/w-7", baseBranch: "main", state: "running",
  errorCode: null, archivedAt: null, createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z", version: 2,
  capabilities: { design: false, browser: false, simulators: false, terminal: true, files: true, git: true, agents: ["claude"] } }))]);
/** The app's own start, so that the page knows its computers as the app does. */
const hosts = [{ hostId: TOWER, name: "tower", hostKeyFingerprint: "SHA256:tower", sshKeyFingerprint: null, lastSeen: null, repositoryLabels: {}, connected: true, state: null, grant: { repositories: {} }, pairing: "a".repeat(32), savesHistory: true }];
acceptOrganizationSnapshot({ user: { id: "33333333-3333-4333-8333-333333333333", email: "fixture@example.test", displayName: "Arun", staffRole: "developer" }, organizations: [], teams: [] });
setInternalFeatureEnabled("remoteWorkspaces", true);
startRemoteWorkspaces({ active: () => true, listen: async () => () => {}, report: async () => ({ enabled: true }), pairing: { pairings: async () => ({ ok: true, result: { active: [], pending: [] } }) },
  // What this device kept of tower: one workspace and a chat in it.
  commands: { list: async () => ({ enabled: true, hosts }), operations: async () => ({ ok: false }), history: async (action: { do: string }) => action.do === "list" ? { ok: true, result: { chats: [{ hostId: TOWER, workspaceId: target.workspaceId, chatId: THERE,
    savedAt: 1, workspace: { title: "Faster start", branch: "zeros/w-9", repository: { repositoryId: "web", name: "website" } }, chat: { title: "Benchmarks of the new build", agentId: "codex", updatedAt: 1 }, github: null }] } } : { ok: false }, handout: async (askId: string, yes: boolean, always?: boolean) => {
    calls.push(`${askId}:${always ? "always" : yes}`);
    const result = next ?? await new Promise<HandoutPressed>(resolve => { held = resolve; });
    return { ok: true, result };
  } } } as unknown as Parameters<typeof startRemoteWorkspaces>[0]);
const bridge = activeRemoteHostBridge()!;
bridge.apply({ kind: "hosts", enabled: true, hosts: hosts as never });

const now = Date.now();
useWorkspaceStore.setState({ chats: [{ id: chatId, folder, agentId: "claude", agentName: "Claude", title: "Benchmarks", model: null, effort: "medium" as const,
  permissionMode: "auto" as const, createdAt: now, updatedAt: now }], activeChatId: chatId, activePage: "workspace" });
useSessionsStore.getState().setSession(chatId, { ...BLANK, agentId: "claude", agentName: "Claude", cwd: folder, status: "streaming", sessionId: "session", transcriptState: "resident",
  foregroundTurnId: "turn", initialize: { protocolVersion: 1, _meta: null }, messages: [
    { id: "turn", kind: "text", role: "user", text: "Run the benchmarks on my computer.", createdAt: now },
    { id: "call", kind: "tool", toolCallId: "call", title: "mcp__zeros_workspace__CallWorkspaceTool", toolKind: "mcp", status: "in_progress", content: [], createdAt: now, updatedAt: now,
      rawInput: { operation: "session.create", input: { computer: TOWER, repository: "website", provider: "codex", text: "Run the benchmarks" } } },
  ] as never });

/** `id`: also the ask's number, so that a check can name it. */
const card = ({ id, text = "Run the benchmarks and send me the numbers.", refused, always }: { id: string; text?: string; refused?: AgentHandoverAnswerRefusal; always?: string }) => ({
  askId: id, hostId: null, computer: "tower", repository: "website", until: Date.now() + 600_000, ...(refused && { refused }), ...(always && { always }),
  draft: { from: { workspaceId: target.workspaceId, chatId: "chat", title: "Benchmarks", depth: 0, mode: "ask" as const }, text,
    to: { kind: "new-chat" as const, at: { at: "computer" as const, computerId: TOWER }, projectId: "web", workspace: { kind: "new" as const, name: null, baseBranch: null }, provider: "codex", model: null, effort: null, name: null, mode: "ask" as const } } });
Object.assign(window, { cloudHandouts: {
  calls, alerts, opened,
  ask: (cards: Parameters<typeof card>[0][], elsewhere = false) => bridge.apply({ kind: "handouts", cards: cards.map(card) as never,
    elsewhere: elsewhere ? [{ workspaceId: target.workspaceId, chatId: "chat", computer: "tower" }] : [] }),
  /** Whether agents may go on without the person. The chat's own turn is over then. */
  goOn: (askId: string | null) => {
    useSessionsStore.getState().patchSession(chatId, { status: "ready", foregroundTurnId: null });
    bridge.apply({ kind: "handouts", cards: [], elsewhere: [], goOn: askId ? [{ askId, workspaceId: target.workspaceId, chatId: "chat", times: 50 }] : [] });
  },
  /** What main says to the next press. Null keeps it waiting for `settle`. */
  answer: (result: HandoutPressed | null) => { next = result; },
  settle: (result: HandoutPressed) => held?.(result),
  /** The turn ended with a plan of Codex for the person to look at. */
  plan: (on: boolean) => {
    const { chats } = useWorkspaceStore.getState(), agentId = on ? "codex" : "claude", { messages } = useSessionsStore.getState().sessions[chatId]!;
    useWorkspaceStore.setState({ chats: chats.map(chat => ({ ...chat, agentId })) });
    useSessionsStore.getState().patchSession(chatId, { agentId, status: on ? "ready" : "streaming", foregroundTurnId: on ? null : "turn",
      messages: on ? [...messages, { id: "plan", kind: "text", role: "agent", messageId: "plan", text: "Measure, then compare.", codexPlanReady: true, createdAt: now }] as never : messages.filter(({ id }) => id !== "plan") });
  },
  /** The turn has ended, and later the agent goes on because work that it handed on is over. `local`: as a chat on this Mac keeps it. */
  over: (local = false) => {
    const { messages } = useSessionsStore.getState().sessions[chatId]!, work = [
      { sessionId: remoteScopedId({ hostId: TOWER, workspaceId: target.workspaceId }, THERE), ended: "completed" as const },
      { sessionId: remoteScopedId({ hostId: target.organizationId, workspaceId: target.workspaceId }, "77777777-7777-4777-8777-777777777777"), ended: "failed" as const },
      { sessionId: cloudScopedId(target, "88888888-8888-4888-8888-888888888888"), ended: "completed" as const },
    ];
    const { chats } = useWorkspaceStore.getState(), named = ["Benchmarks of the new build", "Compare the numbers with last week's and write down what changed"];
    useWorkspaceStore.setState({ chats: [...chats, ...[work[0]!, work[2]!].map(({ sessionId }, n) => ({ ...chats[0]!, id: sessionId, folder: `elsewhere-${n}`, agentId: n ? "claude" : "codex", title: named[n]! }))] });
    useSessionsStore.getState().patchSession(chatId, { status: "ready", foregroundTurnId: null, messages: [
      ...messages.map(message => message.kind === "tool" ? { ...message, status: "completed" } : message),
      { id: "waits", kind: "text", role: "agent", messageId: "waits", text: "The benchmarks run on tower. I go on once they are done.", createdAt: now },
      { id: "over", kind: "text", role: "user", createdAt: now, ...(local ? { text: "Work in 3 chats elsewhere is over.",
        localNote: { chatId, title: "Benchmarks", agentId: "claude", link: "zeros-dev://chat/chat", event: "done", elsewhere: work.map((row, n) => ({ ...row, title: n === 1 ? "Lint" : null })) } }
        : { text: AGENT_HANDOVER_OVER_LABEL, retryText: agentHandoverOver(work), autoAction: AGENT_HANDOVER_OVER_ACTION }) },
      { id: "answer", kind: "text", role: "agent", messageId: "answer", text: "The new build is 12% faster than the last one.", createdAt: now },
    ] as never });
  },
  /** An agent names a workspace and a chat on tower, and one on a computer that isn't the person's. */
  links: async () => {
    const scheme = await resolveLocalLinkScheme(), at = { hostId: TOWER, workspaceId: target.workspaceId }, { messages } = useSessionsStore.getState().sessions[chatId]!;
    const [workspace, chat, foreign] = [remoteWorkspaceKey(at), remoteScopedId(at, THERE), remoteWorkspaceKey({ ...at, hostId: target.organizationId })].map(there => formatComputerLink(scheme, there));
    useSessionsStore.getState().patchSession(chatId, { status: "ready", foregroundTurnId: null, messages: [...messages, { id: "links", kind: "text", role: "agent", messageId: "links", createdAt: now,
      text: `The change is in ${workspace}, and the numbers are in ${chat}. I can't see ${foreign}.` }] as never });
    return [workspace, chat];
  },
  /** The work went to a chat on tower, which waits for the person there. */
  handed: (waits: "permission" | "question" | null) => {
    const { messages } = useSessionsStore.getState().sessions[chatId]!, sessionId = remoteScopedId({ hostId: TOWER, workspaceId: target.workspaceId }, THERE);
    const prompts = waits ? { p: { chatId: THERE, workspaceId: target.workspaceId, kind: waits, title: "Bash: pnpm bench", prompt: "Which suite?" } } : {};
    bridge.content = hostId => hostId === TOWER ? { workspaces: {}, transcripts: {}, live: {}, prompts } as never : null;
    bridge.apply({ kind: "handouts", cards: [], elsewhere: [] }); bridge.apply({ kind: "hosts", enabled: true, hosts: [...hosts] as never });
    useSessionsStore.getState().patchSession(chatId, { status: "ready", foregroundTurnId: null, messages: messages.map(message => message.id !== "call" ? message : { ...message, status: "completed",
      rawOutput: { structuredContent: { version: 1, placement: "local", ok: true, data: { sessionId, workspaceId: target.workspaceId, name: "Benchmarks of the new build", agent: "codex", link: null } } } }) as never });
  },
  question: (on: boolean) => useSessionsStore.getState().patchSession(chatId, { pendingQuestions: on ? [{ agentId: "claude", questionId: "q", request: { sessionId: "session", questionId: "q", nativeRequestId: "n", source: "native_dialog", blocking: false,
    questions: [{ id: "one", prompt: "Which suite?", options: [{ id: "fast", label: "Fast" }, { id: "full", label: "Full" }] }] } }] as never : [] }),
} });

const actions = {
  listAgents: async () => agents, getSession: id => useSessionsStore.getState().sessions[id], getSendGeneration: () => 0,
  getCloseActivity: id => closeActivityForSession(useSessionsStore.getState().sessions[id], { localSendInFlight: false, queuedCount: 0 }),
  hydrateChat: async () => {}, ensureSession: async () => {}, holdQueue: () => {}, releaseQueue: () => {},
} satisfies Partial<SessionsActions>;
await loadAgents(actions.listAgents);

function Chat() {
  const session = useChatSession(chatId), awaiting = useAnyChatAwaitingKind([chatId]), working = useAnyChatWorkingActivity([chatId]);
  return <>
    <output data-chat-state="">{awaiting ?? working ?? "idle"}</output>
    <AgentChat chatId={chatId} session={session} onBack={() => {}} surfaceActive headerActions={<></>} />
  </>;
}
document.documentElement.dataset.theme = new URLSearchParams(location.search).get("theme") === "light" ? "light" : "dark";
createRoot(document.getElementById("root")!).render(<ActionsCtx.Provider value={actions as unknown as SessionsActions}><TooltipProvider>
  <Toaster /><CloudHandoutHost />
  <main className="bg-bg1 text-fg1 flex h-screen flex-col"><Chat /></main>
</TooltipProvider></ActionsCtx.Provider>);
