import { onWorkspaceCreated } from "../../state/create-draft-target";
import type { RemoteAgentProvider } from "@zeros/protocol/remote-agents";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import type { RemoteChatChoice } from "../../platform/bridge/remote-chat-queues";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { onRemoteRouterChange } from "../../platform/bridge/remote-router";
import { toast } from "../../shared/ui/primitives/elements";
import type { DispatcherBase } from "../../shell/dispatcher/dispatcher-source";
import { fallbackChatTitle } from "../agent/chat-title";
import type { Beginning } from "./computer-sources";
import { openRemoteWorkspace } from "./open-remote-workspace";
import { sendFromBox } from "./box-sends";
import { boxContent, sentFiles } from "./remote-box-files";
import { refusalText } from "./remote-chat-words";
import { REMOTE_TITLE_MAX_LENGTH, RemoteCreates, type RemoteCreateFlow } from "./remote-create";
import { createDrafts, remoteDraftKey, type RemoteCreateDraft, type RemoteDraftScope } from "./remote-create-drafts";

/**
 * Create on another computer. The flow makes the workspace and its chat; the
 * first message then goes through that chat's own queue, which keeps it on
 * this device until the computer has it. The text stays in Create until then.
 * With files it stands in the chat's box until all of them are there, as one
 * that is sent from the box does, so nothing of it is lost if the app ends.
 */
export type CreateScope = RemoteDraftScope & { repositoryId: string };
interface First {
  scope: CreateScope; draft: RemoteCreateDraft; choice: Partial<RemoteChatChoice>;
  /** Leaves the message in the chat, unsent. */
  hold: boolean;
}
const NOTHING: RemoteCreateDraft = { text: "" };

const creates = new RemoteCreates(), firsts = new WeakMap<RemoteCreateFlow, First & { created(): void }>();
/** With whether its computer was connected when the person was last told. */
const waiting = new Map<RemoteCreateFlow, boolean>();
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

/** Computers this window works with now: none once the feature or the account goes. Unsent text stays saved until its computer is forgotten. */
export function retainCreates(hostIds: ReadonlySet<string>): void {
  creates.retainHosts(hostIds);
  for (const [pairing, { hostId }] of picks) if (!hostIds.has(hostId)) picks.delete(pairing);
  for (const flow of waiting.keys()) if (flow.snapshot().phase === "stopped") waiting.delete(flow);
  changed();
}
export const retainCreateAccount = (account: string) => creates.retainAccount(account);

/** Undefined: not known. Null: nobody's but the person's own. */
export const machineOwner = ({ hostId }: { hostId: string }) => activeRemoteHostBridge()?.host(hostId)?.organizationId;

let listed: { account: string; hosts: ReadonlySet<string> } | null = null;
/**
 * What main lists for the signed-in account; null while it lists nothing. A
 * computer this account had, and has no more, was forgotten. One that another
 * account doesn't have says nothing: its text waits for whoever wrote it.
 */
export function forgetTyped(account: string | null, hosts: readonly { hostId: string }[] | null): void {
  const before = listed;
  listed = account && hosts ? { account, hosts: new Set(hosts.map(host => host.hostId)) } : null;
  if (!before || before.account !== listed?.account) return;
  for (const hostId of before.hosts) if (!listed.hosts.has(hostId)) createDrafts.forget(before.account, hostId);
}

let last: string | null = null;
/** The computer Create was last used for, by its pairing, until the window closes. */
export const lastCreateMachine = () => last;
export const rememberCreateMachine = (pairing: string | null) => { last = pairing; };
/** What was picked in Create for one computer. The page is built anew each time the person comes back to it. */
export interface CreatePicks {
  repositoryId?: string;
  /** Where it begins, and what it merges into. Each counts for its own repository only. */
  base?: { repositoryId: string; base: DispatcherBase } | null; target?: { repositoryId: string; branch: string } | null;
  agent?: RemoteAgentProvider; choices?: Partial<Record<RemoteAgentProvider, Partial<RemoteChatChoice>>>;
}
const picks = new Map<string, CreatePicks & { hostId: string }>();
export const createPicks = (pairing: string): CreatePicks => picks.get(pairing) ?? {};
/** Its source and its model belong to the workspace that was made, as on This Mac and in Cloud: the next one doesn't go on with the same pull request, and starts with the default model. */
function begun({ hostId, repositoryId }: CreateScope): void {
  for (const pick of picks.values()) {
    if (pick.hostId !== hostId) continue;
    pick.agent = undefined;
    pick.choices = undefined;
    if (pick.base?.repositoryId === repositoryId) pick.base = null;
    if (pick.target?.repositoryId === repositoryId) pick.target = null;
  }
}
export const pickForCreate = ({ hostId, pairing }: { hostId: string; pairing: string }, change: CreatePicks) => { picks.set(pairing, { ...picks.get(pairing), ...change, hostId }); };

