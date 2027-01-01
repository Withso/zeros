import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RemoteHistoryResultSchema, type RemoteHistoryEvent, type RemoteChatHistory, type RemoteHistoryPage } from "@zeros/protocol/remote-history";
import { closeZerosDb, setZerosDbPathForTesting } from "../../db";
import {
  clearChatMessages, getChatMessagesFrom, queueStreamingChatMessages, reinsertChatMessages,
  truncateChatMessagesFrom, upsertChatMessagesBulk,
} from "../../db/messages";
import { CredentialTripwire } from "../credential-tripwire";
import { startTurn } from "../../db/turns";
import { settleOrphanRunningTurns } from "../../git/turn-recovery";
import { StoredChatHistory } from "../stored-history";

const scope = { workspaceId: randomUUID(), nativeWorkspaceId: "ws_123abc-main", bindingGeneration: 1 };
const chatId = randomUUID(), localId = "chat-local-1";
const ask = { chatId, limit: 200 };
const row = (id: string, fields: object = {}) => {
  const payload = { id, kind: "text", role: "agent", text: id, createdAt: 100, ...fields };
  return { msgId: id, kind: payload.kind, createdAt: 100, payload: JSON.stringify(payload) };
};
const write = (...rows: ReturnType<typeof row>[]) => upsertChatMessagesBulk(localId, rows);
const allowed = () => true;
let dir: string;
const connections: StoredChatHistory[] = [];
function connect() {
  const events: RemoteHistoryEvent[] = [];
  const tripwire = new CredentialTripwire();
  const history = new StoredChatHistory({
    resolve: (workspace, id) => workspace === scope.nativeWorkspaceId && id === chatId
      ? { localId, checkout: "/Users/dev/notes", home: "/Users/dev" } : null,
    tripwire, notify: event => events.push(event),
  });
  connections.push(history);
  return { history, events, tripwire };
}
function tail(result: RemoteChatHistory | null) {
  if (!result || "reset" in result || !result.cursor) throw new Error("Missing tail page");
  return result as RemoteHistoryPage & { cursor: string };
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "z-hist-"));
  setZerosDbPathForTesting(join(dir, "zeros.db"));
});
afterEach(() => {
  for (const history of connections.splice(0)) history.close();
  vi.useRealTimers();
  closeZerosDb();
  setZerosDbPathForTesting(null);
  rmSync(dir, { recursive: true, force: true });
});

it("keeps only the host's restart reason on another computer", async () => {
  const { history } = connect();
  history.interruption = () => "restart";
  write(row("prompt", { role: "user" }), row("answer", { turnId: "prompt" }));
  startTurn({ chatId: localId, turnId: "prompt", workspaceId: null, folder: dir,
    agentId: "claude", startedAt: 100, summary: null, preSnapshot: null });
  const { cursor } = tail(history.page(scope, ask, allowed));
  await settleOrphanRunningTurns(500);
  expect(history.changes(scope, { chatId, since: cursor }, allowed)).toMatchObject({ rows: [] });
  expect(getChatMessagesFrom(localId, "prompt")!.rows.at(-1)?.kind).toBe("error_notice");
  expect(tail(history.page(scope, ask, allowed)).rows).toMatchObject([
    { msgId: "prompt", message: { interruption: "restart" } }, { msgId: "answer" },
  ]);
});

it("opens an existing Local chat, flushes the growing reply, keeps the opening and refuses a foreign page id", () => {
  const { history } = connect();
  write(row("prompt", { role: "user" }), row("answer", { turnId: "prompt" }));
  queueStreamingChatMessages(localId, [row("answer", { turnId: "prompt", text: "updated" })]);
  upsertChatMessagesBulk("hidden", [row("foreign")]);
  const page = history.page(scope, { chatId, limit: 1 }, allowed)!;
  expect(page).toMatchObject({ chatId, turnOpening: { msgId: "prompt" }, rows: [
    { msgId: "answer", ord: 2, message: { text: "updated", turnId: "prompt" } },
  ], hasOlder: true });
  expect(history.page(scope, { ...ask, beforeMsgId: "answer" }, allowed)).toMatchObject({ hasOlder: false, rows: [{ msgId: "prompt" }] });
  expect(history.page(scope, { ...ask, beforeMsgId: "answer" }, allowed)).not.toHaveProperty("cursor");
  expect(history.page(scope, { ...ask, beforeMsgId: "foreign" }, allowed)).toEqual({ chatId, reset: true });
  expect(history.page(scope, { ...ask, chatId: randomUUID() }, allowed)).toBeNull();
});

it("preserves an unreadable user prompt as the opening of a paged turn", () => {
  const { history } = connect();
  write(row("prompt", { role: "user", text: 7 }), row("answer", { turnId: "prompt" }));
  expect(history.page(scope, { chatId, limit: 1 }, allowed)).toMatchObject({
    turnOpening: { msgId: "prompt", message: { kind: "omitted", userTurn: true } },
    rows: [{ msgId: "answer" }], hasOlder: true,
  });
});

