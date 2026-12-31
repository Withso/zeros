// A chat on another computer: the real chat page and bridge over a computer that keeps the chat's record in memory.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import "./isolated-editor-drafts";
import { createRoot } from "react-dom/client";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import { REMOTE_BASE_OPERATIONS } from "@zeros/protocol/remote-operation-catalog";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import type { AttachmentPiece, MessageFile } from "../../../shared/remote-attachment-contract";
import { AgentChat } from "../features/agent/agent-chat";
import { deliverTextAttachmentToChat } from "../features/agent/composer-text-attachment-delivery";
import { ActionsCtx, type SessionsActions } from "../features/agent/sessions-context";
import { useChatSession } from "../features/agent/sessions-hooks";
import { BLANK, useSessionsStore } from "../features/agent/sessions-store";
import { closeActivityForSession } from "../features/agent/session-close-lifecycle";
import { loadAgents } from "../features/agent/agents-cache";
import { RemoteChatDock } from "../features/remote-hosts/remote-chat-dock";
import { startRemoteWorkspaces } from "../features/remote-hosts/remote-workspaces-sync";
import { acceptOrganizationSnapshot } from "../features/team/team-store";
import { installExternalLinkRouter } from "../platform/external-links";
import { setActiveBridge } from "../platform/bridge/active-bridge";
import { activeRemoteHostBridge, type RemoteHostCommands, type RemoteHostView } from "../platform/bridge/remote-host-bridge";
import { onRemoteRouterChange } from "../platform/bridge/remote-router";
import { bridgeMessageWindowSnapshot } from "../platform/bridge/workspace-bridge";
import { WorkspaceRuntimeClient } from "../platform/bridge/workspace-runtime-client";
import { TooltipProvider } from "../shared/ui/primitives";
import { Toaster } from "../shared/ui/primitives/elements/toast";
import { useWorkspaceStore } from "../state/workspace-store";
import { mainFiles } from "./main-files";

const id = (n: number) => `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`;
const [HOST, WORKSPACE, CHAT, DEVICE, ME, PRIYA] = [1, 2, 3, 4, 100, 101].map(id) as [string, string, string, string, string, string];
const target = { hostId: HOST, workspaceId: WORKSPACE }, chatId = remoteScopedId(target, CHAT), folder = remoteWorkspaceKey(target);
const query = new URLSearchParams(location.search), owner = query.has("owner") ? ME : PRIYA;

