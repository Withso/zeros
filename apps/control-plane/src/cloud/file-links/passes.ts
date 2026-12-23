import { createHash } from "node:crypto";
import { CloudWorkerScheduler } from "../../worker-scheduler.js";
import type { WorkerRoute } from "../worker-connection.js";
import { FILE_LINK_LIMITS, fileLinkPathOrder, fileLinkPathsDigestInput, type FileLinkReadEntry, type FileLinkReadResult,
  type FileLinkRole, type FileLinkStopCode, type FileLinkWriteParams } from "./contract.js";
import type { CloudFileLinks, FileLinkGuard, FileLinkOutcome, FileLinkSide, FileLinkSnapshot } from "./store.js";
import { FileLinkTransient, FileLinkWorkerError, type FileLinkConnection, type FileLinkDial, type FileLinkWorker } from "./worker-session.js";

/** A pass about every minute per link, looked for every tickMs; a worker without file-link-v1 is asked again after 10 minutes. A pass ends within
 * passMs; its lease outlives that, so a crashed process frees its links after leaseMs. A worker that answers errors
 * on `failures` passes in a row stops the link. */
export const FILE_LINK_PASS = { intervalMs: 60_000, tickMs: 15_000, unsupportedMs: 600_000, passMs: 240_000, leaseMs: 300_000, inFlight: 4, failures: 3 };

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
type Text = Extract<FileLinkReadEntry, { kind: "text" }>;

class Stop extends Error { constructor(readonly code: FileLinkStopCode, readonly path: string | null = null) { super(code); } }
class Wait extends Error { constructor() { super("git_busy"); } }
/** The pass no longer holds the link (lease ran out, paused, deleted): it writes nothing more. */
class Lost extends Error {}

export type FileLinkPassDeps = {
  store: CloudFileLinks;
  /** The workspace's current worker route (cloud/composition.ts workerRoute), or null. */
  route(workspaceId: string): Promise<WorkerRoute | null>;
  dial: FileLinkDial;
  mintLink(workspaceId: string, bootId: string, claims: { userId: string; linkId: string; role: FileLinkRole; accessEpoch: string;
    pathsSha256: string; repository: FileLinkSide["repository"] }): string;
  logger?: Pick<Console, "warn">;
  /** Tests shrink these. */
  pass?: Partial<typeof FILE_LINK_PASS>;
  limits?: { passBytes?: number; readBytes?: number };
};

/** Runs file link passes (CLOUD_V2_FILE_LINKS). A pass never wakes a workspace: it is claimed only while both run, and it
 * only dials their routes. Content stays in memory for the pass; the database holds digests and closed codes. */
export class CloudFileLinkPasses {
  private readonly settings: typeof FILE_LINK_PASS;
  private readonly passBytes: number;
  private readonly readBytes: number;
  private readonly running = new Set<Promise<void>>();
  private claiming: Promise<number> | undefined;
  private again = false;
  private closed = false;
  constructor(private readonly deps: FileLinkPassDeps) {
    this.settings = { ...FILE_LINK_PASS, ...deps.pass };
    this.passBytes = deps.limits?.passBytes ?? FILE_LINK_LIMITS.passBytes;
    this.readBytes = deps.limits?.readBytes ?? FILE_LINK_LIMITS.readBytes;
  }

  /** Claims what this process has room for, in one statement, and starts those passes. No room, no query. Each pass that
   * ends claims again, until nothing is due. */
  tick(): Promise<number> {
    if (this.claiming) { this.again = true; return this.claiming; }
    return this.claiming = this.claim().finally(() => {
      this.claiming = undefined;
      if (this.again) { this.again = false; this.next(); }
    });
  }
  private next(): void { void this.tick().catch(() => this.deps.logger?.warn("[file-links] claim_failed")); }
  private async claim(): Promise<number> {
    const room = this.settings.inFlight - this.running.size;
    if (room <= 0 || this.closed) return 0;
    const claimed = await this.deps.store.claim(room, this.settings.leaseMs);
    for (const { id, passId } of claimed) {
      const run: Promise<void> = this.pass(id, passId).catch(() => this.deps.logger?.warn("[file-links] pass_failed"))
        .finally(() => { this.running.delete(run); this.next(); });
      this.running.add(run);
    }
    return claimed.length;
  }

  /** Waits until no pass runs and nothing more is due. */
  async drain(): Promise<void> { while (this.claiming || this.running.size) await Promise.allSettled([this.claiming, ...this.running]); }
  /** Claims nothing more, and waits for the passes in flight. */
  async close(): Promise<void> { this.closed = true; await this.drain(); }

