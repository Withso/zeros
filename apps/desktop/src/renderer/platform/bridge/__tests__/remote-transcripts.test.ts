import { afterEach, describe, expect, it, vi } from "vitest";
import { remoteScopedId } from "@zeros/protocol/remote-host";
import { AGENT_HANDOVER_OVER_ACTION, AGENT_HANDOVER_OVER_LABEL, agentHandoverOver } from "@zeros/protocol/agent-handover-result";
import { REMOTE_BASE_OPERATIONS } from "@zeros/protocol/remote-operation-catalog";
import { remoteTranscriptPrefix } from "@zeros/protocol/remote-agents";
import { RemoteHostBridge, type RemoteHostCommands, type RemoteHostView } from "../remote-host-bridge";
import { metaForEvent } from "../../../features/agent/renderers/event-meta";
import { groupMessagesIntoTurns } from "../../../features/agent/turn-grouping";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import type { MessageFile } from "../../../../../shared/remote-attachment-contract";
import { setRemoteRouter } from "../remote-router";
import { bridgeMessageWindowOlder, bridgeMessageWindowSnapshot, workspaceOp } from "../workspace-bridge";
import { WorkspaceRuntimeClient, type CloudPeer } from "../workspace-runtime-client";
import { gated } from "./main-gate";

const HOST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const WS = "22222222-2222-4222-8222-222222222222";
const BOOT = "77777777-7777-4777-8777-777777777777";
const id = (kind: number, n: number) => `${String(kind).repeat(8)}-${String(kind).repeat(4)}-4${String(kind).repeat(3)}-8${String(kind).repeat(3)}-${String(n).padStart(12, "0")}`;
const CHAT = id(4, 1), TURN = (n: number) => id(5, n), STREAM = (n: number) => id(8, n);
const target = { hostId: HOST, workspaceId: WS };
const chatKey = (chatId: string) => remoteScopedId(target, chatId);
const prefix = remoteTranscriptPrefix(HOST, WS, 3, CHAT);
const PAGE_BYTES = 256 * 1024;

const view = (change: Partial<RemoteHostView> = {}): RemoteHostView => ({
  hostId: HOST, name: "studio", hostKeyFingerprint: "SHA256:host", sshKeyFingerprint: null, lastSeen: null, repositoryLabels: {}, connected: true, state: null,
  grant: { repositories: { web: ["read"] } }, pairing: "a".repeat(32), ...change,
});
type Entry = { seq: number; turnId: string; recordedAt: number; kind: string; [field: string]: unknown };

let runtime: WorkspaceRuntimeClient | undefined;
afterEach(() => {
  setRemoteRouter(null);
  runtime?.dispose();
  vi.useRealTimers();
});

/** A host that records each entry in the step that publishes it, as the real one does, and pages its history the same way. `files`: what each message came with, on one that takes files. */
function setup({ goesBack = false, files, agentId = "claude", splitBefore }: { splitBefore?: number; agentId?: string; goesBack?: boolean; files?: Record<string, MessageFile[]> } = {}) {
  const chats = new Map<string, Entry[]>();
  /** What somebody took back, in order. */
  const taken = new Map<string, { from: number; to: number; by?: object }[]>();
  let stream = 1, sent = 0, hold: Promise<void> | undefined;
  const entriesOf = (chatId: string) => chats.get(chatId) ?? chats.set(chatId, []).get(chatId)!;
  const window = ({ chatId, before = Infinity, limit = 200 }: { chatId: string; before?: number; limit?: number }) => {
    const left = taken.get(chatId) ?? [], older = entriesOf(chatId).filter(entry => entry.seq < before && !left.some(({ from, to }) => entry.seq >= from && entry.seq <= to));
    const picked: Entry[] = [];
    let bytes = 0;
    for (const entry of older.slice(-limit).reverse()) {
      bytes += JSON.stringify(entry).length;
      if (picked.length && (bytes > PAGE_BYTES || entry.seq + 1 === splitBefore)) break;
      picked.unshift(entry);
    }
    const hasOlder = older.length > picked.length, ranges = left.filter(({ from, to }) => to > (hasOlder ? picked[0]!.seq : 0) && from < before);
    return { chatId, entries: picked, hasOlder, ...(ranges.length && { rewound: { ranges } }) };
  };
  const read = vi.fn(async (_host: string, operation: string, _destination: unknown, params: never) => {
    if (files && operation === "chats.attachments")
      return { ok: true, result: { messages: (params as { operationIds: string[] }).operationIds.flatMap(operationId => files[operationId] ? [{ operationId, files: files[operationId] }] : []) } };
    expect(operation).toBe("messages.window");
    const result = structuredClone(window(params));
    if (hold) await hold;
    return { ok: true, result };
  });
  const scope = {
    placement: "remote", accountId: "acct_1", owner: "personal", ownerId: "acct_1", projectId: "web", repositoryId: "web", workspaceId: WS, chatId: WS,
    hostId: HOST, profileId: id(6, 1), deviceId: id(6, 2), grantEpoch: 1, pairingId: "alias", bindingGeneration: 3, accessRevision: "grant-1",
  };
  const refused = async () => ({ ok: false, reason: "not-available" });
  const resync = vi.fn(refused);
  const operations = async () => {
    const offered = [...(goesBack ? [...REMOTE_BASE_OPERATIONS, "chats.rewind", "chats.undoRewind"] : ["messages.window"]), ...(files ? ["chats.attach", "chats.attachments"] : [])];
    return !goesBack && !files ? refused() : { ok: true, result: { operations: offered.map(operation => ({ operation, revision: operation === "AGENT_PROMPT" ? files ? 6 : 5 : 1, state: "available" })) } };
  };
  type Call = { ok: boolean; reason?: string; operationId?: string; result?: unknown; error?: { code: string; message: string } };
  const operate = vi.fn<(host: string, operation: string, destination: unknown, params: never) => Promise<Call>>(refused), checkStatus = vi.fn<() => Promise<Call>>(refused);
  const commands = {
    open: async () => ({ ok: true, result: { scope: { ...scope } } }), operations, read, resync, list: async () => ({ enabled: true, hosts: [view()] }), connect: refused,
    operate, answer: refused, pending: refused, uncertain: refused, checkStatus, retry: refused, dismiss: refused,
  } as unknown as RemoteHostCommands;
  const bridge = new RemoteHostBridge({ commands: gated(commands), active: () => true, now: () => 1_000_000 });
  bridge.apply({ kind: "hosts", enabled: true, hosts: [view()] });
  setRemoteRouter(bridge);
  const client = runtime = new WorkspaceRuntimeClient({ open: (async () => { throw new Error("cloud"); }) as unknown as () => Promise<CloudPeer>, workspaces: () => [] });

  const sync = (mode: "resynced" | "replayed" = "resynced") => {
    stream += 1;
    sent = 0;
    bridge.apply({ kind: "sync", hostId: HOST, stream: STREAM(stream), seq: 0, mode, requests: [], snapshot: mode === "replayed" ? null : {
      order: { bootId: BOOT, sequence: 1 }, workspaces: [{ workspaceId: WS, title: "Project", branch: "main", status: "active",
        repository: { repositoryId: "web", name: "web" }, chats: [{ chatId: CHAT, title: "Test", updatedAt: 1, agentId }] }], requests: [], transcripts: [], transcriptsTruncated: false, workspacesTruncated: false,
    } });
  };
  sync();
  /** Recorded without an event: a prompt, or an entry whose event never arrives. */
  const record = (turn: number, body: { kind: string; [field: string]: unknown }, chatId = CHAT) => {
    const entries = entriesOf(chatId);
    entries.push({ seq: (entries.at(-1)?.seq ?? 0) + 1, turnId: TURN(turn), recordedAt: 1_000 + entries.length, ...body });
  };
  const deliver = (event: Record<string, unknown>) => {
    sent += 1;
    bridge.apply({ kind: "event", hostId: HOST, stream: STREAM(stream), seq: sent, order: { bootId: BOOT, sequence: sent + 1 },
      event: { workspaceId: WS, chatId: CHAT, ...event } });
  };
  const say = (turn: number, body: { kind: string; [field: string]: unknown }, chatId = CHAT) => {
    record(turn, body, chatId);
    deliver({ chatId, turnId: TURN(turn), ...body });
  };
  /** What a host with `authority` says of a person's message. It records the prompt in the step that gives it to an agent. */
  const message = (turn: number | null, value: string, state: "queued" | "running" | "dropped") => {
    const sender = { accountId: null, controllerId: id(6, 3), operationId: id(7, 1), name: null };
    if (state === "running") record(turn!, { kind: "user", text: value, sender });
    deliver({ kind: "message", operationId: sender.operationId, turnId: turn === null ? null : TURN(turn), sender, text: value, state });
  };
  const paused = (value: unknown) => deliver({ kind: "queue", paused: value });
  /** Takes back everything from this entry on. The returned function undoes it. */
  const rewind = (from: number, told = true, by?: string) => {
    const before = taken.get(CHAT) ?? [], to = entriesOf(CHAT).at(-1)!.seq;
    taken.set(CHAT, [...before.filter(range => range.to < from), { from, to, ...(by && { by: { accountId: null, controllerId: HOST, name: by } }) }]);
    if (told) deliver({ kind: "rewound", from, to, undone: false });
    return () => { taken.set(CHAT, before); deliver({ kind: "rewound", from, to, undone: true }); };
  };
  /** Holds every answer back until the returned function is called; the host has read it already. */
  const slow = () => {
    let release!: () => void;
    hold = new Promise(resolve => { release = resolve; });
    return () => { hold = undefined; release(); };
  };
  const show = async (chatId = CHAT) => (await bridgeMessageWindowSnapshot(client, chatKey(chatId), 200)).messages
    .map(({ msgId, payload }) => ({ msgId, ...JSON.parse(payload) as { id: string; kind: string; role?: string; text?: string; status?: string; createdAt: number } }));
  /** What opening the chat for the first time would show. */
  const afresh = async (chatId = CHAT) => {
    sync();
    return show(chatId);
  };
  return { bridge, client, read, resync, sync, deliver, record, say, message, paused, rewind, slow, show, afresh, operate, checkStatus };
}
const text = (value: string) => ({ kind: "text", text: value });
/** A person's message, by the operation that sent it. */
const sentBy = (operation: number, value: string) => ({ kind: "user", text: value, sender: { accountId: null, controllerId: id(6, 3), operationId: id(7, operation), name: null } });
const chunk = (messageId: string, value: string) => ({ kind: "update", update: { sessionUpdate: "agent_message_chunk", messageId, text: value } });
const tool = (toolCallId: string, status: string) => ({ kind: "update", update: status === "pending"
  ? { sessionUpdate: "tool_call", toolCallId, title: "Run", kind: "execute", status } : { sessionUpdate: "tool_call_update", toolCallId, status } });
