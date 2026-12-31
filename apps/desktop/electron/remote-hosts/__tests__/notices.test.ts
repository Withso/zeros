import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { remoteScopedId } from "@zeros/protocol/remote-host";
import { RemoteNotices, type RemoteNotice } from "../notices";
import type { RemoteHostEventView, RemoteHostPrompt } from "../controller";

const HOST = randomUUID(), SHARED = randomUUID(), OTHER = randomUUID(), CHAT = randomUUID();
const ME = { account: randomUUID(), controllerId: randomUUID() }, PRIYA = randomUUID();
const SECRET = "planted-secret";
const at = (workspaceId = SHARED, chatId = CHAT) => remoteScopedId({ hostId: HOST, workspaceId }, chatId);

beforeEach(() => { vi.useFakeTimers({ now: 1_000_000 }); });
afterEach(() => { vi.useRealTimers(); });

function setup(names = true) {
  const shown: RemoteNotice[] = [], open = new Map<string, RemoteNotice>();
  const notices = new RemoteNotices({
    show: notice => { shown.push(notice); open.set(notice.chatId, notice); },
    close: prefix => { for (const id of open.keys()) if (id.startsWith(prefix)) open.delete(id); },
  });
  const row = (workspaceId: string, title: string | null) => ({ workspaceId, title, branch: SECRET, status: "ready", repository: { repositoryId: SECRET, name: SECRET }, chats: [{ chatId: CHAT, title: SECRET, agentId: null, updatedAt: 1 }] });
  const sync = (requests: RemoteHostPrompt[] = [], transcripts: unknown[] = []) =>
    notices.sync(HOST, ME, "pr-test", { workspaces: [row(SHARED, "Checkout page"), row(OTHER, null)], transcripts } as never, requests);
  const event = (value: Record<string, unknown>) => notices.event(HOST, ME, { workspaceId: SHARED, chatId: CHAT, ...value } as unknown as RemoteHostEventView);
  const message = (turnId: string, accountId: string | null = ME.account, controllerId = ME.controllerId) =>
    event({ kind: "message", turnId, state: "running", operationId: randomUUID(), text: SECRET, sender: { accountId, controllerId, operationId: randomUUID(), name: SECRET } });
  const permission = (turnId: string, change: object = {}) =>
    ({ kind: "permission", workspaceId: SHARED, chatId: CHAT, turnId, requestId: randomUUID(), resolverEpoch: 1, expiresAt: Date.now() + 60_000, title: SECRET, ...change }) as RemoteHostPrompt;
  sync();
  if (names) message(randomUUID(), PRIYA, randomUUID());
  return { notices, shown, open, sync, event, message, permission };
}

it("says that an agent finished or needs an answer, names the workspace, and nothing from the chat", () => {
  const w = setup(), turn = randomUUID(), asked = w.permission(turn);
  w.message(turn);
  w.event(asked as never);
  w.event({ ...w.permission(turn), kind: "question", title: undefined, prompt: SECRET });
  w.event({ kind: "text", turnId: turn, text: SECRET });
  w.event({ kind: "done", turnId: turn, stopReason: "end_turn" });
  const failed = randomUUID();
  w.message(failed);
  w.event({ kind: "done", turnId: failed, stopReason: "failed", workspaceId: SHARED });
  expect(w.shown.map(({ kind, workspaceName, chatId }) => ({ kind, workspaceName, chatId }))).toEqual(
    ["approval", "answer", "finished", "failed"].map(kind => ({ kind, workspaceName: "Checkout page", chatId: at() })));
  expect(JSON.stringify(w.shown)).not.toContain(SECRET);
});

it("names the computer for a workspace without a title, never its branch, its repository or what stands in its chat", () => {
  const w = setup(), turn = randomUUID();
  w.event(w.permission(turn, { workspaceId: OTHER }) as never);
  // One made since this Mac last read the computer's list.
  w.event(w.permission(turn, { workspaceId: randomUUID() }) as never);
  expect(w.shown).toMatchObject([{ workspaceName: "pr-test" }, { workspaceName: "pr-test" }]);
  expect(JSON.stringify(w.shown)).not.toContain(SECRET);
});

it("is quiet about other people's turns, a turn this person stopped, and a device's queued message", () => {
  const w = setup(), hers = randomUUID(), stopped = randomUUID();
  w.message(hers, PRIYA, randomUUID());
  w.event({ kind: "done", turnId: hers, stopReason: "end_turn" });
  w.message(stopped);
  w.event({ kind: "done", turnId: stopped, stopReason: "cancelled" });
  w.event({ kind: "done", turnId: randomUUID(), stopReason: "end_turn" });
  expect(w.shown).toEqual([]);
});

it("knows this device where a host has no accounts, and one person where a host names nobody", () => {
  const w = setup(), here = randomUUID(), phone = randomUUID();
  w.message(here, null);
  w.message(phone, null, randomUUID());
  for (const turnId of [phone, here]) w.event({ kind: "done", turnId, stopReason: "end_turn" });
  expect(w.shown).toMatchObject([{ kind: "finished", about: here }]);
  const older = setup(false);
  older.event({ kind: "done", turnId: phone, stopReason: "end_turn" });
  expect(older.shown).toHaveLength(1);
});

