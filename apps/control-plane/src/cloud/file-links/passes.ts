import { createHash } from "node:crypto";
import { CloudWorkerScheduler } from "../../worker-scheduler.js";
import type { WorkerRoute } from "../worker-connection.js";
import { compareFileLinkPaths, FILE_LINK_LIMITS, fileLinkFoldersDigestInput, FileLinkPathSchema, fileLinkPathOrder, fileLinkPathsDigestInput,
  type FileLinkListResult, type FileLinkReadEntry, type FileLinkReadResult, type FileLinkRole, type FileLinkSkip, type FileLinkStopCode,
  type FileLinkWriteParams } from "./contract.js";
import type { CloudFileLinks, FileLinkFolderResult, FileLinkGuard, FileLinkOutcome, FileLinkResult, FileLinkSide, FileLinkSnapshot } from "./store.js";
import { FileLinkTransient, FileLinkWorkerError, type FileLinkConnection, type FileLinkDial, type FileLinkWorker } from "./worker-session.js";

/** A pass about every minute per link, looked for every tickMs; a worker without what the link needs is asked again after
 * laterMs. A pass ends within passMs; its lease outlives that, so a crashed process frees its links after leaseMs. A
 * worker that answers errors is asked again as usual, after `failures` passes in a row every laterMs. */
export const FILE_LINK_PASS = { intervalMs: 60_000, tickMs: 15_000, laterMs: 600_000, passMs: 240_000, leaseMs: 300_000, inFlight: 4, failures: 3 };

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
type Text = Extract<FileLinkReadEntry, { kind: "text" }>;
/** A source file that has no text to copy. */
const UNREADABLE = { missing: "missing", binary: "not_text", "too-large": "too_large", unsupported: "unsupported_file" } as const satisfies Record<string, FileLinkSkip>;

const unreadable = (entry: Extract<FileLinkReadEntry, { kind: keyof typeof UNREADABLE }>): FileLinkSkip =>
  entry.kind === "unsupported" && entry.link ? "symbolic_link" : UNREADABLE[entry.kind];

/** The link itself may not go on; anything about one file only skips that file. */
class Stop extends Error { constructor(readonly code: FileLinkStopCode, readonly end: FileLinkRole) { super(code); } }
class Wait extends Error { constructor(readonly end: FileLinkRole) { super("git_busy"); } }
/** The pass no longer holds the link (lease ran out, paused, deleted): it writes nothing more. */
class Lost extends Error {}

