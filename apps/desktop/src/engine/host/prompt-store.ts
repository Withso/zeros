import type Database from "better-sqlite3";
import { withImmediate } from "./host-db";
import type { HostModelSettings } from "./model-settings";
import { promptQueueKey, type HostPrompt, type HostPromptStore, type HostSender, type PromptStatus, type QueueState } from "./prompt-queue";
import type { HostTranscriptSenders } from "./transcript";

type SenderRow = { operation_id: string; sender_account: string | null; sender_controller: string };
type StatusRow = SenderRow & { state: PromptStatus["state"]; turn_id: string | null; joined_turn: string | null };
type QueueRow = StatusRow & {
  workspace_id: string; binding_generation: number; repository_id: string; native_workspace_id: string; chat_id: string;
  grant_epoch: number; mode_id: string | null; model_id: string | null; effort: string | null; speed: HostModelSettings["speed"] | null; prompt: string; active_turn: string | null;
  reason: "stopped" | "away" | null; stopped: number; ended: number; paused_account: string | null; paused_controller: string; pause_id: string | null;
};
const senderOf = (row: SenderRow): HostSender => ({
  accountId: row.sender_account, controllerId: row.sender_controller, operationId: row.operation_id,
});
const chatWhere = "workspace_id = ? AND binding_generation = ? AND chat_id = ?";

const AWAY_MS = 24 * 60 * 60_000;
const HEARTBEAT_MS = 5 * 60_000;

export class SqlitePromptStore implements HostPromptStore {
  constructor(private readonly db: Database.Database) {}

  private lastCheck?: number;
  private lastWrite?: number;

  observe(now: number): boolean {
    if (this.lastWrite === undefined) {
      const row = this.db.prepare<[], { at: number }>("SELECT at FROM host_running WHERE singleton = 1").get();
      this.lastCheck = this.lastWrite = row?.at;
    }
    const away = this.lastCheck !== undefined && now - this.lastCheck >= AWAY_MS;
    if (this.lastWrite === undefined || now - this.lastWrite >= HEARTBEAT_MS || now < this.lastWrite) {
      withImmediate(this.db, () => {
        // A crash must not advance the timestamp past an unrecorded pause.
        if (away) this.db.exec(`
          INSERT OR IGNORE INTO host_prompt_pauses (workspace_id, binding_generation, chat_id, reason)
          SELECT DISTINCT workspace_id, binding_generation, chat_id, 'away' FROM host_prompt_queue WHERE turn_id IS NULL
        `);
        this.db.prepare(`INSERT INTO host_running (singleton, at) VALUES (1, ?)
          ON CONFLICT(singleton) DO UPDATE SET at = excluded.at`).run(now);
      });
      this.lastWrite = now;
    }
    this.lastCheck = now;
    return away;
  }

  name(accountId: string): string | null {
    return this.db.prepare<[string], { name: string }>("SELECT name FROM host_people WHERE account_id = ?").get(accountId)?.name ?? null;
  }

  status(operationId: string): PromptStatus | undefined {
    const row = this.db.prepare<[string], StatusRow>("SELECT * FROM host_prompt_states WHERE operation_id = ?").get(operationId);
    return row && { sender: senderOf(row), ...(row.joined_turn ? { state: "running", turnId: row.joined_turn } : { state: row.state, turnId: row.turn_id }) };
  }

  // A later send can lift the chat pause before cancellation finishes.
  markStopped(turnId: string): void {
    this.db.prepare(`INSERT OR IGNORE INTO host_turn_interruptions (turn_id, reason)
      SELECT turn_id, 'stopped' FROM host_prompt_queue WHERE turn_id = ?`).run(turnId);
  }

  load(): QueueState[] {
    const chats = new Map<string, QueueState>();
    const rows = this.db.prepare<[], QueueRow>(`
      SELECT q.*, s.sender_account, s.sender_controller, s.state, s.turn_id AS active_turn,
             p.reason, p.paused_account, p.paused_controller, p.operation_id AS pause_id,
             EXISTS (SELECT 1 FROM host_turn_interruptions WHERE turn_id = q.turn_id AND reason = 'stopped') AS stopped,
             q.turn_id IS NOT NULL AND EXISTS (
               SELECT 1 FROM host_transcript t WHERE t.workspace_id = q.workspace_id AND t.chat_id = q.chat_id
                 AND t.binding_generation = q.binding_generation AND t.turn_id = q.turn_id AND t.kind = 'done'
             ) AS ended
      FROM host_prompt_queue q
      JOIN host_prompt_states s USING (operation_id)
      LEFT JOIN host_prompt_pauses p USING (workspace_id, binding_generation, chat_id)
      ORDER BY q.workspace_id, q.binding_generation, q.chat_id, q.position
    `);
    for (const row of rows.iterate()) {
      if (row.active_turn !== row.turn_id || row.state !== (row.turn_id ? "running" : "queued"))
        throw new Error("Inconsistent host prompt state");
      const identity = {
        workspaceId: row.workspace_id, chatId: row.chat_id,
        target: { kind: "workspace" as const, repositoryId: row.repository_id, nativeWorkspaceId: row.native_workspace_id,
          bindingGeneration: row.binding_generation },
      };
      const key = promptQueueKey(identity);
      let chat = chats.get(key);
      if (!chat) {
        chat = { ...identity, waiting: [] };
        if (row.reason === "away") chat.pause = { reason: "away" };
        else if (row.pause_id) chat.pause = { reason: "stopped", by: {
          accountId: row.paused_account, controllerId: row.paused_controller, operationId: row.pause_id,
        } };
        chats.set(key, chat);
      }
      // A crash after recording done can leave the queue row. Keep the chat
      // for recovery to drain, without interrupting the finished turn again.
      if (row.ended) continue;
      const message: HostPrompt = {
        ...identity, sender: senderOf(row), prompt: row.prompt, grantEpoch: row.grant_epoch,
        choice: { modeId: row.mode_id, modelId: row.model_id, ...(row.effort !== null && { effort: row.effort }), ...(row.speed !== null && { speed: row.speed }) },
      };
      if (row.turn_id) chat.active = { ...message, turnId: row.turn_id, ...(row.stopped && { stopped: true }) };
      else chat.waiting.push(message);
    }
    return [...chats.values()];
  }