  async pass(id: string, passId: string): Promise<void> {
    const { store } = this.deps;
    const link = await store.load(id, passId);
    if (!link) return;
    const keep = (nextMs = this.settings.intervalMs, failures = link.failures): FileLinkOutcome =>
      ({ waiting: link.waiting, failures, nextMs, passed: false });
    const refused = refusal(link);
    if (refused) return store.stop(id, passId, refused);
    // Claimed while both ran; stopped since. Waiting is read from the workspaces themselves.
    if (link.source.state !== "running" || link.destination.state !== "running") return store.finish(id, passId, keep());
    const connections: FileLinkConnection[] = [];
    try {
      const routes = await this.routes(link);
      if (!routes) return await store.finish(id, passId, keep());
      const signal = AbortSignal.timeout(this.settings.passMs);
      const dialed = await Promise.allSettled(routes.map(route => this.deps.dial(route, signal)));
      for (const result of dialed) if (result.status === "fulfilled") connections.push(result.value);
      for (const result of dialed) if (result.status === "rejected") throw result.reason;
      const [source, destination] = connections as [FileLinkConnection, FileLinkConnection];
      if (!source.supported || !destination.supported)
        return await store.finish(id, passId, { waiting: "worker_unsupported", failures: link.failures, nextMs: this.settings.unsupportedMs, passed: false });
      // As the relay's control-only dial does: the route must still be the one dialed.
      const again = await this.routes(link);
      if (!again || again.some((route, index) => route.bootId !== routes[index]!.bootId || route.workerTokenHash !== routes[index]!.workerTokenHash
        || route.accessEpoch !== routes[index]!.accessEpoch)) return await store.finish(id, passId, keep());
      const guard: FileLinkGuard = { source: { bootId: routes[0]!.bootId!, accessEpoch: routes[0]!.accessEpoch },
        destination: { bootId: routes[1]!.bootId!, accessEpoch: routes[1]!.accessEpoch } };
      const ordered = fileLinkPathOrder(link.paths.map(path => path.path)), digest = sha256(fileLinkPathsDigestInput(ordered));
      const grant = (end: FileLinkSide, role: FileLinkRole, held: { bootId: string; accessEpoch: string }) => this.deps.mintLink(end.workspaceId,
        held.bootId, { userId: link.creatorUserId, linkId: id, role, accessEpoch: held.accessEpoch, pathsSha256: digest, repository: end.repository });
      const [from, to] = await Promise.all([source.open(grant(link.source, "source", guard.source), ordered),
        destination.open(grant(link.destination, "destination", guard.destination), ordered)]);
      // A pass that ran out of bytes left a cursor: this one starts after it, so every path is reached in turn.
      const after = link.cursor === null ? -1 : ordered.indexOf(link.cursor);
      const cursor = await this.copy(link, [...ordered.slice(after + 1), ...ordered.slice(0, after + 1)], from, to, guard);
      await store.finish(id, passId, { waiting: null, failures: 0, nextMs: cursor ? 0 : this.settings.intervalMs, passed: true, cursor });
    } catch (error) {
      if (error instanceof Stop) return store.stop(id, passId, error.code, error.path);
      if (error instanceof Wait) return store.finish(id, passId, { waiting: "git_busy", failures: link.failures, nextMs: this.settings.intervalMs, passed: false });
      if (error instanceof Lost) return;
      if (error instanceof FileLinkWorkerError) {
        const failures = link.failures + 1;
        return failures >= this.settings.failures ? store.stop(id, passId, "worker_error") : store.finish(id, passId, keep(undefined, failures));
      }
      await store.finish(id, passId, keep());
      if (!(error instanceof FileLinkTransient)) throw error;
    } finally {
      for (const connection of connections) connection.close();
    }
  }

  private async routes(link: FileLinkSnapshot): Promise<[WorkerRoute, WorkerRoute] | null> {
    const routes = await Promise.all([this.deps.route(link.source.workspaceId), this.deps.route(link.destination.workspaceId)]);
    const usable = (route: WorkerRoute | null, end: FileLinkSide) => !!route && route.workspace.state === "running" && !!route.bootId
      && route.bootId === end.bootId && !!route.url && !!route.token;
    return usable(routes[0], link.source) && usable(routes[1], link.destination) ? routes as [WorkerRoute, WorkerRoute] : null;
  }

  /** Why a write could not be recorded: the link is gone from this pass, or no longer the creator's to copy, or a
   * workspace moved on (another boot or epoch), which the next pass sees afresh. */
  private async why(link: FileLinkSnapshot): Promise<Error> {
    const now = await this.deps.store.load(link.id, link.passId);
    if (!now) return new Lost();
    const refused = refusal(now);
    return refused ? new Stop(refused) : new FileLinkTransient();
  }

