import type Database from "better-sqlite3";
import type { RemoteRewindRequest, RemoteRewoundRange, RemoteUndoableRewind } from "@zeros/protocol/remote-rewinds";
import { sameSender, type HostSender } from "./prompt-queue";
import type { HostTranscriptSenders } from "./transcript";

type RewoundChat = { workspaceId: string; bindingGeneration: number; chatId: string };
type Actor = Pick<HostSender, "accountId" | "controllerId">;
type RewindRow = { rewind_id: string; from_seq: number; to_seq: number; account_id: string | null; controller_id: string; of_others: number };
/** `ofOthers`: somebody else's message is among them. `messages`: their operations. */
type Reached = { to: number; ofOthers: boolean; messages: string[] };

/** A row of `host_transcript` that somebody took back, for a WHERE clause. */
export const TAKEN_BACK = `EXISTS (SELECT 1 FROM host_chat_rewinds r WHERE r.workspace_id = host_transcript.workspace_id
  AND r.chat_id = host_transcript.chat_id AND r.binding_generation = host_transcript.binding_generation
  AND r.undone_at IS NULL AND host_transcript.seq BETWEEN r.from_seq AND r.to_seq)`;

const OF_CHAT = "workspace_id = ? AND chat_id = ? AND binding_generation = ?";

/**
 * Where chats went on from an earlier point (host.db schema 38). The transcript itself only grows, so what was taken back stays
 * in it and is left out of what is read from it. Two of a chat that both count never overlap in part: one begins at an entry
 * that still counts and reaches the chat's end.
 */
export class HostRewinds {
  constructor(private readonly db: Database.Database, private readonly senders: HostTranscriptSenders, private readonly now: () => number = Date.now) {}

  /**
   * How far a request reaches now. `gone`: the chat isn't as its app knew it, or no turn begins there. `working`: a turn runs.
   * `denied`: a message among them is somebody else's, which only the workspace's owner may take back.
   */
  reach(chat: RewoundChat, { from, lastPrompt }: RemoteRewindRequest, by: Actor, owner: boolean): Reached | "gone" | "working" | "denied" {
    const of = [chat.workspaceId, chat.chatId, chat.bindingGeneration] as const;
    if (this.db.prepare(`SELECT 1 FROM host_transcript_turns WHERE ${OF_CHAT}`).get(...of)) return "working";
    const prompts = this.db.prepare<unknown[], { seq: number; turn_id: string; operation_id: string | null }>(`SELECT seq, turn_id,
        (SELECT operation_id FROM host_transcript_senders s WHERE s.turn_id = host_transcript.turn_id AND s.seq = host_transcript.seq) AS operation_id FROM host_transcript
      WHERE ${OF_CHAT} AND kind = 'user' AND seq >= ? AND NOT ${TAKEN_BACK} ORDER BY seq`).all(...of, from);
    const first = prompts[0];
    if (first?.seq !== from || prompts.at(-1)!.seq > lastPrompt ||
        this.db.prepare("SELECT 1 FROM host_transcript WHERE workspace_id = ? AND chat_id = ? AND seq < ? AND turn_id = ? AND kind <> 'gap'")
          .get(chat.workspaceId, chat.chatId, from, first.turn_id)) return "gone";
    const ofOthers = !prompts.every(({ seq, turn_id }) => { const sender = this.senders.get(turn_id, seq); return !!sender && sameSender(sender, by); });
    return ofOthers && !owner ? "denied" : { to: this.end(chat), ofOthers, messages: prompts.flatMap(({ operation_id: id }) => id ?? []) };
  }

  /** The operation of the person's message with this number. */
  messageAt(chat: RewoundChat, seq: number): string | null {
    return this.db.prepare<unknown[], string>(`SELECT s.operation_id FROM host_transcript JOIN host_transcript_senders s USING (turn_id, seq)
      WHERE ${OF_CHAT} AND seq = ?`).pluck().get(chat.workspaceId, chat.chatId, chat.bindingGeneration, seq) ?? null;
  }

  /** What `reach` gave in the same step, saved with whatever else that step saves, and with `along`. */
  take(rewindId: string, chat: RewoundChat, { from, to, ofOthers }: RemoteRewoundRange & Omit<Reached, "messages">, by: Actor, along?: () => void): void {
    this.db.transaction(() => {
      along?.();
      this.db.prepare(`INSERT INTO host_chat_rewinds
        (rewind_id, workspace_id, binding_generation, chat_id, from_seq, to_seq, account_id, controller_id, of_others, rewound_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(rewindId, chat.workspaceId, chat.bindingGeneration, chat.chatId, from, to, by.accountId, by.controllerId, ofOthers ? 1 : 0, this.now());
    })();
  }

  /** The chat's last one, while nothing was written since. Whoever went back may undo it. */
  undoable(chat: RewoundChat): RemoteUndoableRewind | null {
    const last = this.last(chat);
    return last ? { rewindId: last.rewind_id, by: { accountId: last.account_id, controllerId: last.controller_id } } : null;
  }

  undo(chat: RewoundChat, rewindId: string, by: Actor): RemoteRewoundRange | "gone" | "denied" {
    const last = this.last(chat);
    if (last?.rewind_id !== rewindId) return "gone";
    if (!sameSender({ accountId: last.account_id, controllerId: last.controller_id }, by)) return "denied";
    this.db.prepare("UPDATE host_chat_rewinds SET undone_at = ? WHERE rewind_id = ?").run(this.now(), rewindId);
    return { from: last.from_seq, to: last.to_seq };
  }

  /** What is left out between `after` and `before`, in order. Ones that touch are one. `by`: who took back what others wrote. */
  ranges(chat: RewoundChat, after: number, before: number): (RemoteRewoundRange & { by?: Actor })[] {
    const found: (RemoteRewoundRange & { by?: Actor })[] = [];
    for (const { from_seq: from, to_seq: to, of_others, account_id: accountId, controller_id: controllerId } of this.db.prepare<unknown[], RewindRow>(`SELECT * FROM host_chat_rewinds
      WHERE ${OF_CHAT} AND undone_at IS NULL AND to_seq > ? AND from_seq < ? ORDER BY from_seq, to_seq`)
      .iterate(chat.workspaceId, chat.chatId, chat.bindingGeneration, after, before)) {
      const last = found.at(-1), by = of_others ? { accountId, controllerId } : undefined;
      if (!last || from > last.to + 1) found.push({ from, to, ...(by && { by }) });
      else {
        last.to = Math.max(last.to, to);
        if (by) last.by ??= by;
      }
    }
    return found;
  }

  private last(chat: RewoundChat): RewindRow | undefined {
    const last = this.db.prepare<unknown[], RewindRow>(`SELECT * FROM host_chat_rewinds WHERE ${OF_CHAT} AND undone_at IS NULL ORDER BY rowid DESC LIMIT 1`)
      .get(chat.workspaceId, chat.chatId, chat.bindingGeneration);
    return last?.to_seq === this.end(chat) ? last : undefined;
  }

  private end({ workspaceId, chatId }: RewoundChat): number {
    return (this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM host_transcript WHERE workspace_id = ? AND chat_id = ?")
      .get(workspaceId, chatId) as { seq: number }).seq;
  }
}
