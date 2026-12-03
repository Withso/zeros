/** Why a desktop caller read one cloud workspace's details. Closed names: never an id, path or value. */
export type CloudWorkspaceDetailReason =
  | "chat_cache" | "access_confirm" | "access_ended" | "by_number" | "events" | "github_pr" | "harness" | "lifecycle" | "link"
  | "local_command_archive" | "local_command_git_scope" | "no_creator" | "not_running" | "pr_reader" | "read_only" | "reassign"
  | "retention" | "runtime_open" | "title" | "wake";

export const CLOUD_REQUEST_WINDOW_MS = 60_000;
export interface CloudRequestWindow {
  windowMs: number;
  /** GET /v1/cloud-v2/workspaces/:id (and by number) requests made, by reason. */
  details: Partial<Record<CloudWorkspaceDetailReason, number>>;
  /** POST /v1/cloud-v2/workspaces/:id/history requests made, by operation. */
  history: Record<string, number>;
}
const OPERATION = /^[a-z][A-Za-z]{0,31}\.[a-z][A-Za-z]{0,31}$/;

/** One summary per active minute in each process: counts only. No timer: a window closes on the first request after
 * it ends, or on flush. */
export class CloudRequestCensus {
  private start: number | null = null;
  private details: Partial<Record<CloudWorkspaceDetailReason, number>> = {};
  private reads: Record<string, number> = {};
  constructor(private readonly sink: (window: CloudRequestWindow) => void, private readonly now: () => number = () => Date.now()) {}

  static line(window: CloudRequestWindow): string {
    const list = (counts: Record<string, number | undefined>) => Object.entries(counts).map(([name, count]) => `${name}:${count}`).join(",") || "-";
    return `window ms=${window.windowMs} details=${list(window.details)} history=${list(window.history)}`;
  }
  detail(reason: CloudWorkspaceDetailReason): void { this.tick(); this.details[reason] = (this.details[reason] ?? 0) + 1; }
  history(op: string): void {
    this.tick();
    const name = OPERATION.test(op) ? op : "other";
    this.reads[name] = (this.reads[name] ?? 0) + 1;
  }
  flush(): void {
    if (this.start === null) return;
    const window = { windowMs: Math.round(this.now() - this.start), details: this.details, history: this.reads };
    this.start = null; this.details = {}; this.reads = {};
    try { this.sink(window); } catch { /* Observability never affects a request. */ }
  }
  private tick(): void {
    const now = this.now();
    if (this.start !== null && now - this.start >= CLOUD_REQUEST_WINDOW_MS) this.flush();
    this.start ??= now;
  }
}
