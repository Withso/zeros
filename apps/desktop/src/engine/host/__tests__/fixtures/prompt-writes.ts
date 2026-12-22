import type Database from "better-sqlite3";
import { HostPromptQueue, type HostPrompt } from "../../prompt-queue";
import { SqlitePromptStore, SqliteTranscriptSenders } from "../../prompt-store";
import { HostTranscript } from "../../transcript";

export const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export function message(n: number): HostPrompt {
  return {
    sender: { controllerId: id(10 + n), accountId: n === 3 ? null : id(20 + n), operationId: id(n) },
    target: { kind: "workspace", nativeWorkspaceId: "ws_abc123-test", bindingGeneration: 2, repositoryId: "web" },
    grantEpoch: 4, workspaceId: id(30), chatId: id(31), prompt: "message " + n,
    choice: { modeId: "plan", modelId: "model-" + n },
  };
}

export function writeSequence(db: Database.Database) {
  const store = new SqlitePromptStore(db);
  const transcript = new HostTranscript(db, () => 10, new SqliteTranscriptSenders(db));
  let turn = 40;
  const queue = new HostPromptQueue(store, {
    now: () => 10, newId: () => id(++turn), allowed: () => true, start: async (message, dispatch) => dispatch(() => {
      if (message.turnId !== id(42)) return;
      const turn = { workspaceId: message.workspaceId, chatId: message.chatId, bindingGeneration: 2, turnId: message.turnId };
      transcript.openTurn(turn, "fixture");
      transcript.append({ ...turn, kind: "user", text: message.prompt, sender: message.sender });
    }), publish() {}, interrupted() {},
  });
  const first = message(1), waiting = message(2), last = message(3);
  queue.send(first);
  queue.send(waiting);
  queue.send(last);
  queue.pause(first, message(4).sender);
  queue.finish(first);
  queue.remove(last, last.sender.operationId, last.sender, false);
  queue.resume(waiting);
  queue.finish(waiting);
}

export function snapshot(db: Database.Database) {
  const store = new SqlitePromptStore(db);
  const transcript = new HostTranscript(db, () => 10, new SqliteTranscriptSenders(db));
  return {
    queue: store.load(),
    states: [1, 2, 3].map(n => store.status(id(n))),
    entries: transcript.window({ workspaceId: id(30), chatId: id(31), bindingGeneration: 2 }).entries,
    running: db.prepare("SELECT at FROM host_running").all(),
    payers: db.prepare("SELECT * FROM host_turn_payers").all(),
    senders: db.prepare("SELECT count(*) AS n FROM host_transcript_senders").get(),
  };
}
