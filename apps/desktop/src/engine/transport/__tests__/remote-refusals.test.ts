import { describe, expect, it } from "vitest";
import { REMOTE_REFUSAL_FALLBACK_TEXT } from "@zeros/protocol/remote-pairing";
import type { HostResult, RemoteHostEvent } from "../../host/adapter";
import type { HostTranscriptEntry } from "../../host/transcript";
import { entryForSession, eventForSession, operationForSession, readForSession, requestsForSession, snapshotForSession } from "../remote-refusals";

const base = { workspaceId: "w", chatId: "c", turnId: "t" };
const at = { turnId: "t", recordedAt: 1 };
const reply = { sessionUpdate: "agent_message_chunk", messageId: "m", text: "Hello" } as const;
const tool = { sessionUpdate: "tool_call", toolCallId: "x", title: "Read", kind: "read" } as const;

describe("what each session's version is shown", () => {
  it("shows a session without agent sessions a reply as text, nothing of other activity, and any other ending as cancelled", () => {
    expect(eventForSession({ kind: "update", ...base, update: reply }, true, false)).toEqual({ kind: "text", ...base, text: "Hello" });
    expect(eventForSession({ kind: "update", ...base, update: tool }, true, false)).toBeNull();
    expect(eventForSession({ kind: "update", ...base, update: { ...reply, parentToolId: "task" } }, true, false)).toBeNull();
    expect(eventForSession({ kind: "update", ...base, update: { sessionUpdate: "agent_thought_chunk", text: "hm" } }, true, false)).toBeNull();
    for (const stopReason of ["failed", "interrupted", "cancelled"] as const)
      expect(eventForSession({ kind: "done", ...base, stopReason }, true, false)).toEqual({ kind: "done", ...base, stopReason: "cancelled" });
    expect(eventForSession({ kind: "done", ...base, stopReason: "end_turn" }, false, false)).toEqual({ kind: "done", ...base, stopReason: "end_turn" });
    // A version 2 session also gets the refusal as text.
    expect(eventForSession({ kind: "refused", ...base, capability: "edit", reason: "capability-not-granted" }, false, false))
      .toEqual({ kind: "text", ...base, text: REMOTE_REFUSAL_FALLBACK_TEXT });
  });

  it("separates the host notice when an older app joins live or recorded text", () => {
    const update = { ...reply, messageId: "host-notice:t", text: "Stopped." };
    expect(eventForSession({ kind: "update", ...base, update }, true, false)).toEqual({ kind: "text", ...base, text: "\n\nStopped." });
    expect(entryForSession({ kind: "update", ...at, seq: 2, update }, true, false)).toEqual({ kind: "text", ...at, seq: 2, text: "\n\nStopped." });
  });

  it("shows the choices of a request only to an app that knows them, for a person who may take more than once there", () => {
    const { workspaceId } = base, asked = { kind: "permission", ...base, requestId: "r", resolverEpoch: 1, expiresAt: 1, title: "Run command: npm test" } as const;
    const event: RemoteHostEvent = { ...asked, options: [{ optionId: "once", name: "Yes", kind: "allow_once" as const }] };
    expect(eventForSession(event, true, true, true, { permissionOptions: id => id === workspaceId })).toEqual(event);
    for (const forms of [{}, { permissionOptions: () => false }]) expect(eventForSession(event, true, true, true, forms)).toEqual(asked);
    const list = (forms: object) => (requestsForSession({ ok: true, result: { requests: [event] } }, forms) as { result: { requests: object[] } }).result.requests;
    expect([list({}), list({ permissionOptions: () => true })]).toEqual([[asked], [event]]);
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
    expect(readForSession({ operation: "messages.window" }, read, true, false)).toEqual({ ok: true, result: { chatId: "c", entries: expected, hasOlder: false } });
    expect(readForSession({ operation: "git.diff" }, read, true, false)).toBe(read);
    expect(snapshotForSession({ transcripts: [{ chatId: "c", entries }] }, true, false)).toEqual({ transcripts: [{ chatId: "c", entries: expected }] });
    expect(readForSession({ operation: "messages.window" }, read, true, true)).toEqual(read);
  });

  it("refuses a provider sign-in to a session without agent sessions, and leaves its result out of the agents it lists", () => {
    for (const operation of ["AGENT_SIGN_IN", "AGENT_SIGN_IN_LINK", "AGENT_SIGN_IN_CANCEL", "agents.signIn", "AGENT_SET_MODE", "AGENT_SET_MODEL",
      "AGENT_COMPACT", "AGENT_STOP_BACKGROUND_TASK", "AGENT_BACKGROUND_TASK_OUTPUT"]) {
      expect(operationForSession({ operation }, false), operation).toEqual({ ok: false, reason: "not-available" });
      expect(operationForSession({ operation }, true), operation).toBeNull();
    }
    for (const request of [{ operation: "PTY_WRITE" }, { operation: "AGENT_PROMPT" }, { operation: "agents.list" }, null, "AGENT_SIGN_IN"])
      expect(operationForSession(request, false)).toBeNull();
    for (const operation of ["repository.prepare", "repository.cancelPrepare"]) {
      expect(operationForSession({ operation }, true), operation).toEqual({ ok: false, reason: "not-available" });
      expect(operationForSession({ operation }, false, true), operation).toBeNull();
    }
    for (const operation of ["hostAgents.list", "hostAgents.signInLink", "hostAgents.allow"]) {
      expect(operationForSession({ operation }, false, true), operation).toEqual({ ok: false, reason: "not-available" });
      expect(operationForSession({ operation }, true), operation).toBeNull();
    }

    const row = { provider: "codex", signIn: "signed-in", allowed: true, unavailable: [] };
    const list: HostResult = { ok: true, result: { checkedAt: 1, agents: [{ ...row, lastSignIn: { outcome: "signed-in", at: 2 } }, row] } };
    expect(readForSession({ operation: "agents.list" }, list, true, false)).toEqual({ ok: true, result: { checkedAt: 1, agents: [row, row] } });
    expect(readForSession({ operation: "agents.list" }, list, true, true)).toEqual(list);
    const starts: HostResult = { ok: true, result: { checkedAt: 1, agents: [{ ...row, startModeId: "auto" }] } };
    expect(readForSession({ operation: "agents.list" }, starts, true, true, true)).toEqual({ ok: true, result: { checkedAt: 1, agents: [row] } });
    expect(readForSession({ operation: "agents.list" }, starts, true, true, true, true)).toEqual(starts);
    const modes = (...ids: string[]) => ({ permissionModes: ids.map(id => ({ id, name: id })) });
    const offered: HostResult = { ok: true, result: { checkedAt: 1, agents: [{ ...row, ...modes("ask", "auto-edit", "full-access") }, { ...row, ...modes("build", "plan", "bypass") }] } };
    expect(readForSession({ operation: "agents.list" }, offered, true, true, true)).toEqual({ ok: true, result: { checkedAt: 1, agents: [{ ...row, ...modes("ask") }, row] } });
    expect(readForSession({ operation: "agents.list" }, offered, true, true, true, true)).toEqual(offered);
    const refused: HostResult = { ok: false, reason: "not-available" };
    expect(readForSession({ operation: "agents.list" }, refused, true, false)).toBe(refused);
  });
});

