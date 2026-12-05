/** Why a desktop caller read one cloud workspace's details. Closed names: never an id, path or value. */
export type CloudWorkspaceDetailReason =
  | "chat_cache" | "access_confirm" | "access_ended" | "by_number" | "events" | "github_pr" | "harness" | "lifecycle" | "link"
  | "local_command_archive" | "local_command_git_scope" | "no_creator" | "not_running" | "pr_reader" | "read_only" | "reassign"
  | "retention" | "runtime_open" | "title" | "wake";

/** Why a Mac PR lookup went to the control plane (`gh.prSync`) instead of GitHub. Closed names only.
 * `declined`: Electron main declined just now (a token connection, no GitHub App credential here, an inexact reply);
 * `declined_recently`: within the minute after such a decline; `not_readable`: this Mac cannot look here at all (outside
 * Electron, no catalog pin, the bare key of a workspace of several). */
export type CloudPrLookupReason = "declined" | "declined_recently" | "not_readable";

export const CLOUD_REQUEST_WINDOW_MS = 60_000;
export interface CloudRequestWindow {
  windowMs: number;
  /** GET /v1/cloud-v2/workspaces/:id (and by number) requests made, by reason. */
  details: Partial<Record<CloudWorkspaceDetailReason, number>>;
  /** POST /v1/cloud-v2/workspaces/:id/history requests made, by operation. */
  history: Record<string, number>;
  /** Mac PR lookups handed to the control plane, by reason; present only in a window that has one. */
  prLookups?: Partial<Record<CloudPrLookupReason, number>>;
  /** Cloud GitHub operations sent through the control plane (`gh.prGet`, `gh.prReviewDiff`, ...), by operation;
   * present only in a window that has one. */
  github?: Record<string, number>;
}
const OPERATION = /^[a-z][A-Za-z]{0,31}\.[a-z][A-Za-z]{0,31}$/;

/** One summary per active minute in each process: counts only. No timer: a window closes on the first request after
 * it ends, or on flush. */
export class CloudRequestCensus {
  private start: number | null = null;
  private details: Partial<Record<CloudWorkspaceDetailReason, number>> = {};
  private reads: Record<string, number> = {};
  private prLookups: Partial<Record<CloudPrLookupReason, number>> = {};
  private githubOps: Record<string, number> = {};
  constructor(private readonly sink: (window: CloudRequestWindow) => void, private readonly now: () => number = () => Date.now()) {}

  static line(window: CloudRequestWindow): string {
    const list = (counts: Record<string, number | undefined>) => Object.entries(counts).map(([name, count]) => `${name}:${count}`).join(",") || "-";
    return `window ms=${window.windowMs} details=${list(window.details)} history=${list(window.history)}` +
      (window.prLookups ? ` pr=${list(window.prLookups)}` : "") + (window.github ? ` github=${list(window.github)}` : "");
  }
  detail(reason: CloudWorkspaceDetailReason): void { this.tick(); this.details[reason] = (this.details[reason] ?? 0) + 1; }
  prLookup(reason: CloudPrLookupReason): void { this.tick(); this.prLookups[reason] = (this.prLookups[reason] ?? 0) + 1; }
  history(op: string): void { this.tick(); this.count(this.reads, op); }
  github(op: string): void { this.tick(); this.count(this.githubOps, op); }
  flush(): void {
    if (this.start === null) return;
    const window: CloudRequestWindow = { windowMs: Math.round(this.now() - this.start), details: this.details, history: this.reads,
      ...(Object.keys(this.prLookups).length ? { prLookups: this.prLookups } : {}),
      ...(Object.keys(this.githubOps).length ? { github: this.githubOps } : {}) };
    this.start = null; this.details = {}; this.reads = {}; this.prLookups = {}; this.githubOps = {};
    try { this.sink(window); } catch { /* Observability never affects a request. */ }
  }
  /** Call after `tick`, which may start a new window's maps. */
  private count(counts: Record<string, number>, op: string): void {
    const name = OPERATION.test(op) ? op : "other";
    counts[name] = (counts[name] ?? 0) + 1;
  }
  private tick(): void {
    const now = this.now();
    if (this.start !== null && now - this.start >= CLOUD_REQUEST_WINDOW_MS) this.flush();
    this.start ??= now;
  }
}
