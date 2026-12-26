import type { AgentToolMessage } from "@zeros/protocol/agent-messages";
import type { AgentSessionUpdateMessage } from "@zeros/protocol/messages";
import type { SessionsStoreState } from "./sessions-store";

type Notification = AgentSessionUpdateMessage["notification"];
type Notice = { chatId: string; execution: string; id: string; tool: string; fallback?: Notification };
type Pending = Notice & ({ before: AgentToolMessage; cursor?: never } | { before?: never; cursor: { after?: string } });
type Load = { execution: string; tools: Map<string, { started: boolean; fallback?: Notification }> };

// Never retain a provider payload while waiting for history. Keep the terminal
// state and at most one short line, including the compact size explanation.
function terminalFallback({ sessionId, executionId, turnId, update }: Notification): Notification | undefined {
  if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
  const { status, toolCallId, content } = update;
  if (status !== "completed" && status !== "failed") return;
  const part = content?.length === 1 ? content[0] : undefined;
  const text = part?.type === "content" && part.content.type === "text" ? part.content.text : undefined;
  return { sessionId, executionId, turnId, update: {
    sessionUpdate: "tool_call_update", toolCallId, status,
    content: text && text.length <= 4096 ? [{ type: "content", content: { type: "text", text } }] : undefined,
  } };
}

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
  private loading = new Map<string, Load>();
  private unsubscribe?: () => void;
  private active?: { notice: Pending; controller: AbortController };

  constructor(
    private store: () => Pick<SessionsStoreState, "sessions" | "setSession" | "applyBridgeUpdate">,
    private visible: (chatId: string) => boolean,
    private read: (chatId: string, tool: string, signal: AbortSignal) => Promise<AgentToolMessage>,
    private subscribe: (listener: () => void) => () => void,
  ) {}

  // The engine can append new tools while an earlier row is still arriving
  // in pieces. Only a start seen during this load proves a missing row belongs
  // here. An update alone might refer to a tool far above this window.
  duringLoad(chatId: string, execution: string, tool: string, notification: Notification) {
    const slot = this.store().sessions[chatId];
    if (slot?.transcriptState !== "loading" || (slot.executionId ?? slot.sessionId) !== execution) return;
    let load = this.loading.get(chatId);
    if (!load) {
      load = { execution, tools: new Map() };
      this.loading.set(chatId, load);
      this.unsubscribe ??= this.subscribe(this.checkLoads);
    }
    const previous = load.tools.get(tool);
    load.tools.set(tool, {
      started: notification.update.sessionUpdate === "tool_call" || !!previous?.started,
      fallback: terminalFallback(notification) ?? previous?.fallback,
    });
  }

  // A result can arrive after hydration but before its missing start
  // returns. A queued read will see it. Restart only an already active read.
  completed(chatId: string, execution: string, tool: string) {
    const notice = this.active?.notice;
    if (notice?.cursor && notice.chatId === chatId && notice.execution === execution && notice.tool === tool)
      this.active?.controller.abort();
  }

  retract(chatId: string, execution: string, tools: string[]) {
    const load = this.loading.get(chatId);
    for (const tool of tools) {
      if (load?.execution === execution) load.tools.delete(tool);
      const key = JSON.stringify([chatId, "tool-" + tool]);
      if (this.pending.get(key)?.execution === execution) this.cancel(key);
    }
    if (load && !load.tools.size) this.loading.delete(chatId);
    this.shown();
  }

  private checkLoads = () => {
    const { sessions } = this.store();
    for (const [key, notice] of this.pending) {
      const slot = sessions[notice.chatId];
      if (slot?.transcriptState !== "resident" || (slot.executionId ?? slot.sessionId) !== notice.execution) this.cancel(key);
    }
    for (const [chatId, { execution, tools }] of this.loading) {
      const slot = sessions[chatId];
      const same = slot && (slot.executionId ?? slot.sessionId) === execution;
      if (same && slot.transcriptState === "loading") continue;
      this.loading.delete(chatId);
      if (!same || slot.transcriptState !== "resident" || slot.status !== "streaming") continue;
      // Serial reads advance one cursor. Text arriving after this snapshot stays after the tools.
      const cursor = { after: slot.messages.at(-1)?.id };
      for (const [tool, { started, fallback }] of tools) {
        const id = "tool-" + tool;
        const row = slot.messages.find(m => m.id === id);
        const notice = { chatId, execution, id, tool };
        const key = JSON.stringify([chatId, id]);
        if (!row && started) this.pending.set(key, { ...notice, cursor });
        if (row?.kind === "tool" && !row.resultRetracted && row.status !== "completed" && row.status !== "failed")
          this.pending.set(key, { ...notice, before: row, fallback });
      }
    }
    this.shown();
  };

  private cancel(key: string) {
    if (this.active && this.pending.get(key) === this.active.notice) this.active.controller.abort();
    this.pending.delete(key);
  }

  changed(chatId: string, execution: string, id: string, tool: string, fallback: Notice["fallback"]) {
    const key = JSON.stringify([chatId, id]);
    const notice = { chatId, execution, id, tool, fallback };
    const slot = this.store().sessions[chatId];
    if (slot?.transcriptState !== "resident" || (slot.executionId ?? slot.sessionId) !== execution) return;
    const before = slot.messages.find(m => m.id === id);
    if (before?.kind !== "tool") return;
    this.cancel(key);
    this.pending.set(key, { ...notice, before });
    this.unsubscribe ??= this.subscribe(this.checkLoads);
    this.shown();
  }

  shown = () => {
    if (this.active) {
      if (!this.visible(this.active.notice.chatId)) this.active.controller.abort();
    } else {
      for (const [key, notice] of this.pending) {
        if (!this.visible(notice.chatId)) continue;
        if (!this.current(notice)) { this.pending.delete(key); continue; }
        const controller = new AbortController();
        this.active = { notice, controller };
        void this.recover(key, notice, controller.signal).finally(() => {
          this.active = undefined;
          this.shown();
        });
        break;
      }
    }
    if (!this.loading.size && !this.pending.size) {
      this.unsubscribe?.();
      this.unsubscribe = undefined;
    }
  };

  stop() {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.loading.clear();
    this.pending.clear();
    this.active?.controller.abort();
  }

  private current({ chatId, execution, id, before, cursor }: Pending) {
    const slot = this.store().sessions[chatId];
    if (slot?.transcriptState !== "resident" || (slot.executionId ?? slot.sessionId) !== execution) return;
    const at = slot.messages.findIndex(m => m.id === id);
    if (cursor) {
      if (at >= 0) return;
      const index = cursor.after ? slot.messages.findIndex(m => m.id === cursor.after) + 1 : 0;
      if (!index && cursor.after) return;
      return { slot, index, cursor };
    }
    const row = slot.messages[at];
    if (row?.kind === "tool" && sameResult(before, row)) return { slot, index: at, before, row };
  }

  private applyFallback({ chatId, fallback }: Notice) {
    // The listener already published a compact tool_call before the read.
    if (fallback?.update.sessionUpdate === "tool_call_update") {
      this.store().applyBridgeUpdate({ ...fallback, chatId } as typeof fallback);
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
      const target = this.current(notice);
      if (!target) { this.pending.delete(key); return; }
      if (!result && attempt === 0) continue;
      this.pending.delete(key);
      if (!result) return this.applyFallback(notice);
      const { slot } = target;
      const messages = slot.messages.slice();
      if (target.cursor) {
        if (result.resultRetracted) return;
        messages.splice(target.index, 0, result);
        target.cursor.after = result.id;
      } else {
        messages[target.index] = withLiveMetadata(result, target.before, target.row);
      }
      this.store().setSession(chatId, { ...slot, transcriptPresentation: null, messages });
      return;
    }
  }
}