  save(key: string, state: QueueState | null, changes: PromptStatus[], record?: () => void): void {
    const [workspaceId, generation, , , chatId] = JSON.parse(key) as [string, number, string, string, string];
    const chat = [workspaceId, generation, chatId] as const;
    withImmediate(this.db, () => {
      record?.();
      const previous = this.db.prepare<unknown[], { operation_id: string; position: number; turn_id: string | null }>(
        "SELECT operation_id, position, turn_id FROM host_prompt_queue WHERE " + chatWhere).all(...chat);
      const positions = new Map(previous.map(row => [row.operation_id, row.position]));
      const active = state?.active;
      const waiting = state?.waiting ?? [];
      const kept = new Set(waiting.map(message => message.sender.operationId));
      for (const row of previous) {
        if (!kept.has(row.operation_id) && row.operation_id !== active?.sender.operationId) {
          this.db.prepare("DELETE FROM host_prompt_queue WHERE operation_id = ?").run(row.operation_id);
          if (row.turn_id) this.db.prepare("DELETE FROM host_turn_interruptions WHERE turn_id = ? AND reason = 'stopped'").run(row.turn_id);
        }
      }
      for (const { sender, state, turnId, joined } of changes) {
        const { operationId, accountId, controllerId } = sender;
        if (joined) {
          this.db.prepare("UPDATE host_prompt_states SET state = 'dropped', joined_turn = ? WHERE operation_id = ?").run(turnId, operationId);
          continue;
        }
        const updated = this.db.prepare(`
          UPDATE host_prompt_states SET state = ?, turn_id = ?
          WHERE operation_id = ? AND sender_controller = ? AND sender_account IS ?
        `).run(state, turnId, operationId, controllerId, accountId);
        if (!updated.changes) this.db.prepare(`
          INSERT INTO host_prompt_states (operation_id, sender_account, sender_controller, state, turn_id)
          VALUES (?, ?, ?, ?, ?)
        `).run(operationId, accountId, controllerId, state, turnId);
      }
      const insert = (message: HostPrompt, position: number, turnId: string | null) => {
        if (promptQueueKey(message) !== key) throw new Error("Wrong prompt destination");
        this.db.prepare(`
          INSERT INTO host_prompt_queue (operation_id, workspace_id, binding_generation, repository_id, native_workspace_id,
            chat_id, position, grant_epoch, mode_id, model_id, effort, speed, prompt, turn_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(message.sender.operationId, workspaceId, generation, message.target.repositoryId, message.target.nativeWorkspaceId,
          chatId, position, message.grantEpoch, message.choice.modeId, message.choice.modelId, message.choice.effort ?? null, message.choice.speed ?? null, message.prompt, turnId);
      };
      if (active) {
        const id = active.sender.operationId;
        if (!positions.has(id)) insert(active, 0, active.turnId);
        else if (previous.find(row => row.operation_id === id)?.turn_id !== active.turnId)
          this.db.prepare("UPDATE host_prompt_queue SET turn_id = ? WHERE operation_id = ?").run(active.turnId, id);
      }
      // Existing positions never move. The first send after Stop may go
      // before them while cancellation is still in flight.
      let tail = Math.max(0, ...positions.values());
      for (const [index, message] of waiting.entries()) {
        if (!positions.has(message.sender.operationId))
          insert(message, positions.get(message.replaces ?? "") ?? (index === 0 ? Math.min(0, ...positions.values()) - 1 : ++tail), null);
      }
      const pause = state?.pause;
      if (!pause) this.db.prepare("DELETE FROM host_prompt_pauses WHERE " + chatWhere).run(...chat);
      else this.db.prepare(`
        INSERT INTO host_prompt_pauses (workspace_id, binding_generation, chat_id, reason, paused_account, paused_controller, operation_id)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (workspace_id, binding_generation, chat_id) DO UPDATE SET
          reason = excluded.reason, paused_account = excluded.paused_account,
          paused_controller = excluded.paused_controller, operation_id = excluded.operation_id
        WHERE reason <> excluded.reason OR operation_id IS NOT excluded.operation_id
      `).run(...chat, pause.reason, ...(pause.reason === "stopped" ?
        [pause.by.accountId, pause.by.controllerId, pause.by.operationId] : [null, null, null]));
    });
  }
}

export class SqliteTranscriptSenders implements HostTranscriptSenders {
  constructor(private readonly db: Database.Database) {}

  set(turnId: string, seq: number, sender: HostSender): void {
    if (!this.db.inTransaction) throw new Error("Sender must be written with the transcript");
    this.db.prepare(`
      INSERT INTO host_transcript_senders (turn_id, seq, operation_id, sender_account, sender_controller)
      VALUES (?, ?, ?, ?, ?)
    `).run(turnId, seq, sender.operationId, sender.accountId, sender.controllerId);
  }

  get(turnId: string, seq: number) {
    const row = this.db.prepare<[string, number], SenderRow & { name: string | null }>(`
      SELECT s.*, p.name FROM host_transcript_senders s LEFT JOIN host_people p ON p.account_id = s.sender_account
      WHERE turn_id = ? AND seq = ?`).get(turnId, seq);
    return row ? { ...senderOf(row), name: row.name } : null;
  }
}
