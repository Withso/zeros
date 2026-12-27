// One clock per execution. Ownership stays with the logical session throughout
// disposal. Every activity edge invalidates any outstanding native idle proof.
const IDLE_MS = 30 * 60_000;

export class LocalRuntimeClocks {
  private readonly timers = new Map<string, { timer: NodeJS.Timeout; restart(): void }>();

  cancel(id: string): void {
    clearTimeout(this.timers.get(id)?.timer);
    this.timers.delete(id);
  }

  changed(id: string): void {
    this.timers.get(id)?.restart();
  }

  arm(id: string, eligible: () => boolean, confirm: () => Promise<boolean>, retire: () => void): void {
    this.cancel(id);
    const deadline = Date.now() + IDLE_MS;
    const entry = {
      timer: setTimeout(check, 60_000).unref(),
      restart: () => this.arm(id, eligible, confirm, retire),
    };
    this.timers.set(id, entry);
    const current = () => this.timers.get(id) === entry;
    const expire = async () => {
      try {
        if (eligible() && await confirm() && current() && eligible()) {
          this.cancel(id);
          retire();
        }
      } catch { /* An unreadable native snapshot cannot prove safe resumption. */ }
      if (current()) entry.restart();
    };
    // macOS monotonic time can pause during sleep. Check the wall deadline
    // without polling the provider, and never charge sleep to the next turn.
    function check() {
      if (!current()) return;
      const remaining = deadline - Date.now();
      if (remaining > 0) entry.timer = setTimeout(check, Math.min(remaining, 60_000)).unref();
      else void expire();
    }
  }
}

/** The runtime owns process-group escalation. Bound the send's wait even
 * if its exit event is lost. Fence callbacks before invoking this helper. */
export async function stopIdleRuntime(stop: () => Promise<void>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(stop),
      new Promise<void>(resolve => { timer = setTimeout(resolve, 10_000).unref(); }),
    ]);
  } catch { /* The next exact resume has its own transport. */ }
  finally { clearTimeout(timer); }
}
