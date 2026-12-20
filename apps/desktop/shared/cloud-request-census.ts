/** Why a desktop caller read one cloud workspace's details. Closed names: never an id, path or value. */
export type CloudWorkspaceDetailReason =
  | "catalog_hint" | "chat_cache" | "access_confirm" | "access_ended" | "by_number" | "events" | "github_pr" | "harness" | "lifecycle" | "link"
  | "local_command_archive" | "local_command_git_scope" | "no_creator" | "not_running" | "pr_reader" | "read_only" | "reassign"
  | "retention" | "runtime_open" | "title" | "wake";

/** Why a Mac PR lookup went to the control plane (`gh.prSync`) instead of GitHub. Closed names only.
 * `declined`: Electron main declined just now (a token connection, no GitHub App credential here, an inexact reply);
 * `declined_recently`: within the minute after such a decline or a GitHub error; `not_readable`: this Mac cannot look here
 * at all (outside Electron, no catalog pin, the bare key of a workspace of several); `github_error`: this Mac's GitHub
 * read failed (GITHUB_API_ERROR), so that part was read once through Zeros. `permanent` (Review diff only): GitHub cannot
 * produce this revision's diff (406), so the read was answered without the control plane; it counts the reads saved. */
export type CloudPrLookupReason = "declined" | "declined_recently" | "not_readable" | "github_error" | "permanent";
/** A Mac-first cloud PR read (`status`: details and checks; `sources`: a cloud create's branches or open PRs) that went to
 * the control plane instead, with the same reasons. */
export type CloudPrReadPart = "status" | "commits" | "timeline" | "inline" | "diff" | "sources";
export type CloudPrReadFallback = `${CloudPrReadPart}.${CloudPrLookupReason}`;
/** Why Electron main declined a cloud PR read (MAC_READ_UNAVAILABLE). Closed names only. `not_app_connection`: the cloud
 * connection is not a healthy GitHub App connection (a token method, disconnected, or its status refused); `no_pin` /
 * `other_pin`: the workspace document pins no readable repository and branch, or another one than the view's;
 * `no_document`: the workspace document could not be read from the control plane; `no_credential` / `other_account`: this Mac holds no GitHub App credential, or one for another GitHub account;
 * `unauthorized` / `forbidden`: GitHub refused the renewed token, or refused without a backoff; `inexact`: the reply
 * cannot be shown exactly as the control plane would; `changed`: a sign-out, switch or new pin superseded the read. */
export type CloudPrDeclineReason = "no_session" | "not_app_connection" | "no_pin" | "no_document" | "other_pin" | "no_credential" | "other_account"
  | "unauthorized" | "forbidden" | "inexact" | "changed" | "invalid_request" | "hosted_dev";

/** One of the other control-plane requests main or the renderer sends (device channel, commands, connected Macs, grants,
 * tokens, the account security stream; the renderer's catalog, account, organization settings, relay connect, workspace
 * events and Cloud Computer reads). Closed names. */
export type CloudControlRoute =
  | "device_register" | "device_unregister" | "device_heartbeat" | "device_events" | "device_connections"
  | "command_get" | "command_received" | "command_claim" | "command_result" | "command_ack"
  | "mac_connect" | "mac_disconnect" | "sync_flag" | "sync_wanted" | "sync_grant" | "sync_repositories" | "terminal_grant" | "read_grant" | "design_grant"
  | "github_read_token" | "github_connection" | "chat_cache_prompts" | "agent_credential" | "auth_snapshot" | "auth_events"
  | "auth_events_resume"
  | "github_oauth_refresh" | "github_account_token" | "account_me" | "org_settings" | "catalog_list" | "relay_connect" | "workspace_events"
  | "computer_repositories" | "computer_repositories_warm" | "environment_copy" | "device_pairing"
  | "device_approval";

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
  /** Mac-first PR reads handed to the control plane, by part and reason; present only in a window that has one. */
  prReads?: Partial<Record<CloudPrReadFallback, number>>;
  /** Cloud PR reads Electron main declined, by reason; present only in a window that has one. */
  prDeclines?: Partial<Record<CloudPrDeclineReason, number>>;
  /** Cloud terminal opens by transport: `direct` (this Mac's socket to the VM) or `relay.<reason>`; present only in a
   * window that has one. */
  terminals?: Record<string, number>;
  /** Other control-plane requests, by route; present only in a window that has one. */
  routes?: Partial<Record<CloudControlRoute, number>>;
}
const OPERATION = /^[a-z][A-Za-z]{0,31}\.[a-z][A-Za-z]{0,31}$/;
const TERMINAL_OUTCOME = /^(?:direct|relay\.[a-z_]{1,32})$/;