export type FileLinkPassDeps = {
  store: CloudFileLinks;
  /** The workspace's current worker route (cloud/composition.ts workerRoute), or null. */
  route(workspaceId: string): Promise<WorkerRoute | null>;
  dial: FileLinkDial;
  /** Asks the machine provider for an address that refused the dial, and keeps another one for the next pass
   * (worker-reroute.ts workerRouteQuestion). While nobody has the app open, nothing else asks. Only with
   * CLOUD_V2_FAST_WAKE_ENABLED, whose wakes trust a stored address. */
  confirm?(route: WorkerRoute): Promise<unknown>;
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
      ({ waiting: link.waiting, waitingEnd: link.waitingEnd, failures, nextMs, passed: false });
    const refused = refusal(link);
    if (refused) return store.stop(id, passId, refused.code, refused.end);
    // Claimed while both ran; stopped since. Waiting is read from the workspaces themselves.
    if (!link.source.running || !link.destination.running) return store.finish(id, passId, keep());
    const connections: FileLinkConnection[] = [];
    try {
      const routes = await this.routes(link);
      if (!routes) return await store.finish(id, passId, keep());
      const signal = AbortSignal.timeout(this.settings.passMs);
      const dialed = await Promise.allSettled(routes.map(route => this.deps.dial(route, signal)));
      for (const result of dialed) if (result.status === "fulfilled") connections.push(result.value);
      await Promise.all(dialed.map((result, index) => result.status === "rejected" && result.reason instanceof FileLinkTransient && result.reason.address
        ? this.deps.confirm?.(routes[index]!) : undefined));
      for (const result of dialed) if (result.status === "rejected") throw result.reason;
      const [source, destination] = connections as [FileLinkConnection, FileLinkConnection];
      const unsupported = (end: FileLinkRole) => store.finish(id, passId, { waiting: "worker_unsupported", waitingEnd: end, failures: link.failures, nextMs: this.settings.laterMs, passed: false });
      const able = (names: readonly string[]) => source.folders && destination.folders
        || !link.folders.length && names.length <= FILE_LINK_LIMITS.paths && names.every(name => FileLinkPathSchema.safeParse(name).success);
      if (!source.supported || !destination.supported) return await unsupported(source.supported ? "destination" : "source");
      if (!able(link.paths.map(path => path.path))) return await unsupported(source.folders ? "destination" : "source");
      // As the relay's control-only dial does: the route must still be the one dialed.
      const again = await this.routes(link);
      if (!again || again.some((route, index) => route.bootId !== routes[index]!.bootId || route.workerTokenHash !== routes[index]!.workerTokenHash
        || route.accessEpoch !== routes[index]!.accessEpoch)) return await store.finish(id, passId, keep());
      const guard: FileLinkGuard = { source: { bootId: routes[0]!.bootId!, accessEpoch: routes[0]!.accessEpoch },
        destination: { bootId: routes[1]!.bootId!, accessEpoch: routes[1]!.accessEpoch } };
      const grant = (end: FileLinkSide, role: FileLinkRole, held: { bootId: string; accessEpoch: string }, names: string) => this.deps.mintLink(end.workspaceId,
        held.bootId, { userId: link.creatorUserId, linkId: id, role, accessEpoch: held.accessEpoch, pathsSha256: sha256(names), repository: end.repository });
      let paths = link.paths;
      if (link.folders.length) {
        const folders = fileLinkPathOrder(link.folders.map(folder => folder.folder));
        const lists = await by("source", source.list(grant(link.source, "source", guard.source, fileLinkFoldersDigestInput(folders)), folders));
        if (!await store.settleFolders(id, passId, listed(folders, lists, link.paths.filter(path => path.folder === null).length))) return;
        const now = await store.load(id, passId);
        if (!now) return;
        paths = now.paths;
      }
      const ordered = fileLinkPathOrder(paths.filter(path => path.listed).map(path => path.path)), names = fileLinkPathsDigestInput(ordered);
      let cursor: string | null = null;
      if (ordered.length) {
        const [from, to] = await Promise.all([by("source", source.open(grant(link.source, "source", guard.source, names), ordered)),
          by("destination", destination.open(grant(link.destination, "destination", guard.destination, names), ordered))]);
        // A pass that ran out of bytes left a cursor: this one starts after it, so every path is reached in turn.
        const { cursor: last } = link, after = last === null ? 0 : ordered.findIndex(path => compareFileLinkPaths(path, last) > 0);
        cursor = await this.copy({ ...link, paths }, after > 0 ? [...ordered.slice(after), ...ordered.slice(0, after)] : ordered, from, to, guard);
      }
      await store.finish(id, passId, { waiting: null, waitingEnd: null, failures: 0, nextMs: cursor ? 0 : this.settings.intervalMs, passed: true, cursor });
    } catch (error) {
      if (error instanceof Stop) return store.stop(id, passId, error.code, error.end);
      if (error instanceof Wait) return store.finish(id, passId, { waiting: "git_busy", waitingEnd: error.end, failures: link.failures, nextMs: this.settings.intervalMs, passed: false });
      if (error instanceof Lost) return;
      if (error instanceof FileLinkWorkerError) {
        const failures = Math.min(link.failures + 1, this.settings.failures);
        return store.finish(id, passId, failures < this.settings.failures ? keep(undefined, failures)
          : { waiting: "worker_error", waitingEnd: error.end ?? null, failures, nextMs: this.settings.laterMs, passed: false });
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
    return refused ?? new FileLinkTransient();
  }

  /** Reads digests of every path on both sides, decides the whole pass from them, then fetches source content only for
   * the paths it writes, in the given order and within the pass's byte bound. A file that can't be copied is left out
   * with its reason. When writes remain, answers the last path it wrote, for the next pass to start after; otherwise
   * null. Destination content is never fetched. */
  private async copy(link: FileLinkSnapshot, ordered: string[], from: FileLinkWorker, to: FileLinkWorker, guard: FileLinkGuard): Promise<string | null> {
    const { store } = this.deps, rows = new Map(link.paths.map(path => [path.path, path]));
    const source = ready(await by("source", from.digests(ordered)), ordered, false, "source"), target = ready(await by("destination", to.digests(ordered)), ordered, false, "destination");
    // Never copied, and not named as changed there: a file changed before it was linked, if the other side still has the text it began with.
    const first = source.filter((text, index) => {
      const row = rows.get(text.path)!, current = target[index]!;
      return text.kind === "text" && current.kind === "text" && current.sha256 !== text.sha256 && row.confirmed === null && row.skipped !== "conflict";
    }).map(entry => entry.path);
    const began = new Map(first.length && from.started ? ready(await by("source", from.started(first)), first, false, "source").map(entry => [entry.path, entry.kind === "text" ? entry.sha256 : null]) : []);
    const found: FileLinkResult[] = [], writes: Array<{ text: Text; expected: string | null }> = [];
    source.forEach((text, index) => {
      const { path } = text, row = rows.get(path)!, current = target[index]!;
      const settle = (result: Omit<FileLinkResult, "path">) => {
        if (result.confirmed ? row.confirmed !== result.confirmed || row.sending || row.skipped : row.skipped !== (result.skipped ?? null)) found.push({ path, ...result });
      };
      // Changed while it was read, or gone since its folder was listed: the next pass sees it afresh.
      if (text.kind === "changing" || current.kind === "changing" || text.kind === "missing" && row.folder !== null) return;
      if (text.kind !== "text") return settle({ skipped: unreadable(text) });
      if (current.kind === "unsupported") return settle({ skipped: unreadable(current) });
      if (current.kind === "text" && current.sha256 === text.sha256) return settle({ confirmed: text.sha256 });
      // Linked both ways and unchanged since: the person deleted or renamed it there. Copied back, it could never be deleted.
      if (current.kind === "missing" && row.confirmed === text.sha256 && link.mutual.has(path)) return settle({});
      // Unchanged since this link last confirmed it or since the source's branch began, or holding a write whose reply was lost: the link's to replace.
      if (current.kind === "missing") writes.push({ text, expected: null });
      else if (current.kind === "text" && [row.confirmed, row.sending, began.get(path)].includes(current.sha256)) writes.push({ text, expected: current.sha256 });
      else return settle({ skipped: "conflict" });
      settle({});
    });
    const settle = async (results: FileLinkResult[]) => { if (results.length && !await store.settle(link.id, link.passId, results)) throw new Lost(); };
    await settle(found);
    let queue = writes, budget = this.passBytes, last: string | null = null;
    while (queue.length) {
      if (budget <= 0) return last;
      const asked = queue.map(write => write.text.path), planned = new Map(queue.map(write => [write.text.path, write]));
      const fetched = ready(await by("source", from.read(asked, Math.max(1, Math.min(this.readBytes, budget)))), asked, true, "source");
      for (const entry of fetched) {
        const { text, expected } = planned.get(entry.path)!;
        if (entry.kind === "text") budget -= entry.bytes;
        // The source changed since its digest was read: skipped this pass, so a file that keeps changing never holds
        // up the others; the next pass reads it afresh.
        if (entry.kind !== "text" || entry.sha256 !== text.sha256) continue;
        if (!await store.sending(link.id, link.passId, entry.path, entry.sha256, guard)) throw await this.why(link);
        const write: FileLinkWriteParams = expected === null ? { path: entry.path, mirrorText: entry.content!, expectedMissing: true }
          : { path: entry.path, mirrorText: entry.content!, expectedSha256: expected };
        const result = await by("destination", to.write(write));
        if (result.kind === "git-busy") throw new Wait("destination");
        if (result.path !== entry.path) throw new FileLinkWorkerError("invalid_reply", "destination");
        await settle([result.kind === "success" ? { path: entry.path, confirmed: entry.sha256 }
          : { path: entry.path, skipped: result.kind === "changed" ? "conflict" : UNREADABLE[result.kind] }]);
        last = entry.path;
      }
      queue = queue.filter(write => !fetched.some(entry => entry.path === write.text.path));
    }
    return null;
  }
}

function refusal(link: FileLinkSnapshot): Stop | undefined {
  for (const end of ["source", "destination"] as const) if (!link[end].access) return new Stop("access_changed", end);
  for (const end of ["source", "destination"] as const) if (!link[end].repositoryHeld) return new Stop("repository_changed", end);
  return undefined;
}

/** A refusal, with whose worker it was. */
async function by<T>(end: FileLinkRole, work: Promise<T>): Promise<T> {
  try { return await work; } catch (error) { if (error instanceof FileLinkWorkerError) error.end ??= end; throw error; }
}

/** What each folder brings, within the link's files: a folder that would go past them brings none of its own. */
function listed(folders: readonly string[], lists: readonly FileLinkListResult[], named: number): FileLinkFolderResult[] {
  let room = FILE_LINK_LIMITS.files - named;
  return folders.map((folder, index): FileLinkFolderResult => {
    const list = lists[index]!, none = (skipped: FileLinkSkip) => ({ folder, files: [], refused: [], skipped });
    if (list.state === "git-busy") throw new Wait("source");
    if (list.state === "missing") return none("missing");
    if (list.state === "unsupported") return none(list.link ? "symbolic_link" : "unsupported_file");
    if (list.state === "too-many" || list.files.length + list.refused.length > room) return none("too_many_files");
    if (list.files.some(file => !file.startsWith(`${folder}/`)) || new Set(list.files).size !== list.files.length) throw new FileLinkWorkerError("invalid_reply", "source");
    room -= list.files.length + list.refused.length;
    return { folder, files: list.files, refused: list.refused, skipped: null };
  });
}

/** The entries a read answered now, after checking it covers exactly the paths asked, in order: a digest read with no
 * content and nothing deferred, a content read with each text's own digest and size. `git-busy` waits; `changing` is
 * tried again at the next pass. */
function ready(result: FileLinkReadResult, asked: readonly string[], contents: boolean, end: FileLinkRole): Exclude<FileLinkReadEntry, { kind: "deferred" }>[] {
  if (result.state === "git-busy") throw new Wait(end);
  if (result.state === "changing") throw new FileLinkTransient();
  if (result.files.length !== asked.length || result.files.some((entry, index) => entry.path !== asked[index]))
    throw new FileLinkWorkerError("invalid_reply", end);
  const now = result.files.filter(entry => entry.kind !== "deferred");
  if (!now.length || result.files[0]!.kind === "deferred" || (!contents && now.length !== asked.length)) throw new FileLinkWorkerError("invalid_reply", end);
  for (const entry of now) if (entry.kind === "text" && (contents ? entry.content === undefined || sha256(entry.content) !== entry.sha256
    || Buffer.byteLength(entry.content) !== entry.bytes : entry.content !== undefined)) throw new FileLinkWorkerError("invalid_reply", end);
  return now;
}

/** CLOUD_V2_FILE_LINKS on, lifecycle role only: one claim statement per tick while this process has room. */
export function startFileLinkRunner(passes: CloudFileLinkPasses, logger: Pick<Console, "error"> = console): () => Promise<void> {
  const scheduler = new CloudWorkerScheduler(FILE_LINK_PASS.tickMs, async () => { await passes.tick(); },
    () => logger.error("[file-links] runner_unavailable"));
  scheduler.start();
  return async () => { await Promise.all([scheduler.stop(), passes.close()]); };
}
