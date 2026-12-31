// Production chat/composer; synthetic native transport.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { AgentChat } from "../features/agent/agent-chat";
import { ActionsCtx, type SessionsActions } from "../features/agent/sessions-context";
import { useChatSession } from "../features/agent/sessions-hooks";
import type { AgentTextMessage } from "../features/agent/use-agent-session";
import { BLANK, buildQuestionStamp, useSessionsStore } from "../features/agent/sessions-store";
import { closeActivityForSession } from "../features/agent/session-close-lifecycle";
import { getLiveChatDraft } from "../features/agent/composer-live-drafts";
import { warmCloudAgentRegistry } from "../features/agent/workspace-agent-registry";
import { loadAgents } from "../features/agent/agents-cache";
import { acceptOrganizationSnapshot } from "../features/team/team-store";
import { Button, TooltipProvider } from "../shared/ui/primitives";
import { Toaster } from "../shared/ui/primitives/elements/toast";
import { setActiveBridge } from "../platform/bridge/active-bridge";
import type { RuntimeClient } from "../platform/bridge/ws-client";
import { acceptCloudWorkspaceDocument } from "../state/cloud-workspace-catalog";
import type { CloudWorkspaceDocument } from "../platform/cloud-workspaces";
import { useWorkspaceStore } from "../state/workspace-store";
import { FollowUpBehaviorSetting } from "../features/settings/follow-up-behavior-setting";
import { SendKeySetting } from "../features/settings/send-key-setting";
import { SettingsGroup } from "../features/settings/settings-ui";
import { CloudPromptRuntime } from "../features/agent/use-cloud-prompt-outbox";
import { cloudScopedId, isCloudWorkspace } from "../platform/bridge/cloud-workspace-key";
import { createDispatcherChat } from "../shell/dispatcher/dispatcher-chat";
import { filesToAttachments } from "../features/agent/composer-editor/attachment-io";
import { prepareAttachmentSource } from "../features/agent/attachment-sources";
import type { ChatThread } from "../state/store";

const organizationId = "11111111-1111-4111-8111-111111111111";
const workspaceId = "22222222-2222-4222-8222-222222222222";
const folder = `cloud://${organizationId}/${workspaceId}`;
const placements = [folder, "/fixture/personal/local", "/fixture/organization/local"];
const claudeModelSwitch = new URLSearchParams(location.search).has("claude-model-switch");
const agents = [{ id: "codex", name: "Codex", installed: true, authenticated: true, version: "1.0.0", description: "" }];
if (claudeModelSwitch) agents.push({ ...agents[0], id: "claude", name: "Claude Code" });
const controls: { chatId: string; model: string }[] = [];
let sends = 0;
let reconnects = 0;
let preparations = 0;
let modelRefreshes = 0;
const followUpFixture = new URLSearchParams(location.search).has("follow-up");
const sendKeyFixture = new URLSearchParams(location.search).has("send-key");
const cloudFeedback = new URLSearchParams(location.search).has("cloud-feedback");
const restoredPlan = new URLSearchParams(location.search).get("restored-plan");
const scheduledWakeup = new URLSearchParams(location.search).has("scheduled-wakeup");
// Create has just returned a cloud workspace whose machine is still starting.
const createFirstTurn = new URLSearchParams(location.search).has("create-first-turn");
// The Local chat's new workspace is still setting up until finishSetup().
const parkedFirstTurn = new URLSearchParams(location.search).has("parked-first-turn");
let finishSetup = () => {};
const durableCloud = cloudFeedback || createFirstTurn;
const followUps: Array<{ chatId: string; behavior: string | undefined }> = [];
const sentTexts: string[] = [];