it("closes what no longer holds: answered, run out, answered while away, or the turn stopped", () => {
  const w = setup(), turn = randomUUID();
  const [answered, late, away, stopped] = Array.from({ length: 4 }, () => w.permission(turn));
  w.event(answered as never);
  w.notices.answered(HOST, answered!.requestId);
  expect(w.open.size).toBe(0);
  w.event(late as never);
  vi.advanceTimersByTime(59_999);
  expect(w.open.size).toBe(1);
  vi.advanceTimersByTime(1);
  expect(w.open.size).toBe(0);
  const next = { ...away!, expiresAt: Date.now() + 60_000 }, last = { ...stopped!, expiresAt: Date.now() + 60_000 };
  w.event(next as never);
  w.sync([]);
  expect(w.open.size).toBe(0);
  w.event(last as never);
  w.event({ kind: "done", turnId: turn, stopReason: "cancelled" });
  expect(w.open.size).toBe(0);
  // One that had run out before it arrived is not news.
  w.event(w.permission(turn, { expiresAt: Date.now() }) as never);
  expect(w.shown).toHaveLength(4);
});

it("tells once whether agents may go on, however long it waits and however often the connection comes back", () => {
  const w = setup(), question = { askId: randomUUID(), hostId: HOST, workspaceId: SHARED, chatId: CHAT, times: 50 };
  w.notices.goOn(question);
  expect(w.shown).toEqual([{ chatId: at(), workspaceName: "Checkout page", kind: "approval", about: question.askId }]);
  vi.advanceTimersByTime(23 * 60 * 60_000);
  expect(w.open.size).toBe(1);
  w.notices.answered(HOST, question.askId);
  w.notices.goOn(question);
  w.notices.lost(HOST);
  w.sync();
  w.notices.goOn(question);
  expect([w.shown.length, w.open.size]).toEqual([1, 0]);
  w.notices.goOn({ ...question, askId: randomUUID() });
  expect(w.shown).toHaveLength(2);
});

it("closes what someone may no longer see, and tells them nothing more of it", () => {
  const w = setup(), turn = randomUUID(), kept = randomUUID();
  w.message(turn);
  w.event(w.permission(turn) as never);
  w.event(w.permission(kept, { workspaceId: OTHER }) as never);
  w.notices.lost(HOST, [SHARED]);
  expect([...w.open.keys()]).toEqual([at(OTHER)]);
  w.event({ kind: "done", turnId: turn, stopReason: "end_turn" });
  expect(w.shown).toHaveLength(2);
  w.notices.lost(HOST);
  expect(w.open.size).toBe(0);
  w.event({ kind: "done", turnId: kept, stopReason: "end_turn", workspaceId: OTHER });
  expect(w.shown).toHaveLength(2);
});

it("tells once, after a reconnect, of a request still waiting and of a turn that ended meanwhile", () => {
  const w = setup(), turn = randomUUID(), asked = w.permission(turn);
  const entry = { seq: 1, turnId: turn, recordedAt: 1 };
  const ended = [{ workspaceId: SHARED, chatId: CHAT, hasOlder: false, entries: [{ ...entry, kind: "user", text: SECRET, sender: { accountId: ME.account, controllerId: ME.controllerId, operationId: randomUUID(), name: null } }, { ...entry, seq: 2, kind: "done", stopReason: "end_turn" }] }];
  // Read on a first Connect, it is history.
  w.sync([], ended);
  expect(w.shown).toEqual([]);
  w.message(turn);
  w.event(asked as never);
  w.sync([asked]);
  expect(w.shown).toHaveLength(1);
  w.sync([], ended);
  w.sync([], ended);
  expect(w.shown.map(notice => notice.kind)).toEqual(["approval", "finished"]);
});

it("never announces a coded interruption as finished, live or after reconnection", () => {
  const w = setup(), one = randomUUID(), two = randomUUID(), old = randomUUID();
  w.message(one);
  w.event({ kind: "done", turnId: one, stopReason: "interrupted", interruption: "unknown" });
  w.message(two);
  w.sync([], [{ workspaceId: SHARED, chatId: CHAT, entries: [{ kind: "done", turnId: two, stopReason: "interrupted", interruption: "recovered" }] }]);
  w.message(old);
  w.event({ kind: "done", turnId: old, stopReason: "interrupted" });
  expect(w.shown.map(row => row.kind)).toEqual(["interrupted", "interrupted", "failed"]);
});

it("counts only a reply this person has running, excluding a pending answer", () => {
  const w = setup(), turn = randomUUID(), ask = w.permission(turn);
  expect(w.notices.running(HOST)).toBe(false);
  w.message(turn);
  expect(w.notices.running(HOST)).toBe(true);
  w.event(ask as never);
  expect(w.notices.running(HOST)).toBe(false);
  w.notices.answered(HOST, ask.requestId);
  expect(w.notices.running(HOST)).toBe(true);
  w.event({ kind: "done", turnId: turn, stopReason: "end_turn" });
  expect(w.notices.running(HOST)).toBe(false);
});
