import { createMessageId } from "@zeros/protocol/messages";
import {
  CLOUD_TERMINAL_FRAME_EVENT,
  CLOUD_TERMINAL_RECONNECTED_EVENT,
  type CloudTerminalFrameEvent,
  type CloudTerminalReconnectedEvent,
} from "../../../../shared/cloud-terminal";
import { recordCloudFileEdit } from "../../state/cloud-file-edit-activity";
import { cloudWorkspaceDocument } from "../../state/cloud-workspace-catalog";
import { isElectron, nativeInvoke, nativeListen } from "../runtime";
import { cloudIncoming, cloudOutgoing, type CloudRuntimeScope, type WireRecord } from "./cloud-runtime-wire";
import { cloudWorkspaceKey, parseCloudWorkspaceKey } from "./cloud-workspace-key";
import { isRemoteDestinationValue } from "@zeros/protocol/remote-host";
import type { RuntimeClient } from "./ws-client";

/** The workspace client's connected cloud peer, for translating PTY frames as the relay does. */
interface CloudTerminalPeers {
  cloudTerminalScope(folder: string): CloudRuntimeScope | undefined;
  cloudEngineInstanceId(folder: string): string | undefined;
}
interface DirectSession { workspaceId: string; scope: CloudRuntimeScope; native: string }
type Transport = DirectSession | "relay";
/** `PTY_EXIT`: it refuses that create. */
type Created = WireRecord & { type: "PTY_CREATED" | "PTY_EXIT"; sessionId: string };

/** Each cloud terminal's transport, chosen at its first create in this renderer and kept until its shell exits:
 * a live pty never moves between the direct socket and the relay. */
const transports = new Map<string, Promise<Transport>>();
const direct = new Map<string, DirectSession>();
const byNative = new Map<string, string>();
const creates = new Map<string, { sessionId: string; settle(frame: Created | null): void }>();
const dataHandlers = new Set<(frame: WireRecord) => void>();
const exitHandlers = new Set<(frame: WireRecord) => void>();
const reconnectHandlers = new Set<(workspaceId: string) => void>();
let listening: Promise<void> | null = null;

const nativeKey = (workspaceId: string, native: string) => `${workspaceId}\u0000${native}`;
const peers = (bridge: RuntimeClient): CloudTerminalPeers | null => {
  const candidate = bridge as unknown as Partial<CloudTerminalPeers>;
  return typeof candidate.cloudTerminalScope === "function" && typeof candidate.cloudEngineInstanceId === "function"
    ? candidate as CloudTerminalPeers : null;
};

function listen(): Promise<void> {
  listening ??= Promise.all([
    nativeListen<CloudTerminalFrameEvent>(CLOUD_TERMINAL_FRAME_EVENT, receive),
    nativeListen<CloudTerminalReconnectedEvent>(CLOUD_TERMINAL_RECONNECTED_EVENT, event => {
      if (typeof event?.workspaceId === "string") for (const handler of reconnectHandlers) handler(event.workspaceId);
    }),
  ]).then(() => undefined);
  return listening;
}

function receive(event: CloudTerminalFrameEvent): void {
  if (!event || typeof event.workspaceId !== "string" || !event.frame || typeof event.frame.sessionId !== "string") return;
  const sessionId = byNative.get(nativeKey(event.workspaceId, event.frame.sessionId));
  const session = sessionId ? direct.get(sessionId) : undefined;
  if (!sessionId || !session) return;
  let frame: WireRecord;
  try { frame = cloudIncoming(session.scope, event.frame); } catch { return; }
  if (frame.sessionId !== sessionId) return;
  if (frame.type === "PTY_CREATED") {
    const create = typeof frame.requestId === "string" ? creates.get(frame.requestId) : undefined;
    if (create?.sessionId === sessionId) create.settle(frame as Created);
  } else if (frame.type === "PTY_DATA") {
    for (const handler of dataHandlers) handler(frame);
  } else if (frame.type === "PTY_EXIT") {
    // A refused create answers with an exit and no PTY_CREATED.
    const refused = typeof frame.requestId === "string";
    for (const [id, create] of creates) if (create.sessionId === sessionId && (!refused || id === frame.requestId)) create.settle(refused ? frame as Created : null);
    forget(sessionId);
    if (!refused) for (const handler of exitHandlers) handler(frame);
  }
}