  /** Reads digests of every path on both sides, decides the whole pass from them, then fetches source content only for
   * the paths it writes, in the given order and within the pass's byte bound. When writes remain, answers the last path
   * it wrote, for the next pass to start after; otherwise null. Destination content is never fetched. */
  private async copy(link: FileLinkSnapshot, ordered: string[], from: FileLinkWorker, to: FileLinkWorker, guard: FileLinkGuard): Promise<string | null> {
    const { store } = this.deps, rows = new Map(link.paths.map(path => [path.path, path]));
    const source = ready(await from.digests(ordered), ordered, false);
    for (const entry of source) {
      if (entry.kind === "missing") throw new Stop("missing_file", entry.path);
      if (entry.kind === "binary") throw new Stop("not_text", entry.path);
      if (entry.kind === "too-large") throw new Stop("too_large", entry.path);
      if (entry.kind === "unsupported") throw new Stop("unsupported_file", entry.path);
    }
    const texts = source as Text[], target = ready(await to.digests(ordered), ordered, false);
    const confirms: Text[] = [], writes: Array<{ text: Text; expected: string | null }> = [];
    target.forEach((current, index) => {
      const text = texts[index]!, row = rows.get(current.path)!;
      if (current.kind === "unsupported") throw new Stop("unsupported_file", current.path);
      if (current.kind === "text" && current.sha256 === text.sha256) { if (row.confirmed !== text.sha256 || row.sending) confirms.push(text); }
      else if (current.kind === "missing") writes.push({ text, expected: null });
      // Unchanged since this link last confirmed it, or holding a write whose reply was lost: the link's to replace.
      else if (current.kind === "text" && (current.sha256 === row.confirmed || current.sha256 === row.sending)) writes.push({ text, expected: current.sha256 });
      else throw new Stop("conflict", current.path);
    });
    for (const text of confirms) if (!await store.confirm(link.id, link.passId, text.path, text.sha256)) throw new Lost();
    let queue = writes, budget = this.passBytes, last: string | null = null;
    while (queue.length) {
      if (budget <= 0) return last;
      const asked = queue.map(write => write.text.path), planned = new Map(queue.map(write => [write.text.path, write]));
      const fetched = ready(await from.read(asked, Math.max(1, Math.min(this.readBytes, budget))), asked, true);
      for (const entry of fetched) {
        const { text, expected } = planned.get(entry.path)!;
        if (entry.kind === "text") budget -= entry.bytes;
        // The source changed since its digest was read: skipped this pass, so a file that keeps changing never holds
        // up the others; the next pass reads it afresh.
        if (entry.kind !== "text" || entry.sha256 !== text.sha256) continue;
        if (!await store.sending(link.id, link.passId, entry.path, entry.sha256, guard)) throw await this.why(link);
        const write: FileLinkWriteParams = expected === null ? { path: entry.path, mirrorText: entry.content!, expectedMissing: true }
          : { path: entry.path, mirrorText: entry.content!, expectedSha256: expected };
        const result = await to.write(write);
        if (result.kind === "changed") throw new Stop("conflict", entry.path);
        if (result.kind === "too-large") throw new Stop("too_large", entry.path);
        if (result.kind === "unsupported") throw new Stop("unsupported_file", entry.path);
        if (result.kind === "git-busy") throw new Wait();
        if (result.path !== entry.path) throw new FileLinkWorkerError("invalid_reply");
        if (!await store.confirm(link.id, link.passId, entry.path, entry.sha256)) throw new Lost();
        last = entry.path;
      }
      queue = queue.filter(write => !fetched.some(entry => entry.path === write.text.path));
    }
    return null;
  }
}

function refusal(link: FileLinkSnapshot): FileLinkStopCode | undefined {
  if (!link.source.access || !link.destination.access) return "access_changed";
  if (!link.source.repositoryHeld || !link.destination.repositoryHeld) return "repository_changed";
  return undefined;
}

/** The entries a read answered now, after checking it covers exactly the paths asked, in order: a digest read with no
 * content and nothing deferred, a content read with each text's own digest and size. `git-busy` waits; `changing` is
 * tried again at the next pass. */
function ready(result: FileLinkReadResult, asked: readonly string[], contents: boolean): Exclude<FileLinkReadEntry, { kind: "deferred" }>[] {
  if (result.state === "git-busy") throw new Wait();
  if (result.state === "changing") throw new FileLinkTransient();
  if (result.files.length !== asked.length || result.files.some((entry, index) => entry.path !== asked[index]))
    throw new FileLinkWorkerError("invalid_reply");
  const now = result.files.filter(entry => entry.kind !== "deferred");
  if (!now.length || result.files[0]!.kind === "deferred" || (!contents && now.length !== asked.length)) throw new FileLinkWorkerError("invalid_reply");
  for (const entry of now) if (entry.kind === "text" && (contents ? entry.content === undefined || sha256(entry.content) !== entry.sha256
    || Buffer.byteLength(entry.content) !== entry.bytes : entry.content !== undefined)) throw new FileLinkWorkerError("invalid_reply");
  return now;
}

/** CLOUD_V2_FILE_LINKS on, lifecycle role only: one claim statement per tick while this process has room. */
export function startFileLinkRunner(passes: CloudFileLinkPasses, logger: Pick<Console, "error"> = console): () => Promise<void> {
  const scheduler = new CloudWorkerScheduler(FILE_LINK_PASS.tickMs, async () => { await passes.tick(); },
    () => logger.error("[file-links] runner_unavailable"));
  scheduler.start();
  return async () => { await Promise.all([scheduler.stop(), passes.close()]); };
}
