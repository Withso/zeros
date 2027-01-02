// Development-only fixture: the real dock and bridge over a computer that keeps a queue in memory.
import "./stream-render-observer";
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import { createRoot } from "react-dom/client";
import { parseRemoteScopedId, remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import type { RemoteChatQueue } from "@zeros/protocol/remote-authority";
import { REMOTE_AGENT_CAPABILITIES, type RemoteAgentsList } from "@zeros/protocol/remote-agents";
import { useSessionsStore } from "../features/agent/sessions-store";
import { FrameProvider } from "../features/agent/next/look";
import { RemoteChatDock } from "../features/remote-hosts/remote-chat-dock";
import type { RemoteDraftAction } from "../platform/bridge/remote-chat-drafts";
import { changedChoice, type RemoteChatChoice, type RemoteChoiceChange, type RemotePromptAction, type SentChoice } from "../platform/bridge/remote-chat-queues";
import { startRemoteWorkspaces, useRemoteMachines } from "../features/remote-hosts/remote-workspaces-sync";
import { controlPlane } from "../features/team/control-plane";
import { heardOfUpdate } from "../features/remote-hosts/updating-computers";
import { acceptOrganizationSnapshot, getOrganizationStoreGeneration } from "../features/team/team-store";
import { activeRemoteHostBridge, type RemoteHostCommands, type RemoteHostView } from "../platform/bridge/remote-host-bridge";
import { setActiveBridge } from "../platform/bridge/active-bridge";
import { WorkspaceRuntimeClient } from "../platform/bridge/workspace-runtime-client";
import { newRemoteChat } from "../state/remote-new-chats";
import type { ChatThread } from "../state/store";
import type { AttachmentPiece, DeviceFileAction, MessageFile } from "../../../shared/remote-attachment-contract";
import { useWorkspaceStore } from "../state/workspace-store";
import { CreateComputerPage } from "../shell/dispatcher/create-computer-page";
import { TooltipProvider } from "../shared/ui/primitives/tooltip";
import { Toaster } from "../shared/ui/primitives/elements";
import { issueFixture, issueList } from "./github-issue-fixture";
import { mainFiles } from "./main-files";

const id = (n: number) => `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`;
const [HOST, WORKSPACE, CHAT, DEVICE, TURN, PRIYA] = [1, 2, 3, 4, 5, 6].map(id) as [string, string, string, string, string, string];
const chat = { hostId: HOST, workspaceId: WORKSPACE, chatId: CHAT };
type Saved = { operationId: string; text: string; files?: readonly MessageFile[]; state: "unsent" | "uncertain" | "waiting"; modeId?: string | null; modelId?: string | null; replaces?: string };
const by = (controllerId: string, name: string | null) => ({ accountId: id(controllerId === PRIYA ? 101 : 100), controllerId, name });

const there = {
  connected: true,
  paused: { reason: "stopped", by: by(PRIYA, "Priya") } as RemoteChatQueue["paused"],
  hers: [{ operationId: id(10), text: "Add tests for the retry" }],
  mine: [{ operationId: id(11), text: "Then update the changelog", state: "waiting" }] as Saved[],
  failed: [] as { operationId: string; text: string; files?: readonly MessageFile[] }[], problem: undefined as string | undefined,
  refuseChoice: false,
  loseAnswer: false,
  behind: false,
  choice: { modeId: null, modelId: "opus" } as RemoteChatChoice,
  calls: [] as string[],
  /** The files that got there. A slow line holds the last piece of the next one back. */
  files: new Map<string, string>(), slow: undefined as Promise<void> | undefined, full: false,
  keeps: undefined as string | undefined,
  draft: { text: null } as { text: string | null; files?: readonly MessageFile[] },
};
const view = () => ({ prompts: there.mine, failed: there.failed, ...(there.problem && { problem: there.problem }), deviceId: DEVICE });
const hosts = (): RemoteHostView[] => [{
  hostId: HOST, name: "studio-linux", hostKeyFingerprint: "SHA256:host", sshKeyFingerprint: null, lastSeen: null, repositoryLabels: {},
  connected: there.connected, organizationId: null, reconnects: true, state: null, grant: { repositories: { web: creates ? ["create-workspace", ...REMOTE_AGENT_CAPABILITIES] : ["read", "run-agent"] } }, pairing: "a".repeat(32),
}];

function act(action: RemotePromptAction) {
  there.calls.push(`${action.do}${"text" in action ? `: ${action.text}${action.do !== "save" || action.modeId === undefined ? "" : ` (${[action.modeId, action.modelId, action.effort, action.speed].filter(value => value !== undefined).map(String).join(", ")})`}` : ""}${"files" in action && action.files ? ` + ${action.files.map(file => file.name).join(" + ")}` : ""}`);
  if (action.do === "save") {
    const saved = there.mine.find(item => item.operationId === action.operationId);
    if (saved) Object.assign(saved, { text: action.text, files: action.files });
    else there.mine.push({ operationId: action.operationId, text: action.text, ...(action.files && { files: action.files }), state: there.connected && !action.files ? "waiting" : "unsent" });
    if (action.files && there.connected) void deliver(action.operationId);
  } else if (action.do === "change") {
    there.mine = there.mine.map(item => item.operationId === action.operationId ? { ...item, operationId: id(40 + there.calls.length), text: action.text, files: action.files ?? item.files, replaces: item.operationId } : item);
  } else if (action.do === "steer") {
    there.mine = there.mine.filter(item => item.operationId !== action.operationId);
  } else if (action.do === "dismiss" || action.do === "cancel") {
    there.mine = there.mine.filter(item => item.operationId !== action.operationId);
    there.failed = there.failed.filter(item => item.operationId !== action.operationId);
    if (!there.failed.length) there.problem = undefined;
  }
  there.mine = there.mine.map(item => ({ ...item }));
  return view();
}

/** Main's part: a message goes once its files are there, or comes back with the reason. */
async function deliver(operationId: string) {
  const saved = there.mine.find(item => item.operationId === operationId);
  if (saved?.state !== "unsent") return;
  const answer = saved.files ? await main.files(place, { do: "bring", files: [...saved.files] }) : { ok: true, reason: undefined };
  if (!there.mine.some(item => item.operationId === operationId)) return;
  if (answer.ok) {
    there.mine = there.mine.map(item => item.operationId === operationId ? { ...item, state: "waiting" as const } : item);
    if (saved.files) there.calls.push(`goes: ${saved.text}`);
  } else if (answer.reason !== "not-connected") {
    there.mine = there.mine.filter(item => item.operationId !== operationId);
    there.failed = [...there.failed, { operationId, text: saved.text, files: saved.files }];
    there.problem = answer.reason;
  }
  bridge.apply({ kind: "prompts", ...chat, ...view() });
}

/** `before`: a computer that takes no effort and no speed yet. */
const query = new URLSearchParams(location.search), creates = query.has("create"), isNew = query.has("new"), before = query.has("before");
const revisions: Record<string, number> = before ? { "chats.queue": 2 } : { "chats.queue": 5, "agents.list": 3, AGENT_SET_MODEL: 2, AGENT_PROMPT: 4, AGENT_STEER: 2, AGENT_UNQUEUE: 2, "workspace.create": 2 };
const codex: RemoteAgentsList["agents"][number] = {
  provider: "codex", installed: { version: "1.4.0", supported: true }, runtime: { source: "installed", version: "1.4.0", supported: true },
  signIn: "signed-in", allowed: true, unavailable: [], models: [{ id: "gpt", name: "GPT 6.1", ...(!before && { efforts: ["low", "high"], speeds: ["fast", "ultrafast"] }) }], permissionModes: [{ id: "auto", name: "Auto" }, { id: "full", name: "Full access" }],
};
const agents: RemoteAgentsList = {
  checkedAt: 1,
  agents: query.has("signed-out") ? [{ ...codex, signIn: "signed-out" }] : [...(isNew ? [codex, { ...codex, provider: "opencode" as const, signIn: "signed-out" as const }, { ...codex, provider: "antigravity" as const, allowed: false }] : []), {
    provider: "claude", installed: { version: "2.1.0", supported: true }, runtime: { source: "installed", version: "2.1.0", supported: true },
    signIn: "signed-in", allowed: true, unavailable: [],
    models: [{ id: "opus", name: "Claude Opus 5.6", ...(!before && { efforts: ["low", "medium", "high"], speeds: ["fast"] }) }, { id: "sonnet", name: "Claude Sonnet 5.6", ...(!before && { efforts: ["low", "high"] }) }],
    permissionModes: [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }],
  }],
};