/** `files`: a computer that takes them, and what came with the second message. */
const canvas = Object.assign(document.createElement("canvas"), { width: 48, height: 48 }), pen = canvas.getContext("2d")!;
pen.fillStyle = "steelblue"; pen.fillRect(0, 0, 48, 48);
const pictureBytes = canvas.toDataURL("image/png").split(",")[1]!;
const PICTURE = { attachmentId: id(800), name: "upload.png", mimeType: "image/png", size: atob(pictureBytes).length }, takesFiles = query.has("files"), withMessage = new Map<string, MessageFile[]>(), arrived = new Map<string, MessageFile>([[PICTURE.attachmentId, PICTURE]]);
type Entry = { seq: number; turnId: string; recordedAt: number; kind: string; text?: string };
type Taken = { from: number; to: number; rewindId: string; by?: { accountId: string; controllerId: string; name: string } };
const began = Date.now() - 600_000, entries: Entry[] = [], calls: string[] = [];
let taken: Taken[] = [], turns = 0, seq = 0, sequence = 1, asked = 0, late = false;
const person = (accountId: string) => ({ accountId, controllerId: accountId === ME ? DEVICE : id(9), operationId: id(500 + asked++), name: accountId === ME ? "Arun" : "Priya" });
const record = (turn: number, body: Record<string, unknown>) => entries.push({ seq: entries.length + 1, turnId: id(1_000 + turn), recordedAt: began + entries.length * 9_000, ...body } as Entry);
const turn = (words: string, answer: string, who = ME, files: MessageFile[] = []) => {
  turns += 1;
  const sender = person(who);
  withMessage.set(sender.operationId, files);
  record(turns, { kind: "user", text: words, sender }); record(turns, { kind: "text", text: answer }); record(turns, { kind: "done", stopReason: "end_turn" });
};
const interruption = query.get("interruption");
if (interruption) {
  turns = 1;
  record(turns, { kind: "user", text: "Move the billing tables to the new schema. Check every table after it moved.", sender: person(ME) });
  if (interruption !== "empty") {
    record(turns, { kind: "update", update: { sessionUpdate: "tool_call", toolCallId: "move", title: "Move tables", kind: "execute", status: "completed" } });
    record(turns, { kind: "text", text: "112 of 200 tables are moved and checked. I am going on with the next group." });
  }
  if (interruption === "recovered" || interruption === "legacy") record(turns, { kind: "gap", missing: 1 });
  record(turns, { kind: "done", stopReason: "interrupted", recordedAt: began + 3_600_000,
    ...(interruption !== "legacy" && { interruption: interruption === "empty" ? "restart" : interruption }) });
  if (query.has("later")) turn("Check the rest.", "All tables are checked.");
} else {
  turn("Add a retry to the upload.", "The upload tries three times now, with a longer wait each time.");
  if (query.has("links")) turn("Start the development server.", "Open http://localhost:5173/ to see the changes.");
  if (query.has("hers")) turn("Please also log each try.", "Each try writes one line to the log.", PRIYA);
  turn("Cover it with a test.", "The test fails the first two tries and expects the third to pass.", ME, takesFiles ? [PICTURE] : []);
  turn("Rename the helper to withRetry.", "It's called withRetry everywhere now.");
}
if (query.has("plan")) {
  turns += 1;
  record(turns, { kind: "user", text: "Plan how to stop after a minute.", sender: person(ME) });
  const step = (toolCallId: string, title: string, kind: string, status: string, text: string) => record(turns, { kind: "update", update: { sessionUpdate: "tool_call", toolCallId, title, kind, status, content: [{ type: "text", text }] } });
  step("a", "Read", "read", "completed", "upload.ts"); step("b", "Read", "read", "completed", "upload.test.ts");
  step("plan", "ExitPlanMode", "switch_mode", "in_progress", "# Stop after a minute\n\n1. Measure from the first try.\n2. Give up once 60 seconds have passed.");
}

const ok = (result?: unknown) => ({ ok: true, result });
const deliver = (event: Record<string, unknown>) => bridge.apply({ kind: "event", hostId: HOST, stream: id(20), seq: seq += 1, order: { bootId: id(21), sequence: sequence += 1 },
  event: { workspaceId: WORKSPACE, chatId: CHAT, ...event } } as never);