window.__ZEROS_NATIVE__ = { on: () => () => {}, async invoke<T>(command: string): Promise<T> {
  if (command === "auth_get_access_token") return { access_token: "fixture-session" } as T;
  if (command === "auth_get_session_user") return {
    sub: organizationId, accountId: organizationId, email: "fixture@example.test", name: "Fixture", provider: "workos",
  } as T;
  return null as T;
} };
setActiveBridge({ executionIdentity: { kind: "local", sidecar: "active" }, status: "connected", on: () => () => {}, onStatusChange: () => () => {},
  supportsEngineCapability: () => restoredPlan !== null,
  forceReconnect: async () => { reconnects++; },
  request: async (request: { type: string; op: string }) => request.type === "AGENT_LIST_AGENTS"
    ? { type: "AGENT_AGENTS_LIST", agents }
    : { type: "WORKSPACE_RESPONSE", op: request.op, result: {} },
} as unknown as RuntimeClient);
const organization = { id: organizationId, slug: "fixture", name: "Example organization", logo: null,
  isPersonal: false, role: "admin" as const, defaultTeamId: organizationId,
  workspaceCapabilities: { local: true, cloud: true }, teamCapabilities: { multiple: false as const, canCreate: false as const } };
acceptOrganizationSnapshot({ user: { id: organizationId, email: "fixture@example.test", displayName: "Fixture", staffRole: null },
  organizations: [organization], teams: [organization] });
let document: CloudWorkspaceDocument = {
  id: workspaceId, organizationId, teamId: organizationId, createdBy: organizationId, name: "Composer fixture",
  placement: "cloud", status: createFirstTurn ? "provisioning" : "ready", version: 1, error: null, deletedAt: null,
  createdAt: "2026-10-01T10:00:00Z", updatedAt: "2026-10-01T10:00:00Z",
  capabilities: { canWrite: true, canManage: true, canStart: true, startUnavailableReason: null,
    ...(cloudFeedback ? { promptTakeBack: 1 as const } : {}),
    ...(durableCloud || restoredPlan === "durable" ? { promptOutbox: 1 as const } : {}) },
  repository: { forge: "github.com", owner: "example", name: "project", revision: "refs/heads/main" },
  generation: { number: 1, architecture: "x86_64", resources: { cpuMillicores: 2000, memoryMiB: 4096, storageMiB: 20480 },
    observedState: "running", lastObservedAt: null },
};
acceptCloudWorkspaceDocument(document);
const chats: ChatThread[] = placements.map((cwd, index) => ({ id: (cloudFeedback || restoredPlan) && index === 0
  ? cloudScopedId({ organizationId, workspaceId }, `feedback-${crypto.randomUUID()}`) : `composer-chat-${index}`, folder: cwd, agentId: "codex", agentName: "Codex",
  title: "Composer fixture", model: "gpt-6.1-sol", effort: "high" as const, permissionMode: "auto" as const,
  createdAt: 1, updatedAt: 1 }));
if (claudeModelSwitch) {
  for (const chat of chats) Object.assign(chat, {
    agentId: "claude",
    agentName: "Claude Code",
    model: "claude-sonnet-5-5[1m]",
  });
}
useWorkspaceStore.setState({ chats, activeChatId: chats[0].id, activePage: "workspace" });
for (const chat of chats) useSessionsStore.getState().setSession(chat.id, { ...BLANK, agentId: chat.agentId, agentName: chat.agentName,
  cwd: chat.folder, status: "ready", transcriptState: "resident",
  sessionId: cloudFeedback || claudeModelSwitch ? chat.id : "fixture-session", executionId: cloudFeedback || claudeModelSwitch ? chat.id : "fixture-session",
  ...(claudeModelSwitch ? { hasTranscript: true, usage: { ...BLANK.usage, used: 84_000, size: 1_000_000 } } : {}),
  ...(restoredPlan && chat === chats[0] ? {
    agentId: "claude", agentName: "Claude Code", hasTranscript: true,
    foregroundTurnId: "plan-prompt", lastStopReason: "cancelled" as const,
    messages: [
      { id: "plan-prompt", kind: "text" as const, role: "user" as const, text: "Draft a plan", createdAt: 1 },
      { id: "plan-output", kind: "text" as const, role: "agent" as const, text: "I drafted the plan.", createdAt: 2 },
      { id: "plan-tool", kind: "tool" as const, toolCallId: "plan-tool", title: "ExitPlanMode", toolKind: undefined,
        status: "pending" as const, createdAt: 3, updatedAt: 3,
        rawInput: { plan: "Write a test" }, rawOutput: { zerosPlanReview: "parked-review" } },
    ],
    ...(restoredPlan === "durable" ? {
      cloudOutbox: { rows: [], states: { "plan-prompt": "cancelled" as const }, waiting: false, pendingCount: 0 },
      cloudTurnPresentations: { "plan-prompt": { status: "cancelled" as const, stopReason: "cancelled" as const,
        source: "receipt" as const, startedAt: 1, endedAt: 4 } },
    } : {}),
  } : {}),
  ...(scheduledWakeup && chat !== chats[0] ? {
    agentId: "claude", agentName: "Claude Code", waitingForBackgroundTasks: true,
    backgroundActivity: { state: "idle", startedAt: 1 },
    backgroundTasks: [{ taskId: "wakeup", taskType: "scheduled_wakeup", name: "Scheduled task", startedAt: 1, updatedAt: 1 }],
  } : {}),
});
const cloudRuntime = durableCloud ? new CloudPromptRuntime() : null;
const stopRuntime = cloudRuntime?.start();
const planDecisions: Array<{ chatId: string; reviewId: string; choice: string }> = [];
// What a question card asked for: the stopped chat, or the outcome it sent.
const questionEnds: string[] = [];

