import { remoteTurnNoticeText } from "../../../shared/remote-turn-notice";
import { REMOTE_REFUSAL_FALLBACK_TEXT, REMOTE_STRUCTURED_REFUSALS_VERSION } from "@zeros/protocol/remote-pairing";
import { remoteHostOperationPermission } from "@zeros/protocol/remote-host";
import { type RemoteAgentUpdate, remoteUpdateText, RemoteStopReasonSchema } from "@zeros/protocol/remote-agents";
import type { HostResult, RemoteHostEvent } from "../host/adapter";
import type { HostTranscriptEntry } from "../host/transcript";

// host.db keeps every event in full. Each session is sent the form its
// version takes, live, replayed, in a snapshot and in `messages.window`:
// - A session negotiated before structured refusals is sent fixed agent text
//   in place of a refusal, at the same cursor sequence and transcript seq.
// - A session that doesn't speak agent sessions is sent a provider update as
//   its reply text, or nothing at all, and a turn that failed or was
//   interrupted as cancelled. A session speaks them only once it announced
//   them with `session.capabilities` and the host accepted (the transport's
//   `Session.agentSessions`); no version number stands for them, since a
//   Relay session's own version 4 is the Relay protocol's.
// - Such a session is refused the operations and reads only agent sessions
//   have (the sign-ins), and `agents.list` rows reach it without `lastSignIn`.
// A left-out event or entry is skipped, as an event a controller can't see
// is: cursor sequences and transcript seqs only grow, with gaps allowed.

/** Whether a device-key session takes structured refusals; fixture sessions are the same build's test harness, so they do. */
export function speaksStructuredRefusals(admission: "fixture" | "device", version: number): boolean {
  return admission === "fixture" || version >= REMOTE_STRUCTURED_REFUSALS_VERSION;
}

/** An ending as a session without agent sessions knows it: only a completed turn stays one. */
function earlierStopReason(stopReason: string): "end_turn" | "cancelled" {
  return stopReason === "end_turn" ? "end_turn" : "cancelled";
}

/** The forms of a request that only some apps know. */
export interface RequestForms {
  publishRequests?: boolean; questions?: boolean;
  /** It leaves out what somebody took back, once it hears of it. */
  chatRewinds?: boolean;
  interruptions?: boolean;
  /** Whether this app knows the choices of a request, and its person may take more than once here. */
  permissionOptions?: (workspaceId: string) => boolean;
}

/**
 * A request as this session's app knows it: without a pull request it can't sign for, whose Allow the host refuses,
 * without choices, which leaves yes and no for once, and a question by its text alone. Null for several questions, which
 * have no such text.
 */
function requestForSession<T extends object>(request: T, forms: RequestForms): T | null {
  if ("publish" in request && !forms.publishRequests) {
    const { publish: _publish, ...earlier } = request;
    return earlier as T;
  }
  if ("options" in request && !forms.permissionOptions?.((request as unknown as { workspaceId: string }).workspaceId)) {
    const { options: _options, ...earlier } = request;
    return earlier as T;
  }
  if ("questions" in request && !forms.questions) {
    const { questions, ...earlier } = request;
    return (questions as unknown[]).length > 1 ? null : earlier as T;
  }
  return request;
}
export function requestsForSession(result: HostResult, forms: RequestForms): HostResult {
  const requests = result.ok && (result.result as { requests?: unknown }).requests;
  return result.ok && Array.isArray(requests)
    ? { ...result, result: { ...result.result as object, requests: (requests as object[]).flatMap(request => requestForSession(request, forms) ?? []) } } : result;
}

// Text-only apps concatenate all the pieces of a turn.
function earlierText(turnId: string, update: RemoteAgentUpdate) {
  const notice = remoteTurnNoticeText(turnId, update);
  return notice === null ? remoteUpdateText(update) : "\n\n" + notice;
}