const prompt = (value: string) => ({ kind: "user", text: value });
const done = { kind: "done", stopReason: "end_turn" };
const content = (rows: { id: string; text?: string; status?: string }[]) => rows.map(({ id, text, status }) => ({ id, text, status }));

it("follows a turn of 2,500 entries without reading it again", async () => {
  const host = setup();
  host.record(1, prompt("Fix the build"));
  const opened = await host.show();
  expect(opened).toMatchObject([{ msgId: `${prefix}1`, role: "user", text: "Fix the build" }]);
  const reads = host.read.mock.calls.length;
  expect(reads).toBe(1);
  for (let n = 1; n <= 2_500; n += 1) {
    host.say(1, n % 50 === 0 ? tool(`t${n}`, "pending") : n % 50 === 1 && n > 1 ? tool(`t${n - 1}`, "completed") : chunk(`m${Math.floor(n / 50)}`, `${n} `));
    if (n % 100) continue;
    // The window asks once a second while the turn runs.
    const rows = await host.show();
    expect(rows[0]).toMatchObject({ msgId: `${prefix}1`, role: "user", text: "Fix the build" });
    expect(rows.some(row => row.text?.includes(`${n - 1} `))).toBe(true);
  }
  host.say(1, done);
  const live = await host.show();
  // The first reads of the turn found the prompt's id; nothing was asked for after that.
  expect(host.read).toHaveBeenCalledTimes(reads);
  expect(content(live)).toEqual(content(await host.afresh()));
}, 30_000);

it("opens a turn of 2,500 entries at its prompt, and then follows it", async () => {
  const host = setup();
  host.record(1, prompt("earlier"));
  for (let n = 0; n < 300; n += 1) host.record(1, chunk("m", "."));
  host.record(1, done);
  host.record(2, prompt("Fix the build"));
  for (let n = 1; n <= 2_500; n += 1) host.record(2, chunk(`m${Math.floor(n / 50)}`, `${n} `));
  expect((await host.show())[0]).toMatchObject({ msgId: `${prefix}303`, text: "Fix the build" });
  const reads = host.read.mock.calls.length;
  expect(reads).toBeLessThanOrEqual(17);
  host.say(2, chunk("last", "more"));
  const rows = await host.show();
  expect(rows[0]!.msgId).toBe(`${prefix}303`);
  expect(rows.at(-1)).toMatchObject({ msgId: `${prefix}2804`, text: "more" });
  expect(host.read).toHaveBeenCalledTimes(reads);
  expect((await bridgeMessageWindowOlder(host.client, chatKey(CHAT), 1, rows[0]!.msgId)).map(row => row.msgId)).toEqual([`${prefix}1`, `${prefix}2`]);
});

it("opens at a prompt when no page begins on one, without reading the whole chat", async () => {
  const host = setup();
  for (let turn = 1; turn <= 40; turn += 1) {
    host.record(turn, prompt(`p${turn}`));
    for (let n = 0; n < 147; n += 1) host.record(turn, chunk(`m${turn}`, "."));
    host.record(turn, done);
  }
  expect((await host.show())[0]).toMatchObject({ role: "user" });
  expect(host.read).toHaveBeenCalledOnce();
});

it("loses and repeats nothing that arrives while the history is being read", async () => {
  for (const answered of [0, 1, 3]) {
    const host = setup();
    host.record(1, prompt("go"));
    host.say(1, chunk("m1", "a"));
    const release = host.slow();
    const early = host.show();
    await vi.waitFor(() => expect(host.read).toHaveBeenCalled());
    for (let n = 0; n < answered; n += 1) host.say(1, chunk("m1", `${n}`));
    release();
    await early;
    expect(content(await host.show())).toEqual([{ id: `${prefix}1`, text: "go" }, { id: `${prefix}2`, text: `a${"012".slice(0, answered)}` }]);
    host.say(1, tool("t1", "pending"));
    const reads = host.read.mock.calls.length;
    expect((await host.show()).at(-1)!.id).toBe(`${prefix}${3 + answered}`);
    expect(host.read).toHaveBeenCalledTimes(reads);
    runtime!.dispose();
  }
});

