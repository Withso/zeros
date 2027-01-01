import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { SYNC_LIMITS, SYNC_PASSIVE_OPS, isSafeRemoteUrl, SyncBootstrapRequestSchema, SyncBundleReadRequestSchema, SyncReadBatchRequestSchema, SyncReadRequestSchema,
  SyncSnapshotRequestSchema, type SyncBootstrapReply, type SyncReadBatchReply, type SyncSnapshotReply } from "@zeros/protocol/workspace-sync";
import { CheckedFiles } from "./checked-files";
import type { CommandRunner } from "./commands";
import { WorkspaceError, type WorkspaceScope } from "./scope";
import type { SyncBudget } from "./sync-budget";
import { SyncTracker, type SyncUsage } from "./sync-tracker";
import { managedDrive, listContextFiles, type ContextLimits } from "./sync-context";

/** Order 3's worker half: `sync.snapshot` and `sync.read` for a Mac mirroring
 * this checkout. The tracker exists only once a Mac asks; content changes
 * rescan it and hint passive clients, which then pull. */
export class SyncService {
  private tracker?: SyncTracker;
  private readonly checked: CheckedFiles;
  private disposed = false;
  private readonly bundles = new Map<string, { path: string; size: number; expires: number; key: string; sha256: string; full: boolean }>();
  constructor(private readonly scope: WorkspaceScope, private readonly run: CommandRunner, private readonly hint: () => void,
    private readonly options: { bundleDirectory: string; baseBranch?: string; now?(): number; contextLimits?: Partial<ContextLimits>; onActive?(): void;
      /** Worker journal lines: sizes, counts and durations only. */
      log?(line: string): void;
      /** sync-repositories-v1: this repository's place in its workspace's shared totals. */
      budget?: { budget: SyncBudget; position: number } }) {
    this.checked = new CheckedFiles(scope);
    options.budget?.budget.add(options.budget.position, this);
  }

  static readonly ops: ReadonlySet<string> = new Set(SYNC_PASSIVE_OPS);

  async handle(op: string, params: Record<string, unknown>): Promise<unknown> {
    if (op === "sync.snapshot") return this.snapshot(params);
    if (op === "sync.read") return this.read(params);
    if (op === "sync.readBatch") return this.readBatch(params);
    if (op === "sync.bootstrap") return this.bootstrap(params);
    if (op === "sync.bundleRead") return this.bundleRead(params);
    throw new WorkspaceError("VALIDATION_FAILED", "Unknown sync operation.");
  }

  /** The checkout watcher saw content change. */
  changed(): void {
    if (!this.tracker || this.disposed) return;
    void this.tracker.refresh().then(recorded => { if (recorded && !this.disposed) this.hint(); }, () => {});
  }
  /** The watcher lost events, or the checkout was replaced. */
  lossy(): void {
    if (!this.tracker || this.disposed) return;
    this.tracker.lossy();
    this.hint();
  }
  /** A Mac syncs (the tracker exists): the watcher then covers `.context` too. */
  get active(): boolean { return !!this.tracker && !this.disposed; }
  /** Its share of the whole mirror's totals (SyncBudget). */
  usage(): SyncUsage { return this.disposed || !this.tracker ? { files: 0, bytes: 0 } : this.tracker.usage(); }
  stoppedAllowance(): SyncUsage | undefined { return this.disposed ? undefined : this.tracker?.stoppedAllowance(); }
  dispose(): void {
    this.disposed = true;
    this.options.budget?.budget.remove(this.options.budget.position, this);
    for (const bundle of this.bundles.values()) void rm(bundle.path, { force: true });
    this.bundles.clear();
  }
  private now(): number { return this.options.now?.() ?? Date.now(); }

