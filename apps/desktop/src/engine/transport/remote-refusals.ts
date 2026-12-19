import { REMOTE_REFUSAL_FALLBACK_TEXT, REMOTE_STRUCTURED_REFUSALS_VERSION } from "@zeros/protocol/remote-pairing";
import { remoteUpdateText, RemoteStopReasonSchema } from "@zeros/protocol/remote-agents";
import type { HostResult, RemoteHostEvent } from "../host/adapter";
import type { HostTranscriptEntry } from "../host/transcript";

// host.db keeps every event in full. Each session is sent the form its
// version takes, live, replayed, in a snapshot and in `messages.window`:
// - A session negotiated before structured refusals is sent fixed agent text
//   in place of a refusal, at the same cursor sequence and transcript seq.
// - A session that doesn't speak agent sessions (version 4) is sent a
//   provider update as its reply text, or nothing at all, and a turn that
//   failed or was interrupted as cancelled. No session negotiates agent
//   sessions yet: the change that does passes `agentSessions` per session,
//   from an explicit capability the controller announces and the host
//   accepts. It must never be derived from a version number such as
//   `version >= 4`: a Relay session's own version 4 is the Relay protocol's.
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

export function eventForSession(event: RemoteHostEvent, structured: boolean, agentSessions = false): RemoteHostEvent | null {
  if (!agentSessions) {
    if (event.kind === "update") {
      const text = remoteUpdateText(event.update);
      return text === null ? null : { kind: "text", workspaceId: event.workspaceId, chatId: event.chatId, turnId: event.turnId, text };
    }
    if (event.kind === "done") return { ...event, stopReason: earlierStopReason(event.stopReason) };
  }
  if (structured || event.kind !== "refused") return event;
  return { kind: "text", workspaceId: event.workspaceId, chatId: event.chatId, turnId: event.turnId, text: REMOTE_REFUSAL_FALLBACK_TEXT };
}

export function entryForSession(entry: HostTranscriptEntry, structured: boolean, agentSessions = false): HostTranscriptEntry | null {
  if (!agentSessions) {
    if (entry.kind === "update") {
      const text = remoteUpdateText(entry.update);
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
const entriesFor = <T extends WithEntries>(window: T, structured: boolean, agentSessions: boolean): T =>
  ({ ...window, entries: window.entries.flatMap(entry => entryForSession(entry, structured, agentSessions) ?? []) });

export function snapshotForSession(result: object, structured: boolean, agentSessions = false): object {
  const transcripts = (result as { transcripts?: unknown }).transcripts;
  if (!Array.isArray(transcripts)) return result;
  return { ...result, transcripts: (transcripts as WithEntries[]).map(window => entriesFor(window, structured, agentSessions)) };
}

/** Only `messages.window` among reads carries transcript entries. */
export function readForSession(request: unknown, result: HostResult, structured: boolean, agentSessions = false): HostResult {
  if (!result.ok) return result;
  if ((request as { operation?: unknown } | null)?.operation !== "messages.window") return result;
  return { ...result, result: entriesFor(result.result as WithEntries, structured, agentSessions) };
}