const ok = async (result?: unknown) => ({ ok: true, result });
const place = { hostId: HOST, workspaceId: WORKSPACE };
const main = mainFiles({ connected: () => there.connected, operate: async (_to, operation, params) => await commands.operate(HOST, operation, { kind: "workspace", ...place }, params as never) as Awaited<ReturnType<Parameters<typeof mainFiles>[0]["operate"]>>, tell: moved => bridge.apply(moved) });
const commands = {
  list: async () => ({ enabled: true, hosts: hosts() }),
  open: async () => ok({ scope: {
    placement: "remote", accountId: "acct", owner: "personal", ownerId: "acct", projectId: "web", repositoryId: "web", workspaceId: WORKSPACE, chatId: WORKSPACE,
    hostId: HOST, profileId: id(7), deviceId: DEVICE, grantEpoch: 1, pairingId: "alias", bindingGeneration: 1, accessRevision: "grant-1",
  } }),
  operations: async () => ok({
    operations: [...(before ? [] : ["checkout.list", "workspace.create", "hostGithub.projects", "chats.attach", "chats.detach", "chats.attachment"]), "chats.queue", "chats.upsert", "agents.list", "AGENT_CANCEL", "AGENT_RESUME_QUEUE", "AGENT_SET_MODE", "AGENT_SET_MODEL", ...(before ? [] : ["AGENT_PROMPT", "AGENT_STEER", "AGENT_UNQUEUE"])].map(operation => ({
      operation, revision: revisions[operation] ?? 1, state: "available",
    })),
  }),
  history: async () => ({ ok: false, reason: "not-available" }),
  prompts: async (_chat: unknown, action: RemotePromptAction | RemoteDraftAction) => {
    if (action.do === "keep-draft") there.draft = { text: action.text, ...(action.files && { files: action.files }) };
    return ok(action.do === "draft" ? there.draft : action.do === "keep-draft" ? { text: null } : act(action));
  },
  handout: async (_askId: string, yes: boolean) => { there.calls.push(`goOn: ${yes}`); return ok("taken"); },
  read: async (_host: string, operation: string, _to: unknown, asked: { attachmentId: string }) =>
    operation === "checkout.list" ? ok({ paths: ["src/cart/total.ts", "src/cart/total.test.ts", "src/checkout/order-total.tsx"], truncated: false })
    : operation === "hostGithub.projects" ? ok({ repositories: [{ repositoryId: "web", project: "acme/web" }] }) : operation === "chats.attachment" ? there.files.has(asked.attachmentId)
    ? ok({ attachmentId: asked.attachmentId, digest: "d".repeat(64), size: 1, offset: 0, encoding: "base64", base64: "eA==" }) : { ok: false, reason: "failed" } : ok(operation === "agents.list" ? agents : {
    chatId: isNew ? parseRemoteScopedId(thread.id)!.id : CHAT, choice: there.choice, paused: there.paused, ...(there.behind && { waitsForOthers: true }),
    waiting: [
      ...there.hers.map(({ operationId, text }) => ({ sender: { ...by(PRIYA, "Priya"), operationId }, text, cut: false })),
      ...there.mine.filter(item => item.state === "waiting").map(({ operationId, text }) => ({ sender: { ...by(DEVICE, "Arun"), operationId }, text, cut: false })),
    ],
  }),
  answer: async (_host: string, _answer: unknown, response: unknown) => { there.calls.push(`answer: ${JSON.stringify(response)}`); return ok(); },
  files: async (to: typeof place, action: DeviceFileAction) => there.keeps && action.do === "begin" ? { ok: false, reason: there.keeps } : main.files(to, action),
  operate: async (_host: string, operation: string, _to: unknown, params: Partial<SentChoice> & { chatId?: string; chat?: { chatId: string; agentId: string }; hold?: boolean }) => {
    const { chatId: _, ...change } = params, piece = params as Partial<AttachmentPiece>;
    if (params.hold !== undefined) { there.calls.push(params.hold ? "hold" : "let go"); return ok({ removed: false, held: params.hold }); }
    if (operation === "chats.attach") {
      if (there.full) return { ok: false, reason: "failed", error: { code: "no-space", message: "" }, operationId: id(32) };
      const { attachmentId, offset = 0, size = 0, base64 = "" } = piece, received = offset + atob(base64).length;
      if (received < size) return ok({ attachmentId, state: "receiving", received });
      await there.slow;
      there.files.set(attachmentId!, piece.name!);
      there.calls.push(`attach: ${piece.name}`);
      return ok({ attachmentId, state: "attached" });
    }
    if (operation === "chats.detach") {
      there.calls.push(`detach: ${there.files.get(piece.attachmentId!)}`);
      return ok({ detached: there.files.delete(piece.attachmentId!) });
    }
    if (operation === "workspace.create") {
      const { agentId: _agent, ...begins } = params as { agentId?: string };
      there.calls.push(operation, `begins: ${JSON.stringify(begins)}`);
      return ok({ workspaceId: WORKSPACE });
    }
    if (params.chat) {
      there.calls.push(`${operation}: ${params.chat.agentId} ${params.chat.chatId}`);
      if (there.loseAnswer) return { ok: false, reason: "uncertain", operationId: id(31) };
      Object.assign(there, { hers: [], mine: [], paused: null, choice: { modeId: null, modelId: null } });
      return ok({ chat: params.chat });
    }
    const chosen = operation === "AGENT_SET_MODE" || operation === "AGENT_SET_MODEL" ? change as RemoteChoiceChange : null;
    there.calls.push(chosen ? `${operation}: ${JSON.stringify(chosen)}` : operation);
    if (chosen && there.refuseChoice) return { ok: false, reason: "failed", error: { code: "agent-choice-invalid", message: "" }, operationId: id(30) };
    if (chosen) {
      there.choice = changedChoice(there.choice, chosen);
      return ok({ ...chosen, appliesTo: "next-turn" });
    }
    if (operation === "AGENT_CANCEL") there.paused = { reason: "stopped", by: by(DEVICE, "Arun") };
    if (operation === "AGENT_RESUME_QUEUE") there.paused = null;
    return ok(operation === "AGENT_RESUME_QUEUE" ? { resumed: true } : { cancelled: true });
  },
} as unknown as RemoteHostCommands;

