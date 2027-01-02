import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import "./isolated-editor-drafts";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import type { AgentSessionConfigOption, RequestPermissionRequest, SessionUpdate } from "@zeros/protocol/agent-events";
import type { AgentUpdateConfigMessage } from "@zeros/protocol/messages";
import { AgentChat } from "../features/agent/agent-chat";
import { ActionsCtx, type SessionsActions } from "../features/agent/sessions-context";
import { useChatSession } from "../features/agent/sessions-hooks";
import { BLANK, useSessionsStore } from "../features/agent/sessions-store";
import { changeSessionConfigOption, PERMISSION_POSTURE_OPTION } from "../features/agent/session-config-options";
import { providerFollowUpPolicy } from "../features/agent/composer-submit-action";
import { closeActivityForSession } from "../features/agent/session-close-lifecycle";
import { loadAgents } from "../features/agent/agents-cache";
import { Button, TooltipProvider } from "../shared/ui/primitives";
import { Toaster } from "../shared/ui/primitives/elements/toast";
import { setActiveBridge } from "../platform/bridge/active-bridge";
import type { RuntimeClient } from "../platform/bridge/ws-client";
import { useWorkspaceStore } from "../state/workspace-store";

const editing = new URLSearchParams(location.search).has("edit");
const original = [
  "Keep people signed in for 30 days.",
  "Done. A session now lasts 30 days, also after the browser is closed.",
  "Add a “Remember me” tick box for that, with a test.",
  "The tick box is there, on by default, and the test passes.",
  "Does it work in Safari too?",
  "Yes. Safari keeps the session for 30 days as well.",
].map((text, index) => ({ id: "edit-" + index, text, kind: "text" as const,
  role: index % 2 ? "agent" as const : "user" as const, createdAt: Date.now() - (6 - index) * 30_000 }));

const fixtureAgent = { id: "fixture-acp", name: "Fixture ACP", installed: true, authenticated: true, version: "1", description: "" };
const fixtureCreatedAt = Date.now() - 120_000;
const agents = [fixtureAgent, { ...fixtureAgent, id: "codex", name: "Codex" }];
const personal = { id: "acp-personal", folder: "/fixture/personal", agentId: fixtureAgent.id, agentName: fixtureAgent.name,
  title: editing ? "Fix the login redirect loop" : "ACP conversation", model: null, effort: "medium" as const, permissionMode: "auto" as const, createdAt: fixtureCreatedAt, updatedAt: fixtureCreatedAt };
const organizationLocal = { ...personal, id: "acp-organization-local", folder: "/fixture/organization" };
const cloud = { ...personal, id: "standard-cloud", agentId: "codex", agentName: "Codex", model: "gpt-6.1-sol",
  folder: "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222" };