const back = (from: number, who = ME) => {
  const to = entries.length, rewindId = id(700 + asked++), others = entries.some(entry => entry.seq >= from && entry.kind === "user" && (entry as unknown as { sender: { accountId: string } }).sender.accountId !== who);
  taken = [...taken.filter(range => range.to < from), { from, to, rewindId, ...(others && { by: { accountId: who, controllerId: DEVICE, name: who === ME ? "Arun" : "Priya" } }) }];
  deliver({ kind: "rewound", from, to, undone: false });
  return { state: "rewound", rewindId, from, to };
};
let compaction: "running" | "done" | null = null;
const operate = async (_host: string, operation: string, _to: unknown, params: { at?: { from: number }; rewinds?: { from: number }; rewindId?: string; prompt?: string; attachments?: string[] } & Partial<AttachmentPiece>) => {
  if (takesFiles && operation === "chats.attach") {
    const { attachmentId, name, mimeType, size, offset, base64 } = params as AttachmentPiece, received = offset + atob(base64).length;
    if (received < size) return ok({ attachmentId, state: "receiving", received });
    arrived.set(attachmentId, { attachmentId, name, mimeType, size });
    calls.push(`attached ${name}`);
    return ok({ attachmentId, state: "attached" });
  }
  if (takesFiles && operation === "chats.detach") return calls.push(`detached ${arrived.get(params.attachmentId!)?.name}`), ok({ attachmentId: params.attachmentId, detached: true });
  calls.push(`${operation} ${JSON.stringify({ ...params, chatId: undefined })}`);
  if (operation === "chats.rewind") return ok(back(params.at!.from));
  if (operation === "chats.undoRewind") {
    const last = taken.at(-1);
    if (late || last?.rewindId !== params.rewindId) return ok({ state: "gone" });
    taken = taken.slice(0, -1);
    deliver({ kind: "rewound", from: last!.from, to: last!.to, undone: true });
    return ok({ state: "undone" });
  }
  // As a real agent does: it only begins, and says later that it is done.
  if (operation === "AGENT_COMPACT") { compaction = "running"; return ok({ chatId: CHAT, turnId: id(1_000 + turns), started: true }); }
  if (operation !== "AGENT_PROMPT") return { ok: false, reason: "not-available" };
  back(params.rewinds!.from);
  turns += 1;
  const sender = person(ME), turnId = id(1_000 + turns);
  withMessage.set(sender.operationId, (params.attachments ?? []).map(attachmentId => arrived.get(attachmentId)!));
  record(turns, { kind: "user", text: params.prompt, sender });
  deliver({ kind: "message", operationId: sender.operationId, turnId, sender, text: params.prompt, state: "running" });
  record(turns, { kind: "text", text: "The first two tries fail in the test, and the third one passes." }); deliver({ kind: "text", turnId, text: "The first two tries fail in the test, and the third one passes." });
  record(turns, { kind: "done", stopReason: "end_turn" }); deliver({ kind: "done", turnId, stopReason: "end_turn" });
  return ok({ state: "started", turnId });
};
const paths = ["src/cart/total.ts", "src/cart/total.test.ts", "src/checkout/order-total.tsx", "docs/a b.md", "docs/@x.md", 'docs/"q".md', "docs/one`name.md"];
if (query.has("many")) for (let i = 0; i < 20_000; i++) paths.push(`lib/${i}.ts`);
let release = () => {};
const listing = query.has("slow") ? new Promise<void>(resolve => { release = resolve; }) : undefined;
const pages: number[] = [];
const read = async (_host: string, operation: string, _to: unknown, { before = Infinity, offset = 0, limit = 200, operationIds = [], attachmentId = "" }: { offset?: number; before?: number; limit?: number; operationIds?: string[]; attachmentId?: string }) => {
  if (operation === "checkout.list") {
    pages.push(offset);
    if (query.has("older")) return { ok: false, reason: "not-available" };
    await listing;
    return ok({ paths: paths.slice(offset, offset + limit), truncated: offset + limit < paths.length });
  }
  if (operation === "chats.attachments") return ok({ messages: operationIds.flatMap(operationId => withMessage.get(operationId)?.length ? [{ operationId, files: withMessage.get(operationId) }] : []) });
  if (operation === "chats.attachment" && arrived.has(attachmentId)) return ok({ attachmentId, digest: "d".repeat(64), size: PICTURE.size, offset: 0, encoding: "base64", base64: pictureBytes });
  if (interruption && operation === "workspace.list") return ok({ workspaces: [
    { workspaceId: WORKSPACE, title: "lisbon", status: "active", branch: "main", repository: { repositoryId: "web", name: "web" } },
  ] });
  if (operation === "workspace.access") {
    const whose = { accountId: owner, name: owner === ME ? "Arun" : "Priya" };
    return ok({ workspaceId: WORKSPACE, accessRevision: "r1", github: null, may: { capabilities: ["read", "run-agent"], share: owner === ME, agents: true, terminal: "none", untrackedFiles: false },
      sharing: { projectId: id(11), creator: whose, owner: whose, ownerRevision: 1, visibility: "project", sharedWith: [], revision: 1 } });
  }
  if (operation === "chats.agent") return ok({
    commands: [{ name: "init", description: "Write a CLAUDE.md for this repository" }, { name: "deploy", description: "Ship a branch to a place", hint: "[place]" }, { name: "house-style", description: "How we write", kind: "skill" }, { name: "mcp", description: "Manage servers" }],
    context: { used: compaction === "done" ? 21_000 : 131_000, size: 200_000, autoCompactAt: null, categories: [{ name: "Messages", tokens: 118_000 }, { name: "System prompt", tokens: 13_000 }] },
    compact: compaction ? null : { turnId: id(1_000 + turns) }, compacting: compaction === "running", compaction });
  if (operation === "chats.queue") return ok({ chatId: CHAT, paused: null, waiting: query.has("queued") ? [{ sender: person(PRIYA), text: "Check the rest.", cut: false }] : [], ...(query.has("plan") && { choice: { modeId: "plan", modelId: null } }) });
  if (operation !== "messages.window") return { ok: false, reason: "not-available" };
  const left = entries.filter(entry => entry.seq < before && !taken.some(({ from, to }) => entry.seq >= from && entry.seq <= to)), page = left.slice(-limit);
  return ok({ chatId: CHAT, entries: structuredClone(page), hasOlder: left.length > page.length, ...(taken.length && { rewound: { ranges: taken.map(({ rewindId: _, ...range }) => range) } }) });
};
let isAway = false;
const hosts = (): RemoteHostView[] => [{ hostId: HOST, name: "studio-linux", hostKeyFingerprint: "SHA256:host", sshKeyFingerprint: null, lastSeen: null, repositoryLabels: {},
  connected: !isAway, reconnects: true, state: null, grant: { repositories: { web: query.has("reader") ? ["read"] : ["read", "run-agent"] } }, pairing: "a".repeat(32) }];
