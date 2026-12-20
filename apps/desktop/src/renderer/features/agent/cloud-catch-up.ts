/** A cloud DB_CHANGED that names no chat: its workspace caught up after a wake or reconnect, or re-read its list, so any
 * of its transcripts may have changed. */
export function isCloudCatchUp(message: { cloudWorkspace?: unknown; chatIds?: unknown }): boolean {
  return message.cloudWorkspace !== undefined && !(Array.isArray(message.chatIds) && message.chatIds.length > 0);
}

/**
 * After a cloud workspace catches up, only the transcripts on screen read, one at a time (Conductor reads only open
 * sessions after a wake). Every other resident transcript is counted as owed and reads once, when it comes on screen;
 * an evicted one goes to `read` at once, which only marks it (no request). Each read is the normal transcript reread,
 * which continues from the revision or change number the copy holds.
 */
export class CloudCatchUp {
  private readonly owed = new Set<string>();
  private readonly queue: string[] = [];
  private inView: ReadonlySet<string> = new Set();
  private draining = false;
  private stopped = false;

  constructor(private readonly deps: {
    /** Counts a change for the chat (TranscriptRereads.noticed): a read already in flight then reads once more. */
    noticed(chatId: string): void;
    /** A change counted for the chat still waits for a read (TranscriptRereads.take). */
    owes(chatId: string): boolean;
    /** The chat's transcript is in memory; an evicted one reads when it is opened. */
    resident(chatId: string): boolean;
    /** The window is shown (a hidden window reads on screen chats when it returns). */
    visible(): boolean;
    /** The normal transcript reread; settles after any read it chains. */
    read(chatId: string): Promise<void>;
    /** Settles when the chat's read in flight ends, before any reread it chains (TranscriptRereads.readEnded). */
    readEnded(chatId: string): Promise<void>;
  }) {}

  changed(chatId: string): void {
    if (this.stopped) return;
    this.deps.noticed(chatId);
    if (!this.deps.resident(chatId)) { void this.deps.read(chatId).catch(() => {}); return; }
    this.owed.delete(chatId); this.owed.add(chatId);
    // A chat dropped from the bound reads anyway when opened (its change stays counted).
    while (this.owed.size > 1024) this.owed.delete(this.owed.values().next().value!);
    this.drain();
  }

  /** The chats on screen changed (chat-unread's in-view set), or the window was shown. */
  shown(inView?: ReadonlySet<string>): void {
    if (inView) this.inView = inView;
    this.drain();
  }

  /** The chat is on screen in a shown window: the only place a streaming chat repairs a gap. */
  onScreen(chatId: string): boolean { return !this.stopped && this.deps.visible() && this.inView.has(chatId); }

  stop(): void { this.stopped = true; this.owed.clear(); this.queue.length = 0; }

  private drain(): void {
    if (this.stopped || !this.deps.visible()) return;
    for (const chatId of this.owed) if (this.inView.has(chatId)) {
      this.owed.delete(chatId);
      if (!this.queue.includes(chatId)) this.queue.push(chatId);
    }
    if (this.draining) return;
    this.draining = true;
    void (async () => {
      try {
        for (let chatId; (chatId = this.queue.shift()) !== undefined && !this.stopped;) {
          // A read since the change (the chat was opened, or another notice read it) already covered it.
          if (!this.deps.owes(chatId)) continue;
          // Wait for this read only, not the rereads a busy chat chains while changes keep arriving.
          const reading = this.deps.read(chatId).catch(() => {});
          await Promise.race([reading, this.deps.readEnded(chatId)]);
        }
      } finally { this.draining = false; }
    })();
  }
}
