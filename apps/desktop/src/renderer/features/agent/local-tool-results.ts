import type { AgentToolMessage } from "@zeros/protocol/agent-messages";
import type { AgentSessionUpdateMessage } from "@zeros/protocol/messages";
import type { SessionsStoreState } from "./sessions-store";

type Notice = { chatId: string; execution: string; id: string; tool: string; fallback: AgentSessionUpdateMessage["notification"] };
type Pending = Notice & { before: AgentToolMessage };

// A late parent or title changes the row object without replacing the result.
// Compare against delivery, even if this read starts much later.
function sameResult(before: AgentToolMessage, live: AgentToolMessage) {
  return before.createdAt === live.createdAt && before.status === live.status &&
    before.resultRevision === live.resultRevision && before.resultRetracted === live.resultRetracted &&
    before.content === live.content && before.rawOutput === live.rawOutput;
}

function withLiveMetadata(result: AgentToolMessage, before: AgentToolMessage, live: AgentToolMessage) {
  if (live === before) return result;
  const merged = { ...result };
  for (const key of Object.keys(live) as (keyof AgentToolMessage)[]) {
    if (live[key] !== before[key]) Object.assign(merged, { [key]: live[key] });
  }
  return merged;
}

/** The ordinary streaming window is live-owned. Read only the named tool,
 * not a tail that could miss it or replace the text arriving after it. */
export class LocalToolResults {
  private pending = new Map<string, Pending>();
  private loading = new Map<string, () => void>();
  private active?: { notice: Notice; controller: AbortController };

  constructor(
    private store: () => Pick<SessionsStoreState, "sessions" | "setSession" | "applyBridgeUpdate">,
    private visible: (chatId: string) => boolean,
    private read: (chatId: string, tool: string, signal: AbortSignal) => Promise<AgentToolMessage>,
    private subscribe: (listener: () => void) => () => void,
  ) {}

  changed(chatId: string, execution: string, id: string, tool: string, fallback: Notice["fallback"]) {
    const key = JSON.stringify([chatId, id]);
    if (this.active && this.pending.get(key) === this.active.notice) this.active.controller.abort();
    this.pending.delete(key);
    this.loading.get(key)?.();
    this.loading.delete(key);
    const notice = { chatId, execution, id, tool, fallback };
    const slot = this.store().sessions[chatId];
    if (!slot || (slot.executionId ?? slot.sessionId) !== execution) return;
    if (slot.transcriptState !== "resident") {
      // Keep the normal dirty signal. Local streaming skips a tail reconcile,
      // so a load that captured just the start still needs this saved row.
      this.applyFallback(notice);
      if (slot.transcriptState === "loading") {
        const unsubscribe = this.subscribe(() => {
          const current = this.store().sessions[chatId];
          if (current?.transcriptState === "loading" && (current.executionId ?? current.sessionId) === execution) return;
          unsubscribe();
          this.loading.delete(key);
          const row = this.current(notice);
          if (!row || row.resultRetracted || row.status === "completed" || row.status === "failed") return;
          this.pending.set(key, { ...notice, before: row });
          this.shown();
        });
        this.loading.set(key, unsubscribe);
      }
      return;
    }
    const before = this.current(notice);
    if (!before) return;
    this.pending.set(key, { ...notice, before });
    this.shown();
  }

  shown = () => {
    if (this.active) {
      if (!this.visible(this.active.notice.chatId)) this.active.controller.abort();
      return;
    }
    for (const [key, notice] of this.pending) {
      const live = this.current(notice);
      if (!live || !sameResult(notice.before, live)) { this.pending.delete(key); continue; }
      if (!this.visible(notice.chatId)) continue;
      const controller = new AbortController();
      this.active = { notice, controller };
      void this.recover(key, notice, controller.signal).finally(() => {
        this.active = undefined;
        this.shown();
      });
      break;
    }
  };

  stop() {
    for (const unsubscribe of this.loading.values()) unsubscribe();
    this.loading.clear();
    this.pending.clear();
    this.active?.controller.abort();
  }

  private current({ chatId, execution, id }: Notice) {
    const slot = this.store().sessions[chatId];
    if (slot?.transcriptState !== "resident" || (slot.executionId ?? slot.sessionId) !== execution) return;
    const row = slot.messages.find(m => m.id === id);
    return row?.kind === "tool" ? row : undefined;
  }

  private applyFallback({ chatId, fallback }: Notice) {
    // The listener already published a compact tool_call before the read.
    if (fallback.update.sessionUpdate === "tool_call_update") {
      this.store().applyBridgeUpdate({ ...fallback, chatId } as Notice["fallback"]);
    }
  }

  private async recover(key: string, notice: Pending, signal: AbortSignal) {
    const { chatId, tool } = notice;
    for (let attempt = 0; attempt < 2; attempt++) {
      let result: AgentToolMessage | undefined;
      try {
        result = await this.read(chatId, tool, signal);
      } catch {
        // One retry covers a transient read failure. The compact update
        // carries a terminal status and explanation if both reads fail.
      }
      if (signal.aborted || this.pending.get(key) !== notice || !this.visible(chatId)) return;
      const live = this.current(notice);
      if (!live || !sameResult(notice.before, live)) { this.pending.delete(key); return; }
      if (!result && attempt === 0) continue;
      this.pending.delete(key);
      if (!result) return this.applyFallback(notice);
      const merged = withLiveMetadata(result, notice.before, live);
      const store = this.store();
      const slot = store.sessions[chatId];
      store.setSession(chatId, { ...slot, transcriptPresentation: null,
        messages: slot.messages.map(m => m === live ? merged : m) });
      return;
    }
  }
}
