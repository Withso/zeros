import { describe, expect, it } from "vitest";
import { applyRemoteStream, hostBusy, workspaceActivity, type RemoteHostContent } from "../remote-host-stream";

const id = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;
const HOST = id(1), BOOT = id(2), S1 = id(10), S2 = id(11), W = id(20), CHAT = id(21), TURN = id(22), REQ = id(23);
const base = { workspaceId: W, chatId: CHAT, turnId: TURN };
const permission = { ...base, kind: "permission", requestId: REQ, resolverEpoch: 1, expiresAt: 5_000, title: "Run tests" } as const;
const snapshot = {
  order: { bootId: BOOT, sequence: 7 },
  workspaces: [{ workspaceId: W, branch: "main", title: null, status: "idle", repository: { repositoryId: "web", name: "web" }, chats: [] }],
  requests: [permission],
  transcripts: [{ workspaceId: W, chatId: CHAT, entries: [], hasOlder: true }],
  transcriptsTruncated: true,
  workspacesTruncated: false,
};
const resync = (stream = S1) => ({ kind: "sync", hostId: HOST, stream, seq: 0, mode: "resynced", snapshot, requests: [permission] });
const replay = (stream: string, requests: unknown[] = []) => ({ kind: "sync", hostId: HOST, stream, seq: 0, mode: "replayed", snapshot: null, requests });
const event = (stream: string, seq: number, sequence: number, body: Record<string, unknown>) =>
  ({ kind: "event", hostId: HOST, stream, seq, order: { bootId: BOOT, sequence }, event: { ...base, ...body } });

function run(messages: unknown[], start: RemoteHostContent | null = null) {
  let content = start;
  const outcomes: string[] = [];
  for (const message of messages) {
    const next = applyRemoteStream(content, message);
    content = next.content;
    outcomes.push(next.outcome.kind === "resync" ? `resync:${next.outcome.reason}` : next.outcome.kind);
  }
  return { content, outcomes };
}