/** What GitHub shows this person of the computer's repository. */
controlPlane.remoteGithubSources = async look => look.kind === "issues" ? issueList(look.search ?? "") : look.kind === "issue" ? issueFixture(look.number) : look.kind === "branches"
  ? { branches: [{ name: "main", isDefault: true }, ...["fix/login", "release/2.4", "topic"].map(name => ({ name, isDefault: false }))] }
  : { pullRequests: [{ number: 12, title: "Faster start of the app", isDraft: false, headBranch: "faster-start", baseBranch: "main", url: "https://github.com/acme/web/pull/12", headRepository: "acme/web" }] };

/** The app's own start, so that the page knows its computers as the app does. */
acceptOrganizationSnapshot({ user: { id: id(100), email: "fixture@example.test", displayName: "Arun", staffRole: null }, capabilities: { createOrganization: false, remoteMachines: true }, organizations: [], teams: [] });
startRemoteWorkspaces({ commands, active: () => true, listen: async () => () => {}, report: async () => ({ enabled: true }), pairing: { pairings: async () => ({ ok: true, result: { active: [], pending: [] } }) } } as unknown as Parameters<typeof startRemoteWorkspaces>[0]);
const bridge = activeRemoteHostBridge()!;
if (query.has("mentions")) setActiveBridge(new WorkspaceRuntimeClient({ open: async () => { throw new Error("cloud"); }, workspaces: () => [] }));
const announce = () => bridge.apply({ kind: "hosts", enabled: true, hosts: hosts() });
const chatKey = remoteScopedId(chat, CHAT);
announce();