const refused = async () => ({ ok: false, reason: "not-available" });
const main = mainFiles({ connected: () => !isAway, operate: async (_place, operation, params) => await operate(HOST, operation, null, params as AttachmentPiece) as { ok: boolean }, tell: moved => bridge.apply(moved) });
const commands = {
  files: main.files,
  list: async () => ({ enabled: true, hosts: hosts() }), operate, read, connect: refused, answer: async (_host: string, _request: unknown, response: object) => { calls.push(`answer ${JSON.stringify(response)}`); return ok(); }, resync: refused, pending: refused, uncertain: refused, checkStatus: refused, retry: refused, dismiss: refused, history: refused,
  prompts: async (_chat: unknown, action: { do: string; text?: string; modeId?: string; operationId?: string; files?: MessageFile[] }) => {
    if (interruption && action.do === "save") {
      calls.push(JSON.stringify(action));
      if (query.has("slow")) await new Promise<void>(resolve => window.addEventListener("release-save", () => resolve(), { once: true }));
      if (query.has("fail")) return { ok: false, reason: "storage-locked" };
      const sender = { ...person(ME), operationId: action.operationId }, turnId = id(1_000 + ++turns);
      record(turns, { kind: "user", text: action.text, sender });
      deliver({ kind: "message", operationId: action.operationId, turnId, sender, text: action.text, state: "running" });
      return ok({ prompts: [], failed: [], deviceId: DEVICE });
    }
    if (action.do === "save") calls.push(`save ${JSON.stringify({ text: action.text, files: action.files?.map(({ name }) => name), modeId: action.modeId })}`);
    return ok({ prompts: [], failed: [], deviceId: DEVICE });
  },
  open: async () => ok({ scope: { placement: "remote", accountId: ME, owner: "personal", ownerId: ME, projectId: "web", repositoryId: "web", workspaceId: WORKSPACE, chatId: WORKSPACE,
    hostId: HOST, profileId: id(7), deviceId: DEVICE, grantEpoch: 1, pairingId: "alias", bindingGeneration: 1, accessRevision: "grant-1" } }),
  operations: async () => ok({ operations: [...REMOTE_BASE_OPERATIONS, "chats.rewind", "chats.undoRewind", "chats.queue", "chats.agent", "AGENT_COMPACT", "workspace.access", ...(takesFiles ? ["chats.attach", "chats.detach", "chats.attachment", "chats.attachments"] : [])].map(operation =>
    ({ operation, revision: operation === "AGENT_PROMPT" && takesFiles ? 6 : operation === "AGENT_PROMPT" || operation === "chats.queue" ? 5 : operation === "chats.agent" ? 2 : 1, state: "available" })) }),
} as unknown as RemoteHostCommands;

window.__ZEROS_NATIVE__ = { on: () => () => {}, invoke: async <T,>() => null as T };
if (query.has("links")) installExternalLinkRouter({ target: window, mac: true });
acceptOrganizationSnapshot({ user: { id: ME, email: "fixture@example.test", displayName: "Arun", staffRole: null }, capabilities: { createOrganization: false, remoteMachines: true }, organizations: [], teams: [] });
startRemoteWorkspaces({ commands, active: () => true, listen: async () => () => {}, report: async () => ({ enabled: true }), pairing: { pairings: async () => ok({ active: [], pending: [] }) } } as unknown as Parameters<typeof startRemoteWorkspaces>[0]);
const bridge = activeRemoteHostBridge()!;
bridge.apply({ kind: "hosts", enabled: true, hosts: hosts() });
bridge.apply({ kind: "sync", hostId: HOST, stream: id(20), seq: 0, mode: "resynced", requests: [],
  snapshot: { order: { bootId: id(21), sequence: 1 }, workspaces: [], requests: [], transcripts: [], transcriptsTruncated: false, workspacesTruncated: false } });