function forget(sessionId: string): void {
  const session = direct.get(sessionId);
  transports.delete(sessionId);
  if (!session) return;
  direct.delete(sessionId);
  byNative.delete(nativeKey(session.workspaceId, session.native));
  void nativeInvoke("cloud_terminal_detach", { workspaceId: session.workspaceId, sessionId: session.native }).catch(() => {});
}

async function choose(bridge: RuntimeClient, args: DirectPtyCreateArgs): Promise<Transport> {
  // One-shot and sign-in terminals keep the relay: their shells end with the client that opened them.
  if (!isElectron() || args.ephemeral || args.loginProvider) return "relay";
  // Never open a direct socket for an identity that belongs to a remote host.
  if (isRemoteDestinationValue(args.cwd) || isRemoteDestinationValue(args.sessionId)) return "relay";
  const target = parseCloudWorkspaceKey(args.cwd), cloud = peers(bridge);
  const scope = target && cloud?.cloudTerminalScope(args.cwd);
  if (!target || !scope) return "relay";
  let native: unknown;
  try { native = cloudOutgoing(scope, { sessionId: args.sessionId }).sessionId; } catch { return "relay"; }
  if (typeof native !== "string") return "relay";
  // A refusal that holds "until the workspace changes" is keyed by this.
  const revision = `${cloudWorkspaceDocument(target)?.updatedAt ?? ""}|${cloud!.cloudEngineInstanceId(args.cwd) ?? ""}`.slice(0, 128);
  try {
    await listen();
    const reply = await nativeInvoke<{ direct?: unknown }>("cloud_terminal_open",
      { workspaceId: target.workspaceId, sessionId: native, revision });
    if (reply?.direct !== true) return "relay";
  } catch { return "relay"; }
  const session = { workspaceId: target.workspaceId, scope, native };
  direct.set(args.sessionId, session);
  byNative.set(nativeKey(target.workspaceId, native), args.sessionId);
  return session;
}

function transport(bridge: RuntimeClient, args: DirectPtyCreateArgs): Promise<Transport> {
  let chosen = transports.get(args.sessionId);
  if (!chosen) {
    chosen = choose(bridge, args);
    transports.set(args.sessionId, chosen);
  }
  return chosen;
}

/** A person's key or command, not the terminal's own answer to a query. The worker and the relay read it the same way. */
const byPerson = (message: WireRecord): boolean => message.type === "PTY_WRITE" ? !!message.data && message.inputSource !== "auto"
  : message.type === "PTY_CREATE" && !!message.command && "run" in (message.command as object);

function sendDirect(session: DirectSession, message: WireRecord): Promise<boolean> {
  // A direct frame passes no relay that could mark the person, so the app does, with their own sign-in.
  if (byPerson(message)) void recordCloudFileEdit(cloudWorkspaceKey(session.scope));
  let frame: WireRecord;
  try { frame = cloudOutgoing(session.scope, { source: "browser", timestamp: Date.now(), ...message, id: message.id ?? createMessageId() }); }
  catch { return Promise.resolve(false); }
  return nativeInvoke<boolean>("cloud_terminal_send", { workspaceId: session.workspaceId, frame }).then(sent => sent === true, () => false);
}

export interface DirectPtyCreateArgs {
  sessionId: string; cwd: string; cols: number; rows: number;
  ephemeral?: boolean; loginProvider?: "claude" | "codex"; restore?: boolean;
  resumeFrom?: { outputStream: string; outputOffset: number };
  scrollbackBytes?: number;
  show?: true;
  command?: { run: string } | { attach: true };
}

/** A cloud terminal's create on its own transport: the worker's PTY_CREATED (null when unanswered, or its refusal), or
 * "relay" for the caller's relay request. `signal`: nobody waits for a new one any more, so it is never sent. */
