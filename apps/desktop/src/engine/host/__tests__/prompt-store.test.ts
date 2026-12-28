import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, it, onTestFinished } from "vitest";
import { AGENT_HANDOVER_SERVER_LIMITS } from "@zeros/protocol/agent-handover-server";
import { openHostStateDb } from "../host-db";
import { HostReceiptLedger } from "../receipt-ledger";
import { HostPromptQueue } from "../prompt-queue";
import { SqlitePromptStore, SqliteTranscriptSenders } from "../prompt-store";
import { handoverEnd } from "../handovers";
import { HostTranscript, TRANSCRIPT_ENTRY_MAX_BYTES, TRANSCRIPT_WINDOW_MAX_BYTES } from "../transcript";
import { entryForSession } from "../../transport/remote-refusals";
import { id, message, snapshot, writeSequence } from "./fixtures/prompt-writes";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "host-prompt-"));
  const file = join(dir, "host.db");
  const db = openHostStateDb(file, { bootId: id(50) });
  onTestFinished(() => {
    if (db.open) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const ledger = new HostReceiptLedger(db, id(50));
  for (const n of [1, 2, 3, 4]) {
    const { sender, target } = message(n);
    ledger.claim({ hostId: id(51), profileId: id(52), operationId: sender.operationId, controllerId: sender.controllerId,
      payloadDigest: "a".repeat(64), target, state: "accepted", recordedAt: 1 });
  }
  return { db, file, dir };
}

it("removes ended text but retains each sender and the outcome under the original receipt", () => {
  const { db } = fixture();
  writeSequence(db);
  const saved = snapshot(db);
  expect(saved.queue).toEqual([]);
  expect(saved.states.map(row => row?.state)).toEqual(["running", "running", "dropped"]);
  expect(saved.entries).toMatchObject([{ sender: message(2).sender, turnId: id(42), text: message(2).prompt }]);
  expect(saved.senders).toEqual({ n: 1 });
});

it("gives the last answer of a turn that ended by itself, and all that one cut off early had written since a person's message", () => {
  const { db } = fixture(), transcript = new HostTranscript(db, () => 10), chat = { workspaceId: id(30), chatId: id(31), bindingGeneration: 2 };
  const text = (words: string) => ({ kind: "text" as const, text: words }), tool = (toolCallId: string, parentToolId?: string) =>
    ({ kind: "update" as const, update: { sessionUpdate: "tool_call" as const, toolCallId, title: "Run", ...(parentToolId ? { parentToolId } : {}) } });
  const turn = (n: number, stopReason: string, ...entries: (ReturnType<typeof text> | ReturnType<typeof tool> | { kind: "user"; text: string })[]) => {
    const at = { ...chat, turnId: id(n) };
    for (const entry of entries) transcript.append({ ...at, ...entry });
    expect(transcript.ended(at)).toBeNull();
    transcript.append({ ...at, kind: "done", stopReason });
    return transcript.ended(at);
  };
  const work = [text("Before"), { kind: "user" as const, text: "And the docs" }, text("I look."), tool("one"), tool("two"), text("Found "), tool("inner", "two"), text("it."), tool("three")];
  expect(turn(60, "end_turn", ...work, text("Done."))).toEqual({ stopReason: "end_turn", answer: "Done.", whole: true, at: 10 });
  for (const [n, stopReason] of [[61, "cancelled"], [62, "interrupted"]] as const)
    expect(turn(n, stopReason, ...work)).toEqual({ stopReason, answer: "I look.\n\nFound it.", whole: true, at: 10 });
  expect(turn(63, "cancelled", tool("one"))).toEqual({ stopReason: "cancelled", answer: "", whole: true, at: 10 });
  // Of more than the sender may hear, what came last.
  const long = "a".repeat(AGENT_HANDOVER_SERVER_LIMITS.resultBytes / 2);
  expect(turn(64, "cancelled", text(long), text(long), tool("one"), text("Now the end."))).toEqual({ stopReason: "cancelled", answer: `${long}\n\nNow the end.`, whole: false, at: 10 });
});

it("replays all 12 MiB in bounded windows to an older app and limits only the handover result", () => {
  const { db } = fixture(), transcript = new HostTranscript(db);
  const at = { workspaceId: id(30), chatId: id(31), bindingGeneration: 2, turnId: id(60) };
  const piece = (n: number) => String(n).padEnd(8192, "x");
  const count = 12 * 1024 * 1024 / 8192;
  for (let i = 1; i <= count; i++)
    transcript.append({ ...at, kind: "update", update: { sessionUpdate: "agent_message_chunk", text: piece(i) } });
  transcript.append({ ...at, kind: "done", stopReason: "end_turn" });
  let before: number | undefined, left = count;
  do {
    const page = transcript.window({ ...at, before });
    let bytes = 0;
    for (const row of page.entries.reverse()) {
      if (row.kind === "done") continue;
      if (row.kind !== "update") throw new Error("Missing reply");
      const size = Buffer.byteLength(JSON.stringify(row.update));
      expect(size).toBeLessThanOrEqual(TRANSCRIPT_ENTRY_MAX_BYTES);
      bytes += size;
      const entry = entryForSession(row, false, false);
      expect(entry?.kind === "text" && entry.text === piece(left--)).toBe(true);
    }
    expect(bytes).toBeLessThanOrEqual(TRANSCRIPT_WINDOW_MAX_BYTES);
    before = page.hasOlder ? page.entries.at(-1)!.seq : undefined;
  } while (before);
  expect(left).toBe(0);
  const { result, state } = handoverEnd(transcript.ended(at)!);
  expect([state, result?.cut, result?.text.length]).toEqual(["done", true, AGENT_HANDOVER_SERVER_LIMITS.resultBytes]);
});

it("keeps a failed turn's notice after a shortened handover answer, within the UTF-8 limit", () => {
  const { db } = fixture(), transcript = new HostTranscript(db);
  const at = { workspaceId: id(30), chatId: id(31), bindingGeneration: 2, turnId: id(60) };
  const words = "Nothing came from the agent for an hour, so this turn was stopped.";
  const part = "😀".repeat(2048);
  for (let i = 0; i < 512; i++)
    transcript.append({ ...at, kind: "update", update: { sessionUpdate: "agent_message_chunk", text: part } });
  transcript.append({ ...at, kind: "update", update: { sessionUpdate: "agent_message_chunk", messageId: `host-notice:${at.turnId}`, text: words } });
  transcript.append({ ...at, kind: "done", stopReason: "failed" });
  const { result, state } = handoverEnd(transcript.ended(at)!);
  expect([state, result?.cut]).toEqual(["failed", true]);
  const suffix = "\n\n" + words;
  const count = Math.floor((AGENT_HANDOVER_SERVER_LIMITS.resultBytes - Buffer.byteLength(suffix)) / 4);
  expect(result!.text === "😀".repeat(count) + suffix).toBe(true);
});

it("keeps the effort and speed a waiting message was sent with, and none for one sent without", () => {
  const { db } = fixture(), choice = { modeId: "plan", modelId: "model-1" };
  const queue = new HostPromptQueue(new SqlitePromptStore(db), { newId: () => id(41), allowed: () => true, publish() {}, interrupted() {}, start: async (_, dispatch) => dispatch() });
  queue.send(message(1));
  const sent = [{ ...choice, effort: "high", speed: "ultrafast" }, { ...choice, effort: "low" }, choice] as const;
  for (const [at, choice] of sent.entries()) queue.send({ ...message(at + 2), choice });
  expect(new SqlitePromptStore(db).load().flatMap(chat => chat.waiting.map(item => item.choice))).toEqual(sent);
  for (const change of ["effort = 'max'", "effort = NULL", "speed = NULL"]) expect(() => db.prepare(`UPDATE host_prompt_queue SET ${change} WHERE operation_id = ?`).run(id(2))).toThrow("A waiting message keeps what was sent");
  expect(() => db.prepare("UPDATE host_prompt_queue SET speed = 'slow'").run()).toThrow();
});

it("never reports a finished turn as interrupted after a crash between its transcript and queue writes", () => {
  const { db } = fixture();
  const store = new SqlitePromptStore(db);
  const first = message(1);
  const hooks = {
    newId: () => id(41), allowed: () => true, publish() {}, interrupted() {}, start: async (_: unknown, dispatch: () => boolean) => dispatch(),
  };
  const queue = new HostPromptQueue(store, hooks);
  queue.send(first);
  new HostTranscript(db).append({ workspaceId: first.workspaceId, chatId: first.chatId, bindingGeneration: 2,
    turnId: id(41), kind: "done", stopReason: "end_turn" });
  let interrupted = 0;
  new HostPromptQueue(store, { ...hooks, interrupted: () => interrupted++ }).recover();
  expect(interrupted).toBe(0);
  expect(store.load()).toEqual([]);
  expect(store.status(id(1))?.state).toBe("running");
});

it("recovers the stopper's priority while an earlier turn is being cancelled", () => {
  const { db } = fixture();
  const store = new SqlitePromptStore(db);
  const starts: string[] = [];
  let turn = 40;
  const hooks = {
    newId: () => id(++turn), allowed: () => true, publish() {}, interrupted() {},
    start: async (item: ReturnType<typeof message>, dispatch: () => boolean) => { if (!dispatch()) return false; starts.push(item.prompt); return true; },
  };
  const queue = new HostPromptQueue(store, hooks);
  const first = message(1), takeover = message(3);
  queue.send(first);
  queue.send(message(2));
  queue.pause(first, { ...takeover.sender, operationId: id(4) });
  queue.send(takeover);
  const again = new HostPromptQueue(store, hooks);
  again.recover();
  again.finish(takeover);
  expect(starts).toEqual(["message 1", "message 3", "message 2"]);
});

it("rolls back the status, prompt and transcript on SQLITE_FULL without dispatching", () => {
  const { db } = fixture();
  const queue = new HostPromptQueue(new SqlitePromptStore(db), {
    newId: () => id(41), allowed: () => true, publish() {}, interrupted() {},
    start: async (_, dispatch) => { if (!dispatch()) return false; launches++; return true; },
  });
  let launches = 0;
  queue.recover();
  const before = snapshot(db);
  db.pragma("max_page_count = " + db.pragma("page_count", { simple: true }));
  const large = "x".repeat(99_999);
  expect(() => queue.send({ ...message(1), prompt: large })).toThrow(expect.objectContaining({ code: "SQLITE_FULL" }));
  expect(launches).toBe(0);
  expect(snapshot(db)).toEqual(before);
  const transcript = new HostTranscript(db, () => 10, new SqliteTranscriptSenders(db));
  expect(() => transcript.append({ workspaceId: id(30), chatId: id(31), bindingGeneration: 2,
    turnId: id(41), kind: "user", text: large, sender: message(1).sender })).toThrow(expect.objectContaining({ code: "SQLITE_FULL" }));
  expect(snapshot(db)).toEqual(before);
  db.pragma("max_page_count = 100000");
  expect(queue.send(message(1))).toMatchObject({ state: "started" });
  expect(launches).toBe(1);
});

it("holds the next launch when SQLite fills during promotion and releases it once after recovery", () => {
  const { db } = fixture();
  const store = new SqlitePromptStore(db);
  const launches: string[] = [];
  let turn = 40;
  const queue = new HostPromptQueue(store, {
    newId: () => id(++turn), allowed: () => true, publish() {}, interrupted() {},
    start: async (input, dispatch) => { if (!dispatch()) return false; launches.push(input.prompt); return true; },
  });
  queue.send(message(1));
  queue.send(message(2));
  db.exec(`
    CREATE TABLE ballast (bytes BLOB);
    CREATE TRIGGER need_space AFTER DELETE ON host_prompt_queue
    BEGIN INSERT INTO ballast VALUES(zeroblob(100000)); END;
  `);
  db.pragma("max_page_count = " + db.pragma("page_count", { simple: true }));
  const before = snapshot(db);
  queue.finish(message(1));
  expect(snapshot(db)).toEqual(before);
  expect(launches).toEqual(["message 1"]);
  expect(queue.active(message(1))).toBeUndefined();
  db.pragma("max_page_count = 100000");
  queue.recheck();
  queue.recheck();
  expect(launches).toEqual(["message 1", "message 2"]);
  expect(store.status(id(2))?.state).toBe("running");
});

it.runIf(process.platform === "linux")("survives SIGKILL on both sides of every row write and commit", () => {
  const { db, dir, file } = fixture();
  const snapshots = [snapshot(db)];
  db.close();
  function run(index: number) {
    const copy = join(dir, index + ".db");
    copyFileSync(file, copy);
    const child = spawnSync(process.execPath, ["--import", "tsx", join(__dirname, "fixtures/prompt-kill-child.ts"), copy, String(index)],
      { encoding: "utf8", timeout: 10_000 });
    if (child.error) throw child.error;
    return { child, copy };
  }
  const trace = run(0).child;
  expect(trace.status).toBe(0);
  const kills: { index: number; committed: number }[] = [];
  for (const line of trace.stdout.trim().split("\n")) {
    const row = JSON.parse(line);
    if (row.snapshot) {
      snapshots.push(row.snapshot);
      const running = row.snapshot.states[1]?.state === "running";
      expect(row.snapshot.entries.length).toBe(running ? 1 : 0);
      expect(row.snapshot.payers.length).toBe(running ? 1 : 0);
    }
    else kills.push(row);
  }
  expect(snapshots).toHaveLength(12);
  expect(kills.length).toBeGreaterThanOrEqual(36);
  for (const { index, committed } of kills) {
    const { child, copy } = run(index);
    expect(child.signal, "write boundary " + index).toBe("SIGKILL");
    const reopened = new Database(copy);
    try {
      expect(reopened.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(reopened.pragma("foreign_key_check")).toEqual([]);
      expect(JSON.stringify(snapshot(reopened)), "write boundary " + index).toBe(JSON.stringify(snapshots[committed]));
    } finally { reopened.close(); }
  }
}, 120_000);
