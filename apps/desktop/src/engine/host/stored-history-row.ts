import { decodeStoredAgentMessage, readQuestionStamp, type AgentMessage } from "@zeros/protocol/agent-messages";
import { REMOTE_TRANSCRIPT_ENTRY_MAX_BYTES, RemoteToolKindSchema } from "@zeros/protocol/remote-agents";
import type { RemoteSender } from "@zeros/protocol/remote-authority";
import { RemoteHistoryRowSchema, type RemoteHistoryMessage, type RemoteHistoryRow } from "@zeros/protocol/remote-history";
import type { PersistedMessageRow } from "../db/messages";
import { clipped, remoteToolUpdate, type HostPathRoots } from "./agent-updates";
import { bounded, hostPathProjector } from "./permission-text";
import type { CredentialTripwire } from "./credential-tripwire";

export type HistoryProtection = Pick<CredentialTripwire, "refresh" | "scan">;

function display(m: AgentMessage, roots: HostPathRoots): RemoteHistoryMessage {
  const turnId = m.turnId;
  const note = (value: string) => clipped(hostPathProjector(roots)(value), 4096);
  switch (m.kind) {
    case "text":
      return { kind: m.kind, turnId, role: m.role, text: m.redacted || m.retracted ? "" : m.text,
        attachments: m.redacted || m.retracted ? undefined : m.attachments?.slice(0, 64).map(({ name, kind }) => ({
          kind, name: bounded(name.split(/[\\/]/).at(-1)?.replace(/[:\p{Cc}]/gu, "_") || "Attachment", 1024),
        })),
        phase: m.phase, display: m.display, updatedAt: m.updatedAt, durationMs: m.durationMs,
        steeredTurnId: m.steeredTurnId, redacted: m.redacted, retracted: m.retracted, parentToolId: m.parentToolId };
    case "thinking":
      return { kind: m.kind, turnId, text: m.redacted ? "" : m.text, redacted: m.redacted, durationMs: m.durationMs };
    case "tool": {
      // Live events have shorter ids. Only use their display fields and retain the original id for history.
      const live = remoteToolUpdate({ sessionUpdate: "tool_call", toolCallId: m.toolCallId.slice(0, 128), title: m.title,
        kind: RemoteToolKindSchema.safeParse(m.toolKind).data, status: m.status,
        locations: m.locations, content: m.resultRetracted ? undefined : m.content, rawInput: m.rawInput,
      }, roots, { running: m.status === "pending" || m.status === "in_progress" });
      if (live?.sessionUpdate !== "tool_call") return { kind: "omitted", turnId };
      // A paired Mac shares saved rows, without the cancellation event.
      // Keep the command limited to the same projected title as a live row.
      if (live.kind === "execute" && m.status === "completed" && !m.resultRetracted &&
          (m.rawOutput as { _zerosToolCompletion?: unknown } | null)?._zerosToolCompletion === "stopped") {
        live.content = [{ type: "text", text: live.title }];
        live.title = "Stopped";
      }
      const stamp = m.resultRetracted ? null : readQuestionStamp(m.rawOutput);
      return { kind: m.kind, turnId, title: live.title, toolCallId: m.toolCallId, toolKind: live.kind,
        status: m.status, display: m.display, parentToolId: m.parentToolId, updatedAt: m.updatedAt, settledAt: m.settledAt,
        locations: live.locations?.filter(item => !item.path.startsWith("~/") && !/^[a-z][a-z0-9+.-]*:/i.test(item.path)),
        content: live.content?.filter(item => item.type === "text" || (!item.path.startsWith("~/") && !/^[a-z][a-z0-9+.-]*:/i.test(item.path))), todos: live.todos,
        questionStamp: stamp ? { outcome: stamp.outcome, summary: stamp.summary,
          answers: stamp.answers?.map(({ prompt, value }) => ({ prompt, value })) } : undefined };
    }
    case "mode_switch":
      return { kind: m.kind, turnId, axis: m.axis, from: m.from, to: m.to, source: m.source, reason: m.reason && note(m.reason) };
    case "subagent":
      return { kind: m.kind, turnId, marker: m.marker, subagentId: m.subagentId, parentToolId: m.parentToolId,
        description: m.description && note(m.description), summary: m.summary && note(m.summary) };
    case "error_notice":
      return { kind: m.kind, turnId, severity: m.severity, message: note(m.message), recoverable: m.recoverable };
    default: return { kind: "omitted", turnId };
  }
}

function matched(value: unknown, wire: HistoryProtection): boolean {
  if (typeof value === "string") return !!wire.scan(value);
  return !!value && typeof value === "object" && Object.values(value).some(child => matched(child, wire));
}

/** `operation` is the message that opened it, `turnId` what its events call it, and `sender` the device that sent it. */
export interface RunningTurn { operation: string; turnId: string; sender?: RemoteSender }

/** The prompts of the turn that runs carry its events' id, which is how a device knows they belong together. The one that opened it
 * names its sender, which is how a device knows that the turn ends here when nobody answers. */
function ofTurn(message: RemoteHistoryMessage, msgId: string, running: RunningTurn | undefined): RemoteHistoryMessage {
  if (!running || !(message.kind === "text" && message.role === "user" || message.kind === "omitted" && message.userTurn)) return message;
  if ((message.steeredTurnId ?? msgId) !== running.operation) return message;
  return { ...message, turnId: running.turnId, ...(running.sender && message.kind === "text" && !message.steeredTurnId && { sender: running.sender }) };
}

export function projectHistoryRow(row: PersistedMessageRow, roots: HostPathRoots & { running?: RunningTurn }, wire: HistoryProtection,
  interruption?: (operation: string) => string | undefined): RemoteHistoryRow {
  const { msgId, ord, createdAt } = row;
  if (wire.scan(msgId)) throw new Error("Unsafe message id");
  const m = decodeStoredAgentMessage(row, "local");
  const message = ofTurn(display(m, roots), msgId, roots.running);
  if (message.kind === "text" && message.role === "user" && !message.steeredTurnId) {
    const reason = interruption?.(msgId);
    if (reason) message.interruption = reason;
  }
  if (message.kind === "text" || message.kind === "thinking") {
    // The limit counts encoded bytes, including JSON escaping, while clipped counts UTF-16 units.
    const text = message.text;
    const available = REMOTE_TRANSCRIPT_ENTRY_MAX_BYTES - Buffer.byteLength(JSON.stringify({
      msgId, ord, createdAt, message: { ...message, text: "" },
    }));
    let limit = Math.max(0, Math.min(text.length, available));
    while (limit > 64 && Buffer.byteLength(JSON.stringify(message.text)) - 2 > available) {
      message.text = clipped(text, limit);
      limit = Math.floor(limit * 0.8);
    }
  }
  const parsed = RemoteHistoryRowSchema.safeParse({ msgId, ord, createdAt, message });
  if (parsed.success && parsed.data.message.kind !== "omitted" && !matched(parsed.data.message, wire)) return parsed.data;
  const user = m.kind === "text" && m.role === "user" ? m : m.kind === "unknown" ? m.userTurn : undefined;
  const omitted = { kind: "omitted" as const, ...(user && { userTurn: true as const }) };
  const fallback = RemoteHistoryRowSchema.safeParse({ msgId, ord, createdAt,
    message: ofTurn({ ...omitted, turnId: m.turnId, steeredTurnId: user?.steeredTurnId }, msgId, roots.running) });
  return fallback.success && !matched(fallback.data.message, wire) ? fallback.data : { msgId, ord, createdAt, message: ofTurn(omitted, msgId, roots.running) };
}