export async function directPtyCreate(bridge: RuntimeClient, args: DirectPtyCreateArgs, timeoutMs: number, signal?: AbortSignal): Promise<Created | null | "relay"> {
  const session = await transport(bridge, args);
  if (signal?.aborted) {
    forget(args.sessionId);
    return null;
  }
  if (session === "relay") return "relay";
  const id = createMessageId();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reply = new Promise<Created | null>(resolve => {
    creates.set(id, { sessionId: args.sessionId, settle: resolve });
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  const sent = await sendDirect(session, { type: "PTY_CREATE", id, sessionId: args.sessionId, cwd: args.cwd, cols: args.cols, rows: args.rows,
    ...(args.restore ? { restore: true } : {}),
    ...(args.scrollbackBytes === undefined ? {} : { scrollbackBytes: args.scrollbackBytes }),
    ...(args.command || args.show ? { command: args.command ?? { show: true } } : {}),
    ...(args.resumeFrom ? { outputStream: args.resumeFrom.outputStream, outputOffset: args.resumeFrom.outputOffset } : {}) });
  if (!sent) creates.get(id)?.settle(null);
  try { return await reply; }
  finally { clearTimeout(timer); creates.delete(id); }
}

/** Sends a write or resize on a direct terminal's socket; false when the terminal uses the relay. */
export function directPtySend(message: WireRecord & { type: "PTY_WRITE" | "PTY_RESIZE"; sessionId: string }): boolean {
  const session = direct.get(message.sessionId);
  if (!session) return false;
  void sendDirect(session, message);
  return true;
}

/** Ends a direct terminal, or with `stop` its command. Null for one on the relay, whose next create may choose again. False
 * when its socket sleeps or is being dialed again: the relay reaches the same machine, so the caller says it there. */
export function directPtyKill(message: { type: "PTY_KILL"; sessionId: string; stop?: true }): Promise<boolean> | null {
  const session = direct.get(message.sessionId);
  if (!session) {
    if (!message.stop) transports.delete(message.sessionId);
    return null;
  }
  return sendDirect(session, message).then(sent => {
    if (!sent && !message.stop) forget(message.sessionId);
    return sent;
  });
}

export function isDirectPty(sessionId: string): boolean { return direct.has(sessionId); }

export function subscribeDirectPtyData(handler: (frame: WireRecord) => void): () => void {
  dataHandlers.add(handler);
  return () => { dataHandlers.delete(handler); };
}
export function subscribeDirectPtyExit(handler: (frame: WireRecord) => void): () => void {
  exitHandlers.add(handler);
  return () => { exitHandlers.delete(handler); };
}

/** The direct socket for this cloud folder's workspace came back after a drop: its terminals reattach. */
export function onDirectPtyReconnected(folder: string, handler: () => void): () => void {
  const target = parseCloudWorkspaceKey(folder);
  if (!target || !isElectron()) return () => {};
  const listener = (workspaceId: string) => { if (workspaceId === target.workspaceId) handler(); };
  reconnectHandlers.add(listener);
  void listen();
  return () => { reconnectHandlers.delete(listener); };
}

/** Shown terminal views per cloud workspace, and what main last heard. Main renews a workspace's direct terminal grant
 * only while it is shown; changes in one turn (a tab handing over to another) send at most one update. */
const views = new Map<string, { mounted: number; shown: number }>();
const toldMain = new Map<string, boolean>();
let viewsQueued = false;

function tellMainViews(): void {
  viewsQueued = false;
  for (const [workspaceId, count] of [...views]) {
    const viewing = count.shown > 0;
    if (toldMain.get(workspaceId) !== viewing) void nativeInvoke("cloud_terminal_views", { workspaceId, viewing }).catch(() => {});
    toldMain.set(workspaceId, viewing);
    if (count.mounted === 0) { views.delete(workspaceId); toldMain.delete(workspaceId); }
  }
}

/** A terminal view of this folder is mounted, shown or not; the disposer unmounts it. */
export function watchCloudTerminalView(folder: string, shown: boolean): () => void {
  const target = parseCloudWorkspaceKey(folder);
  if (!target || !isElectron()) return () => {};
  const workspaceId = target.workspaceId;
  const change = (by: number) => {
    const count = views.get(workspaceId) ?? { mounted: 0, shown: 0 };
    views.set(workspaceId, { mounted: count.mounted + by, shown: count.shown + (shown ? by : 0) });
    if (!viewsQueued) { viewsQueued = true; queueMicrotask(tellMainViews); }
  };
  change(1);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    change(-1);
  };
}

export function resetDirectTerminalsForTests(): void {
  views.clear(); toldMain.clear(); viewsQueued = false;
  transports.clear(); direct.clear(); byNative.clear(); creates.clear();
  dataHandlers.clear(); exitHandlers.clear(); reconnectHandlers.clear(); listening = null;
}