const chats = [personal, organizationLocal, cloud];
const getStore = useSessionsStore.getState;
const sessionOptions: AgentSessionConfigOption[] = [
  { id: "native-model", name: "Model", category: "model", type: "select", currentValue: "fixture/one", options: [
    { value: "fixture/one", name: "Fixture One" }, { value: "fixture/two", name: "Fixture Two" }, { value: "fixture/hidden", name: "Hidden fixture" },
  ] },
  { id: "thought_level", name: "Reasoning", type: "select", currentValue: "regular_v2", options: [
    { value: "regular_v2", name: "Regular" }, { value: "extended_v2", name: "Extended" },
  ] },
  { id: "native-mode", category: "mode", name: "Mode", type: "select", currentValue: "native-build", options: [
    { value: "native-build", name: "Build" }, { value: "native-plan", name: "Plan" },
  ] },
  { id: PERMISSION_POSTURE_OPTION, name: "Permission", type: "select", currentValue: "ask", options: [
    { value: "ask", name: "Ask" }, { value: "bypass", name: "Bypass" },
  ] },
  { id: "fixture-suggestions", name: "Suggestions", type: "boolean", currentValue: true },
];
const configCalls: AgentUpdateConfigMessage["option"][] = [];
const decisions: unknown[] = [];
const sends: unknown[] = [];
let refuseNextOption = false;
const request = async (message: AgentUpdateConfigMessage) => {
  if (editing) {
    const { op, params } = message as unknown as { op: string; params: { turnId: string } };
    if (op === "turns.get") return { type: "WORKSPACE_RESPONSE", result: { turn: { turnId: params.turnId }, resetCount: 3 } };
    if (op === "turns.reset") return { type: "WORKSPACE_RESPONSE", result: {
      resetId: "undo", replacementId: "replacement", applied: [], skipped: [], conflicts: [], truncated: original.length - original.findIndex(row => row.id === params.turnId),
    } };
    if (op === "turns.undoReset") return { type: "WORKSPACE_RESPONSE", result: { transcriptRestored: true, restored: [] } };
  }
  const option = message.option;
  if (!option || message.type !== "AGENT_UPDATE_CONFIG") return { type: "WORKSPACE_RESPONSE", result: {} };
  configCalls.push(option);
  if (refuseNextOption) {
    refuseNextOption = false;
    return { type: "AGENT_ERROR", message: "The fixture rejected this option." };
  }
  const chat = chats.find(row => row.id === message.executionId)!;
  const configOptions = getStore().sessions[chat.id].configOptions?.map(item =>
    item.id === option.configId ? { ...item, currentValue: option.value } : item);
  return { type: "AGENT_SESSION_UPDATE", requestId: `config-${configCalls.length}`, agentId: message.agentId, executionId: chat.id,
    notification: { executionId: chat.id, sessionId: chat.id,
      update: { sessionUpdate: "session_config_options_update", configOptions, configRevision: (option.revision ?? 0) + 1 } } };
};
const bridge = {
  executionIdentity: { kind: "local", sidecar: "active" }, status: "connected",
  on: () => () => {}, onStatusChange: () => () => {}, send: () => {}, request,
} as unknown as RuntimeClient;
window.__ZEROS_NATIVE__ = { on: () => () => {}, invoke: async <T,>() => null as T };
setActiveBridge(bridge);
useWorkspaceStore.setState({ chats, activeChatId: personal.id, activePage: "workspace" });

const update = (chatId: string, event: SessionUpdate, turnId?: string) =>
  getStore().applyBridgeUpdate({ sessionId: chatId, turnId, update: event });
for (const chat of chats) {
  const local = chat !== cloud;
  const followUpPolicy = local ? chat === personal ? "queue" : "steer" : undefined;
  const turnId = `${chat.id}-prompt`;
  getStore().setSession(chat.id, { ...BLANK, agentId: chat.agentId, agentName: chat.agentName, cwd: chat.folder,
    status: "ready", sessionId: chat.id, transcriptState: "resident", foregroundTurnId: turnId, followUpPolicy,
    initialize: { protocolVersion: 1, _meta: local ? { selectedModelIds: ["fixture/one", "fixture/two"] } : null },
    configOptions: local ? sessionOptions : undefined, configRevision: local ? 1 : undefined,
    messages: [{ id: turnId, kind: "text", role: "user", text: "Review the plan and delegate the checks.", createdAt: fixtureCreatedAt }],
  });
  if (editing) {
    getStore().patchSession(chat.id, { messages: original, foregroundTurnId: "edit-4" });
    continue;
  }
  if (!local) continue;
  update(chat.id, { sessionUpdate: "tool_call", toolCallId: "delegate", title: "Check the plan", kind: "subagent",
    status: "completed", childSessionId: "verified-child" }, turnId);
  update(chat.id, { sessionUpdate: "tool_call", toolCallId: "unbound", title: "Unbound task", kind: "subagent", status: "completed" }, turnId);
  const artifact = "file:///fixture/provider/verified-session/implementation_plan.md";
  update(chat.id, { sessionUpdate: "tool_call", toolCallId: "plan", title: "Implementation plan", kind: "other", status: "completed", content: [
    { type: "content", content: { type: "resource_link", uri: artifact, name: "Implementation plan", mimeType: "text/markdown" } },
    { type: "content", content: { type: "resource", resource: { uri: artifact, mimeType: "text/markdown", text: "# Implementation plan\n\n1. Add a focused test.\n2. Verify the change." } } },
  ] }, turnId);
  update(chat.id, { sessionUpdate: "tool_call", toolCallId: "todos", title: "Plan updated", kind: "task_update", status: "completed",
    rawInput: { acpPlan: true, todos: [{ content: "Add a focused test", status: "completed" }, { content: "Verify the change", status: "in_progress" }] } }, turnId);
  update(chat.id, { sessionUpdate: "agent_message_chunk", messageId: "initial", content: { type: "text", text: "The plan is ready." } }, turnId);
}