export function eventForSession(event: RemoteHostEvent, structured: boolean, agentSessions: boolean, authority = false, forms: RequestForms = {}): RemoteHostEvent | null {
  if (event.kind === "done" && (!agentSessions || !forms.interruptions)) {
    const { interruption: _, ...earlier } = event;
    return agentSessions ? earlier : { ...earlier, stopReason: earlierStopReason(event.stopReason) };
  }
  if (event.kind === "permission" || event.kind === "question") return requestForSession(event, forms);
  if (!authority && (event.kind === "message" || event.kind === "queue")) return null;
  if (event.kind === "rewound" && !forms.chatRewinds) return null;
  if (!agentSessions) {
    if (event.kind === "update") {
      const text = earlierText(event.turnId, event.update);
      return text === null ? null : { kind: "text", workspaceId: event.workspaceId, chatId: event.chatId, turnId: event.turnId, text };
    }
  }
  if (structured || event.kind !== "refused") return event;
  return { kind: "text", workspaceId: event.workspaceId, chatId: event.chatId, turnId: event.turnId, text: REMOTE_REFUSAL_FALLBACK_TEXT };
}

export function entryForSession(entry: HostTranscriptEntry, structured: boolean, agentSessions: boolean, authority = false, interruptions = false): HostTranscriptEntry | null {
  if (entry.kind === "done" && (!agentSessions || !interruptions)) {
    const { interruption: _, ...earlier } = entry;
    entry = earlier;
  }
  if (!authority && entry.kind === "user") {
    const { sender: _sender, ...earlier } = entry;
    return earlier;
  }
  if (!agentSessions) {
    if (entry.kind === "update") {
      const text = earlierText(entry.turnId, entry.update);
      return text === null ? null : { seq: entry.seq, turnId: entry.turnId, kind: "text", text, recordedAt: entry.recordedAt };
    }
    if (entry.kind === "done") return { ...entry, stopReason: earlierStopReason(entry.stopReason) };
  } else if (entry.kind === "done" && !RemoteStopReasonSchema.safeParse(entry.stopReason).success) {
    return { ...entry, stopReason: "cancelled" };
  }
  if (structured || entry.kind !== "refused") return entry;
  return { seq: entry.seq, turnId: entry.turnId, kind: "text", text: REMOTE_REFUSAL_FALLBACK_TEXT, recordedAt: entry.recordedAt };
}

type WithEntries = { entries: HostTranscriptEntry[] };
const entriesFor = <T extends WithEntries>(window: T, structured: boolean, agentSessions: boolean, authority: boolean, interruptions: boolean): T =>
  ({ ...window, entries: window.entries.flatMap(entry => entryForSession(entry, structured, agentSessions, authority, interruptions) ?? []) });

export function snapshotForSession(result: object, structured: boolean, agentSessions: boolean, authority = false, focused?: ReadonlySet<string>, interruptions = false): object {
  const transcripts = (result as { transcripts?: unknown }).transcripts;
  if (!Array.isArray(transcripts)) return result;
  return { ...result, transcripts: transcripts.map((window: WithEntries & { workspaceId: string; chatId: string }) => {
    if (!focused || focused.has(window.workspaceId + "/" + window.chatId)) return entriesFor(window, structured, agentSessions, authority, interruptions);
    // Keep prompts, completions and the identity of a still-running turn for notices and sidebar activity.
    const entries: HostTranscriptEntry[] = window.entries.filter(e => e.kind !== "text" && e.kind !== "update");
    const last = window.entries.at(-1);
    if (last && (last.kind === "text" || last.kind === "update") && entries.at(-1)?.turnId !== last.turnId)
      entries.push({ kind: "text", seq: last.seq, turnId: last.turnId, recordedAt: last.recordedAt, text: "" });
    return entriesFor({ ...window, entries }, structured, agentSessions, authority, interruptions);
  }) };
}

const operationOf = (request: unknown) => (request as { operation?: unknown } | null)?.operation;

