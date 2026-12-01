import { HttpError } from "../authz.js";
import { CLOUD_V2_PROMPT_POLL_MS, CLOUD_V2_PROMPT_PUSH_POLL_MS } from "./prompt-contract.js";

const MAX_WAITERS = 1024;
const MAX_WORKSPACE_WAITERS = 8;

/** Notifications are hints, not a queue. Register before the database read;
 * timeout/reconnect always re-read the outbox. No database connection is held
 * while a worker waits, and a hint never creates or wakes a VM. */
export class CloudV2PromptSignals {
  private readonly waiters = new Map<string, Set<() => void>>();
  private readonly longPolls = new Set<string>();
  private count = 0;
  constructor(private readonly options: { singleLongPollPerKey?: boolean } = {}) {}

  wait(workspaceId: string, milliseconds: number, signal: AbortSignal) {
    const listeners = this.waiters.get(workspaceId) ?? new Set<() => void>();
    const long = this.options.singleLongPollPerKey && milliseconds > CLOUD_V2_PROMPT_POLL_MS;
    if (this.count >= MAX_WAITERS || listeners.size >= MAX_WORKSPACE_WAITERS || long && this.longPolls.has(workspaceId))
      throw new HttpError(429, "prompt_polls_full", "Too many delivery polls");
    let resolve!: () => void, settled = false;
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
    if (long) this.longPolls.add(workspaceId);
    listeners.add(dispose); this.waiters.set(workspaceId, listeners); this.count++;
    if (signal.aborted) dispose(); else signal.addEventListener("abort", dispose, { once: true });
    return { wait, dispose };
  }
  wake(workspaceId: string): void { for (const wake of [...this.waiters.get(workspaceId) ?? []]) wake(); }
  wakeAll(): void { for (const id of [...this.waiters.keys()]) this.wake(id); }
}
