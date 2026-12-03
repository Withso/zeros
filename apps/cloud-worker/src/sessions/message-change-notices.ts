/** Paces "this chat's transcript changed" notices while a turn streams. Clients
 * see the stream itself through agent updates; these notices only make an idle
 * viewer re-read, so one per window is enough. The first change is announced at
 * once and the last change of a burst is always announced after it. */
export class MessageChangeNotices {
  private readonly windows = new Map<string, { timer: ReturnType<typeof setTimeout>; pending: boolean }>();

  constructor(private readonly publish: (chatId: string) => void, private readonly windowMs = 250) {}

  changed(chatId: string): void {
    const window = this.windows.get(chatId);
    if (window) { window.pending = true; return; }
    this.publish(chatId);
    this.open(chatId);
  }

  /** Another notice for this chat already announced its transcript. */
  announced(chatId: string): void {
    const window = this.windows.get(chatId);
    if (window) window.pending = false;
  }

  dispose(): void {
    for (const window of this.windows.values()) clearTimeout(window.timer);
    this.windows.clear();
  }

  private open(chatId: string): void {
    const timer = setTimeout(() => {
      const window = this.windows.get(chatId);
      this.windows.delete(chatId);
      if (!window?.pending) return;
      this.publish(chatId);
      this.open(chatId);
    }, this.windowMs);
    timer.unref?.();
    this.windows.set(chatId, { timer, pending: false });
  }
}
