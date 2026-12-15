import { REMOTE_REFUSAL_FALLBACK_TEXT, REMOTE_STRUCTURED_REFUSALS_VERSION } from "@zeros/protocol/remote-pairing";
import type { HostResult, RemoteHostEvent } from "../host/adapter";
import type { HostTranscriptEntry } from "../host/transcript";

// host.db keeps one structured refusal. A session negotiated before
// structured refusals is sent fixed agent text in its place, at the same
// cursor sequence and transcript seq, so its view of the conversation has
// exactly the entries and numbering every other controller's has.

/** Whether a device-key session takes structured refusals; fixture sessions are the same build's test harness, so they do. */
export function speaksStructuredRefusals(admission: "fixture" | "device", version: number): boolean {
  return admission === "fixture" || version >= REMOTE_STRUCTURED_REFUSALS_VERSION;
}

export function eventForSession(event: RemoteHostEvent, structured: boolean): RemoteHostEvent {
  if (structured || event.kind !== "refused") return event;
  return { kind: "text", workspaceId: event.workspaceId, chatId: event.chatId, turnId: event.turnId, text: REMOTE_REFUSAL_FALLBACK_TEXT };
}

export function entryForSession(entry: HostTranscriptEntry, structured: boolean): HostTranscriptEntry {
  if (structured || entry.kind !== "refused") return entry;
  return { seq: entry.seq, turnId: entry.turnId, kind: "text", text: REMOTE_REFUSAL_FALLBACK_TEXT, recordedAt: entry.recordedAt };
}

type WithEntries = { entries: HostTranscriptEntry[] };
const entriesFor = <T extends WithEntries>(window: T, structured: boolean): T =>
  ({ ...window, entries: window.entries.map(entry => entryForSession(entry, structured)) });

export function snapshotForSession(result: object, structured: boolean): object {
  const transcripts = (result as { transcripts?: unknown }).transcripts;
  if (structured || !Array.isArray(transcripts)) return result;
  return { ...result, transcripts: (transcripts as WithEntries[]).map(window => entriesFor(window, structured)) };
}

/** Only `messages.window` among reads carries transcript entries. */
export function readForSession(request: unknown, result: HostResult, structured: boolean): HostResult {
  if (structured || !result.ok) return result;
  if ((request as { operation?: unknown } | null)?.operation !== "messages.window") return result;
  return { ...result, result: entriesFor(result.result as WithEntries, structured) };
}