/** Operations and reads only a session that speaks agent sessions may send. */
const AGENT_SESSION_OPERATIONS: ReadonlySet<unknown> = new Set([
  "AGENT_SIGN_IN", "AGENT_SIGN_IN_LINK", "AGENT_SIGN_IN_CANCEL", "agents.signIn", "AGENT_SET_MODE", "AGENT_SET_MODEL",
  "AGENT_COMPACT", "AGENT_STOP_BACKGROUND_TASK", "AGENT_BACKGROUND_TASK_OUTPUT",
]);

/** The refusal a session gets for an operation or read it doesn't speak, before the host sees it; null to go ahead. */
export function operationForSession(request: unknown, agentSessions: boolean, repositoryPreparation = false, authority = false): HostResult | null {
  const operation = operationOf(request);
  if (!authority && ["AGENT_UNQUEUE", "AGENT_RESUME_QUEUE", "AGENT_STEER", "chats.queue", "chats.attach", "chats.detach", "chats.attachments", "chats.attachment", "workspace.share", "workspace.access"].includes(String(operation)))
    return { ok: false, reason: "not-available" };
  const permission = typeof operation === "string" ? remoteHostOperationPermission(operation) : undefined;
  const spoken = (agentSessions || (!AGENT_SESSION_OPERATIONS.has(operation) && permission !== "manage-agents")) &&
    (repositoryPreparation || permission !== "prepare-repository");
  return spoken ? null : { ok: false, reason: "not-available" };
}

/** Fields of an `agents.list` row that only agent sessions know. */
/** What an app from before `agent-modes` can ask for. It refuses to send any other. */
const EARLIER_MODES: ReadonlySet<string> = new Set(["default", "plan", "ask", "read-only"]);

function rowForSession(row: Record<string, unknown>, agentSessions: boolean, agentModes: boolean): Record<string, unknown> {
  const { lastSignIn, startModeId, permissionModes, ...earlier } = row;
  const modes = permissionModes as { id: string }[] | undefined, known = agentModes ? modes : modes?.filter(mode => EARLIER_MODES.has(mode.id));
  return { ...earlier, ...(agentSessions && lastSignIn !== undefined && { lastSignIn }), ...(agentModes && startModeId !== undefined && { startModeId }),
    // The first is the one that asks: without it there would be no way back to it.
    ...(known?.length && known[0] === modes![0] && { permissionModes: known }) };
}

/** `messages.window` carries transcript entries, and `agents.list` rows may carry agent-session fields. */
export function readForSession(request: unknown, result: HostResult, structured: boolean, agentSessions: boolean, authority = false, agentModes = false, interruptions = false): HostResult {
  if (!result.ok) return result;
  const operation = operationOf(request);
  if (operation === "agents.list") {
    const list = result.result as { agents?: unknown };
    if (!Array.isArray(list?.agents)) return result;
    return { ...result, result: { ...list, agents: (list.agents as Record<string, unknown>[]).map(row => rowForSession(row, agentSessions, agentModes)) } };
  }
  if (operation === "messages.search" && !authority) {
    const search = result.result as { hits: { sender?: unknown }[] };
    return { ...result, result: { ...search, hits: search.hits.map(({ sender: _sender, ...hit }) => hit) } };
  }
  if (operation !== "messages.window") return result;
  return { ...result, result: entriesFor(result.result as WithEntries, structured, agentSessions, authority, interruptions) };
}

/** An earlier app may encounter a receipt made by a newer session on the same pairing. */
export function resultForSession(request: unknown, reply: HostResult, authority: boolean, status = false): HostResult {
  if (authority || !reply.ok || operationOf(request) !== "AGENT_PROMPT") return reply;
  const result = reply.result as { state?: string; result?: unknown };
  const prompt = (status ? result.result : result) as { state?: string; turnId?: string } | undefined;
  if (prompt?.state === "queued") return { ok: false, reason: "outcome-unknown" };
  if (prompt?.state !== "started") return reply;
  const earlier = { turnId: prompt.turnId };
  return { ...reply, result: status ? { ...result, result: earlier } : earlier };
}
