import type { SteerOutcome } from "./messages";

// The pinned app-server echoes TurnSteerParams.clientUserMessageId on
// ThreadItem.userMessage.clientId. Older and unidentified servers may omit it.
export function supportsCodexSteerReceipts(version: string | null | undefined): boolean {
  const parts = typeof version === "string" && version.match(/^(?:[^\s/]+[ /])?(\d+)\.(\d+)\.\d+/);
  return !!parts && (Number(parts[1]) > 0 || Number(parts[2]) >= 180);
}

type Pending = { clientId: string; resolve(outcome: SteerOutcome): void };

/** One native thread. Interrupting a batch can leave the second input in
 * Codex history without its user item. Admit one at a time so every later
 * message is still ours to return to the queue when Stop wins. */
export class CodexSteerReceipts {
  private tail: Promise<unknown> = Promise.resolve();
  private turnId?: string;
  private pending?: Pending;

  send(turnId: string, clientId: string, submit: () => Promise<SteerOutcome>): Promise<SteerOutcome> {
    this.turnId = turnId;
    const result = this.tail.then(() => {
      if (this.turnId !== turnId) return "queued" as const;
      return new Promise<SteerOutcome>(resolve => {
        // Register before writing. The user item may precede the RPC reply.
        const pending = this.pending = { clientId, resolve };
        void submit().then(outcome => {
          // The RPC alone confirms admission, never consumption.
          if (this.pending === pending && outcome !== "delivered") this.settle(outcome);
        }, () => {
          if (this.pending === pending) this.settle("interrupted");
        });
      });
    });
    this.tail = result;
    return result;
  }

  observe(turnId: unknown, item: unknown): void {
    if (!this.pending || turnId !== this.turnId) return;
    const message = item as { type?: unknown; clientId?: unknown } | null;
    if (message?.type === "userMessage" && message.clientId === this.pending.clientId) this.settle("delivered");
  }

  complete(turnId: string, items?: unknown): void {
    if (this.turnId !== turnId) return;
    if (this.pending && Array.isArray(items)) for (const item of items) this.observe(turnId, item);
    this.turnId = undefined;
    this.settle("queued");
  }

  disconnect(): void {
    this.turnId = undefined;
    this.settle("interrupted");
  }

  private settle(outcome: SteerOutcome): void {
    this.pending?.resolve(outcome);
    this.pending = undefined;
  }
}