it("tells apart what the history already holds from what came after it", async () => {
  const host = setup();
  host.record(1, prompt("go"));
  // Published before the answer was made, delivered while it was on its way.
  const release = host.slow();
  const original = host.read.getMockImplementation()!;
  host.read.mockImplementationOnce(async (...call) => {
    host.say(1, chunk("m1", "one "));
    host.say(1, chunk("m1", "two "));
    return original(...call);
  });
  const early = host.show();
  await vi.waitFor(() => expect(host.read).toHaveBeenCalled());
  host.say(1, chunk("m1", "three "));
  release();
  await early;
  host.say(1, tool("t1", "pending"));
  expect(content(await host.show())).toEqual([
    { id: `${prefix}1`, text: "go" }, { id: `${prefix}2`, text: "one two three " }, { id: `${prefix}5`, status: "pending" },
  ]);
});

it("never guesses when it can't tell, and reads again instead", async () => {
  const host = setup();
  host.record(1, prompt("go"));
  const release = host.slow();
  const original = host.read.getMockImplementation()!;
  host.read.mockImplementationOnce(async (...call) => {
    host.say(1, chunk("m1", "."));
    host.say(1, chunk("m1", "."));
    return original(...call);
  });
  const early = host.show();
  await vi.waitFor(() => expect(host.read).toHaveBeenCalled());
  host.say(1, chunk("m1", "."));
  release();
  await early;
  expect((await host.show()).at(-1)).toMatchObject({ id: `${prefix}2`, text: "..." });
  expect(host.read).toHaveBeenCalledTimes(2);
  host.say(1, chunk("m1", "."));
  expect((await host.show()).at(-1)).toMatchObject({ text: "...." });
  expect(host.read).toHaveBeenCalledTimes(2);
});

it("shows the prompt of a turn another device started, from one read of what is new", async () => {
  const host = setup();
  host.record(1, prompt("first"));
  for (let n = 0; n < 500; n += 1) host.record(1, chunk("m1", "."));
  host.record(1, done);
  await host.show();
  host.read.mockClear();
  host.record(2, prompt("second"));
  host.say(2, text("Sure"));
  expect(content(await host.show()).filter(row => row.id !== `${prefix}2`)).toEqual([
    { id: `${prefix}1`, text: "first" }, { id: `${prefix}503`, text: "second" }, { id: `${prefix}504`, text: "Sure" },
  ]);
  expect(host.read).toHaveBeenCalledOnce();
  host.say(2, text(", done"));
  host.say(2, done);
  expect((await host.show()).at(-1)).toMatchObject({ text: "Sure, done" });
  expect(host.read).toHaveBeenCalledOnce();
});

it("shows a message as it starts, without a read, and nothing for one that waits", async () => {
  const host = setup();
  host.message(1, "first", "running");
  host.say(1, text("Sure"));
  await host.show();
  host.message(null, "second", "queued");
  host.message(null, "third", "queued");
  host.paused({ reason: "away" });
  host.paused(null);
  host.message(null, "third", "dropped");
  expect(content(await host.show())).toEqual([{ id: `${prefix}1`, text: "first" }, { id: `${prefix}2`, text: "Sure" }]);
  host.message(1, "and quickly", "running");
  host.say(1, text("On it"));
  host.say(1, done);
  host.message(2, "second", "running");
  expect((await host.show()).at(-1)).toMatchObject({ role: "user", id: `${prefix}6`, text: "second" });
  host.say(2, text("Done"));
  const live = await host.show();
  expect(host.read).toHaveBeenCalledOnce();
  expect(content(live)).toEqual(content(await host.afresh()));
  expect(content(live).map(row => row.text)).toEqual(["first", "Sure", "and quickly", "On it", "second", "Done"]);
});

it("places a message that starts while the history is being read", async () => {
  const host = setup();
  host.message(1, "first", "running");
  const release = host.slow();
  const early = host.show();
  await vi.waitFor(() => expect(host.read).toHaveBeenCalled());
  host.message(null, "second", "queued");
  host.say(1, text("Sure"));
  host.message(1, "and quickly", "running");
  host.say(1, done);
  host.message(2, "second", "running");
  host.say(2, text("Done"));
  release();
  await early;
  const live = await host.show();
  expect(host.read).toHaveBeenCalledOnce();
  expect(content(live)).toEqual(content(await host.afresh()));
});

it("keeps a placeholder title without inventing a command", async () => {
  const host = setup();
  host.record(1, prompt("go"));
  host.say(1, { kind: "update", update: { sessionUpdate: "tool_call", toolCallId: "a", title: "Running shell command", kind: "execute", status: "in_progress" } });
  host.say(1, { kind: "done", stopReason: "cancelled" });
  const row = (await host.show())[1];
  expect(row).toMatchObject({ title: "Running shell command", rawOutput: { _zerosToolCompletion: "stopped" } });
  expect(row).not.toHaveProperty("rawInput.command");
});

it("keeps the host's command and earlier failures after cancellation, live and on replay", async () => {
  const host = setup();
  host.record(1, prompt("go"));
  host.say(1, tool("a", "pending")); host.say(1, tool("a", "failed"));
  host.say(1, { kind: "update", update: { sessionUpdate: "tool_call", toolCallId: "b", title: "Running pnpm test", kind: "execute", status: "in_progress" } });
  await host.show();
  host.say(1, { kind: "done", stopReason: "cancelled" });
  for (const rows of [await host.show(), await host.afresh()]) {
    expect(rows.slice(1)).toMatchObject([{ status: "failed" }, { status: "completed",
      rawInput: { command: "pnpm test" }, rawOutput: { _zerosToolCompletion: "stopped" }, content: [] }]);
  }
});

it.each(["plain", "open code block"])("keeps the notice separate after 4 MiB of unkeyed text, live and reopened (%s)", async kind => {
  const host = setup(), notice = "Nothing came from the agent for an hour, so this turn was stopped.";
  host.record(1, prompt("List the results"));
  await host.show();
  const body = (kind === "plain" ? "" : "```txt\n").padEnd(4 * 1024 * 1024, "x");
  for (let offset = 0; offset < body.length; offset += 8192)
    host.say(1, { kind: "update", update: { sessionUpdate: "agent_message_chunk", text: body.slice(offset, offset + 8192) } });
  host.say(1, chunk(`host-notice:${TURN(1)}`, notice));
  host.say(1, { kind: "done", stopReason: "failed" });
  for (const rows of [await host.show(), await host.afresh()]) {
    expect(rows[0]).toMatchObject({ turnSummary: { status: "failed" } });
    expect(rows).toHaveLength(3);
    expect(rows[1]!.text === body).toBe(true);
    expect(rows[2]).toMatchObject({ role: "system", hostNotice: true, text: notice });
  }
});

it("does not classify provider text or a different turn's id as a host notice", async () => {
  const host = setup();
  host.record(1, prompt("go"));
  host.say(1, chunk(`host-notice:${TURN(2)}`, "Nothing came from the agent for an hour, so this turn was stopped."));
  host.say(1, done);
  expect((await host.show())[1]).toMatchObject({ role: "agent" });
});