const actions = {
  getSession: (chatId: string) => useSessionsStore.getState().sessions[chatId],
  getCloseActivity: (chatId) => {
    const { sessions, pendingLocalTurns } = useSessionsStore.getState();
    const slot = sessions[chatId];
    return closeActivityForSession(slot, {
      localSendInFlight: !!pendingLocalTurns[chatId] || slot?.activeTurnStartedAt != null ||
        !!slot?.cloudStop || !!slot?.cloudPromptPending || !!slot?.pendingPermission ||
        !!slot?.pendingPermissions.length || !!slot?.pendingQuestions.length,
      queuedCount: slot?.cloudOutbox?.pendingCount ?? 0,
    });
  },
  getSendGeneration: () => 0,
  prepareForSend: () => null,
  listAgents: async () => agents,
  hydrateChat: async (chatId, options) => {
    if (options?.retry && chatId === chats[0].id)
      useSessionsStore.getState().patchSession(chatId, { transcriptRetryAt: Date.now() + 3_000 });
  },
  ensureSession: async () => { preparations++; },
  refreshModelCatalog: () => { modelRefreshes++; },
  setModel: (chatId, model) => { controls.push({ chatId, model }); },
  updateConfig: () => {},
  holdQueue: () => {}, releaseQueue: () => {},
  takeBackQueued: (chatId, id, edit) => { void cloudRuntime?.takeBack(chatId, id, edit); },
  cancel: async chatId => { questionEnds.push(`stop ${chatId}`); await cloudRuntime?.stop(chatId); },
  respondToQuestion: (chatId, response) => {
    questionEnds.push(response.outcome.outcome);
    const store = useSessionsStore.getState(), request = store.sessions[chatId]?.pendingQuestions[0]?.request;
    if (request?.toolCallId) store.stampQuestionAnswer(chatId, request.toolCallId, buildQuestionStamp(request, response.outcome));
    store.patchSession(chatId, { pendingQuestions: [] });
  },
  resolveCloudPlanReview: (chatId, reviewId, choice) => { planDecisions.push({ chatId, reviewId, choice }); },
  sendPrompt: async (chatId, text, displayText, attachments, bubbleAttachments, segments, autoAction, onAccepted, _cloudQueue, _wakeIntent, followUpBehavior, onCommitted) => {
    sends++;
    sentTexts.push(displayText ?? text);
    followUps.push({ chatId, behavior: followUpBehavior });
    if (cloudRuntime && isCloudWorkspace(chats.find(chat => chat.id === chatId)?.folder) && (createFirstTurn || chatId === chats[0].id)) {
      await cloudRuntime.send(chatId, { text, displayText, attachments, bubbleAttachments, segments }, { autoAction, accepted: onAccepted, committed: onCommitted });
      return;
    }
    const message = { id: crypto.randomUUID(), kind: "text" as const, role: "user" as const, text: displayText ?? text,
      createdAt: Date.now(), attachments: bubbleAttachments, segments };
    const store = useSessionsStore.getState(), slot = store.sessions[chatId];
    store.patchSession(chatId, { messages: [...slot.messages, message], status: "streaming" });
    onAccepted?.();
    if (followUpFixture) return;
    store.patchSession(chatId, { status: "ready" });
  },
} satisfies Partial<SessionsActions>;
Object.assign(window, { composerSendFailureFixture: {
  get sends() { return sends; },
  get sentTexts() { return sentTexts; },
  get controls() { return controls; },
  setClaudeBusy(chatId: string) {
    useSessionsStore.getState().patchSession(chatId, { status: "streaming" });
  },
  confirmClaudeModel(chatId: string) {
    useSessionsStore.getState().applyBridgeUpdate({
      sessionId: chatId,
      update: { sessionUpdate: "usage_update", used: 84_000, size: 200_000 },
    });
  },
  get preparations() { return preparations; },
  get modelRefreshes() { return modelRefreshes; },
  get followUps() { return followUps; },
  get reconnects() { return reconnects; },
  get document() { return document; },
  get cloudChatId() { return chats[0].id; },
  get cloudSession() { return useSessionsStore.getState().sessions[chats[0].id]; },
  planDecisions,
  questionEnds,
  stopRuntime,
  finishSetup: () => finishSetup(),
  parked: (index: number) => useWorkspaceStore.getState().parkedTurns[chats[index].id]?.map(row => row.text) ?? [],
  armed: (index: number) => useWorkspaceStore.getState().pendingAutoSend[chats[index].id] !== undefined,
  // Docks a queued message card above the composer mid-turn, as a send typed
  // while the agent runs does.
  queue(index: number, text: string) {
    const chatId = chats[index].id, store = useSessionsStore.getState(), slot = store.sessions[chatId];
    store.patchSession(chatId, { status: "streaming", messages: [...slot.messages,
      { id: `queued-${crypto.randomUUID()}`, kind: "text" as const, role: "user" as const, text, createdAt: Date.now(), queued: true }] });
  },
  clearQueue(index: number) {
    const chatId = chats[index].id, store = useSessionsStore.getState(), slot = store.sessions[chatId];
    store.patchSession(chatId, { status: "ready", messages: slot.messages.filter(message => !(message.kind === "text" && message.queued)) });
  },
  // A sent message straight into the transcript, so a smoke can size it by
  // its lines.
  post(index: number, text: string, more: Pick<AgentTextMessage, "autoAction"> = {}) {
    const chatId = chats[index].id, store = useSessionsStore.getState(), slot = store.sessions[chatId];
    store.patchSession(chatId, { status: "ready", messages: [...slot.messages,
      { id: `posted-${crypto.randomUUID()}`, kind: "text" as const, role: "user" as const, text, createdAt: Date.now(), ...more }] });
  },
  draft: (index: number) => getLiveChatDraft(chats[index].id)?.text ?? "",
  refreshCloud() { cloudRuntime?.refresh(chats[0].id); },
  cloudNative(state: "running" | "completed" | "failed" | "cancelled") {
    const chatId = chats[0].id, store = useSessionsStore.getState(), slot = store.sessions[chatId], turnId = slot.foregroundTurnId;
    if (!cloudRuntime || !turnId) throw new Error("No cloud fixture turn");
    const notification = { sessionId: slot.executionId!, update: {
      sessionUpdate: "turn_state" as const, turnId, state, startedAt: slot.activeTurnStartedAt ?? Date.now(),
      stopReason: state === "cancelled" ? "cancelled" as const : "end_turn" as const,
    } };
    cloudRuntime.observe({ type: "AGENT_SESSION_UPDATE", id: crypto.randomUUID(), source: "engine", timestamp: Date.now(), chatId, agentId: "codex", notification });
    store.applyBridgeUpdate(notification);
  },
  publish(patch: Partial<CloudWorkspaceDocument>) {
    document = { ...document, ...patch, version: document.version + 1,
      updatedAt: new Date(Date.UTC(2026, 9, 1, 10) + (document.version + 1) * 1000).toISOString() };
    acceptCloudWorkspaceDocument(document);
    return document;
  },
} });
await loadAgents(actions.listAgents);
await warmCloudAgentRegistry(folder);
if (createFirstTurn) {
  // The exact Create success path, with a text file in the first prompt. The
  // person then moves to another chat before the new one is ever shown.
  const [attachment] = await filesToAttachments([new File(["# Setup notes\n"], "setup-notes.md", { type: "text/markdown" })],
    { agentName: "Codex", modelId: "gpt-6.1-sol", agentSupportsImage: false, portableSources: true });
  await prepareAttachmentSource(attachment);
  const text = "Start with the failing test";
  const store = useWorkspaceStore.getState();
  const chatId = createDispatcherChat({ dispatch: store.dispatch, repoRoot: folder, folder, validationPending: true, payload: {
    selection: { agentId: "codex", agentName: "Codex", model: "gpt-6.1-sol" }, effort: "high", fast: false,
    permissionMode: "auto", lastModeId: null, additionalDirectories: [],
    serialized: { isEmpty: false, displayText: text, segments: [], attachments: [attachment],
      json: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }, { type: "paragraph", content: [{
        type: "attachment", attrs: { attachmentId: attachment.id, name: attachment.name, mimeType: attachment.mimeType, kind: attachment.kind } }] }] } },
  } });
  chats.push(useWorkspaceStore.getState().chats.find(chat => chat.id === chatId)!);
  useSessionsStore.getState().setSession(chatId, { ...BLANK, agentId: "codex", agentName: "Codex", cwd: folder,
    status: "warming", transcriptState: "resident" });
  useWorkspaceStore.setState({ activeChatId: chats[1].id });
  Object.assign((window as unknown as { composerSendFailureFixture: object }).composerSendFailureFixture, {
    createdChatId: chatId,
    created: () => ({ autoSend: useWorkspaceStore.getState().pendingAutoSend[chatId] !== undefined,
      outbox: useSessionsStore.getState().sessions[chatId]?.cloudOutbox, sends, workspace: document.status,
      title: useWorkspaceStore.getState().chats.find(chat => chat.id === chatId)?.title }),
  });
}

