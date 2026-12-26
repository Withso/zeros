import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { openHostStateDb } from "../host-db";
import { SqliteTranscriptSenders } from "../prompt-store";
import { HostReceiptLedger } from "../receipt-ledger";
import { HostRewinds } from "../rewinds";
import { HostTranscript, type HostTranscriptEntryInput } from "../transcript";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const chat = { workspaceId: id(1), bindingGeneration: 1, chatId: id(2) };
const ME = { accountId: id(10), controllerId: id(11) }, MY_PHONE = { accountId: id(10), controllerId: id(12) }, HER = { accountId: id(20), controllerId: id(21) };

function record() {
  const dir = mkdtempSync(join(tmpdir(), "host-rewinds-")), db = openHostStateDb(join(dir, "host.db"), { bootId: id(50) });
  onTestFinished(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const senders = new SqliteTranscriptSenders(db), transcript = new HostTranscript(db, () => 10, senders), rewinds = new HostRewinds(db, senders, () => 20);
  const ledger = new HostReceiptLedger(db, id(50));
  let operations = 900;
  const by = (person: typeof ME) => {
    const operationId = id(operations++);
    ledger.claim({ hostId: id(51), profileId: id(52), operationId, controllerId: person.controllerId, payloadDigest: "a".repeat(64),
      target: { kind: "workspace", repositoryId: id(53), nativeWorkspaceId: "ws_0a1b2c-web", bindingGeneration: 1 }, state: "accepted", recordedAt: 1 });
    return { ...person, operationId };
  };
  const write = (turn: number, entry: HostTranscriptEntryInput) => transcript.append({ ...chat, turnId: id(turn), ...entry });
  const chunk = (text: string, messageId?: string): HostTranscriptEntryInput => ({ kind: "update", update: { sessionUpdate: "agent_message_chunk", text, ...(messageId && { messageId }) } });
  /** Three entries: what a person said, the answer, and the end. */
  const turn = (n: number, said: string, who = ME) => {
    const from = write(n, { kind: "user", text: said, sender: by(who) });
    write(n, chunk(`Answer to ${said}`));
    write(n, { kind: "done", stopReason: "end_turn" });
    return from;
  };
  const take = (from: number, lastPrompt = 1_000, who = ME, owner = false, rewindId = id(operations++)) => {
    const reached = rewinds.reach(chat, { from, lastPrompt }, who, owner);
    if (typeof reached === "string") return reached;
    rewinds.take(rewindId, chat, { from, ...reached }, who);
    return rewindId;
  };
  const seen = (more: { before?: number; limit?: number; whole?: boolean } = {}) => transcript.window({ ...chat, ...more }).entries.map(entry => entry.seq);
  return { db, transcript, rewinds, write, chunk, turn, take, seen, by };
}

it("leaves out what was taken back wherever the chat is read, and brings it back", () => {
  const { transcript, rewinds, turn, take, seen } = record();
  turn(101, "first"); const second = turn(102, "second");
  const search = (query: string) => transcript.search({ ...chat, chatIds: new Set([chat.chatId]), query })!.hits.length;
  const seed = () => transcript.previews(chat.workspaceId, 1, [chat.chatId])![0]!.userMessageCount;
  const answer = () => transcript.ended({ ...chat, turnId: id(102) });
  const asks = () => transcript.said({ ...chat, turnId: id(103), limit: 60 }).messages.map(message => message.text);
  const everything = [[1, 2, 3, 4, 5, 6], 2, 2, "Answer to second", ["first", "Answer to first", "second", "Answer to second"]];
  const now = () => [seen(), search("second"), seed(), answer()!.answer, asks()];
  expect(now()).toEqual(everything);
  const rewindId = take(second);
  expect(now()).toEqual([[1, 2, 3], 0, 1, "", ["first", "Answer to first"]]);
  expect(answer()).toEqual({ stopReason: "end_turn", answer: "", whole: true, at: 10 });
  // An app that wouldn't know why they are missing.
  expect(seen({ whole: true })).toEqual([1, 2, 3, 4, 5, 6]);
  expect(rewinds.undo(chat, rewindId, MY_PHONE)).toEqual({ from: 4, to: 6 });
  expect(now()).toEqual(everything);
  expect(rewinds.undo(chat, rewindId, ME)).toBe("gone");
});

it("says what is missing from a page, as one where one follows the other", () => {
  const { rewinds, turn, take, seen, transcript } = record();
  turn(101, "one"); turn(102, "two");
  take(4); turn(103, "three"); take(7); turn(104, "four"); const last = take(1);
  expect([seen(), rewinds.ranges(chat, 0, 99)]).toEqual([[], [{ from: 1, to: 12 }]]);
  expect(rewinds.undo(chat, last, ME)).toEqual({ from: 1, to: 12 });
  expect([seen(), rewinds.ranges(chat, 0, 99)]).toEqual([[1, 2, 3, 10, 11, 12], [{ from: 4, to: 9 }]]);
  expect([transcript.window({ ...chat, limit: 3 }), rewinds.ranges(chat, 10, 99)]).toMatchObject([{ hasOlder: true }, []]);
  expect([seen({ before: 10 }), rewinds.ranges(chat, 0, 10)]).toEqual([[1, 2, 3], [{ from: 4, to: 9 }]]);
});

it("goes back only from what the app saw, to where a turn began, and while none runs", () => {
  const { transcript, turn, take, write, chunk, by } = record();
  const first = turn(101, "first");
  const steered = write(102, { kind: "user", text: "second", sender: by(ME) });
  write(102, chunk("I look"));
  const more = write(102, { kind: "user", text: "and this", sender: by(ME) });
  write(102, { kind: "done", stopReason: "end_turn" });
  expect([take(more), take(first + 1), take(99), take(steered, steered)]).toEqual(["gone", "gone", "gone", "gone"]);
  transcript.openTurn({ ...chat, turnId: id(103) });
  expect(take(first)).toBe("working");
  transcript.closeTurn(id(103));
  expect(take(steered, more)).toMatch(/^0/);
  expect(take(steered)).toBe("gone");
});

it("goes back to a turn whose first entry says that something is missing before it", () => {
  const { transcript, take, turn, by } = record();
  turn(101, "first");
  const from = transcript.append({ ...chat, turnId: id(102), kind: "user", text: "second", sender: by(ME) }, { missingBefore: 2 });
  expect([take(from), from]).toEqual([expect.stringMatching(/^0/), 5]);
});

it("takes back somebody else's message only for the workspace's owner, and leaves the undo to whoever did", () => {
  const { rewinds, turn, take } = record();
  const mine = turn(101, "mine"), hers = turn(102, "hers", HER), again = turn(103, "mine again");
  expect([take(mine), take(hers), take(again, 99, MY_PHONE)]).toEqual(["denied", "denied", expect.stringMatching(/^0/)]);
  expect(take(mine)).toBe("denied");
  // Nobody needs to be told that a person took back their own.
  expect(rewinds.ranges(chat, 0, 99)).toEqual([{ from: 7, to: 9 }]);
  const all = take(mine, 99, ME, true);
  expect(rewinds.ranges(chat, 0, 99)).toEqual([{ from: 1, to: 9, by: ME }]);
  expect([rewinds.undoable(chat), rewinds.undo(chat, all, HER)]).toEqual([{ rewindId: all, by: ME }, "denied"]);
});

it("undoes the last one only, and only while nothing was written since", () => {
  const { db, rewinds, turn, take } = record();
  turn(101, "first"); const second = turn(102, "second");
  const inner = take(second), outer = take(1);
  expect([rewinds.undo(chat, inner, ME), rewinds.undo(chat, outer, ME), rewinds.undoable(chat)?.rewindId]).toEqual(["gone", { from: 1, to: 6 }, inner]);
  turn(103, "third");
  expect([rewinds.undoable(chat), rewinds.undo(chat, inner, ME)]).toEqual([null, "gone"]);
  for (const sql of ["UPDATE host_chat_rewinds SET undone_at = NULL", "UPDATE host_chat_rewinds SET undone_at = 30, to_seq = 1", "DELETE FROM host_chat_rewinds"])
    expect(() => db.prepare(sql).run()).toThrow();
});

it("gives a new session the newest messages, each whole, without the turn that asks", () => {
  const { transcript, write, chunk, turn, by } = record();
  turn(101, "first");
  write(102, { kind: "user", text: "second", sender: by(ME) });
  for (const entry of [chunk("I "), chunk("look."), { kind: "update", update: { sessionUpdate: "tool_call", toolCallId: "one", title: "Run" } } as const,
    chunk("It ", "a"), chunk("is ", "a"), chunk("done.", "a"), { kind: "done", stopReason: "end_turn" } as const]) write(102, entry);
  write(103, { kind: "user", text: "now", sender: by(ME) });
  const said = (limit: number) => { const { messages, older } = transcript.said({ ...chat, turnId: id(103), limit }); return [messages.map(({ role, text }) => `${role}: ${text}`), older]; };
  expect(said(60)).toEqual([["user: first", "agent: Answer to first", "user: second", "agent: I look.", "agent: It is done."], false]);
  expect(said(2)).toEqual([["agent: I look.", "agent: It is done."], true]);
});

it("saves what goes with it in the same step, or nothing", () => {
  const { db, rewinds, turn, take } = record(), first = turn(101, "first"), second = turn(102, "second");
  const names = db.prepare("SELECT name FROM host_people").pluck(), along = (name: string) => () => { db.prepare("INSERT INTO host_people (account_id, name) VALUES (?, ?)").run(id(700), name); };
  const reached = rewinds.reach(chat, { from: first, lastPrompt: 1_000 }, ME, false) as Exclude<ReturnType<typeof rewinds.reach>, string>;
  // The operations of every message among them, which is how their work elsewhere is known.
  expect(reached.messages).toEqual(db.prepare("SELECT operation_id FROM host_transcript_senders ORDER BY seq").pluck().all());
  expect(() => rewinds.take("Not-Lower", chat, { from: second, ...reached }, ME, along("Lost"))).toThrow();
  expect(names.all()).toEqual([]);
  rewinds.take(id(701), chat, { from: second, ...reached }, ME, along("Kept"));
  expect([names.all(), take(second)]).toEqual([["Kept"], "gone"]);
});

it("tells which message stands at a number of this chat, and nothing of another's", () => {
  const { rewinds, turn, take } = record();
  turn(101, "first"); const second = turn(102, "second"), message = rewinds.messageAt(chat, second);
  expect(message).toBe(id(901));
  for (const other of [{ workspaceId: id(9) }, { chatId: id(9) }, { bindingGeneration: 2 }]) expect(rewinds.messageAt({ ...chat, ...other }, second)).toBeNull();
  expect(rewinds.messageAt(chat, second + 1)).toBeNull();
  // Somebody who was a moment later hears that the chat isn't as they knew it, not that a file is missing.
  take(second);
  expect(rewinds.messageAt(chat, second)).toBe(message);
});
