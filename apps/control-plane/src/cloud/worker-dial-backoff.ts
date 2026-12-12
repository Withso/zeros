import { createHash } from "node:crypto";
import type { WorkerRoute } from "./worker-connection.js";

const BASE_MS = 2_000, MAX_MS = 30_000, FORGET_MS = 5 * 60_000, MAX_ENTRIES = 1_024;
type Entry = { route: string; failures: number; until: number; at: number };

/** Port credentials stay hashed; only route identity is compared. */
function routeKey(route: WorkerRoute): string {
  return createHash("sha256").update([route.workspace.boatSandboxId, route.bootId, route.url, route.token, route.workerTokenHash]
    .map(value => value ?? "").join("\0")).digest("hex");
}

/** Per-process memory of a worker route whose whole connect window failed. Replicas keep their own; a replica
 * that never saw the failure dials as before. Only the same workspace's same boot and route is held back. */
export class WorkerDialBackoff {
  private readonly entries = new Map<string, Entry>();
  /** The proof sequence number of each workspace's latest proof of life, so an older failure cannot follow it. */
  private readonly proofs = new Map<string, number>();
  private sequence = 0;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly maxEntries: number;
  private readonly baseMs: number;
  private readonly maxMs: number;
  constructor(options: { now?: () => number; random?: () => number; maxEntries?: number; baseMs?: number; maxMs?: number } = {}) {
    this.now = options.now ?? Date.now; this.random = options.random ?? Math.random; this.maxEntries = options.maxEntries ?? MAX_ENTRIES;
    this.baseMs = options.baseMs ?? BASE_MS; this.maxMs = options.maxMs ?? MAX_MS;
  }
  get size(): number { return this.entries.size; }

  /** Milliseconds before a dial of this route stops repeating a failure; 0 when it may dial. */
  remaining(route: WorkerRoute): number {
    const entry = this.current(route.workspace.id, route);
    return entry ? Math.max(0, entry.until - this.now()) : 0;
  }
  blocked(route: WorkerRoute): boolean { return this.remaining(route) > 0; }

  /** Taken before a dial; that dial's failure is dropped if proof of life arrived after it. */
  mark(): number { return this.sequence; }

  /** Records a connect window that ended without a carrier; returns the backoff it starts (0 when superseded). */
  failed(route: WorkerRoute, since = this.sequence): number {
    const id = route.workspace.id;
    if ((this.proofs.get(id) ?? 0) > since) return 0;
    const now = this.now(), failures = (this.current(id, route)?.failures ?? 0) + 1;
    const ceiling = Math.min(this.maxMs, this.baseMs * 2 ** Math.min(failures - 1, 16));
    // Replicas that saw the same failure do not all redial at the same instant.
    const delay = Math.round(ceiling * (0.8 + 0.2 * this.random()));
    this.entries.delete(id);
    this.entries.set(id, { route: routeKey(route), failures, until: now + delay, at: now });
    while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value!);
    return delay;
  }

  /** Proof of life: a carrier, worker outbound activity, readiness or a wake. */
  clear(workspaceId: string): void {
    this.entries.delete(workspaceId);
    this.proofs.delete(workspaceId); this.proofs.set(workspaceId, ++this.sequence);
    while (this.proofs.size > this.maxEntries) this.proofs.delete(this.proofs.keys().next().value!);
  }

  private current(id: string, route: WorkerRoute): Entry | undefined {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    if (this.now() < entry.at + FORGET_MS && entry.route === routeKey(route)) return entry;
    this.entries.delete(id);
    return undefined;
  }
}