/** Its own words: Zeros' title service never gets a message for another computer. The computer names the workspace after it. */
const titleOf = (text: string) => fallbackChatTitle(text)?.slice(0, REMOTE_TITLE_MAX_LENGTH);

/** `agentId` null: this person may run no agent there, so only the workspace is made. What was typed for one stays where it is. */
export function startCreate({ agentId, begins, ...first }: Omit<First, "draft"> & { agentId: RemoteAgentProvider | null; begins: Beginning }): void {
  const bridge = activeRemoteHostBridge();
  if (!bridge) return;
  const { scope } = first, { hostId, repositoryId } = scope, draft = agentId && createDrafts.get(scope) || NOTHING;
  const title = titleOf(draft.text);
  const flow = creates.begin(scope, crypto.randomUUID(), bridge, {
    hostId, repositoryId, chatId: crypto.randomUUID(), prompt: "", ...(agentId ? { agentId } : { empty: true }), ...(title && { title }), ...begins,
  });
  if (!flow) return;
  firsts.set(flow, { ...first, draft, created: onWorkspaceCreated(remoteDraftKey(first.scope)) });
  flow.subscribe(changed);
  // It tells of its steps only once the first one is over.
  changed();
  void settle(flow, flow.run());
}

const connectedTo = (flow: RemoteCreateFlow) => !!activeRemoteHostBridge()?.host(flow.snapshot().input.hostId)?.connected;
/** A lost answer is asked for by its own id at once, and again whenever the computer comes back. */
async function settle(flow: RemoteCreateFlow, work: Promise<unknown>, ask = true): Promise<void> {
  await work.catch(() => undefined);
  const { phase } = flow.snapshot();
  waiting.delete(flow);
  if (phase === "done") return deliver(flow);
  if (phase === "failed") void activeRemoteHostBridge()?.agentLists.refresh(flow.snapshot().input.hostId);
  if (phase !== "waiting") return tell(flow);
  if (ask && connectedTo(flow)) return settle(flow, flow.recover(), false);
  waiting.set(flow, connectedTo(flow));
  tell(flow);
}

export interface CreateTrouble { message: string; action?: { label: string; onClick(): void }; /** Its agents can say more about it. */ agent?: true }
/** What a create that did not simply finish says, and what the person can do. Never a second create by itself. */
export function createTrouble(flow: RemoteCreateFlow): CreateTrouble | null {
  const { phase, steps, workspaceId, input: { hostId } } = flow.snapshot(), host = activeRemoteHostBridge()?.host(hostId), name = host?.name ?? "That computer";
  const again = { label: "Start over", onClick: () => dropCreate(flow) };
  if (phase === "failed") {
    const failed = Object.values(steps).find(step => step.status === "failed"), reason = failed?.status === "failed" ? failed.reason : undefined;
    return {
      ...(reason === "agent-unavailable" ? { message: `That agent can’t start on ${name} now.`, agent: true as const } : { message: refusalText(reason, name) }),
      ...(workspaceId && { action: { label: "Open workspace", onClick: () => { openCreated(flow); dropCreate(flow); } } }),
    };
  }
  if (phase === "interrupted" || phase === "unreadable") return { message: `${name} may have made the workspace. Look for it in the sidebar first.`, action: again };
  if (phase !== "waiting") return null;
  if (!host?.connected) return { message: `Waiting for ${name}. It may have made the workspace.` };
  const actions = flow.stepActions(steps.workspace.status === "uncertain" ? "workspace" : "chat");
  if (actions.includes("retry")) return { message: `${name} never got this.`, action: { label: "Try again", onClick: () => retryCreate(flow) } };
  return { message: `No answer came back. ${name} may have made the workspace.`, action: actions.includes("check-status") ? { label: "Check again", onClick: () => checkCreate(flow) } : again };
}
const toastOf = (flow: RemoteCreateFlow) => `remote-create:${flow.snapshot().input.chatId}`;
function tell(flow: RemoteCreateFlow): void {
  const trouble = createTrouble(flow);
  // Nothing has failed while the answer may still come. On its own page the line under the box says it, and stays.
  const here = shown === remoteDraftKey(firsts.get(flow)!.scope);
  if (trouble && !here) toast[flow.snapshot().phase === "failed" ? "error" : "info"](trouble.message, { id: toastOf(flow), ...(trouble.action && { action: trouble.action }) });
  changed();
}
onRemoteRouterChange(() => {
  for (const [flow, before] of [...waiting]) {
    const connected = connectedTo(flow);
    if (connected === before) continue;
    waiting.set(flow, connected);
    if (!connected) tell(flow);
    else {
      toast.dismiss(toastOf(flow));
      void settle(flow, flow.recover(), false);
    }
  }
});