let asked = 0;
const fixture = {
  calls: there.calls,
  away() { there.paused = { reason: "away" }; bridge.queues.changed(HOST); },
  behind(behind: boolean) { there.behind = behind; bridge.queues.event(chatKey, { kind: "queue" }); },
  /** Somebody signed the chat's agent out there, or in again. */
  signed(signIn: "signed-in" | "signed-out") {
    agents.agents = agents.agents.map(row => row.provider !== "claude" ? row : { ...row, signIn, unavailable: signIn === "signed-in" ? [] : ["signed-out"] });
    void bridge.agentLists.refresh(HOST);
  },
  /** The computer has no program of the chat's agent yet: how bringing it goes. Null: it is there. */
  program(coming: RemoteAgentsList["agents"][number]["coming"] | null, tell = true) {
    const { coming: _, ...row } = agents.agents.find(({ provider }) => provider === "claude")!;
    agents.agents = agents.agents.map(other => other.provider !== "claude" ? other : { ...row, ...(coming ? { runtime: null, unavailable: ["not-installed"], coming } : { runtime: { source: "managed", version: "2.1.0", supported: true }, unavailable: [] }) });
    if (tell) void bridge.agentLists.refresh(HOST);
  },
  run() { bridge.queues.event(chatKey, { kind: "message", state: "running", turnId: TURN }); },
  connect(connected: boolean) {
    there.connected = connected;
    announce();
    if (!connected) return;
    main.back();
    there.mine.forEach(({ operationId }) => void deliver(operationId));
  },
  /** What this Mac has no more room for, or no longer has. */
  problem(problem: string | undefined) { there.problem = problem; bridge.apply({ kind: "prompts", ...chat, ...view() }); },
  /** This Mac takes no file: why. */
  keeps(reason: string | undefined) { there.keeps = reason; },
  /** What Settings last read of that computer's own update. */
  updates() { heardOfUpdate(HOST, hosts()[0]!.pairing, getOrganizationStoreGeneration(), { version: "0.4.1", available: "0.4.2", state: "updating" }); },
  plan(plan: string) {
    useSessionsStore.setState(({ sessions }) => ({ sessions: { ...sessions, [chatKey]: { ...sessions[chatKey], messages: [
      { id: "plan", kind: "tool", toolCallId: "plan", toolKind: "switch_mode", title: "ExitPlanMode", status: "pending", createdAt: 1, rawInput: { plan } },
    ] } } }) as never);
  },
  ask(title = "Run command: pnpm test") {
    const at = { workspaceId: WORKSPACE, chatId: CHAT, turnId: TURN };
    bridge.apply({
      kind: "sync", hostId: HOST, stream: id(20), seq: 0, mode: "resynced",
      snapshot: {
        order: { bootId: id(21), sequence: 1 }, workspaces: [], requests: [], transcripts: [], transcriptsTruncated: false, workspacesTruncated: false,
      },
      requests: [{ ...at, kind: "permission", requestId: id(40 + asked++), resolverEpoch: 1, expiresAt: Date.now() + 600_000, title }],
    });
  },
  /** Agents there have gone on often without the person. */
  goOn(asks: boolean) { bridge.apply({ kind: "handouts", cards: [], elsewhere: [], goOn: asks ? [{ ...chat, askId: id(60 + asked++), times: 50 }] : [] }); },
  /** Holds a file back until it is called again. */
  hold: () => { let go = () => {}; there.slow = new Promise(resolve => { go = resolve; }); fixture.go = () => { there.slow = undefined; go(); }; },
  go: () => {},
  /** Its disk has no room for a file. */
  full(full: boolean) { there.full = full; },
  draft: () => there.draft,
  lose(lost: boolean) { there.loseAnswer = lost; },
  refuse(refused: boolean) { there.refuseChoice = refused; },
  empty() {
    there.hers = []; there.paused = null; bridge.queues.event(chatKey, { kind: "queue" });
    // Taken back: one that only left the list would still be starting.
    for (const { operationId } of there.mine) void bridge.queues.act(chatKey, { do: "cancel", operationId });
  },
  elsewhere() { there.choice = { modeId: "plan", modelId: null }; bridge.queues.event(chatKey, { kind: "queue" }); },
  drop() { there.failed = [{ operationId: id(12), text: "Refused by the computer" }]; bridge.apply({ kind: "prompts", ...chat, ...view() }); },
  sent() { there.mine = []; bridge.apply({ kind: "prompts", ...chat, ...view() }); },
};
const thread = isNew ? newRemoteChat(remoteWorkspaceKey(chat)) : { id: chatKey, folder: remoteWorkspaceKey(chat), agentId: "claude", title: "" } as ChatThread;
useWorkspaceStore.getState().dispatch({ type: "ADD_CHAT", chat: thread });
function Dock() {
  return <FrameProvider><RemoteChatDock chat={useWorkspaceStore(state => state.chats.find(({ id: at }) => at === thread.id)) ?? thread} surfaceActive /></FrameProvider>;
}
function Create() {
  const machine = useRemoteMachines()[0];
  return machine ? <TooltipProvider><CreateComputerPage account={id(100)} machine={machine} active projects={[]} picker={null} /></TooltipProvider> : null;
}
declare global { interface Window { remoteDock: typeof fixture } }
window.remoteDock = fixture;
if (query.has("light")) document.documentElement.dataset.theme = "light";

createRoot(document.getElementById("root")!).render(
  <div data-zeros-root="" className="bg-bg1 flex h-screen flex-col justify-end">
    {creates ? <Create /> : <Dock />}
    <Toaster />
  </div>,
);