/** One summary per active minute in each process: counts only. No timer: a window closes on the first request after
 * it ends, or on flush. */
export class CloudRequestCensus {
  private start: number | null = null;
  private details: Partial<Record<CloudWorkspaceDetailReason, number>> = {};
  private reads: Record<string, number> = {};
  private prLookups: Partial<Record<CloudPrLookupReason, number>> = {};
  private githubOps: Record<string, number> = {};
  private prReads: Partial<Record<CloudPrReadFallback, number>> = {};
  private prDeclines: Partial<Record<CloudPrDeclineReason, number>> = {};
  private terminalOpens: Record<string, number> = {};
  private routes: Partial<Record<CloudControlRoute, number>> = {};
  constructor(private readonly sink: (window: CloudRequestWindow) => void, private readonly now: () => number = () => Date.now()) {}

  static line(window: CloudRequestWindow): string {
    const list = (counts: Record<string, number | undefined>) => Object.entries(counts).map(([name, count]) => `${name}:${count}`).join(",") || "-";
    return `window ms=${window.windowMs} details=${list(window.details)} history=${list(window.history)}` +
      (window.prLookups ? ` pr=${list(window.prLookups)}` : "") + (window.github ? ` github=${list(window.github)}` : "") +
      (window.prReads ? ` reads=${list(window.prReads)}` : "") + (window.prDeclines ? ` declines=${list(window.prDeclines)}` : "") +
      (window.terminals ? ` terminals=${list(window.terminals)}` : "") + (window.routes ? ` routes=${list(window.routes)}` : "");
  }
  detail(reason: CloudWorkspaceDetailReason): void { this.tick(); this.details[reason] = (this.details[reason] ?? 0) + 1; }
  prLookup(reason: CloudPrLookupReason): void { this.tick(); this.prLookups[reason] = (this.prLookups[reason] ?? 0) + 1; }
  history(op: string): void { this.tick(); this.count(this.reads, op); }
  github(op: string): void { this.tick(); this.count(this.githubOps, op); }
  prRead(part: CloudPrReadPart, reason: CloudPrLookupReason): void {
    this.tick(); const key: CloudPrReadFallback = `${part}.${reason}`; this.prReads[key] = (this.prReads[key] ?? 0) + 1;
  }
  prDecline(reason: CloudPrDeclineReason): void { this.tick(); this.prDeclines[reason] = (this.prDeclines[reason] ?? 0) + 1; }
  /** A cloud terminal opened directly or on the relay (`relay.<reason>`); anything else counts as `other`. */
  terminal(outcome: string): void {
    this.tick(); const name = TERMINAL_OUTCOME.test(outcome) ? outcome : "other";
    this.terminalOpens[name] = (this.terminalOpens[name] ?? 0) + 1;
  }
  route(name: CloudControlRoute): void { this.tick(); this.routes[name] = (this.routes[name] ?? 0) + 1; }
  flush(): void {
    if (this.start === null) return;
    const window: CloudRequestWindow = { windowMs: Math.round(this.now() - this.start), details: this.details, history: this.reads,
      ...(Object.keys(this.prLookups).length ? { prLookups: this.prLookups } : {}),
      ...(Object.keys(this.githubOps).length ? { github: this.githubOps } : {}),
      ...(Object.keys(this.prReads).length ? { prReads: this.prReads } : {}),
      ...(Object.keys(this.prDeclines).length ? { prDeclines: this.prDeclines } : {}),
      ...(Object.keys(this.terminalOpens).length ? { terminals: this.terminalOpens } : {}),
      ...(Object.keys(this.routes).length ? { routes: this.routes } : {}) };
    this.start = null; this.details = {}; this.reads = {}; this.prLookups = {}; this.githubOps = {}; this.prReads = {};
    this.prDeclines = {}; this.terminalOpens = {}; this.routes = {};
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
