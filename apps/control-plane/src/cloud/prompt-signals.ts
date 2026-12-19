import { HttpError } from "../authz.js";
import { CLOUD_V2_PROMPT_POLL_MS, CLOUD_V2_PROMPT_PUSH_POLL_MS } from "./prompt-contract.js";

const MAX_WAITERS = 1024;
const MAX_WORKSPACE_WAITERS = 8;
export type CloudPromptPollBoot = { id: string; requestOrder: number };

/** Notifications are hints, not a queue. Register before the database read;
 * a wake (a notice or a LISTEN change) always re-reads the outbox, and so does a
 * timeout unless the first read was settled (worker-routes.ts). No database
 * connection is held while a worker waits, and a hint never creates or wakes a VM. */
export class CloudV2PromptSignals {
  private readonly waiters = new Map<string, Set<() => void>>();
  private readonly wakes = new WeakMap<() => void, (targeted: boolean) => void>();
  private readonly longPolls = new Map<string, { boot: CloudPromptPollBoot | undefined; dispose(): void }>();
  private count = 0;
  constructor(private readonly options: { singleLongPollPerKey?: boolean } = {}) {}

  get hasWaiters(): boolean { return this.count > 0; }

  wait(workspaceId: string, milliseconds: number, signal: AbortSignal, boot?: CloudPromptPollBoot) {
    const long = this.options.singleLongPollPerKey && milliseconds > CLOUD_V2_PROMPT_POLL_MS;
    const previous = long ? this.longPolls.get(workspaceId) : undefined;
    // A successor boot reuses the previous boot's slot even at capacity.
    if (previous && boot && !signal.aborted &&
        (!previous.boot || previous.boot.id !== boot.id && previous.boot.requestOrder < boot.requestOrder)) previous.dispose();
    const listeners = this.waiters.get(workspaceId) ?? new Set<() => void>();
    if (this.count >= MAX_WAITERS || listeners.size >= MAX_WORKSPACE_WAITERS || long && this.longPolls.has(workspaceId))
      throw new HttpError(429, "prompt_polls_full", "Too many delivery polls");
    let resolve!: () => void, settled = false, woken = false, targeted = false;
    const wait = new Promise<void>(done => { resolve = done; });
    const dispose = () => {
      if (settled) return;
      settled = true; clearTimeout(timer); signal.removeEventListener("abort", dispose);
      listeners.delete(dispose); this.count--;
      if (long) this.longPolls.delete(workspaceId);
      if (!listeners.size) this.waiters.delete(workspaceId);
      resolve();
    };
    const timer = setTimeout(dispose, Math.min(CLOUD_V2_PROMPT_PUSH_POLL_MS, Math.max(0, milliseconds))); timer.unref();
    if (long) this.longPolls.set(workspaceId, { boot, dispose });
    const wake = (only: boolean) => { if (!settled) { woken = true; targeted = only; } dispose(); };
    this.wakes.set(dispose, wake);
    listeners.add(dispose); this.waiters.set(workspaceId, listeners); this.count++;
    if (signal.aborted) dispose(); else signal.addEventListener("abort", dispose, { once: true });
    /** `woken`: a wake (a notice, or every waiter at a LISTEN change) ended the wait, not its timer, abort or dispose.
     * `targeted`: that wake named this key alone, not a group of keys or every key. */
    return { wait, dispose, woken: () => woken, targeted: () => targeted };
  }
  /** `targeted`: false where the caller wakes many keys at once, one by one. */
  wake(workspaceId: string, targeted = true): void {
    for (const dispose of [...this.waiters.get(workspaceId) ?? []]) { const wake = this.wakes.get(dispose); if (wake) wake(targeted); else dispose(); }
  }
  wakeAll(): void { for (const id of [...this.waiters.keys()]) this.wake(id, false); }
  /** Keys with a waiter now, to wake each at a time of the caller's choosing. */
  keys(): string[] { return [...this.waiters.keys()]; }
  wakePrefix(prefix: string): void { for (const id of [...this.waiters.keys()]) if (id.startsWith(prefix)) this.wake(id, false); }
  wakeWhere(include: (id: string) => boolean): void { for (const id of [...this.waiters.keys()]) if (include(id)) this.wake(id, false); }
}