export const checkCreate = (flow: RemoteCreateFlow) => void settle(flow, flow.recover(), false);
/** `chosen`: what is on screen now, for a chat that was refused. */
export function retryCreate(flow: RemoteCreateFlow, chosen?: { agentId: RemoteAgentProvider } & Pick<First, "choice" | "hold">): void {
  const first = firsts.get(flow)!;
  first.draft = createDrafts.get(first.scope) ?? NOTHING;
  if (chosen) Object.assign(first, { choice: chosen.choice, hold: chosen.hold });
  const { steps } = flow.snapshot();
  const step = (["workspace", "chat"] as const).find(name => steps[name].status === "uncertain");
  void settle(flow, step ? flow.retryStep(step) : flow.again({ title: titleOf(first.draft.text), ...(chosen && { agentId: chosen.agentId }) }));
}
/** The person looked, and goes on without it. */
export function dropCreate(flow: RemoteCreateFlow): void {
  toast.dismiss(toastOf(flow));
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
  firsts.get(flow)!.created();
  const { workspaceId, input: { hostId, chatId, empty } } = flow.snapshot(), { scope, draft, choice, hold } = firsts.get(flow)!;
  const bridge = activeRemoteHostBridge(), target = { hostId, workspaceId: workspaceId! };
  if (!bridge) return;
  // Its computer has named the workspace after the chat since the list was read.
  if (empty || flow.snapshot().input.title) void bridge.rows.refresh(hostId);
  const chatKey = remoteScopedId(target, chatId), made = empty ? remoteWorkspaceKey(target) : chatKey, destination = { kind: "workspace" as const, ...target };
  // The chat keeps the choice for what follows. The first message carries it too, in case this is lost.
  const { modeId, ...model } = choice;
  for (const [operation, change] of [...(modeId ? [["AGENT_SET_MODE", { modeId }] as const] : []), ...(model.modelId ? [["AGENT_SET_MODEL", model] as const] : [])])
    await bridge.operate(destination, operation, { chatId, ...change }).catch(() => undefined);
  const open = { label: "Open", onClick: () => void openRemoteWorkspace(made) };
  const { text } = draft, kept = bridge.takesFiles(hostId) && draft.files || [], files = kept.map(({ attachmentId, name, mimeType, size }) => ({ attachmentId, name, mimeType, size }));
  if (text.trim() || files.length) {
    const { drafts } = bridge.queues;
    drafts.set(chatKey, text, files);
    if (files.length) {
      createDrafts.move(scope, chatKey, kept);
      await drafts.load(chatKey).then(() => drafts.save(), () => undefined);
    }
    const sending = !hold && sendFromBox(drafts, chatKey, !!files.length, async () => {
      const there = !files.length || await sentFiles(remoteWorkspaceKey(target), boxContent("", files).attachments,
        why => void toast.error(why, { description: "The first message is still in the box of its chat.", action: open }));
      return !!there && bridge.queues.act(chatKey, { do: "save", operationId: crypto.randomUUID(), text: files.length ? text.trim() : text, ...(files.length && { files }), ...choice })
        .then(() => true, () => false);
    });
    // Its files can take a while. The box of the chat shows how far they are.
    if (!files.length) await sending;
  }
  const here = shown === remoteDraftKey(scope);
  // Create holds its text until the workspace takes its place.
  if (here) await openRemoteWorkspace(made).catch(() => false);
  if (!empty && JSON.stringify(createDrafts.get(scope)) === JSON.stringify(draft)) createDrafts.delete(scope);
  creates.abandon(scope);
  begun(scope);
  toast.dismiss(toastOf(flow));
  changed();
  if (!here) toast.success(`Workspace created on ${bridge.host(hostId)?.name ?? "that computer"}`, { action: open });
}
