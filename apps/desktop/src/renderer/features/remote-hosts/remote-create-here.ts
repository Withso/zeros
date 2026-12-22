import type { RemoteAgentProvider } from "@zeros/protocol/remote-agents";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import type { RemoteChatChoice } from "../../platform/bridge/remote-chat-queues";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { onRemoteRouterChange } from "../../platform/bridge/remote-router";
import { toast } from "../../shared/ui/primitives/elements";
import { openRemoteWorkspace } from "./open-remote-workspace";
import { RemoteCreates, type RemoteCreateFlow } from "./remote-create";
import { remoteDraftKey, RemoteCreateDrafts, type RemoteDraftScope } from "./remote-create-drafts";

/**
 * Create on another computer. The flow makes the workspace and its chat; the
 * first message then goes through that chat's own queue, which keeps it on
 * this device until the computer has it. The text stays in Create until then.
 */
export type CreateScope = RemoteDraftScope & { repositoryId: string };
interface First { scope: CreateScope; text: string; choice: Partial<RemoteChatChoice>; /** Leaves the message in the chat, unsent. */ hold: boolean }

const creates = new RemoteCreates(), firsts = new WeakMap<RemoteCreateFlow, First>(), waiting = new Set<RemoteCreateFlow>();
export const createDrafts = new RemoteCreateDrafts();
const listeners = new Set<() => void>();
let shown: string | null = null, version = 0;
const changed = () => { version++; for (const listener of [...listeners]) listener(); };
createDrafts.subscribe(changed);
export const createsVersion = () => version;
export function subscribeCreates(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
/** The Create page that is on screen. A create that ends elsewhere never moves the person. */
export function showCreate(scope: RemoteDraftScope): () => void {
  const key = remoteDraftKey(scope);
  shown = key;
  return () => { if (shown === key) shown = null; };
}
export const createFor = (scope: RemoteDraftScope) => creates.latest(scope);

/** Forgotten computers, and all of them once the feature or the account goes. */
export function retainCreates(hostIds: ReadonlySet<string>): void {
  creates.retainHosts(hostIds);
  createDrafts.retainHosts(hostIds);
  for (const flow of waiting) if (flow.snapshot().phase === "stopped") waiting.delete(flow);
  changed();
}
export function retainCreateAccount(account: string): void {
  creates.retainAccount(account);
  createDrafts.retainAccount(account);
}

/** Undefined: not known. Null: nobody's but the person's own. */
export const machineOwner = ({ hostId }: { hostId: string }) => activeRemoteHostBridge()?.host(hostId)?.organizationId;

let last: string | null = null;
/** The computer Create was last used for, by its pairing, until the window closes. */
export const lastCreateMachine = () => last;
export const rememberCreateMachine = (pairing: string | null) => { last = pairing; };

export function startCreate({ scope, agentId, baseBranch, choice, hold }: Omit<First, "text"> & { agentId: RemoteAgentProvider; baseBranch?: string }): void {
  const bridge = activeRemoteHostBridge();
  if (!bridge) return;
  const { hostId, repositoryId } = scope, text = createDrafts.get(scope)?.text ?? "";
  const flow = creates.begin(scope, crypto.randomUUID(), bridge, {
    hostId, repositoryId, chatId: crypto.randomUUID(), prompt: "", agentId, ...(baseBranch && { baseBranch }),
  });
  if (!flow) return;
  firsts.set(flow, { scope, text, choice, hold });
  flow.subscribe(changed);
  void settle(flow, flow.run());
}

/** A lost answer is asked for by its own id at once, and again whenever the computer comes back. */
async function settle(flow: RemoteCreateFlow, work: Promise<unknown>, ask = true): Promise<void> {
  await work.catch(() => undefined);
  const { phase, input } = flow.snapshot();
  waiting.delete(flow);
  if (phase === "done") return deliver(flow);
  if (phase !== "waiting") return changed();
  if (ask && activeRemoteHostBridge()?.host(input.hostId)?.connected) return settle(flow, flow.recover(), false);
  waiting.add(flow);
  changed();
}
const online = new Set<string>();
onRemoteRouterChange(() => {
  const bridge = activeRemoteHostBridge();
  for (const flow of waiting) {
    const { hostId } = flow.snapshot().input, connected = !!bridge?.host(hostId)?.connected;
    if (connected && !online.has(hostId)) void settle(flow, flow.recover(), false);
  }
  for (const { input: { hostId } } of creates.list()) {
    if (bridge?.host(hostId)?.connected) online.add(hostId); else online.delete(hostId);
  }
});

export const checkCreate = (flow: RemoteCreateFlow) => void settle(flow, flow.recover(), false);
export function retryCreate(flow: RemoteCreateFlow): void {
  const { steps } = flow.snapshot();
  const step = (["workspace", "chat"] as const).find(name => steps[name].status === "uncertain");
  void settle(flow, step ? flow.retryStep(step) : flow.again());
}
/** The person looked, and goes on without it. */
export function dropCreate(flow: RemoteCreateFlow): void {
  waiting.delete(flow);
  creates.abandon(firsts.get(flow)!.scope);
  changed();
}
/** The workspace is there though its chat is not. */
export function openCreated(flow: RemoteCreateFlow): void {
  const { workspaceId, input: { hostId } } = flow.snapshot();
  if (workspaceId) void openRemoteWorkspace(remoteWorkspaceKey({ hostId, workspaceId }));
}

async function deliver(flow: RemoteCreateFlow): Promise<void> {
  const { workspaceId, input: { hostId, chatId } } = flow.snapshot(), { scope, text, choice, hold } = firsts.get(flow)!;
  const bridge = activeRemoteHostBridge(), target = { hostId, workspaceId: workspaceId! };
  if (!bridge) return;
  const chatKey = remoteScopedId(target, chatId), destination = { kind: "workspace" as const, ...target };
  // The chat keeps the choice for what follows. The first message carries it too, in case this is lost.
  for (const [operation, change] of [["AGENT_SET_MODE", { modeId: choice.modeId }], ["AGENT_SET_MODEL", { modelId: choice.modelId }]] as const)
    if (Object.values(change)[0]) await bridge.operate(destination, operation, { chatId, ...change }).catch(() => undefined);
  if (text.trim()) {
    let saved = false;
    if (!hold) try {
      await bridge.queues.act(chatKey, { do: "save", operationId: crypto.randomUUID(), text, ...choice });
      saved = true;
    } catch { /* It waits in the chat's message box instead. */ }
    if (!saved) bridge.queues.drafts.set(chatKey, text);
  }
  if (createDrafts.get(scope)?.text === text) createDrafts.delete(scope);
  const here = shown === remoteDraftKey(scope);
  creates.abandon(scope);
  changed();
  if (here) return void openRemoteWorkspace(chatKey);
  toast.success(`Workspace created on ${bridge.host(hostId)?.name ?? "that computer"}`, { action: { label: "Open", onClick: () => void openRemoteWorkspace(chatKey) } });
}