describe("a host's stream in the window", () => {
  it("holds nothing of what somebody took back", () => {
    const entries = [1, 2, 3].map(seq => ({ seq, turnId: TURN, recordedAt: seq, kind: "text", text: `${seq}` }));
    const rewound = (seq: number, undone: boolean) => ({ ...event(S1, seq, 7 + seq, {}), event: { workspaceId: W, chatId: CHAT, kind: "rewound", from: 2, to: 3, undone } });
    const start = { ...resync(), requests: [], snapshot: { ...snapshot, transcripts: [{ ...snapshot.transcripts[0], entries, rewound: { ranges: [{ from: 4, to: 9 }] } }] } };
    const { content, outcomes } = run([start, rewound(1, false), rewound(2, true)]);
    expect([outcomes, content!.transcripts[CHAT].entries.map(entry => entry.seq)]).toEqual([["applied", "applied", "applied"], [1]]);
  });

  it.each(["failed", "interrupted"])("keeps agent activity across replay and records the %s outcome", stopReason => {
    const update = { sessionUpdate: "tool_call", toolCallId: "a", title: "Inspect" };
    const chunk = { sessionUpdate: "agent_message_chunk", text: "Reply" };
    const messages = [
      resync(),
      event(S1, 1, 8, { kind: "update", update }),
      replay(S2, [permission]),
      event(S2, 1, 9, { kind: "update", update: { ...chunk, parentToolId: "a", text: "Subtask" } }),
      event(S2, 2, 10, { kind: "update", update: chunk }),
      event(S2, 3, 11, { kind: "done", stopReason }),
    ];
    const { content, outcomes } = run(messages);
    expect(outcomes).toEqual(messages.map(() => "applied"));
    expect(content!.live[TURN]).toMatchObject({ done: stopReason, text: "Reply", updates: [update, { text: "Subtask" }, chunk] });
    expect(content!.prompts).toEqual({});
    const entries = [{ seq: 1, turnId: TURN, recordedAt: 1, kind: "update", update }];
    const replacement = { ...resync(), snapshot: { ...snapshot, transcripts: [{ ...snapshot.transcripts[0], entries }] } };
    expect(run([replacement]).content?.transcripts[CHAT].entries).toEqual(entries);
  });

  it.each([["runs", [], "working"], ["was cut by a restart", [{ seq: 2, turnId: TURN, recordedAt: 2, kind: "gap", missing: 1 }], null]] as const)(
    "knows from a snapshot that a turn %s", (_, after, activity) => {
      const entries = [{ seq: 1, turnId: TURN, recordedAt: 1, kind: "text", text: "On it" }, ...after];
      const content = run([{ ...resync(), requests: [], snapshot: { ...snapshot, transcripts: [{ ...snapshot.transcripts[0], entries }] } }]).content!;
      expect([workspaceActivity(content, W), hostBusy(content)]).toEqual([activity, activity !== null]);
    });

  it("bounds completed turns while keeping an older active turn", () => {
    const { content } = run([
      resync(), event(S1, 1, 8, { kind: "text", text: "active" }),
      ...Array.from({ length: 17 }, (_, i) => event(S1, i + 2, i + 9, { turnId: id(i + 100), kind: "done", stopReason: "end_turn" })),
    ]);
    expect(content!.live[TURN]?.text).toBe("active");
    expect(content!.live[id(100)]).toBeUndefined();
    expect(content!.live[id(116)]?.done).toBe("end_turn");
    expect(content!.transcriptsTruncated).toBe(true);
  });

  it("bounds recent activity without losing earlier reply text", () => {
    const chunks = Array.from({ length: 65 }, (_, i) => event(S1, i + 1, i + 8, {
      kind: "update", update: { sessionUpdate: "agent_message_chunk", text: String(i) },
    }));
    const turn = run([resync(), ...chunks]).content!.live[TURN];
    expect(turn.text).toBe(Array.from({ length: 65 }, (_, i) => i).join(""));
    expect(turn.updatesTruncated).toBe(true);
    expect(turn.updates).toHaveLength(64);
    expect(turn.updates?.[0]).toMatchObject({ text: "1" });
  });

  it("refuses malformed updates and cross-chat reuse of a live turn without advancing the stream", () => {
    const initial = run([resync(), event(S1, 1, 8, { kind: "text", text: "owner" })]).content;
    for (const body of [
      { kind: "update", update: { sessionUpdate: "agent_message_chunk", text: "a".repeat(32_769) } },
      { kind: "text", chatId: id(99), text: "other chat" },
      { kind: "text", workspaceId: id(99), text: "other workspace" },
    ]) expect(run([event(S1, 2, 9, body)], initial)).toEqual({ content: initial, outcomes: ["resync:invalid"] });
  });

  it("starts from the snapshot, with its truncation flags, and applies events in delivery order", () => {
    const { content, outcomes } = run([
      resync(),
      event(S1, 1, 8, { kind: "text", text: "Hel" }),
      event(S1, 2, 9, { kind: "text", text: "lo" }),
      event(S1, 3, 10, { kind: "done", stopReason: "end_turn" }),
    ]);
    expect(outcomes).toEqual(["applied", "applied", "applied", "applied"]);
    expect(content).toMatchObject({
      stream: S1, nextSeq: 4, order: { bootId: BOOT, sequence: 10 }, workspacesTruncated: false, transcriptsTruncated: true,
      workspaces: { [W]: { branch: "main" } }, transcripts: { [CHAT]: { workspaceId: W, hasOlder: true } },
      live: { [TURN]: { text: "Hello", done: "end_turn" } },
    });
    // A finished turn waits for nothing more.
    expect(content!.prompts).toEqual({});
  });

  it("does not treat a jump in the host's sequence as lost: the host replays only what this Mac may still see", () => {
    const { outcomes } = run([resync(), event(S1, 1, 8, { kind: "text", text: "a" }), event(S1, 2, 40, { kind: "text", text: "b" })]);
    expect(outcomes).toEqual(["applied", "applied", "applied"]);
  });

  it("asks for a resync on a gap in main's delivery number, and leaves the content as it was", () => {
    const first = run([resync(), event(S1, 1, 8, { kind: "text", text: "a" })]).content;
    const { content, outcomes } = run([event(S1, 3, 9, { kind: "text", text: "c" })], first);
    expect(outcomes).toEqual(["resync:gap"]);
    expect(content).toBe(first);
    // A number already applied changes nothing.
    expect(run([event(S1, 1, 8, { kind: "text", text: "a" })], first)).toEqual({ content: first, outcomes: ["duplicate"] });
  });

  it("continues a replay from the content it already has, and refreshes the waiting prompts from it", () => {
    const first = run([resync(), event(S1, 1, 8, { kind: "text", text: "a" })]).content;
    const { content, outcomes } = run([replay(S2), event(S2, 1, 12, { kind: "text", text: "b" })], first);
    expect(outcomes).toEqual(["applied", "applied"]);
    expect(content).toMatchObject({ stream: S2, nextSeq: 2, live: { [TURN]: { text: "ab" } } });
    // The prompt the replay's pending list no longer has was answered while away.
    expect(content!.prompts).toEqual({});
  });

  it("asks for a resync when a replay has nothing to continue, or an event names a stream never synced", () => {
    expect(run([replay(S2, [permission])]).outcomes).toEqual(["resync:no-baseline"]);
    const first = run([resync()]).content;
    expect(run([event(S2, 1, 8, { kind: "text", text: "x" })], first).outcomes).toEqual(["resync:unknown-stream"]);
    expect(run([event(S1, 1, 8, { kind: "text", text: "x" })]).outcomes).toEqual(["resync:unknown-stream"]);
  });

  it("keeps a refusal with its turn in arrival order, from the snapshot's transcript and live, and drops a malformed one", () => {
    const refusedEntry = { seq: 2, turnId: TURN, recordedAt: 1, kind: "refused", capability: "edit", reason: "capability-not-granted" };
    const withEntry = { ...resync(), snapshot: { ...snapshot, transcripts: [{ workspaceId: W, chatId: CHAT, entries: [refusedEntry], hasOlder: false }] } };
    const { content, outcomes } = run([
      withEntry,
      event(S1, 1, 8, { kind: "text", text: "Looking." }),
      event(S1, 2, 9, { kind: "refused", capability: "edit", reason: "capability-not-granted" }),
      event(S1, 3, 10, { kind: "text", text: " Done." }),
      event(S1, 4, 11, { kind: "done", stopReason: "end_turn" }),
    ]);
    expect(outcomes).toEqual(["applied", "applied", "applied", "applied", "applied"]);
    expect(content!.transcripts[CHAT].entries).toEqual([refusedEntry]);
    expect(content!.live[TURN]).toEqual({
      workspaceId: W, chatId: CHAT, text: "Looking. Done.", refusals: [{ capability: "edit", reason: "capability-not-granted" }], done: "end_turn",
    });
    const first = run([resync()]).content;
    for (const body of [
      { kind: "refused", capability: "write", reason: "capability-not-granted" },
      { kind: "refused", capability: "edit", reason: "denied" },
      { kind: "refused", capability: "edit", reason: "capability-not-granted", text: "x" },
    ]) expect(run([event(S1, 1, 8, body)], first)).toEqual({ content: first, outcomes: ["resync:invalid"] });
  });

  it("refuses anything malformed by asking for a resync, never by applying part of it", () => {
    const first = run([resync()]).content;
    const malformed = [
      { ...resync(), snapshot: null },
      { ...replay(S2), snapshot },
      { ...resync(), extra: true },
      { ...event(S1, 1, 8, { kind: "text", text: "x" }), order: { bootId: BOOT, sequence: 8, controllerId: id(9) } },
      event(S1, 1, 8, { kind: "shell", text: "x" }),
    ];
    for (const message of malformed) expect(run([message], first)).toEqual({ content: first, outcomes: ["resync:invalid"] });
  });
});