it("sends search hit senders only to sessions speaking authority", () => {
  const hit = { text: "hello", seq: 1, chatId: "chat", recordedAt: 1 };
  const request = { operation: "messages.search" };
  const read = { ok: true, result: { hits: [{ ...hit, sender: null }, { ...hit, sender: { name: "A" } }] } } as const;
  expect(readForSession(request, read, true, true)).toEqual({ ok: true, result: { hits: [hit, hit] } });
  expect(readForSession(request, read, true, true, true)).toEqual(read);
});

it("keeps live, replay, snapshot and window bytes unchanged without negotiated interruption reasons", () => {
  const event = { ...base, kind: "done", stopReason: "interrupted" } as const;
  const entry = { ...at, seq: 3, kind: "done", stopReason: "interrupted" } as const;
  const gap = { ...at, seq: 2, kind: "gap", missing: 1 };
  const coded = { ...event, interruption: "restart" } as const;
  const window = { chatId: "c", entries: [gap, { ...entry, interruption: "recovered" }] };
  for (const agents of [false, true]) {
    const stopReason = agents ? "interrupted" : "cancelled";
    const earlier = { chatId: "c", entries: [gap, { ...entry, stopReason }] };
    expect(JSON.stringify(eventForSession(coded, true, agents))).toBe(JSON.stringify({ ...event, stopReason }));
    expect(JSON.stringify(snapshotForSession({ transcripts: [window] }, true, agents))).toBe(JSON.stringify({ transcripts: [earlier] }));
    expect(JSON.stringify(readForSession({ operation: "messages.window" }, { ok: true, result: window }, true, agents)))
      .toBe(JSON.stringify({ ok: true, result: earlier }));
  }
  expect(eventForSession(coded, true, true, true, { interruptions: true })).toEqual(coded);
  expect(snapshotForSession({ transcripts: [window] }, true, true, true, undefined, true)).toEqual({ transcripts: [window] });
  expect(readForSession({ operation: "messages.window" }, { ok: true, result: window }, true, true, true, true, true))
    .toEqual({ ok: true, result: window });
});