it("says how a turn ended and how long it took, and ends what Stop cut off", async () => {
  const host = setup(), summary = (rows: object[]) => (rows[0] as { turnSummary?: object }).turnSummary;
  host.record(1, prompt("go")); host.say(1, tool("a", "pending")); host.say(1, tool("b", "pending")); host.say(1, tool("b", "completed"));
  expect(summary(await host.show())).toBeUndefined();
  host.say(1, { kind: "done", stopReason: "cancelled" });
  for (const rows of [await host.show(), await host.afresh()]) {
    expect(rows.map(row => row.status)).toEqual([undefined, "completed", "completed"]);
    expect(rows[1]).toMatchObject({ title: "Run", rawOutput: { _zerosToolCompletion: "stopped" } });
    expect(summary(rows)).toMatchObject({ status: "cancelled", stopReason: "cancelled", startedAt: rows[0]!.createdAt, endedAt: expect.any(Number) });
  }
  // A step in the background goes on after an ordinary end.
  host.record(2, prompt("again")); host.say(2, tool("c", "pending")); host.say(2, done);
  host.record(3, prompt("and again")); host.say(3, tool("d", "pending")); host.say(3, { kind: "done", stopReason: "interrupted" });
  const rows = await host.afresh();
  expect(rows.slice(3).map(row => [row.status, summary([row])])).toEqual([[undefined, expect.objectContaining({ status: "completed", stopReason: "end_turn" })], ["pending", undefined],
    [undefined, expect.objectContaining({ status: "cancelled", stopReason: "interrupted" })], ["completed", undefined]]);
  expect(rows.at(-1)).toMatchObject({ rawOutput: { _zerosToolCompletion: "stopped" } });
});

it("reads the history when a turn ended without saying so", async () => {
  const host = setup();
  host.message(1, "first", "running");
  await host.show();
  host.record(1, { kind: "done", stopReason: "interrupted" });
  host.message(2, "second", "running");
  host.say(2, text("Done"));
  expect(content(await host.show())).toEqual([{ id: `${prefix}1`, text: "first" }, { id: `${prefix}3`, text: "second" }, { id: `${prefix}4`, text: "Done" }]);
  expect(host.read).toHaveBeenCalledTimes(2);
});

it("reads the history again after a gap, a new snapshot, a replay that brings something, or a change of access", async () => {
  const host = setup();
  host.record(1, prompt("go"));
  host.say(1, text("a"));
  await host.show();
  const reads = () => { const count = host.read.mock.calls.length; host.read.mockClear(); return count; };
  reads();

  host.sync("replayed");
  host.say(1, text("b"));
  expect((await host.show()).at(-1)).toMatchObject({ text: "ab" });
  expect(reads()).toBe(1);

  // Lost on the way here: the next event's number doesn't follow.
  host.record(1, text("c"));
  host.bridge.apply({ kind: "event", hostId: HOST, stream: STREAM(3), seq: 9, order: { bootId: BOOT, sequence: 9 }, event: { workspaceId: WS, chatId: CHAT, turnId: TURN(1), ...text("d") } });
  expect(host.resync).toHaveBeenCalledOnce();
  expect((await host.show()).at(-1)).toMatchObject({ text: "abc" });
  expect(reads()).toBe(1);
  // Nothing is followed until the new snapshot arrives.
  await host.show();
  expect(reads()).toBe(1);
  host.sync();
  await host.show();
  await host.show();
  expect(reads()).toBe(1);

  host.bridge.apply({ kind: "hosts", enabled: true, hosts: [view({ grant: { repositories: { web: ["read", "edit"] } } })] });
  host.sync();
  await host.show();
  expect(reads()).toBe(1);
  host.bridge.apply({ kind: "hosts", enabled: true, hosts: [view({ connected: false })] });
  await expect(host.show()).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
});

it("asks once for two readers, and again after a read that failed", async () => {
  const host = setup();
  host.record(1, prompt("go"));
  host.read.mockResolvedValueOnce({ ok: false, reason: "failed" } as never);
  const failed = await Promise.allSettled([host.show(), host.show()]);
  expect(failed.map(result => result.status)).toEqual(["rejected", "rejected"]);
  expect(host.read).toHaveBeenCalledOnce();
  expect(await host.show()).toHaveLength(1);
});

it("keeps a bounded number of chats and of unread events", async () => {
  const host = setup();
  const chats = Array.from({ length: 40 }, (_, n) => id(4, n + 1));
  for (const chatId of chats) {
    host.record(1, prompt("go"), chatId);
    await host.show(chatId);
  }
  host.read.mockClear();
  await host.show(chats.at(-1));
  expect(host.read).not.toHaveBeenCalled();
  await host.show(chats[0]);
  expect(host.read).toHaveBeenCalledOnce();
  // A turn nobody is looking at: its events are let go, and the chat is read when it is opened.
  host.record(1, done);
  host.record(2, prompt("next"));
  for (let n = 0; n < 3_000; n += 1) host.say(2, chunk("m2", "."));
  expect((await host.show()).at(-1)!.text).toHaveLength(3_000);
});

/** What stands under each prompt, from the top. */
const turns = (rows: unknown[]) => groupMessagesIntoTurns(rows as AgentMessage[])
  .map(turn => [turn.userPrompt?.text ?? null, turn.isSteer, turn.events.map(event => event.kind === "text" ? event.text : event.kind)]);

it("shows an answer under its question, live and when opened again", async () => {
  const host = setup();
  await host.show();
  host.message(1, "Fix the build", "running");
  host.say(1, tool("t1", "pending"));
  host.say(1, chunk("m1", "Finished"));
  host.say(1, done);
  host.message(2, "And the tests", "running");
  host.say(2, chunk("m2", "Those too"));
  const expected = [["Fix the build", false, ["tool", "Finished"]], ["And the tests", false, ["Those too"]]];
  expect(turns(await host.show())).toEqual(expected);
  expect(turns(await host.afresh())).toEqual(expected);
});

