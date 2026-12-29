import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readlink } from "node:fs/promises";
import { resolve } from "node:path";
import { SYNC_LIMITS, isSyncLinkTarget, isSyncPath, type SyncEntry, type SyncSnapshotReply, type SyncSnapshotRequest } from "@zeros/protocol/workspace-sync";
import { WorkspaceError } from "./scope";

type Skip = NonNullable<SyncSnapshotReply["skipped"]>[number];
type Stop = NonNullable<SyncSnapshotReply["stopped"]>;
interface Delta { seq: number; paths: Set<string> }
interface Page { epoch: string; seq: number; entries: SyncEntry[]; skipped: Skip[]; expires: number }

const FILE_SETTLE_MS = 2_000;
const PAGE_LIFETIME_MS = 120_000, MAX_PAGES = 4, HASH_CONCURRENCY = 8;

export interface SyncTrackerOptions {
  root: string;
  /** Tracked and untracked-not-ignored files, checkout-relative (git ls-files). */
  list(): Promise<string[]>;
  /** The `.context` set (ignored by Git, synced anyway) and whether its budget overflowed. */
  listContext?(): Promise<{ paths: string[]; overflow: boolean }>;
  now?(): number;
  limits?: Partial<Record<"fileBytes" | "totalBytes" | "totalFiles" | "pageEntries" | "retainedDeltas", number>>;
  /** sync-repositories-v1: what the whole mirror's totals leave this repository, read at each scan (SyncBudget). */
  allowance?(): SyncUsage;
  /** After a scan that changed this repository's usage, so later repositories are measured again. */
  onMeasured?(): void;
}
export type SyncUsage = { files: number; bytes: number };

/** Order 3: the checkout's inventory as a Mac mirrors it. An epoch names one
 * continuous view (a boot, a checkout generation, a watcher without loss); seq
 * counts its batches. A Mac with this epoch and a retained seq gets changes;
 * anything else gets a full inventory, paged from a frozen copy. */
export class SyncTracker {
  epoch = randomUUID();
  seq = 0;
  private entries = new Map<string, SyncEntry>();
  private skipped: Skip[] = [];
  private stopped: Stop | undefined;
  private stoppedAt: SyncUsage | undefined;
  private readonly hashes = new Map<string, { key: string; sha256: string }>();
  private deltas: Delta[] = [];
  private readonly pages = new Map<string, Page>();
  private scanning: Promise<boolean> | undefined;
  private again = false;
  private scanned = false;
  /** Keep the last measured usage for the shared budget while a new inventory is pending. */
  private scannedRoot?: string;
  private readonly limits: Required<NonNullable<SyncTrackerOptions["limits"]>>;
  constructor(private readonly options: SyncTrackerOptions) {
    this.limits = { fileBytes: SYNC_LIMITS.fileBytes, totalBytes: SYNC_LIMITS.totalBytes, totalFiles: SYNC_LIMITS.totalFiles,
      pageEntries: SYNC_LIMITS.pageEntries, retainedDeltas: SYNC_LIMITS.retainedDeltas, ...options.limits };
  }
  private now(): number { return this.options.now?.() ?? Date.now(); }

  /** A watcher dropped events or the checkout was replaced: nothing before now
   * can be trusted as a delta, so every Mac takes a full inventory. */
  lossy(): void {
    this.epoch = randomUUID();
    this.scannedRoot = undefined;
    this.deltas = [];
    this.pages.clear();
    this.hashes.clear();
  }

  private async rootIdentity(): Promise<string | undefined> {
    const root = await lstat(this.options.root, { bigint: true }).catch(() => undefined);
    return root?.isDirectory() ? `${root.dev}:${root.ino}` : undefined;
  }

  /** Rescan once more after any running scan; true when a batch was recorded. */
  refresh(): Promise<boolean> {
    if (this.scanning) { this.again = true; return this.scanning; }
    this.scanning = (async () => {
      let changed = false;
      do { this.again = false; changed = await this.scan() || changed; } while (this.again);
      return changed;
    })().finally(() => { this.scanning = undefined; });
    return this.scanning;
  }

