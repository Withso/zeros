import { isDirectReadFrame } from "@zeros/protocol/cloud-v2-reads";
import { createMessageId } from "@zeros/protocol/messages";
import {
  CLOUD_READ_CLOSED_EVENT,
  MAC_DIRECT_READ_OPS,
  type CloudReadClosedEvent,
  type CloudReadDialReply,
  type CloudReadRequestReply,
} from "../../../../shared/cloud-reads";
import { isElectron, nativeInvoke, nativeListen } from "../runtime";
import type { WireRecord } from "./cloud-runtime-wire";
import type { BridgeMessage } from "./messages";

type RequestOptions = number | { timeoutMs?: number; signal?: AbortSignal };
export interface CloudReadRoute {
  workspaceId: string;
  /** The native frame the relay would carry (after cloudOutgoing), without its id. */
  native: WireRecord;
  options: RequestOptions;
  /** The relay peer's engine instance while it is connected: a direct reply must come from the same worker run. */
  relayInstanceId: string | undefined;
  /** This workspace may dial and keep its socket (selected, visible, running, readable): its revision, else undefined. */
  dialRevision: string | undefined;
  relay(): Promise<BridgeMessage>;
}

/** Open read sockets by workspace id, as their worker instance. */
const open = new Map<string, string>();
const dialing = new Set<string>();
/** After main refuses a dial (it holds the workspace for at least this long), reads skip asking it again. */
const quietUntil = new Map<string, number>();
const QUIET_AFTER_REFUSAL_MS = 60_000;
let listening: Promise<void> | null = null;
let relayed = 0;
let relayedFlush: ReturnType<typeof setTimeout> | undefined;
const RELAYED_FLUSH_MS = 10_000;

function listen(): void {
  listening ??= nativeListen<CloudReadClosedEvent>(CLOUD_READ_CLOSED_EVENT, event => {
    if (typeof event?.workspaceId === "string") open.delete(event.workspaceId);
  }).then(() => undefined, () => { listening = null; });
}

function countRelayed(): void {
  relayed++;
  relayedFlush ??= setTimeout(() => {
    relayedFlush = undefined;
    const count = relayed; relayed = 0;
    if (count) void nativeInvoke("cloud_read_relayed", { count }).catch(() => {});
  }, RELAYED_FLUSH_MS);
}

function dial(workspaceId: string, revision: string): void {
  if (dialing.has(workspaceId) || open.has(workspaceId) || Date.now() < (quietUntil.get(workspaceId) ?? 0)) return;
  dialing.add(workspaceId);
  listen();
  const refused = () => { quietUntil.set(workspaceId, Date.now() + QUIET_AFTER_REFUSAL_MS); };
  void nativeInvoke<CloudReadDialReply>("cloud_read_dial", { workspaceId, revision })
    .then(reply => {
      if (reply?.open === true && typeof reply.instanceId === "string") { quietUntil.delete(workspaceId); open.set(workspaceId, reply.instanceId); }
      else refused();
    }, refused)
    .finally(() => dialing.delete(workspaceId));
}

/** After a direct read times out unanswered, the workspace reads over the relay this long, past main's stall probe
 * (5 s + 3 s), so a socket that went silent is not chosen again before main has ended it. */
const QUIET_AFTER_TIMEOUT_MS = 10_000;
const aborted = (type: string) => Object.assign(new Error(`Request aborted: ${type}`), { code: "REQUEST_ABORTED" });

/** The direct leg within the caller's budget. A timeout answers "relay" (the caller's read is resent there once); an
 * abort rejects as the relay would. Either way main forgets the request, so a late reply is never delivered. */
function directReply(workspaceId: string, request: Promise<CloudReadRequestReply>, id: string, options: RequestOptions,
  type: string): Promise<CloudReadRequestReply | "timeout"> {
  const timeoutMs = typeof options === "number" ? options : options.timeoutMs ?? 5000;
  const signal = typeof options === "number" ? undefined : options.signal;
  const cancel = () => { void nativeInvoke("cloud_read_cancel", { workspaceId, id }).catch(() => {}); };
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const abort = () => { done(); cancel(); reject(aborted(type)); };
    const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); };
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) timer = setTimeout(() => { done(); cancel(); resolve("timeout"); }, timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    request.then(reply => { done(); resolve(reply); }, () => { done(); resolve({ relay: "closed" }); });
  });
}

/** The one place a cloud workspace request may skip the relay: a file or Git read, while this workspace's read socket
 * is open to the relay peer's worker run. Otherwise, and whenever the socket refuses, closes or stays silent past the
 * caller's timeout, the relay carries it exactly as before; each request goes to each carrier at most once, and only
 * one reply is delivered. A read never waits for a dial: the first one after idle goes over the relay while the
 * socket opens. */
export async function routeCloudRead(route: CloudReadRoute): Promise<BridgeMessage> {
  const { workspaceId, native } = route;
  if (!isElectron() || native.type !== "WORKSPACE_REQUEST" || !MAC_DIRECT_READ_OPS.has(String(native.op)) ||
      !isDirectReadFrame({ ...native, id: "probe" })) return route.relay();
  const instanceId = open.get(workspaceId);
  if (instanceId && route.relayInstanceId === instanceId) {
    const signal = typeof route.options === "number" ? undefined : route.options.signal;
    if (signal?.aborted) throw aborted(String(native.type));
    const frame = { source: "browser", timestamp: Date.now(), ...native, id: createMessageId() };
    const reply = await directReply(workspaceId, nativeInvoke<CloudReadRequestReply>("cloud_read_request",
      { workspaceId, instanceId, frame, keep: route.dialRevision !== undefined }), frame.id, route.options, String(native.type));
    if (reply !== "timeout" && "frame" in reply && reply.frame && typeof reply.frame === "object") return reply.frame as unknown as BridgeMessage;
    const reason = reply === "timeout" ? "timeout" : "relay" in reply ? reply.relay : "closed";
    if (reason !== "refused" && reason !== "invalid" && open.get(workspaceId) === instanceId) open.delete(workspaceId);
    if (reason === "timeout") quietUntil.set(workspaceId, Date.now() + QUIET_AFTER_TIMEOUT_MS);
  }
  countRelayed();
  if (route.dialRevision !== undefined) dial(workspaceId, route.dialRevision);
  return route.relay();
}

export function resetDirectReadsForTests(): void {
  open.clear(); dialing.clear(); quietUntil.clear(); listening = null; relayed = 0;
  clearTimeout(relayedFlush); relayedFlush = undefined;
}
