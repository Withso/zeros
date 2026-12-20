// Editing one queued message. Starting an edit holds the message on the
// service (editing: true) so it is not dispatched mid-edit. Finishing always
// reads the queue first and writes against that confirmed revision, after the
// start request has settled, so a fast Enter can never race the hold. Typed
// text is never dropped: when the save cannot land, the caller gets the text
// back to keep on screen.

import type { BotQueueItem } from "../../platform/cloud-bots";

export interface QueueEditDeps {
  update: (itemId: string, patch: { expectedRevision: number; text?: string; editing?: boolean }) => Promise<void>;
  /** The confirmed queue, read again from the service. */
  reload: () => Promise<readonly BotQueueItem[]>;
}

export type QueueEditResult =
  /** Saved (or released unchanged on cancel). */
  | { kind: "done" }
  /** The message left the queue (sent or deleted) before the edit landed. */
  | { kind: "gone"; text: string | null }
  /** The write failed; the edit is still open with this text. */
  | { kind: "failed"; text: string | null; error: unknown };

export class QueueEdit {
  readonly itemId: string;
  private readonly original: string;
  private readonly started: Promise<boolean>;
  private finishing: Promise<QueueEditResult> | null = null;

  constructor(private readonly deps: QueueEditDeps, item: BotQueueItem) {
    this.itemId = item.id;
    this.original = item.text;
    this.started = item.editing
      ? Promise.resolve(true)
      : deps.update(item.id, { expectedRevision: item.revision, editing: true }).then(() => true, () => false);
  }

  /** Resolves false when the service refused the hold. */
  whenStarted(): Promise<boolean> {
    return this.started;
  }

  /** Save `text`, or with null release the message unchanged. One finish at a time. */
  finish(text: string | null): Promise<QueueEditResult> {
    if (this.finishing) return this.finishing;
    const run = this.run(text);
    this.finishing = run;
    // A failed finish can be tried again on the confirmed state.
    void run.then((result) => { if (result.kind === "failed") this.finishing = null; });
    return run;
  }

  private async run(text: string | null): Promise<QueueEditResult> {
    const trimmed = text?.trim() ?? null;
    const changed = trimmed !== null && trimmed !== "" && trimmed !== this.original;
    await this.started;
    let item: BotQueueItem | undefined;
    try {
      item = (await this.deps.reload()).find((entry) => entry.id === this.itemId);
    } catch (error) {
      return { kind: "failed", text, error };
    }
    if (!item) return { kind: "gone", text: changed ? trimmed : null };
    if (!changed && !item.editing) return { kind: "done" };
    try {
      await this.deps.update(this.itemId, { expectedRevision: item.revision, editing: false, ...(changed ? { text: trimmed! } : {}) });
      return { kind: "done" };
    } catch (error) {
      return { kind: "failed", text, error };
    }
  }
}

/** Keep both the owner's earlier draft and an edit that could not be saved. */
export function mergeDrafts(draft: string, kept: string | null): string {
  if (!kept) return draft;
  if (!draft.trim()) return kept;
  return `${draft}\n\n${kept}`;
}