  async snapshot(request: SyncSnapshotRequest): Promise<SyncSnapshotReply> {
    if (this.scanning) await this.scanning;
    if (this.scannedRoot && await this.rootIdentity() !== this.scannedRoot) this.lossy();
    if (!this.scannedRoot) await this.refresh();
    // An unavailable checkout must never look like a successful empty inventory.
    if (!this.scannedRoot) throw new WorkspaceError("SYNC_CHANGED", "The checkout changed. Sync will try again.");
    const base = { epoch: this.epoch, seq: this.seq };
    if (this.stopped) return { ...base, stopped: this.stopped };
    if (request.page) return this.page(request.page) ?? this.full("page_expired");
    if (request.epoch !== undefined && request.epoch !== this.epoch) return this.full("unknown_epoch");
    if (request.epoch === undefined || request.seq === undefined) return this.full();
    if (request.seq > this.seq) return this.full("unknown_epoch");
    if (request.seq === this.seq) return { ...base, changes: [], deletes: [] };
    const oldest = this.deltas[0]?.seq;
    if (oldest === undefined || request.seq < oldest - 1) return this.full("retention_gap");
    const paths = new Set<string>();
    for (const delta of this.deltas) if (delta.seq > request.seq) for (const path of delta.paths) paths.add(path);
    // A batch too large for one reply is a full inventory in pages instead.
    if (paths.size > this.limits.pageEntries) return this.full("retention_gap");
    const changes: SyncEntry[] = [], deletes: string[] = [];
    for (const path of [...paths].sort()) { const entry = this.entries.get(path); if (entry) changes.push(entry); else deletes.push(path); }
    return { ...base, changes, deletes, ...(this.skipped.length ? { skipped: this.skipped.slice(0, this.limits.pageEntries) } : {}) };
  }

  /** What this repository holds of the whole mirror's totals: nothing before its first scan or while it is stopped. */
  usage(): SyncUsage { return !this.scanned || this.stopped ? { files: 0, bytes: 0 } : { files: this.entries.size, bytes: this.totalBytes() }; }
  /** While stopped by a total: the totals its stopping scan allowed (SyncBudget readmits it once they grow). */
  stoppedAllowance(): SyncUsage | undefined { return this.stopped ? this.stoppedAt : undefined; }

  /** Bytes of the mirrored files (the bundle shares the 5 GB cap). */
  totalBytes(): number { let total = 0; for (const entry of this.entries.values()) total += entry.size; return total; }

  /** The current sha256 of one mirrored file (sync.read binds to it). */
  current(path: string): SyncEntry | undefined { return this.scannedRoot ? this.entries.get(path) : undefined; }