it("keeps changes scoped to one reader, coalesces streaming rows, and stops on loss of access", () => {
  vi.useFakeTimers();
  const { history, events } = connect(), other = connect();
  let member = true;
  const { cursor } = tail(history.page(scope, ask, () => member));
  upsertChatMessagesBulk("hidden", [row("not-shared")]);
  vi.advanceTimersByTime(1500);
  expect(events).toEqual([]);
  // The first after a pause is told at once, and what follows it once a second.
  write(row("a"));
  vi.advanceTimersByTime(0);
  expect(events).toHaveLength(1);
  for (const text of ["one", "two", "three"]) {
    vi.advanceTimersByTime(300);
    queueStreamingChatMessages(localId, [row("a", { text })]);
  }
  vi.advanceTimersByTime(50);
  expect(events).toHaveLength(1);
  vi.advanceTimersByTime(50);
  expect(events).toEqual(Array(2).fill({ kind: "history", workspaceId: scope.workspaceId, chatId, cursor: expect.any(String) }));
  expect(other.events).toEqual([]);
  expect(other.history.changes(scope, { chatId, since: cursor }, allowed)).toEqual({ chatId, reset: true });
  expect(history.changes(scope, { chatId, since: cursor }, () => member)).toMatchObject({
    cursor: events[1]!.cursor, more: false, rows: [{ msgId: "a", message: { text: "three" } }],
  });
  write(row("b"));
  member = false;
  vi.advanceTimersByTime(1500);
  expect(events).toHaveLength(2);
  expect(history.page(scope, ask, () => member)).toBeNull();
  expect(history.changes(scope, { chatId, since: cursor }, () => member)).toBeNull();
});

it("resets on edit, undo, clear, binding change, restart and bounded change log overflow", () => {
  const { history } = connect();
  write(row("first"), row("second"));
  const cursor = () => tail(history.page(scope, ask, allowed)).cursor;
  const lost = (since: string) => expect(history.changes(scope, { chatId, since }, allowed)).toEqual({ chatId, reset: true });
  const before = cursor(), saved = getChatMessagesFrom(localId, "second")!;
  truncateChatMessagesFrom(localId, "second");
  lost(before);
  const cut = cursor();
  reinsertChatMessages(localId, saved.rows);
  lost(cut);
  const restored = cursor();
  clearChatMessages(localId);
  lost(restored);
  const empty = cursor();
  write(...Array.from({ length: 1100 }, (_, i) => row("m-" + i)));
  lost(empty);
  expect(history.changes({ ...scope, bindingGeneration: 2 }, { chatId, since: cursor() }, allowed)).toEqual({ chatId, reset: true });
  expect(connect().history.changes(scope, { chatId, since: cursor() }, allowed)).toEqual({ chatId, reset: true });
});

it("preserves a row's position without raw provider data, local attachment paths or planted credentials", () => {
  const { history, tripwire } = connect();
  const planted = randomUUID().replaceAll("-", "");
  tripwire.add("fixture", planted);
  const tool = { kind: "tool", toolCallId: "call", title: "Read /Users/dev/notes/file", status: "completed", updatedAt: 102,
    rawInput: { key: planted, todos: [{ content: "Check", status: "completed" }] },
    rawOutput: { key: planted, zerosQuestion: { outcome: "answered", summary: "yes" } } };
  const content = (text: string) => [{ type: "content", content: { type: "text", text } }];
  write(row("tool", { ...tool, content: content("safe") }), row("title", { ...tool, title: planted }),
    row("body", { ...tool, content: content(planted) }), row("text", { text: planted }),
    row("unknown", { kind: "future", diskPath: "/Users/dev/private" }), row("huge", { text: "start" + "界".repeat(110000) + "end" }));
  const page = tail(history.page(scope, ask, allowed));
  expect(JSON.stringify(page).includes(planted)).toBe(false);
  expect(JSON.stringify(page).includes("/Users/dev")).toBe(false);
  expect(page.rows[0]?.message).toMatchObject({ title: "Read ./file", content: [{ type: "text", text: "safe" }],
    todos: [{ content: "Check", status: "completed" }], questionStamp: { outcome: "answered", summary: "yes" } });
  expect(page.rows.slice(1, 5).map(r => r.message.kind)).toEqual(Array(4).fill("omitted"));
  expect(page.rows[5]?.message).toMatchObject({ kind: "text", text: expect.stringMatching(/^start.*characters not shown.*end$/s) });
});

it("returns the last delivered cursor when the byte limit splits a batch", () => {
  const { history } = connect();
  let since = tail(history.page(scope, ask, allowed)).cursor;
  write(...Array.from({ length: 6 }, (_, i) => row("m-" + i, { text: "界".repeat(30000) })));
  const page = tail(RemoteHistoryResultSchema.parse(history.page(scope, ask, allowed)));
  expect(page.hasOlder).toBe(true);
  const ids = [];
  for (let i = 0; i < 6; i++) {
    const change = history.changes(scope, { chatId, since }, allowed);
    if (!change || "reset" in change) throw new Error("Lost the page");
    ids.push(...change.rows.map(r => r.msgId));
    expect(change.cursor).not.toBe(since);
    since = change.cursor;
    if (!change.more) break;
  }
  expect(ids).toEqual(["m-0", "m-1", "m-2", "m-3", "m-4", "m-5"]);
});