function Chat({ id, active, provisioning }: { id: string; active: boolean; provisioning: boolean }) {
  const session = useChatSession(id);
  return <AgentChat chatId={id} session={session} surfaceActive={active} onBack={() => {}} workspaceProvisioning={provisioning} />;
}
function Harness() {
  const [selected, setSelected] = useState(createFirstTurn || parkedFirstTurn ? 1 : 0);
  const [settingUp, setSettingUp] = useState(parkedFirstTurn);
  finishSetup = () => setSettingUp(false);
  const [mount, setMount] = useState(0);
  return <ActionsCtx.Provider value={actions as unknown as SessionsActions}>
    <TooltipProvider delayDuration={100}>
      <Toaster />
      <main className="bg-bg1 text-fg1 flex h-screen flex-col">
        {followUpFixture && <div data-follow-up-setting className="p-4"><SettingsGroup>{sendKeyFixture && <SendKeySetting />}<FollowUpBehaviorSetting /></SettingsGroup></div>}
        <nav className="flex gap-2 p-4">
          {["Cloud", "Local", "Organization local", ...(createFirstTurn ? ["New cloud workspace"] : [])].map((label, index) => <Button key={label} onClick={() => {
            useWorkspaceStore.setState({ activeChatId: chats[index].id });
            setSelected(index);
          }}>{label}</Button>)}
          <Button onClick={() => {
            // A reload/restored surface starts from a synchronously parked
            // draft, just as the app's persistence boundary does.
            const chatId = chats[selected].id, draft = getLiveChatDraft(chatId);
            if (draft) useWorkspaceStore.getState().dispatch({ type: "SET_CHAT_DRAFT", chatId, draft });
            setMount(value => value + 1);
          }}>Remount chat</Button>
        </nav>
        <div className="flex min-h-0 w-full max-w-3xl flex-1 flex-col">
          {chats.map((chat, index) => <div key={chat.id} className={selected === index ? "flex min-h-0 flex-1 flex-col" : "hidden"}
            {...(selected === index ? {} : { inert: "" })}>
            <Chat key={mount} id={chat.id} active={selected === index} provisioning={settingUp && index === 1} />
          </div>)}
        </div>
      </main>
    </TooltipProvider>
  </ActionsCtx.Provider>;
}
createRoot(window.document.getElementById("root")!).render(<Harness />);
