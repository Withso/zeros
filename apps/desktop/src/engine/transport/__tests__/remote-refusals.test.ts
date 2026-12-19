import { describe, expect, it } from "vitest";
import { REMOTE_REFUSAL_FALLBACK_TEXT } from "@zeros/protocol/remote-pairing";
import type { HostResult, RemoteHostEvent } from "../../host/adapter";
import type { HostTranscriptEntry } from "../../host/transcript";
import { entryForSession, eventForSession, readForSession, snapshotForSession } from "../remote-refusals";

const base = { workspaceId: "w", chatId: "c", turnId: "t" };
const at = { turnId: "t", recordedAt: 1 };
const reply = { sessionUpdate: "agent_message_chunk", messageId: "m", text: "Hello" } as const;
const tool = { sessionUpdate: "tool_call", toolCallId: "x", title: "Read", kind: "read" } as const;

describe("what each session's version is shown", () => {
  it("shows a session without agent sessions a reply as text, nothing of other activity, and any other ending as cancelled", () => {
    expect(eventForSession({ kind: "update", ...base, update: reply }, true)).toEqual({ kind: "text", ...base, text: "Hello" });
    expect(eventForSession({ kind: "update", ...base, update: tool }, true)).toBeNull();
    expect(eventForSession({ kind: "update", ...base, update: { ...reply, parentToolId: "task" } }, true)).toBeNull();
    expect(eventForSession({ kind: "update", ...base, update: { sessionUpdate: "agent_thought_chunk", text: "hm" } }, true)).toBeNull();
    for (const stopReason of ["failed", "interrupted", "cancelled"] as const)
      expect(eventForSession({ kind: "done", ...base, stopReason }, true)).toEqual({ kind: "done", ...base, stopReason: "cancelled" });
    expect(eventForSession({ kind: "done", ...base, stopReason: "end_turn" }, false)).toEqual({ kind: "done", ...base, stopReason: "end_turn" });
    // A version 2 session also gets the refusal as text.
    expect(eventForSession({ kind: "refused", ...base, capability: "edit", reason: "capability-not-granted" }, false))
      .toEqual({ kind: "text", ...base, text: REMOTE_REFUSAL_FALLBACK_TEXT });
  });

  it("passes everything through to a session that speaks agent sessions", () => {
    const events: RemoteHostEvent[] = [{ kind: "update", ...base, update: tool }, { kind: "done", ...base, stopReason: "failed" }];
    for (const event of events) expect(eventForSession(event, true, true)).toEqual(event);
    expect(entryForSession({ seq: 3, ...at, kind: "done", stopReason: "odd" }, true, true)).toEqual({ seq: 3, ...at, kind: "done", stopReason: "cancelled" });
  });

  it("projects history the same way in messages.window and snapshots, leaving out what has no form", () => {
    const entries: HostTranscriptEntry[] = [
      { seq: 1, ...at, kind: "user", text: "plan it" },
      { seq: 2, ...at, kind: "update", update: { sessionUpdate: "agent_thought_chunk", text: "hm" } },
      { seq: 3, ...at, kind: "update", update: reply },
      { seq: 4, ...at, kind: "update", update: tool },
      { seq: 5, ...at, kind: "done", stopReason: "failed" },
    ];
    const expected = [
      { seq: 1, ...at, kind: "user", text: "plan it" },
      { seq: 3, ...at, kind: "text", text: "Hello" },
      { seq: 5, ...at, kind: "done", stopReason: "cancelled" },
    ];
    const read: HostResult = { ok: true, result: { chatId: "c", entries, hasOlder: false } };
    expect(readForSession({ operation: "messages.window" }, read, true)).toEqual({ ok: true, result: { chatId: "c", entries: expected, hasOlder: false } });
    expect(readForSession({ operation: "git.diff" }, read, true)).toBe(read);
    expect(snapshotForSession({ transcripts: [{ chatId: "c", entries }] }, true)).toEqual({ transcripts: [{ chatId: "c", entries: expected }] });
    expect(readForSession({ operation: "messages.window" }, read, true, true)).toEqual(read);
  });
});
