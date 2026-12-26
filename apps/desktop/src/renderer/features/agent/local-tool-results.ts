import type { AgentToolMessage } from "@zeros/protocol/agent-messages";
import type { AgentSessionUpdateMessage } from "@zeros/protocol/messages";
import type { SessionsStoreState } from "./sessions-store";

type Notice = { chatId: string; execution: string; id: string; tool: string; fallback: AgentSessionUpdateMessage["notification"] };

/** The ordinary streaming window is live-owned. Read only the named tool,
 * not a tail that could miss it or replace the text arriving after it. */
export class LocalToolResults {
  private pending = new Map<string, Notice>();
  private active?: { notice: Notice; controller: AbortController };

  constructor(
    private store: () => Pick<SessionsStoreState, "sessions" | "setSession" | "applyBridgeUpdate">,
    private visible: (chatId: string) => boolean,
    private read: (chatId: string, tool: string, signal: AbortSignal) => Promise<AgentToolMessage>,
  ) {}

  changed(chatId: string, execution: string, id: string, tool: string, fallback: Notice["fallback"]) {
    const key = JSON.stringify([chatId, id]);
    if (this.active && this.pending.get(key) === this.active.notice) this.active.controller.abort();
    this.pending.set(key, { chatId, execution, id, tool, fallback });
    this.shown();
  }

  shown = () => {
    if (this.active) {
      if (!this.visible(this.active.notice.chatId)) this.active.controller.abort();
      return;
    }
    for (const [key, notice] of this.pending) {
      const before = this.current(notice);
      if (!before) { this.pending.delete(key); continue; }
      if (!this.visible(notice.chatId)) continue;
      const controller = new AbortController();
      this.active = { notice, controller };
      void this.recover(key, notice, before, controller.signal).finally(() => {
        this.active = undefined;
        this.shown();
      });
      break;
    }
  };

  stop() {
    this.pending.clear();
    this.active?.controller.abort();
  }

  private current({ chatId, execution, id }: Notice) {
    const slot = this.store().sessions[chatId];
    if (slot?.transcriptState !== "resident" || (slot.executionId ?? slot.sessionId) !== execution) return;
    const row = slot.messages.find(m => m.id === id);
    return row?.kind === "tool" ? row : undefined;
  }

  private async recover(key: string, notice: Notice, before: AgentToolMessage, signal: AbortSignal) {
    const { chatId, tool, fallback } = notice;
    for (let attempt = 0; attempt < 2; attempt++) {
      let result: AgentToolMessage | undefined;
      try {
        result = await this.read(chatId, tool, signal);
      } catch {
        // One retry covers a transient read failure. The compact update
        // carries a terminal status and explanation if both reads fail.
      }
      if (signal.aborted || this.pending.get(key) !== notice || !this.visible(chatId)) return;
      if (this.current(notice) !== before) { this.pending.delete(key); return; }
      if (!result && attempt === 0) continue;
      this.pending.delete(key);
      const store = this.store();
      if (!result) {
        store.applyBridgeUpdate({ ...fallback, chatId } as Notice["fallback"]);
        return;
      }
      const slot = store.sessions[chatId];
      store.setSession(chatId, { ...slot, transcriptPresentation: null,
        messages: slot.messages.map(m => m === before ? result : m) });
      return;
    }
  }
}