  private full(resyncReason?: NonNullable<SyncSnapshotReply["resyncReason"]>): SyncSnapshotReply {
    const now = this.now();
    for (const [token, page] of this.pages) if (page.expires <= now) this.pages.delete(token);
    const entries = [...this.entries.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    const frozen: Page = { epoch: this.epoch, seq: this.seq, entries, skipped: [...this.skipped], expires: now + PAGE_LIFETIME_MS };
    const reply = this.slice(frozen, 0);
    return { ...reply, ...(resyncReason ? { resyncReason } : {}) };
  }

  private page(token: string): SyncSnapshotReply | undefined {
    const [id, offsetText] = token.split(":"), page = id ? this.pages.get(id) : undefined, offset = Number(offsetText);
    if (!page || page.expires <= this.now() || !Number.isSafeInteger(offset) || offset <= 0 || offset >= page.entries.length) return undefined;
    return this.slice(page, offset, id);
  }

  private slice(page: Page, offset: number, id?: string): SyncSnapshotReply {
    const end = offset + this.limits.pageEntries, last = end >= page.entries.length;
    let token = id;
    if (!last && !token) {
      token = randomUUID();
      this.pages.set(token, page);
      while (this.pages.size > MAX_PAGES) this.pages.delete(this.pages.keys().next().value!);
    }
    return { epoch: page.epoch, seq: page.seq, full: page.entries.slice(offset, end),
      ...(last ? {} : { nextPage: `${token}:${end}` }),
      ...(last && page.skipped.length ? { skipped: page.skipped.slice(0, this.limits.pageEntries) } : {}) };
  }

  private async scan(): Promise<boolean> {
    const root = await this.rootIdentity();
    if (!root) { this.lossy(); return false; }
    if (this.scannedRoot && root !== this.scannedRoot) this.lossy();
    const epoch = this.epoch;
    let listed: string[], context: { paths: string[]; overflow: boolean } = { paths: [], overflow: false };
    try { [listed, context] = await Promise.all([this.options.list(), this.options.listContext?.() ?? context]); }
    catch { this.lossy(); return false; }
    listed = [...listed, ...context.paths];
    const next = new Map<string, SyncEntry>(), skipped: Skip[] = [];
    const paths = [...new Set(listed)].filter(isSyncPath).sort();
    let bytes = 0, stopped: Stop | undefined;
    // Measured at every scan: a repository's first (its admission), and each rescan after it or an earlier one changed.
    const allowed = this.options.allowance?.();
    const totalFiles = Math.min(this.limits.totalFiles, allowed?.files ?? Infinity), totalBytes = Math.min(this.limits.totalBytes, allowed?.bytes ?? Infinity);
    const results = await pool(paths, HASH_CONCURRENCY, path => this.entry(path));
    // A scan that straddled a replacement or lost event cannot publish files or deletions.
    if (results.includes(null) || await this.rootIdentity() !== root || this.epoch !== epoch) { this.lossy(); return false; }
    this.scannedRoot = root;
    for (const [index, result] of results.entries()) {
      if (!result) continue;
      if ("reason" in result) { skipped.push({ path: paths[index]!, reason: result.reason }); continue; }
      next.set(result.path, result); bytes += result.size;
      if (next.size > totalFiles) { stopped = "too_many_files"; break; }
      if (bytes > totalBytes) { stopped = "too_many_bytes"; break; }
    }
    if (context.overflow) skipped.push({ path: ".context", reason: "context_limit" });
    for (const path of this.hashes.keys()) if (!next.has(path)) this.hashes.delete(path);
    const first = !this.scanned, before = this.usage();
    // Stopping or resuming is news to the client even when no path changed (another repository's change, or a crossing
    // at the last file): it is recorded as a batch, so the client is hinted and asks again.
    const stopChanged = !first && this.stopped !== stopped;
    this.scanned = true; this.skipped = skipped; this.stopped = stopped;
    this.stoppedAt = stopped ? { files: totalFiles, bytes: totalBytes } : undefined;
    const changed = new Set<string>();
    for (const [path, entry] of next) { const before = this.entries.get(path); if (!before || !sameEntry(before, entry)) changed.add(path); }
    for (const path of this.entries.keys()) if (!next.has(path)) changed.add(path);
    this.entries = next;
    const after = this.usage();
    if (after.files !== before.files || after.bytes !== before.bytes) this.options.onMeasured?.();
    if (first || (!changed.size && !stopChanged)) return false;
    this.seq++;
    this.deltas.push({ seq: this.seq, paths: changed });
    while (this.deltas.length > this.limits.retainedDeltas) this.deltas.shift();
    return true;
  }

  // A tracked path may be absent from the working tree (undefined).
  // A failed read (null) invalidates the scan, never the mirrored file.
  private async entry(path: string): Promise<SyncEntry | { reason: Skip["reason"] } | undefined | null> {
    const absolute = resolve(this.options.root, ...path.split("/"));
    const started = this.now();
    let info;
    try { info = await lstat(absolute); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === "ENOENT" || code === "ENOTDIR" ? undefined : null;
    }
    const mode = info.mode & 0o777, mtimeMs = Math.max(0, Math.round(info.mtimeMs));
    if (info.isSymbolicLink()) {
      let target: string;
      try { target = await readlink(absolute); } catch { return null; }
      if (!isSyncLinkTarget(path, target)) return { reason: "symlink_outside" };
      return { path, size: Buffer.byteLength(target), mode, mtimeMs, sha256: createHash("sha256").update(target).digest("hex"), symlink: target };
    }
    if (!info.isFile()) return { reason: "unsupported" };
    if (info.size > this.limits.fileBytes) return { reason: "too_large" };
    const key = `${info.size}:${info.mtimeMs}:${info.ctimeMs}:${info.ino}`;
    const cached = this.hashes.get(path);
    let sha256 = cached?.key === key ? cached.sha256 : undefined;
    if (!sha256) {
      try { sha256 = await hashFile(absolute); } catch { return null; }
      // Same-size writes can share a filesystem clock tick. Even if the next scan is much later,
      // only remember bytes read after that tick ended. Unlike mtime, ctime changes on a backdated write.
      if (started - info.ctimeMs >= FILE_SETTLE_MS) this.hashes.set(path, { key, sha256 });
      else this.hashes.delete(path);
    }
    return { path, size: info.size, mode, mtimeMs, sha256 };
  }
}

const sameEntry = (a: SyncEntry, b: SyncEntry) => a.sha256 === b.sha256 && a.mode === b.mode && a.symlink === b.symlink && a.size === b.size;


async function hashFile(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const hash = createHash("sha256"), buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) { const { bytesRead } = await file.read(buffer, 0, buffer.length, null); if (!bytesRead) break; hash.update(buffer.subarray(0, bytesRead)); }
    return hash.digest("hex");
  } finally { await file.close(); }
}

async function pool<T, R>(items: readonly T[], size: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) { const index = next++; results[index] = await work(items[index]!); }
  }));
  return results;
}