const childPermission = (chatId: string): RequestPermissionRequest => ({
  sessionId: chatId, executionId: chatId, nativeRequestId: "fixture-approval", useOptionNames: true, allowLocalPolicies: false,
  toolCall: { toolCallId: "child-read", parentToolId: "delegate", title: "Read checklist", kind: "read", status: "pending" },
  options: [{ kind: "allow_once", name: "Review once", optionId: "permit:review" }, { kind: "reject_once", name: "Skip check", optionId: "deny:review" }],
});
const actions = {
  listAgents: async () => agents,
  getSession: id => getStore().sessions[id],
  getSendGeneration: () => 0,
  getCloseActivity: id => closeActivityForSession(getStore().sessions[id], { localSendInFlight: false, queuedCount: 0 }),
  hydrateChat: async id => { if (editing) getStore().patchSession(id, { messages: original, status: "ready" }); },
  ensureSession: async () => {},
  holdQueue: () => {},
  releaseQueue: () => {},
  setConfigOption: (id, option, value) => changeSessionConfigOption(bridge, getStore, id, option, value),
  respondToPermission: (id, response) => {
    decisions.push({ id, response });
    // As the app does: the first in line is answered and goes.
    getStore().settlePendingPermission(id, getStore().sessions[id].pendingPermission?.permissionId ?? "");
  },
  respondToQuestion: (id, response) => {
    decisions.push({ id, response });
    getStore().patchSession(id, { pendingQuestions: getStore().sessions[id].pendingQuestions.slice(1) });
  },
  cancel: async id => { getStore().patchSession(id, { status: "ready" }); },
  sendPrompt: async (id, text, _display, _attachments, _bubble, _segments, _auto, accepted, _outbox, _wake, preferred, _committed, admitEdit) => {
    const replacementId = await admitEdit?.();
    const slot = getStore().sessions[id];
    sends.push({ id, text, followUp: providerFollowUpPolicy(slot) ?? preferred });
    if (editing && replacementId) getStore().patchSession(id, { messages: [...slot.messages.filter(row => row.id !== replacementId), {
      id: replacementId, kind: "text", role: "user", text, createdAt: Date.now(),
    }], status: "streaming" });
    accepted?.();
  },
} satisfies Partial<SessionsActions>;

Object.assign(window, { acpChatFixture: { configCalls, decisions, sends, refuseNextOption: () => { refuseNextOption = true; } } });
await loadAgents(actions.listAgents);

function Chat({ id, active }: { id: string; active: boolean }) {
  const session = useChatSession(id);
  return <AgentChat chatId={id} session={session} onBack={() => {}} surfaceActive={active} headerActions={<></>} />;
}

function Harness() {
  const [selected, setSelected] = useState(0);
  const chat = chats[selected];
  const select = (index: number) => {
    useWorkspaceStore.setState({ activeChatId: chats[index].id });
    setSelected(index);
  };
  return (
    <ActionsCtx.Provider value={actions as unknown as SessionsActions}>
      <TooltipProvider>
        <Toaster />
        <main className="bg-bg1 text-fg1 flex h-screen flex-col">
          {!editing && <nav aria-label="Fixture controls" className="flex flex-wrap gap-2 p-3">
            <Button onClick={() => select(0)}>Personal local</Button>
            <Button onClick={() => select(1)}>Organization local</Button>
            <Button onClick={() => select(2)}>Organization cloud</Button>
            {chat !== cloud && <>
              <Button onClick={() => getStore().applyBridgePermissionRequest(chat.agentId, "fixture-permission", childPermission(chat.id))}>Child permission</Button>
              <Button onClick={() => {
                update(chat.id, { sessionUpdate: "wakeup_notice", source: "provider_activity", noticeId: "child-wake" }, `${chat.id}-prompt`);
                update(chat.id, { sessionUpdate: "agent_message_chunk", messageId: "late-child", parentToolId: "delegate",
                  content: { type: "text", text: "The child finished the checks." } }, `${chat.id}-prompt`);
              }}>Late child output</Button>
              <Button onClick={() => getStore().patchSession(chat.id, { status: "streaming" })}>Start turn</Button>
            </>}
          </nav>}
          {chats.map((row, index) => (
            <div key={row.id} className={selected === index ? "flex min-h-0 flex-1 flex-col" : "hidden"} {...(selected === index ? {} : { inert: "" })}>
              <Chat id={row.id} active={selected === index} />
            </div>
          ))}
        </main>
      </TooltipProvider>
    </ActionsCtx.Provider>
  );
}

createRoot(document.getElementById("root")!).render(<Harness />);