if (query.has("plan")) {
  const turnId = id(1_000 + turns);
  deliver({ kind: "text", turnId, text: "" });
  deliver({ kind: "permission", turnId, requestId: id(30), resolverEpoch: 1, expiresAt: Date.now() + 600_000, title: "ExitPlanMode: # Stop after a minute" });
}
const client = new WorkspaceRuntimeClient({ open: async () => { throw new Error("cloud"); }, workspaces: () => [] });
setActiveBridge(client);

const store = useSessionsStore.getState;
useWorkspaceStore.setState({ chats: [{ id: chatId, folder, agentId: "claude", agentName: "Claude", title: interruption ? "Move the billing tables" : "Retry the upload", model: null, effort: "medium", permissionMode: "auto", createdAt: began, updatedAt: began }],
  activeChatId: chatId, activePage: "workspace" });
store().setSession(chatId, { ...BLANK, agentId: "claude", agentName: "Claude", cwd: folder, status: "ready", sessionId: chatId, transcriptState: "resident" });
const show = async () => {
  const page = await bridgeMessageWindowSnapshot(client, chatId, 200);
  store().patchSession(chatId, { messages: page.messages.map(({ payload }) => JSON.parse(payload) as AgentMessage) });
};
onRemoteRouterChange(frame => { if (frame?.type === "DB_CHANGED" && (frame.kinds as string[]).includes("messages")) void show(); });
await show();

const agents = [{ id: "claude", name: "Claude", installed: true, authenticated: true, version: "1", description: "" }];
const actions = {
  listAgents: async () => agents, getSession: key => store().sessions[key], getSendGeneration: () => 0,
  getCloseActivity: key => closeActivityForSession(store().sessions[key], { localSendInFlight: false, queuedCount: 0 }),
  hydrateChat: show, ensureSession: async () => {}, holdQueue: () => {}, releaseQueue: () => {},
} satisfies Partial<SessionsActions>;
await loadAgents(actions.listAgents);
const away = () => { isAway = true; bridge.apply({ kind: "hosts", enabled: true, hosts: hosts() }); };
Object.assign(window, { goingBack: { calls, pages, release, away, terminal: () => deliverTextAttachmentToChat(chatId, { sourceKey: "terminal:1", name: "terminal-output.txt", label: "pnpm test upload", text: "$ pnpm test upload\n1 failed" }), over: () => { deliver({ kind: "done", turnId: id(1_000 + turns), stopReason: "end_turn" }); }, compacted: () => { compaction = "done"; bridge.apply({ kind: "event", hostId: HOST, stream: id(20), seq: seq += 1, order: { bootId: id(21), sequence: sequence += 1 }, event: { kind: "queue", workspaceId: WORKSPACE, chatId: CHAT, paused: null } } as never); }, tooLate: () => { late = true; }, hers: () => { back(4, PRIYA); } } });

function Chat() {
  const chat = useWorkspaceStore(state => state.chats.find(row => row.id === chatId))!;
  return <AgentChat chatId={chatId} session={useChatSession(chatId)} onBack={() => {}} surfaceActive headerActions={<></>} readOnly
    composerReplacement={<RemoteChatDock chat={chat} surfaceActive />} />;
}
document.documentElement.dataset.theme = query.has("light") ? "light" : "dark";
createRoot(document.getElementById("root")!).render(<ActionsCtx.Provider value={actions as unknown as SessionsActions}><TooltipProvider>
  <Toaster /><main className={interruption ? "bg-bg1 text-fg1 mx-auto flex h-screen w-full max-w-200 flex-col" : "bg-bg1 text-fg1 flex h-screen flex-col"}><Chat /></main>
</TooltipProvider></ActionsCtx.Provider>);