  private trackerFor(): SyncTracker {
    if (!this.tracker) queueMicrotask(() => this.options.onActive?.());
    const shared = this.options.budget;
    return this.tracker ??= new SyncTracker({ root: this.scope.root,
      ...(shared ? { allowance: () => shared.budget.allowance(shared.position), onMeasured: () => shared.budget.measured(shared.position) } : {}),
      list: async () => {
      const { stdout } = await this.run("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { readOnly: true });
      const paths = stdout.split("\0").filter(Boolean);
      const base = join(this.scope.root, ".context");
      const excluded = new Set<string>();
      for (const name of ["drive", "drive-private"])
        if (paths.some(path => path.startsWith(".context/" + name + "/")) && await managedDrive(base, name)) excluded.add(name);
      return excluded.size ? paths.filter(path => !path.startsWith(".context/") || !excluded.has(path.split("/")[1])) : paths;
    }, listContext: () => listContextFiles(this.scope.root, this.run, this.options.contextLimits) });
  }

  private async snapshot(params: Record<string, unknown>): Promise<SyncSnapshotReply> {
    const parsed = SyncSnapshotRequestSchema.safeParse(params);
    if (!parsed.success) throw new WorkspaceError("VALIDATION_FAILED", "Invalid sync request.");
    const [reply, head] = await Promise.all([this.trackerFor().snapshot(parsed.data), this.head()]);
    return head ? { ...reply, head } : reply;
  }

  private async git(args: string[]): Promise<string> { return (await this.run("git", args, { readOnly: true })).stdout.trim(); }
  private async head(): Promise<{ branch: string; sha: string } | undefined> {
    const [branch, sha] = await Promise.all([this.git(["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => ""), this.git(["rev-parse", "--verify", "HEAD"]).catch(() => "")]);
    return branch && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha) ? { branch, sha } : undefined;
  }

  /** The branch's history as a Git bundle: full, or only what follows `have`
   * when that commit still exists here and HEAD contains it (a force-push or a
   * branch switch makes it full). Bytes come by sync.bundleRead. */
  private async bootstrap(params: Record<string, unknown>): Promise<SyncBootstrapReply> {
    const parsed = SyncBootstrapRequestSchema.safeParse(params);
    if (!parsed.success) throw new WorkspaceError("VALIDATION_FAILED", "Invalid sync bootstrap.");
    const head = await this.head();
    if (!head) throw new WorkspaceError("SYNC_DETACHED", "The checkout has no branch to sync.");
    const remoteUrl = credentialFree(await this.git(["remote", "get-url", "origin"]).catch(() => ""));
    const base = { branch: head.branch, head: head.sha, remoteUrl };
    // One known commit (an older Mac) or several (sync-have-v2). Only those HEAD contains bound the bundle; the rest are ignored.
    const known = parsed.data.have === undefined ? [] : typeof parsed.data.have === "string" ? [parsed.data.have] : parsed.data.have;
    if (known.includes(head.sha)) return base;
    const covered: string[] = [];
    for (const commit of known) if (await this.git(["merge-base", "--is-ancestor", commit, head.sha]).then(() => true, () => false)) covered.push(commit);
    covered.sort();
    const incremental = covered.length > 0;
    const refs = [`refs/heads/${head.branch}`];
    for (const name of new Set([head.branch, this.options.baseBranch].filter((value): value is string => !!value)))
      if (await this.git(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${name}`]).then(() => true, () => false)) refs.push(`refs/remotes/origin/${name}`);
    await mkdir(this.options.bundleDirectory, { recursive: true, mode: 0o700 });
    this.expireBundles();
    // A retried bootstrap (same HEAD, same starting point, same refs) gets the same bundle for its lifetime, so the
    // Mac resumes its download instead of the worker rebuilding tens of MB on every attempt.
    const reuseKey = JSON.stringify([head.sha, incremental ? covered : null, refs, await Promise.all(refs.map(ref => this.git(["rev-parse", ref]).catch(() => "")))]);
    for (const [id, bundle] of this.bundles) if (bundle.key === reuseKey) {
      this.options.log?.(`sync bootstrap reused bytes=${bundle.size}`);
      return { ...base, bundle: { id, size: bundle.size, sha256: bundle.sha256, full: bundle.full } };
    }
    const started = this.now();
    const id = randomUUID(), path = join(this.options.bundleDirectory, `${id}.bundle`);
    try { await this.run("git", ["bundle", "create", "--quiet", path, ...refs, ...covered.map(commit => `^${commit}`)], { readOnly: true }); }
    catch { await rm(path, { force: true }); throw new WorkspaceError("SYNC_BUNDLE_FAILED", "The repository history could not be bundled."); }
    const size = (await stat(path)).size;
    // The bundle counts toward the 5 GB cap with the files (with several repositories, what the earlier ones leave).
    const allowed = this.options.budget ? this.options.budget.budget.allowance(this.options.budget.position).bytes : SYNC_LIMITS.totalBytes;
    if (size + this.trackerFor().totalBytes() > allowed) { await rm(path, { force: true }); return { ...base, stopped: "too_many_bytes" }; }
    const sha256 = await hashFile(path);
    while (this.bundles.size >= 2) { const [oldest, entry] = this.bundles.entries().next().value!; this.bundles.delete(oldest); await rm(entry.path, { force: true }); }
    this.bundles.set(id, { path, size, expires: this.now() + SYNC_LIMITS.bundleLifetimeMs, key: reuseKey, sha256, full: !incremental });
    this.options.log?.(`sync bootstrap built bytes=${size} full=${!incremental} ms=${this.now() - started}`);
    return { ...base, bundle: { id, size, sha256, full: !incremental } };
  }

  private async bundleRead(params: Record<string, unknown>): Promise<{ bytes: number; base64: string }> {
    const parsed = SyncBundleReadRequestSchema.safeParse(params);
    if (!parsed.success) throw new WorkspaceError("VALIDATION_FAILED", "Invalid bundle read.");
    this.expireBundles();
    const bundle = this.bundles.get(parsed.data.id);
    if (!bundle || parsed.data.offset >= bundle.size) throw new WorkspaceError("SYNC_CHANGED", "The bundle expired. Sync will fetch it again.");
    const file = await open(bundle.path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const length = Math.min(parsed.data.length, bundle.size - parsed.data.offset), buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await file.read(buffer, 0, length, parsed.data.offset);
      return { bytes: bytesRead, base64: buffer.subarray(0, bytesRead).toString("base64") };
    } finally { await file.close(); }
  }

  private expireBundles(): void {
    const now = this.now();
    for (const [id, bundle] of this.bundles) if (bundle.expires <= now) { this.bundles.delete(id); void rm(bundle.path, { force: true }); }
  }

  /** Whole small files in request order until the byte budget; a mismatch is reported per file. */
  private async readBatch(params: Record<string, unknown>): Promise<SyncReadBatchReply> {
    const parsed = SyncReadBatchRequestSchema.safeParse(params);
    if (!parsed.success) throw new WorkspaceError("VALIDATION_FAILED", "Invalid sync batch.");
    const entries: SyncReadBatchReply["entries"] = [];
    let used = 0;
    for (const { path, sha256 } of parsed.data.files) {
      const entry = this.trackerFor().current(path);
      if (!entry || entry.symlink !== undefined || entry.sha256 !== sha256 || entry.size > SYNC_LIMITS.batchFileBytes) { entries.push({ path, changed: true }); continue; }
      // Always at least one file; then stop at the budget (the Mac asks again for the rest).
      if (entries.length && used + entry.size > SYNC_LIMITS.batchBytes) break;
      if (entry.size === 0) { entries.push({ path, bytes: 0, base64: "" }); continue; }
      try {
        const { bytes, base64 } = await this.read({ path, sha256, offset: 0, length: entry.size });
        if (bytes !== entry.size) { entries.push({ path, changed: true }); continue; }
        entries.push({ path, bytes, base64 }); used += bytes;
      } catch (error) {
        if (error instanceof WorkspaceError && error.code === "SYNC_CHANGED") { entries.push({ path, changed: true }); continue; }
        throw error;
      }
    }
    return { entries };
  }

  private async read(params: Record<string, unknown>): Promise<{ bytes: number; base64: string }> {
    const parsed = SyncReadRequestSchema.safeParse(params);
    if (!parsed.success) throw new WorkspaceError("VALIDATION_FAILED", "Invalid sync read.");
    const request = parsed.data, entry = this.trackerFor().current(request.path);
    // Bytes are bound to the content the inventory named; anything else re-pulls the snapshot.
    if (!entry || entry.symlink !== undefined || entry.sha256 !== request.sha256 || request.offset > entry.size)
      throw new WorkspaceError("SYNC_CHANGED", "The file changed. Sync will fetch it again.");
    const file = await this.checked.file(request.path);
    try {
      const before = await file.stat();
      if (before.size !== entry.size) throw new WorkspaceError("SYNC_CHANGED", "The file changed. Sync will fetch it again.");
      const length = Math.min(request.length, before.size - request.offset), buffer = Buffer.allocUnsafe(length);
      let bytes = 0;
      while (bytes < length) {
        const { bytesRead } = await file.read(buffer, bytes, length - bytes, request.offset + bytes);
        if (!bytesRead) throw new WorkspaceError("SYNC_CHANGED", "The file changed while reading.");
        bytes += bytesRead;
      }
      await this.checked.assertDescriptor(file);
      const after = await file.stat();
      if (after.mtimeMs !== before.mtimeMs || after.size !== before.size) throw new WorkspaceError("SYNC_CHANGED", "The file changed while reading.");
      return { bytes, base64: buffer.toString("base64") };
    } finally { await file.close(); }
  }
}

/** The origin URL with any user, password or token removed; only https and ssh-style forms. */
export function credentialFree(url: string): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "ssh:") return null;
    parsed.username = ""; parsed.password = ""; parsed.search = ""; parsed.hash = "";
    const clean = parsed.toString();
    return isSafeRemoteUrl(clean) ? clean : null;
  } catch {
    // scp-like git@github.com:owner/repo.git carries no secret beyond its user name.
    return isSafeRemoteUrl(url) ? url : null;
  }
}

async function hashFile(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const hash = createHash("sha256"), buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) { const { bytesRead } = await file.read(buffer, 0, buffer.length, null); if (!bytesRead) break; hash.update(buffer.subarray(0, bytesRead)); }
    return hash.digest("hex");
  } finally { await file.close(); }
}
