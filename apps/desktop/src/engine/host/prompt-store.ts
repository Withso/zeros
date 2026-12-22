import type Database from "better-sqlite3";
import { withImmediate } from "./host-db";
import { promptQueueKey, type HostPrompt, type HostPromptStore, type HostSender, type PromptStatus, type QueueState } from "./prompt-queue";
import type { HostTranscriptSenders } from "./transcript";

type SenderRow = { operation_id: string; sender_account: string | null; sender_controller: string };
type StatusRow = SenderRow & { state: PromptStatus["state"]; turn_id: string | null };
type QueueRow = StatusRow & {
  workspace_id: string; binding_generation: number; repository_id: string; native_workspace_id: string; chat_id: string;
  grant_epoch: number; mode_id: string | null; model_id: string | null; prompt: string; active_turn: string | null;
  ended: number; paused_account: string | null; paused_controller: string; pause_id: string | null;
};
const senderOf = (row: SenderRow): HostSender => ({
  accountId: row.sender_account, controllerId: row.sender_controller, operationId: row.operation_id,
});
const chatWhere = "workspace_id = ? AND binding_generation = ? AND chat_id = ?";

export class SqlitePromptStore implements HostPromptStore {
  constructor(private readonly db: Database.Database) {}

  status(operationId: string): PromptStatus | undefined {
    const row = this.db.prepare<[string], StatusRow>("SELECT * FROM host_prompt_states WHERE operation_id = ?").get(operationId);
    return row && { sender: senderOf(row), state: row.state, turnId: row.turn_id };
  }

  load(): QueueState[] {
    const chats = new Map<string, QueueState>();
    const rows = this.db.prepare<[], QueueRow>(`
      SELECT q.*, s.sender_account, s.sender_controller, s.state, s.turn_id AS active_turn,
             p.paused_account, p.paused_controller, p.operation_id AS pause_id,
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
        if (row.pause_id) chat.pausedBy = {
          accountId: row.paused_account, controllerId: row.paused_controller, operationId: row.pause_id,
        };
        chats.set(key, chat);
      }
      // A crash after recording done can leave the queue row. Keep the chat
      // for recovery to drain, without interrupting the finished turn again.
      if (row.ended) continue;
      const message: HostPrompt = {
        ...identity, sender: senderOf(row), prompt: row.prompt, grantEpoch: row.grant_epoch,
        choice: { modeId: row.mode_id, modelId: row.model_id },
      };
      if (row.turn_id) chat.active = { ...message, turnId: row.turn_id };
      else chat.waiting.push(message);
    }
    return [...chats.values()];
  }

  save(key: string, state: QueueState | null, changes: PromptStatus[]): void {
    const [workspaceId, generation, , , chatId] = JSON.parse(key) as [string, number, string, string, string];
    const chat = [workspaceId, generation, chatId] as const;
    withImmediate(this.db, () => {
      const previous = this.db.prepare<unknown[], { operation_id: string; position: number; turn_id: string | null }>(
        "SELECT operation_id, position, turn_id FROM host_prompt_queue WHERE " + chatWhere).all(...chat);
      const positions = new Map(previous.map(row => [row.operation_id, row.position]));
      const active = state?.active;
      const waiting = state?.waiting ?? [];
      const kept = new Set(waiting.map(message => message.sender.operationId));
      for (const row of previous) {
        if (!kept.has(row.operation_id) && row.operation_id !== active?.sender.operationId)
          this.db.prepare("DELETE FROM host_prompt_queue WHERE operation_id = ?").run(row.operation_id);
      }
      for (const { sender, state, turnId } of changes) {
        const { operationId, accountId, controllerId } = sender;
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
            chat_id, position, grant_epoch, mode_id, model_id, prompt, turn_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(message.sender.operationId, workspaceId, generation, message.target.repositoryId, message.target.nativeWorkspaceId,
          chatId, position, message.grantEpoch, message.choice.modeId, message.choice.modelId, message.prompt, turnId);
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
          insert(message, index === 0 ? Math.min(0, ...positions.values()) - 1 : ++tail, null);
      }
      const pause = state?.pausedBy;
      if (!pause) this.db.prepare("DELETE FROM host_prompt_pauses WHERE " + chatWhere).run(...chat);
      else this.db.prepare(`
        INSERT INTO host_prompt_pauses (workspace_id, binding_generation, chat_id, paused_account, paused_controller, operation_id)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (workspace_id, binding_generation, chat_id) DO NOTHING
      `).run(...chat, pause.accountId, pause.controllerId, pause.operationId);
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

  get(turnId: string, seq: number): HostSender | null {
    const row = this.db.prepare<[string, number], SenderRow>(
      "SELECT * FROM host_transcript_senders WHERE turn_id = ? AND seq = ?").get(turnId, seq);
    return row ? senderOf(row) : null;
  }
}
