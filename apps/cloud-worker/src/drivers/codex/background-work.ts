import type { JsonRpcProcess } from "../shared/json-rpc-process";
import { BACKGROUND_WORK_POLL_MS } from "../driver";

type Thread = { id: string; status?: { type: string; activeFlags?: string[] } };
type Page<T> = { data: T[]; nextCursor?: string | null };
const subagentSources = ["subAgent", "subAgentReview", "subAgentCompact", "subAgentThreadSpawn", "subAgentOther"];
const maxFailures = 3;

/** App-server has no terminal-exit notification. Read only the owning thread and
 * its loaded descendants. Retry incomplete reads without treating them as work. */
export class CodexBackgroundWork {
  busy = false;
  get checking(): boolean { return this.flight !== undefined || this.retrying; }
  private closed = false;
  private failures = 0;
  private timer?: NodeJS.Timeout;
  private flight?: Promise<void>;

  private get retrying(): boolean { return this.failures > 0 && this.failures < maxFailures; }

  constructor(private readonly rpc: JsonRpcProcess, private readonly root: string, private readonly changed: () => void) {}

  async afterTurn(): Promise<void> {
    // An older poll can predate a terminal or child spawned by this turn.
    await this.flight;
    await this.refresh();
  }

  private refresh(): Promise<void> {
    clearTimeout(this.timer);
    if (this.closed) return Promise.resolve();
    if (this.flight) return this.flight;
    const wasBusy = this.busy;
    const wasRetrying = this.retrying;
    this.flight = this.read().then(busy => {
      if (this.closed) return;
      this.failures = 0;
      this.busy = busy;
    }, () => {
      if (!this.closed && ++this.failures >= maxFailures) this.busy = false;
    }).finally(() => {
      this.flight = undefined;
      if (this.closed) return;
      if (this.busy || this.retrying) this.timer = setTimeout(() => void this.refresh(), BACKGROUND_WORK_POLL_MS).unref();
      if (this.busy !== wasBusy || this.retrying !== wasRetrying) this.changed();
    });
    return this.flight;
  }

  close(): void {
    clearTimeout(this.timer);
    const changed = this.busy || this.retrying;
    this.closed = true;
    this.busy = false;
    this.failures = 0;
    if (changed) this.changed();
  }

  private async read(): Promise<boolean> {
    const deadline = performance.now() + 2000;
    const readPage = <T>(method: string, params: unknown) => {
      const timeoutMs = deadline - performance.now();
      if (timeoutMs <= 0 || this.closed) throw new Error("Codex background inventory expired.");
      return this.rpc.request<Page<T>>(method, params, { fatalTimeout: false, timeoutMs });
    };
    const terminals = async (threadId: string) => {
      const page = await readPage<{ processId: string }>("thread/backgroundTerminals/list", { threadId, limit: 1 });
      return page.data.some(row => !!row.processId);
    };
    let incomplete = false;
    try {
      if (await terminals(this.root)) return true;
    } catch { incomplete = true; }
    const cursors = new Set<string>();
    let cursor: string | null = null;
    do {
      const page: Page<Thread> = await readPage<Thread>("thread/list", { ancestorThreadId: this.root, sourceKinds: subagentSources, limit: 100, cursor });
      const children = page.data.filter(child => child.id && child.id !== this.root && child.status && child.status.type !== "notLoaded");
      if (children.some(child => child.status?.type === "active" && !child.status.activeFlags?.length)) return true;
      // An idle child can still own a background terminal after its turn ends.
      const results = await Promise.allSettled(children.map(child => terminals(child.id)));
      if (results.some(result => result.status === "fulfilled" && result.value)) return true;
      incomplete ||= results.some(result => result.status === "rejected");
      cursor = page.nextCursor ?? null;
      if (!cursor) break;
      if (cursors.has(cursor)) {
        incomplete = true;
        break;
      }
      cursors.add(cursor);
    } while (!this.closed);
    if (incomplete) throw new Error("Codex background inventory was incomplete.");
    return false;
  }
}