it("names the file an agent read as Local does, live and when opened again", async () => {
  const host = setup();
  await host.show();
  host.message(1, "Look at the build", "running");
  host.say(1, { kind: "update", update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read ./src/a.ts", kind: "read", status: "completed", locations: [{ path: "src/a.ts" }] } });
  host.say(1, { kind: "update", update: { sessionUpdate: "tool_call", toolCallId: "t2", title: "Read two files", kind: "read", status: "completed", locations: [{ path: "a.ts" }, { path: "b.ts" }] } });
  const files = (rows: unknown[]) => (rows as AgentMessage[]).flatMap(row => row.kind === "tool" ? [metaForEvent(row).filePath] : []);
  expect(files(await host.show())).toEqual(["src/a.ts", undefined]);
  expect(files(await host.afresh())).toEqual(["src/a.ts", undefined]);
});

it("keeps a message sent into a running turn in that turn, on every page", async () => {
  const host = setup();
  await host.show();
  host.message(1, "Fix the build", "running");
  for (let n = 0; n < 250; n += 1) host.say(1, chunk(`a${n}`, `a${n}`));
  host.message(1, "Only on Linux", "running");
  host.say(1, chunk("b", "On Linux"));
  const expected = [["Fix the build", false, 250], ["Only on Linux", true, 1]];
  const counted = (rows: unknown[]) => turns(rows).map(([text, steer, events]) => [text, steer, (events as unknown[]).length]);
  expect(counted(await host.show())).toEqual(expected);
  expect(counted(await host.afresh())).toEqual(expected);
});

it("keeps who wrote a message, as it arrives and as the history has it", async () => {
  const host = setup();
  host.record(1, prompt("Fix the build"));
  host.record(1, done);
  await host.show();
  host.message(2, "And the tests", "running");
  const live = await host.show(), read = await host.afresh();
  for (const rows of [live, read]) {
    expect(rows.at(-1)).toMatchObject({ role: "user", text: "And the tests", sender: { controllerId: id(6, 3) } });
    expect(rows[0]).not.toHaveProperty("sender");
  }
});

it("shows a computer's own word that handed over work is over as a row, and hides nothing that somebody wrote", async () => {
  const host = setup(), over = agentHandoverOver([{ sessionId: chatKey(CHAT), ended: "completed" }]);
  host.record(1, prompt("Fix the build"));
  await host.show();
  host.message(2, over, "running");
  host.message(3, `${over}\n\nAnd push it.`, "running");
  for (const rows of [await host.show(), await host.afresh()]) {
    expect(rows[1]).toMatchObject({ role: "user", text: AGENT_HANDOVER_OVER_LABEL, retryText: over, autoAction: AGENT_HANDOVER_OVER_ACTION });
    expect(rows[2]).toMatchObject({ role: "user", text: `${over}\n\nAnd push it.` });
    expect(rows[2]).not.toHaveProperty("autoAction");
  }
});

it("keeps what was read through a dropped connection, and reads it again after a replay only once something happened there", async () => {
  const host = setup();
  const report = (change: Partial<RemoteHostView>) => host.bridge.apply({ kind: "hosts", enabled: true, hosts: [view(change)] });
  const texts = async () => (await host.bridge.savedMessages(chatKey(CHAT)))?.map(message => message.kind === "text" && message.text);
  host.record(1, prompt("Fix the build"));
  await host.show();
  const reads = host.read.mock.calls.length;
  report({ connected: false, reconnects: true });
  expect(await texts()).toEqual(["Fix the build"]);
  host.sync("replayed");
  report({ connected: true, reconnects: true });
  expect((await host.show()).map(row => row.text)).toEqual(["Fix the build"]);
  expect(host.read.mock.calls.length).toBe(reads);
  host.say(1, text("Done meanwhile"));
  // When it was said there, not when this device heard of it.
  expect((await host.show()).map(row => [row.text, row.createdAt])).toEqual([["Fix the build", 1_000], ["Done meanwhile", 1_001]]);
  host.say(1, text(", all of it"));
  expect((await host.show()).map(row => row.text)).toEqual(["Fix the build", "Done meanwhile, all of it"]);
  expect(host.read.mock.calls.length).toBe(reads + 1);

  // Lost while it was away: gone before the connection is back.
  report({ connected: false, reconnects: true });
  host.bridge.apply({ kind: "access", hostId: HOST, changed: [], removed: [WS] });
  expect(await texts()).toBeUndefined();
});

it.each<[string, Partial<RemoteHostView>]>([["no longer connects by itself", {}], ["passed its limit", { reconnects: true, expired: true }], ["was not confirmed in time", { reconnects: true, unconfirmed: true }], ["was paired again", { reconnects: true, pairing: "b".repeat(32) }]])(
  "lets go of what was read once the computer %s", async (_, change) => {
    for (const dropped of [true, false]) {
      const host = setup();
      host.record(1, prompt("Fix the build"));
      await host.show();
      if (dropped) host.bridge.apply({ kind: "hosts", enabled: true, hosts: [view({ connected: false, reconnects: true })] });
      host.bridge.apply({ kind: "hosts", enabled: true, hosts: [view({ connected: false, ...change })] });
      expect(await host.bridge.savedMessages(chatKey(CHAT))).toBeNull();
      expect(host.bridge.content(HOST)).toBeNull();
    }
  });

it("shows a finished plan as Local does, and keeps it once the person has decided", async () => {
  const host = setup(), plan = (status: string, text: string, title?: string) => ({ kind: "update", update: { sessionUpdate: "tool_call_update", toolCallId: "p", ...(title && { title }), kind: "switch_mode", status, content: [{ type: "text", text }] } });
  host.record(1, prompt("go"));
  host.say(1, { kind: "update", update: { sessionUpdate: "tool_call", toolCallId: "p", title: "ExitPlanMode", kind: "switch_mode", status: "pending" } });
  host.say(1, plan("pending", "# Plan\n\nAdd a line", "ExitPlanMode"));
  host.say(1, plan("completed", "User has approved your plan.", "ExitPlanMode"));
  host.say(1, { kind: "update", update: { sessionUpdate: "tool_call", toolCallId: "q", title: "Creating plan", kind: "other", status: "completed", content: [{ type: "text", text: "Cursor's plan" }] } });
  host.say(1, { kind: "update", update: { sessionUpdate: "tool_call", toolCallId: "r", title: "Run", kind: "execute", status: "in_progress", content: [{ type: "text", text: "no plan" }] } });
  for (const rows of [await host.show(), await host.afresh()]) {
    expect(rows.slice(-2)).toMatchObject([{ rawInput: { plan: "Cursor's plan" } }, { content: [{ content: { text: "no plan" } }] }]);
    expect(rows.at(-1)).not.toHaveProperty("rawInput.plan");
    expect(rows.at(-3)).toMatchObject({ kind: "tool", toolKind: "switch_mode", title: "ExitPlanMode", status: "completed", rawInput: { plan: "# Plan\n\nAdd a line" } });
  }
});

it("goes on after what somebody took back, under the numbers that its computer gives", async () => {
  const host = setup(), said = async () => (await host.show()).map(row => row.text);
  for (const [turn, words] of [[1, "one"], [2, "two"]] as const) { host.record(turn, prompt(words)); host.say(turn, text(`Answer to ${words}`)); host.say(turn, done); }
  expect(await said()).toEqual(["one", "Answer to one", "two", "Answer to two"]);
  const undo = host.rewind(4);
  expect(await said()).toEqual(["one", "Answer to one"]);
  undo();
  expect(await said()).toEqual(["one", "Answer to one", "two", "Answer to two"]);
  host.rewind(4);
  await host.show();
  host.message(3, "three", "running"); host.say(3, text("Answer"));
  const live = await host.show();
  expect(live.map(row => [row.id, row.text])).toEqual([[`${prefix}1`, "one"], [`${prefix}2`, "Answer to one"], [`${prefix}7`, "three"], [`${prefix}8`, "Answer"]]);
  expect(content(await host.afresh())).toEqual(content(live));
  host.say(3, done); host.rewind(1);
  expect(await host.show()).toEqual([]);
  host.message(4, "New", "running");
  expect((await host.show()).map(row => row.id)).toEqual([`${prefix}10`]);
});

describe("going back from here", () => {
  const REWIND = id(7, 9), at = { from: 4, lastPrompt: 4 };
  async function twoTurns() {
    const host = setup({ goesBack: true });
    for (const turn of [1, 2]) { host.record(turn, prompt(`Question ${turn}`)); host.say(turn, text(`Answer ${turn}`)); host.say(turn, done); }
    await host.show();
    const said = async () => (await host.show()).map(row => row.text), ask = (op: string, params: Record<string, unknown>) => workspaceOp(host.client, op as never, params as never) as Promise<Record<string, unknown>>;
    return { ...host, said, ask };
  }

  it("resets a chat through the window's own request, and undoes it", async () => {
    const host = await twoTurns(), taken = { state: "rewound", rewindId: REWIND, from: 4, to: 6 };
    let undo!: () => void;
    host.operate.mockImplementation(async (_host, operation) => {
      if (operation === "chats.rewind") { undo = host.rewind(4); return { ok: true, result: taken }; }
      undo(); return { ok: true, result: { state: "undone" } };
    });
    const { resetId } = await host.ask("turns.reset", { chatId: chatKey(CHAT), turnId: `${prefix}4`, mode: "transcriptOnly" });
    expect(resetId).toBe(remoteScopedId(target, REWIND));
    expect(await host.said()).toEqual(["Question 1", "Answer 1"]);
    expect(await host.ask("turns.undoReset", { resetId })).toMatchObject({ transcriptRestored: true, messagesRestored: 2 });
    expect(await host.said()).toEqual(["Question 1", "Answer 1", "Question 2", "Answer 2"]);
    expect(host.operate.mock.calls.map(([, operation, , params]) => [operation, params])).toEqual([["chats.rewind", { chatId: CHAT, at }], ["chats.undoRewind", { chatId: CHAT, rewindId: REWIND }]]);
    // Its computer keeps no picture of the files.
    await expect(host.ask("turns.reset", { chatId: chatKey(CHAT), turnId: `${prefix}4`, mode: "transcriptAndFiles" })).rejects.toMatchObject({ code: "REMOTE_UNSUPPORTED" });
  });

  it("says that an undo comes too late", async () => {
    const host = await twoTurns();
    host.operate.mockResolvedValueOnce({ ok: true, result: { state: "rewound", rewindId: REWIND, from: 4, to: 6 } }).mockResolvedValueOnce({ ok: true, result: { state: "gone" } });
    const resetId = await host.bridge.rewind(chatKey(CHAT), `${prefix}4`);
    await expect(host.bridge.undoRewind(resetId!)).rejects.toThrow(/continued since/);
    await expect(host.bridge.undoRewind("another")).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
  });

  it("asks what became of an answer that got lost, and never sends twice", async () => {
    const lost = { ok: false, reason: "uncertain", operationId: id(7, 8) };
    for (const [status, edit] of [[{ state: "succeeded", result: { state: "rewound", rewindId: REWIND, from: 4, to: 6 } }, false], [{ state: "running", turnId: TURN(3) }, true], [{ state: "queued" }, true]] as const) {
      const host = await twoTurns();
      host.operate.mockResolvedValueOnce(lost); host.checkStatus.mockResolvedValueOnce({ ok: true, result: status });
      expect(await host.bridge.rewind(chatKey(CHAT), `${prefix}4`, edit ? "Better" : undefined)).toBe(edit ? null : remoteScopedId(target, REWIND));
      expect(host.operate.mock.calls.map(([, operation, , params]) => [operation, params])).toEqual([edit ? ["AGENT_PROMPT", { chatId: CHAT, prompt: "Better", rewinds: at }] : ["chats.rewind", { chatId: CHAT, at }]]);
    }
    const host = await twoTurns();
    host.operate.mockResolvedValueOnce(lost); host.checkStatus.mockResolvedValueOnce({ ok: false, reason: "not-connected" });
    await expect(host.bridge.rewind(chatKey(CHAT), `${prefix}4`, "Better")).rejects.toThrow(/No answer came back/);
    expect(host.operate).toHaveBeenCalledOnce();
  });

  it("names the files that are left, and says nothing of any where it knows of none", async () => {
    const plan: MessageFile = { attachmentId: id(9, 1), name: "plan.png", mimeType: "image/png", size: 3 }, more: MessageFile = { ...plan, attachmentId: id(9, 2) };
    const host = setup({ goesBack: true, files: { [id(7, 1)]: [plan] } }), sent = () => host.operate.mock.calls.map(call => call[3] as unknown);
    host.record(1, sentBy(1, "With a picture")); host.record(1, done); host.record(2, sentBy(2, "Without")); host.record(2, done);
    await host.show();
    host.operate.mockResolvedValue({ ok: true, result: { state: "queued", ahead: 0 } });
    const edit = async (seq: number, text: string, files?: MessageFile[]) => { await host.show(); await host.bridge.rewind(chatKey(CHAT), `${prefix}${seq}`, text, files); };
    await edit(1, "Both", [plan, more]); await edit(1, "", [more]); await edit(1, "None", []);
    await edit(3, "Words"); await edit(3, "Words", [more]);
    const first = { chatId: CHAT, rewinds: { from: 1, lastPrompt: 3 } }, second = { chatId: CHAT, rewinds: { from: 3, lastPrompt: 3 } }, [a, b] = [plan.attachmentId, more.attachmentId];
    expect(sent()).toEqual([{ ...first, prompt: "Both", attachments: [a, b] }, { ...first, prompt: "", attachments: [b] }, { ...first, prompt: "None", attachments: [] },
      { ...second, prompt: "Words" }, { ...second, prompt: "Words", attachments: [b] }]);
  });

  it("isn't offered by a computer from before", async () => {
    const host = setup();
    host.record(1, prompt("go")); host.record(1, done);
    await host.show();
    expect(await host.bridge.rewindRights(chatKey(CHAT))).toBeNull();
    await expect(host.bridge.rewind(chatKey(CHAT), `${prefix}1`)).rejects.toMatchObject({ code: "REMOTE_UNSUPPORTED" });
    expect(host.operate).not.toHaveBeenCalled();
  });
});

it("says who took back what somebody else had written, once and in its place", async () => {
  const host = setup(), LINE = "Arun went back to an earlier message.";
  const said = (rows: { text?: string }[]) => rows.map(row => row.text);
  for (const words of ["one", "two", "three"]) { const turn = Number({ one: 1, two: 2, three: 3 }[words]); host.record(turn, prompt(words)); host.say(turn, done); }
  await host.show();
  host.rewind(5, true, "Arun");
  expect(said(await host.show())).toEqual(["one", "two", LINE]);
  host.message(4, "four", "running"); host.say(4, done);
  const rows = await host.show();
  expect(said(rows)).toEqual(["one", "two", LINE, "four"]);
  expect(rows[2]).toMatchObject({ id: `${prefix}5`, role: "system", wentBack: true, turnId: rows[1]!.id });
  expect(content(await host.afresh())).toEqual(content(rows));
  // On the page that holds what stands before it.
  expect(said((await bridgeMessageWindowOlder(host.client, chatKey(CHAT), 200, rows[3]!.id)).map(({ payload }) => JSON.parse(payload) as { text?: string }))).toEqual(["one", "two", LINE]);
  host.rewind(1, true, "Arun");
  expect(said(await host.show())).toEqual([LINE]);
  host.message(5, "Anew", "running"); host.say(5, done);
  expect(said(await host.show())).toEqual([LINE, "Anew"]);
  // Read again after a message that this window heard nothing of.
  host.record(6, prompt("Unheard")); host.say(6, text("Yes"));
  expect(said(await host.show())).toEqual([LINE, "Anew", "Unheard", "Yes"]);
  expect(said(await host.afresh())).toEqual([LINE, "Anew", "Unheard", "Yes"]);
});

it("goes on after what was written and taken back while this window heard nothing", async () => {
  const host = setup(), said = async () => (await host.show()).map(row => row.text);
  host.record(1, prompt("one")); host.record(1, done);
  await host.show();
  host.record(2, prompt("two")); host.record(2, text("Answer")); host.record(2, done);
  host.rewind(3, false);
  // Exactly one page, so that it begins right behind what was taken back.
  host.record(3, prompt("three"));
  for (let part = 0; part < 198; part += 1) host.record(3, chunk("m", "."));
  host.say(3, chunk("m", " Yes"));
  expect(await said()).toEqual(["one", "three", `${".".repeat(198)} Yes`]);
});

it("reads a long chat whole where parts of it were taken back, and refuses one with a real hole", async () => {
  const host = setup(), every: string[] = [];
  let seq = 0;
  for (let turn = 1; turn <= 12; turn += 1) {
    const from = seq + 1, long = turn % 3 === 0 ? 330 : 110;
    host.record(turn, prompt(`Question ${turn}`));
    for (let part = 0; part < long; part += 1) host.record(turn, chunk(`m${part}`, `t${turn}p${part}`));
    host.record(turn, done);
    seq += long + 2;
    // Each third one was asked again.
    if (turn % 3 === 2) host.rewind(from, false);
    else every.push(`Question ${turn}`);
  }
  const rows = await host.show(), older: { text?: string }[] = [];
  for (let first = rows[0]!.id; ;) {
    const page = (await bridgeMessageWindowOlder(host.client, chatKey(CHAT), 200, first)).map(({ payload }) => JSON.parse(payload) as { id: string; text?: string });
    if (!page.length) break;
    older.unshift(...page); first = page[0]!.id;
  }
  const questions = [...older, ...rows].flatMap(row => row.text?.startsWith("Question") ? [row.text] : []);
  expect(questions).toEqual(every);
  expect([...older, ...rows].filter(row => /^t\d+p\d+$/.test(row.text ?? "")).length).toBe(4 * 110 + 4 * 330);
  // A number that is missing without a word.
  const holed = setup();
  holed.record(1, prompt("go")); holed.say(1, text("a"));
  await holed.show();
  holed.record(1, text("b")); holed.record(1, text("c"));
  holed.read.mockImplementationOnce(async () => ({ ok: true, result: { chatId: CHAT, hasOlder: false, entries: [{ seq: 4, turnId: TURN(1), recordedAt: 1, ...text("c") }] } }));
  holed.message(2, "next", "running");
  await expect(holed.show()).rejects.toMatchObject({ reason: "invalid-response" });
});

it("shows a message with the files it came with, and asks for those of each message once", async () => {
  const plan: MessageFile = { attachmentId: id(9, 1), name: "plan (1).png", mimeType: "image/png", size: 3 }, notes: MessageFile = { attachmentId: id(9, 2), name: "notes.md", mimeType: "text/markdown", size: 5 };
  const host = setup({ files: { [id(7, 1)]: [plan, notes], [id(7, 3)]: [plan] } }), asked = () => host.read.mock.calls.filter(call => call[1] === "chats.attachments").map(call => (call[3] as unknown as { operationIds: string[] }).operationIds);
  host.record(1, sentBy(1, "Read these"));
  host.record(1, done);
  host.record(2, sentBy(2, "Go on"));
  const shown = (file: MessageFile, kind: string, path: string) => ({ name: file.name, mimeType: file.mimeType, size: file.size, kind, delivery: "reference", attachmentId: file.attachmentId, diskPath: `.context/attachments/${file.attachmentId}/${path}` });
  const files = [shown(plan, "image", "plan_1_.png"), shown(notes, "file", "notes.md")];
  const [first, second] = await host.show();
  expect(first).toMatchObject({ text: "Read these", attachments: files, segments: [...files.map(file => ({ ...file, type: "attachment" })), { type: "text", text: "Read these" }] });
  expect(second).toMatchObject({ text: "Go on" });
  expect(second).not.toHaveProperty("attachments");
  expect(asked()).toEqual([[id(7, 1), id(7, 2)]]);

  // One that arrives while somebody looks, with a file and without a word.
  host.say(2, chunk("m", "Working"));
  host.say(2, done);
  host.record(3, sentBy(3, ""));
  host.say(3, chunk("n", "I see it"));
  expect((await host.show()).filter(row => row.role === "user").at(-1)).toMatchObject({ text: "", segments: [{ type: "attachment", name: "plan (1).png" }] });
  await host.show();
  expect(asked()).toEqual([[id(7, 1), id(7, 2)], [id(7, 3)]]);
});

it("shows messages without their files while nobody answers for them, and with them later", async () => {
  const plan: MessageFile = { attachmentId: id(9, 1), name: "plan.png", mimeType: "image/png", size: 3 }, host = setup({ files: { [id(7, 1)]: [plan] } });
  host.record(1, sentBy(1, "Look"));
  const answer = host.read.getMockImplementation()!;
  host.read.mockImplementation(async (...asked) => asked[1] === "chats.attachments" ? { ok: false, reason: "uncertain" } as never : answer(...asked));
  expect((await host.show())[0]).not.toHaveProperty("attachments");
  host.read.mockImplementation(answer);
  expect((await host.show())[0]).toMatchObject({ text: "Look", attachments: [{ name: "plan.png" }] });
});

it("shows the files of a message that came while it asked for another one's", async () => {
  const plan: MessageFile = { attachmentId: id(9, 1), name: "plan.png", mimeType: "image/png", size: 3 }, host = setup({ files: { [id(7, 1)]: [plan], [id(7, 2)]: [plan] } });
  host.record(1, sentBy(1, "One"));
  const answer = host.read.getMockImplementation()!;
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  host.read.mockImplementation(async (...asked) => { if (asked[1] === "chats.attachments") await slow; return answer(...asked); });
  const early = host.show(), asked = () => host.read.mock.calls.map(call => call[1]);
  await vi.waitFor(() => expect(asked()).toContain("chats.attachments"));
  host.record(2, sentBy(2, "Two"));
  host.say(2, chunk("m", "Working"));
  const late = host.show();
  await vi.waitFor(() => expect(asked().filter(operation => operation === "messages.window")).toHaveLength(2));
  await new Promise(resolve => setImmediate(resolve));
  release();
  await early;
  expect((await late).filter(row => row.role === "user")).toMatchObject([{ text: "One", attachments: [{ name: "plan.png" }] }, { text: "Two", attachments: [{ name: "plan.png" }] }]);
});

it("asks a computer from before files for none", async () => {
  const host = setup();
  host.record(1, sentBy(1, "Look"));
  expect((await host.show())[0]).not.toHaveProperty("attachments");
  expect(host.read.mock.calls.map(call => call[1])).toEqual(["messages.window"]);
});

it("shows older messages with their files too", async () => {
  const plan: MessageFile = { attachmentId: id(9, 1), name: "plan.png", mimeType: "image/png", size: 3 }, host = setup({ files: { [id(7, 1)]: [plan] } });
  host.record(1, sentBy(1, "Look"));
  for (let n = 0; n < 300; n += 1) host.record(1, tool(`t${n}`, "pending"));
  host.record(1, done);
  for (let n = 2; n < 230; n += 1) { host.record(n, prompt(`next ${n}`)); host.record(n, done); }
  const newest = await bridgeMessageWindowSnapshot(host.client, chatKey(CHAT), 200);
  let rows = newest.messages, found: unknown;
  while (!found && rows.length) {
    rows = await bridgeMessageWindowOlder(host.client, chatKey(CHAT), 200, rows[0]!.msgId);
    found = rows.map(({ payload }) => JSON.parse(payload) as { text?: string }).find(row => row.text === "Look");
  }
  expect(found).toMatchObject({ attachments: [{ name: "plan.png" }] });
});

it("keeps the last real number across omitted chunks and shares the history read on a quick return", async () => {
  const host = setup();
  host.record(1, prompt("first"));
  await host.show();
  host.say(1, text("A"));
  host.record(1, text("B"));
  host.deliver({ kind: "deferred", turnId: TURN(1) });
  host.record(1, text("C"));
  host.say(1, text("D"));
  const release = host.slow();
  const first = host.show(), back = host.show();
  await vi.waitFor(() => expect(host.read).toHaveBeenCalledTimes(2));
  host.say(1, text("E"));
  release();
  const [one, two] = await Promise.all([first, back]);
  expect(one).toEqual(two);
  expect(one.at(-1)?.text).toBe("ABCDE");
  host.say(1, done);
  host.message(2, "next", "running");
  host.say(2, text("F"));
  const live = await host.show();
  expect(host.read).toHaveBeenCalledTimes(2);
  expect(host.resync).not.toHaveBeenCalled();
  expect(content(live)).toEqual(content(await host.afresh()));
});

it("does not count an early read of a hidden turn as the end of the omission", async () => {
  const host = setup();
  host.record(1, prompt("first"));
  await host.show();
  const focus = (visible: boolean) => host.bridge.apply({
    kind: "focus", hostId: HOST, stream: STREAM(2), chats: visible ? [{ workspaceId: WS, chatId: CHAT }] : [],
  });
  focus(false);
  host.record(1, text("a"));
  host.deliver({ kind: "deferred", turnId: TURN(1) });
  await host.show();
  host.record(1, text("b"));
  focus(true);
  host.say(1, text("c"));
  expect((await host.show()).at(-1)?.text).toBe("abc");
  host.say(1, done);
  expect(content(await host.show())).toEqual(content(await host.afresh()));
});

it.each(["claude", "codex", "cursor"])("limits interrupted command rows to Claude chats (%s)", async agentId => {
  const host = setup({ agentId });
  host.record(1, prompt("go"));
  host.say(1, tool("cmd", "pending"));
  host.say(1, { kind: "update", update: { sessionUpdate: "tool_call", toolCallId: "file", title: "Read", kind: "read", status: "in_progress" } });
  await host.show();
  host.say(1, { kind: "done", stopReason: "cancelled" });
  for (const rows of [await host.show(), await host.afresh()]) {
    expect(rows.slice(1).map(row => row.status)).toEqual([agentId === "claude" ? "completed" : "failed", "failed"]);
  }
});

it("continues from the exact entry after a deferred replay without rereading the prompt", async () => {
  const h = setup();
  h.record(1, prompt("p"));
  await h.show();
  h.say(1, text("before"));
  h.sync("replayed");
  h.record(1, text(" away"));
  h.deliver({ kind: "deferred", turnId: TURN(1) });
  expect((await h.show()).at(-1)?.text).toBe("before away");
  h.say(1, text(" back"));
  h.say(1, done);
  expect((await h.show()).at(-1)?.text).toBe("before away back");
  expect(h.read).toHaveBeenCalledTimes(2);
});

it("bounds a warm read to a small tail and the exact remaining gap", async () => {
  const h = setup();
  h.record(1, prompt("go"));
  for (let i = 0; i < 150; i++) h.record(1, text("a"));
  await h.show();
  h.read.mockClear();
  for (let i = 0; i < 12; i++) h.record(1, text("b"));
  h.deliver({ kind: "deferred", turnId: TURN(1) });
  expect((await h.show()).at(-1)?.text).toBe("a".repeat(150) + "b".repeat(12));
  const pages = h.read.mock.calls.map(call => call[3] as { limit: number });
  expect(pages[0]!.limit).toBeLessThanOrEqual(6);
  expect(pages.reduce((n, page) => n + page.limit, 0)).toBe(12);
});

it("shows a Claude command interrupted while hidden as stopped on return", async () => {
  const host = setup({ agentId: "claude" });
  host.record(1, prompt("go"));
  await host.show();
  const focus = (visible: boolean) => host.bridge.apply({
    kind: "focus", hostId: HOST, stream: STREAM(2), chats: visible ? [{ workspaceId: WS, chatId: CHAT }] : [],
  });
  focus(false);
  host.record(1, tool("cmd", "pending"));
  host.deliver({ kind: "deferred", turnId: TURN(1) });
  host.say(1, { kind: "done", stopReason: "interrupted" });
  focus(true);
  const back = await host.show();
  expect(back[1]).toMatchObject({ status: "completed", rawOutput: { _zerosToolCompletion: "stopped" } });
  expect(back[1]).toEqual((await host.afresh())[1]);
});

it.each(["claude", "codex"])("keeps the interruption on the opening prompt for %s, live and after reload", async agentId => {
  const host = setup({ agentId });
  host.record(1, prompt("go"));
  host.say(1, text("I saved this part."));
  await host.show();
  host.say(1, { kind: "done", stopReason: "interrupted", interruption: "restart" });
  for (const rows of [await host.show(), await host.afresh()]) {
    expect(rows[0]).toMatchObject({ turnSummary: { remoteInterruption: "restart-saved" } });
    expect(rows).toHaveLength(2);
  }
});

it.each([["restart", "restart"], ["recovered", "restart"], ["unknown", "unknown"], ["future", "unknown"]])(
  "does not promise saved work without output for %s", async (interruption, expected) => {
    const host = setup();
    host.record(1, prompt("go"));
    host.record(1, { kind: "done", stopReason: "interrupted", interruption });
    expect((await host.show())[0]).toMatchObject({ turnSummary: { remoteInterruption: expected } });
  });

it("combines a gap and its ending across pages, including earlier history, without hiding other gaps", async () => {
  const host = setup({ splitBefore: 7 });
  host.record(1, prompt("earlier"));
  host.record(1, { kind: "gap", missing: 1 });
  host.record(1, done);
  host.record(2, prompt("go"));
  host.record(2, text("Partial answer"));
  host.record(2, { kind: "gap", missing: 1 });
  host.record(2, { kind: "done", stopReason: "interrupted", interruption: "restart" });
  const check = (rows: { text?: string }[]) => {
    expect(rows.filter(row => row.text?.includes("wasn't recorded"))).toHaveLength(1);
    expect(rows.find(row => row.text === "go")).toMatchObject({ turnSummary: { remoteInterruption: "restart" } });
  };
  check(await host.show());
  expect(host.read).toHaveBeenCalledTimes(2);
  check(await host.afresh());
  // The ending is the oldest of 200 entries, leaving its gap on the page before it.
  host.record(3, prompt("next"));
  for (let n = 0; n < 197; n++) host.record(3, text("x"));
  host.record(3, done);
  const rows = await host.afresh();
  expect(rows[0]?.text).toBe("next");
  const earlier = await bridgeMessageWindowOlder(host.client, chatKey(CHAT), 200, rows[0]!.msgId);
  check(earlier.map(row => JSON.parse(row.payload)));
});

it("keeps actual text next to a gap, even when it says exactly what the old gap said", async () => {
  const host = setup();
  const line = "Part of this turn wasn't recorded on the other computer.";
  host.record(1, prompt("go"));
  host.record(1, { kind: "gap", missing: 1 });
  host.record(1, text(line));
  host.record(1, { kind: "done", stopReason: "interrupted", interruption: "recovered" });
  const rows = await host.show();
  expect(rows.map(row => row.text)).toEqual(["go", line]);
  expect(rows[0]).toMatchObject({ turnSummary: { remoteInterruption: "restart" } });
});

it("keeps the previous gap and Claude ending without a reason", async () => {
  const host = setup();
  host.record(1, prompt("go"));
  host.record(1, { kind: "gap", missing: 1 });
  host.record(1, { kind: "done", stopReason: "interrupted" });
  const rows = await host.show();
  expect(rows[0]).toMatchObject({ turnSummary: { status: "cancelled" } });
  expect(rows[0]).not.toHaveProperty("turnSummary.remoteInterruption");
  expect(rows[1]?.text).toBe("Part of this turn wasn't recorded on the other computer.");
});