it("sends screenshot labels and project-relative edits from the same tool projection as live events", () => {
  const { history } = connect();
  write(row("shot/1", { role: "user", text: "", attachments: [{ name: "screen.png", kind: "image",
    mimeType: "image/png", thumbnailUri: "file:///private", diskPath: "/Users/dev/private" }] }),
  row("diff", { kind: "tool", title: "Edit", toolCallId: "call", status: "completed", updatedAt: 102,
    locations: [{ path: "/Users/dev/notes/readme" }, { path: "/Users/dev/private" }],
    content: ["/Users/dev/notes/readme", "/Users/dev/private"].map(path => ({ type: "diff", path, newText: "new" })) }));
  const { rows } = tail(history.page(scope, ask, allowed));
  expect(rows[0]?.message).toMatchObject({ attachments: [{ name: "screen.png", kind: "image" }] });
  expect(rows[1]?.message).toMatchObject({ content: [{ type: "diff", path: "readme", newText: "new" }], locations: [{ path: "readme" }] });
  expect(JSON.stringify(rows)).not.toContain("private");
});

it("follows a ten-minute turn once per second without resetting, even after a lost reply", () => {
  vi.useFakeTimers();
  const { history, events } = connect();
  let since = tail(history.page(scope, ask, allowed)).cursor;
  for (let second = 1; second <= 600; second++) {
    const text = String(second);
    write(row("answer", { text }));
    vi.advanceTimersByTime(1000);
    const change = history.changes(scope, { chatId, since }, allowed);
    if (!change || "reset" in change) throw new Error("Lost the turn at second " + second);
    expect(change.rows).toMatchObject([{ msgId: "answer", message: { text } }]);
    if (second === 550) expect(history.changes(scope, { chatId, since }, allowed)).toEqual(change);
    since = change.cursor;
  }
  expect(events).toHaveLength(600);
});

it("shortens private paths in errors, subagent notes and mode changes", () => {
  const { history } = connect();
  const note = "Could not read /Users/dev/.claude/settings.json in /Users/dev/notes/src";
  const shown = "Could not read ~/.claude/settings.json in ./src";
  write(row("error", { kind: "error_notice", severity: "warning", message: note, recoverable: true }),
    row("sub", { kind: "subagent", marker: "end", subagentId: "s", parentToolId: "t", description: note, summary: note }),
    row("mode", { kind: "mode_switch", axis: "phase", from: "plan", to: "build", source: "agent", reason: note }));
  const { rows } = tail(history.page(scope, ask, allowed));
  expect(rows.map(r => r.message)).toMatchObject([{ message: shown }, { description: shown, summary: shown }, { reason: shown }]);
});

it("cleans one invalid attachment label or location without losing the rest of the message", () => {
  const { history } = connect();
  const toolCallId = "call/" + "x".repeat(200);
  write(row("shot", { role: "user", attachments: [{ name: "Notes 12:30.png", kind: "image", mimeType: "image/png" }] }),
    row("edit", { kind: "tool", title: "Edit", toolCallId, status: "completed", updatedAt: 102,
      locations: [{ path: "../private" }, { path: "readme" }] }));
  const { rows } = tail(history.page(scope, ask, allowed));
  expect(rows.map(r => r.message)).toMatchObject([
    { text: "shot", attachments: [{ name: "Notes 12_30.png", kind: "image" }] },
    { title: "Edit", toolCallId, locations: [{ path: "readme" }] },
  ]);
});

it("shares one monthly slot between Mac readers and reports the latest change only when shown", async () => {
  const { ChatSlots } = await import("../chat-slots");
  vi.useFakeTimers();
  const a = connect(), b = connect();
  const slots = new ChatSlots({ count: 200, position: 10, server: 0 });
  const selection = new Set([scope.workspaceId + "/" + chatId]);
  for (const { history } of [a, b]) {
    history.focus(selection);
    history.pace(slots);
    history.page(scope, ask, allowed);
  }
  write(row("first"));
  vi.advanceTimersByTime(1000);
  expect([a.events.length, b.events.length]).toEqual([1, 0]);
  a.history.focus(new Set());
  write(row("second"));
  vi.advanceTimersByTime(20000);
  expect([a.events.length, b.events.length]).toEqual([1, 1]);
  expect(b.events[0]!.cursor).toBe(tail(b.history.page(scope, ask, allowed)).cursor);
  vi.advanceTimersByTime(20000);
  expect(a.events).toHaveLength(1);
  a.history.focus(selection);
  vi.advanceTimersByTime(1);
  expect(a.events).toHaveLength(2);
});
