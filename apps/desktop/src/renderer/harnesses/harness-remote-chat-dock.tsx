// Development-only fixture: the real dock and bridge over a computer that keeps a queue in memory.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import { createRoot } from "react-dom/client";
import { remoteScopedId } from "@zeros/protocol/remote-host";
import type { RemoteChatQueue } from "@zeros/protocol/remote-authority";
import { RemoteChatDock } from "../features/remote-hosts/remote-chat-dock";
import type { RemotePromptAction } from "../platform/bridge/remote-chat-queues";
import { RemoteHostBridge, type RemoteHostCommands, type RemoteHostView } from "../platform/bridge/remote-host-bridge";
import { setRemoteRouter } from "../platform/bridge/remote-router";
import { Toaster } from "../shared/ui/primitives/elements";

const id = (n: number) => `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`;
const [HOST, WORKSPACE, CHAT, DEVICE, TURN, PRIYA] = [1, 2, 3, 4, 5, 6].map(id) as [string, string, string, string, string, string];
const chat = { hostId: HOST, workspaceId: WORKSPACE, chatId: CHAT };
type Saved = { operationId: string; text: string; state: "unsent" | "uncertain" | "waiting" };
const by = (controllerId: string, name: string | null) => ({ accountId: id(100), controllerId, name });

const there = {
  connected: true,
  paused: { reason: "stopped", by: by(PRIYA, "Priya") } as RemoteChatQueue["paused"],
  hers: [{ operationId: id(10), text: "Add tests for the retry" }],
  mine: [{ operationId: id(11), text: "Then update the changelog", state: "waiting" }] as Saved[],
  failed: [] as { operationId: string; text: string }[],
  calls: [] as string[],
};
const view = () => ({ prompts: there.mine, failed: there.failed, deviceId: DEVICE });
const hosts = (): RemoteHostView[] => [{
  hostId: HOST, name: "studio-linux", hostKeyFingerprint: "SHA256:host", sshKeyFingerprint: null, lastSeen: null, repositoryLabels: {},
  connected: there.connected, state: null, grant: { repositories: { web: ["read", "run-agent"] } }, pairing: "a".repeat(32),
}];

function act(action: RemotePromptAction) {
  there.calls.push(`${action.do}${"text" in action ? `: ${action.text}` : ""}`);
  if (action.do === "save") {
    const saved = there.mine.find(item => item.operationId === action.operationId);
    if (saved) saved.text = action.text;
    else there.mine.push({ operationId: action.operationId, text: action.text, state: there.connected ? "waiting" : "unsent" });
  } else if (action.do === "dismiss" || action.do === "cancel") {
    there.mine = there.mine.filter(item => item.operationId !== action.operationId);
    there.failed = there.failed.filter(item => item.operationId !== action.operationId);
  }
  there.mine = there.mine.map(item => ({ ...item }));
  return view();
}

const ok = async (result?: unknown) => ({ ok: true, result });
const commands = {
  list: async () => ({ enabled: true, hosts: hosts() }),
  open: async () => ok({ scope: {
    placement: "remote", accountId: "acct", owner: "personal", ownerId: "acct", projectId: "web", repositoryId: "web", workspaceId: WORKSPACE, chatId: WORKSPACE,
    hostId: HOST, profileId: id(7), deviceId: DEVICE, grantEpoch: 1, pairingId: "alias", bindingGeneration: 1, accessRevision: "grant-1",
  } }),
  operations: async () => ok({
    operations: ["chats.queue", "AGENT_CANCEL", "AGENT_RESUME_QUEUE"].map(operation => ({ operation, revision: 1, state: "available" })),
  }),
  prompts: async (_chat: unknown, action: RemotePromptAction) => ok(act(action)),
  read: async () => ok({
    chatId: CHAT, paused: there.paused,
    waiting: [
      ...there.hers.map(({ operationId, text }) => ({ sender: { ...by(PRIYA, "Priya"), operationId }, text, cut: false })),
      ...there.mine.filter(item => item.state === "waiting").map(({ operationId, text }) => ({ sender: { ...by(DEVICE, "Arun"), operationId }, text, cut: false })),
    ],
  }),
  answer: async (_host: string, _answer: unknown, response: unknown) => { there.calls.push(`answer: ${JSON.stringify(response)}`); return ok(); },
  operate: async (_host: string, operation: string) => {
    there.calls.push(operation);
    if (operation === "AGENT_CANCEL") there.paused = { reason: "stopped", by: by(DEVICE, "Arun") };
    if (operation === "AGENT_RESUME_QUEUE") there.paused = null;
    return ok(operation === "AGENT_RESUME_QUEUE" ? { resumed: true } : { cancelled: true });
  },
} as unknown as RemoteHostCommands;

const bridge = new RemoteHostBridge({ commands, active: () => true });
const announce = () => bridge.apply({ kind: "hosts", enabled: true, hosts: hosts() });
const chatKey = remoteScopedId(chat, CHAT);
announce();
setRemoteRouter(bridge);

const fixture = {
  calls: there.calls,
  away() { there.paused = { reason: "away" }; bridge.queues.changed(HOST); },
  run() { bridge.queues.event(chatKey, { kind: "message", state: "running", turnId: TURN }); },
  connect(connected: boolean) { there.connected = connected; announce(); },
  ask() {
    const at = { workspaceId: WORKSPACE, chatId: CHAT, turnId: TURN };
    bridge.apply({
      kind: "sync", hostId: HOST, stream: id(20), seq: 0, mode: "resynced",
      snapshot: {
        order: { bootId: id(21), sequence: 1 }, workspaces: [], requests: [], transcripts: [], transcriptsTruncated: false, workspacesTruncated: false,
      },
      requests: [{ ...at, kind: "permission", requestId: id(22), resolverEpoch: 1, expiresAt: Date.now() + 600_000, title: "Run command: pnpm test" }],
    });
  },
  drop() { there.failed = [{ operationId: id(12), text: "Refused by the computer" }]; bridge.apply({ kind: "prompts", ...chat, ...view() }); },
  sent() { there.mine = []; bridge.apply({ kind: "prompts", ...chat, ...view() }); },
};
declare global { interface Window { remoteDock: typeof fixture } }
window.remoteDock = fixture;
if (new URLSearchParams(location.search).has("light")) document.documentElement.dataset.theme = "light";

createRoot(document.getElementById("root")!).render(
  <div data-zeros-root="" className="bg-bg1 flex h-screen flex-col justify-end">
    <RemoteChatDock chatId={chatKey} surfaceActive />
    <Toaster />
  </div>,
);
