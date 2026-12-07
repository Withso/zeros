import { TERMINAL_BRIDGE_PATH, TERMINAL_BRIDGE_PROTOCOL, TERMINAL_CLIENT_FRAME_TYPES, TERMINAL_LIMITS, TERMINAL_SERVER_FRAME_TYPES } from "@zeros/protocol/cloud-v2-terminal";
import type { DirectGrantLifeReply } from "@zeros/protocol/workspace-sync";
import { directGrantLifeMs, RENEW_UNDER_MS } from "../direct-grant-life";

/** Grant plus dial for a new terminal's direct socket; past it the terminal uses the relay. */
export const DIRECT_TERMINAL_OPEN_BUDGET_MS = 3_000;
/** A redial after a drop has longer: its terminals are already shown, waiting to reattach. */
const REDIAL_BUDGET_MS = 10_000;
const REDIAL_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 20_000, 30_000];
/** At most one mint per workspace in this time after a passing refusal (the route allows 12 a minute). */
const RETRY_AFTER_MS = 60_000;
/** A failed renewal is tried again this long after its tick, well inside the worker's deadline. */
const RENEW_RETRY_AT_MS = [5_000, 10_000, 20_000];
/** A socket's life from a grant's receipt: direct-grant-life-v1's when the reply carries one, else the fixed one (the
 * worker closes it TERMINAL_LIMITS.renewMs after signing, less 30 s of skew), which keeps the minute cadence. */
const grantLife = (reply: DirectGrantLifeReply) => directGrantLifeMs(reply) ?? TERMINAL_LIMITS.renewMs - 30_000;
const MAX_FRAME_CHARS = 4 * 1024 * 1024;
/** While a socket is open, how often main reads whether the Mac is online. */
const NETWORK_CHECK_MS = 2_000;
/** A socket that answers no ping in this time is dead: a changed network leaves it open until the worker's deadline. */
const PROBE_TIMEOUT_MS = 3_000;

/** Why a terminal uses the relay (closed names: the log and census carry nothing else). */
export type DirectTerminalReason = "route_missing" | "workspace_unsupported" | "update_required" | "not_running" | "not_connected"
  | "signed_out" | "device_changed" | "rate_limited" | "workspace_unavailable" | "no_device" | "grant_failed" | "dial_timeout"
  | "dial_failed" | "redialing" | "workspace_gone";
export type DirectTerminalOutcome = "direct" | `relay.${DirectTerminalReason}`;

export class DirectTerminalError extends Error {
  constructor(readonly reason: DirectTerminalReason) { super(`Direct terminal: ${reason}`); }
}

/** The grant route's fixed refusals. A 404 without a known code is a control plane without the route (or the flag off). */
export function terminalGrantReason(error: unknown): DirectTerminalReason {
  if (error instanceof DirectTerminalError) return error.reason;
  const refusal = error as { status?: unknown; code?: unknown } | null;
  if (!refusal || typeof refusal.status !== "number") return "grant_failed";
  const code = typeof refusal.code === "string" ? refusal.code : "";
  if (code === "direct_terminals_unavailable") return "workspace_unsupported";
  if (code === "worker_update_required") return "update_required";
  if (code === "cloud_workspace_not_running") return "not_running";
  if (code === "mac_not_connected") return "not_connected";
  if (code === "session_revoked" || refusal.status === 401) return "signed_out";
  if (code === "device_registration_changed") return "device_changed";
  if (code === "rate_limited" || refusal.status === 429) return "rate_limited";
  if (code === "cloud_workspace_unavailable" || refusal.status === 503) return "workspace_unavailable";
  if (refusal.status === 404) return "route_missing";
  if (refusal.status === 403) return "not_connected";
  return "grant_failed";
}
/** Refusals that hold until the workspace changes (its revision); a missing route holds for the app run. */
const UNTIL_CHANGED = new Set<DirectTerminalReason>(["workspace_unsupported", "update_required", "workspace_gone"]);
const PERMANENT = new Set<DirectTerminalReason>(["route_missing", "workspace_unsupported", "update_required", "signed_out", "device_changed",
  "workspace_gone"]);

export interface TerminalSocket {
  readonly readyState: number; send(data: string): void; close(code?: number): void; terminate(): void;
  on(event: "open" | "error", listener: () => void): unknown;
  on(event: "message", listener: (data: unknown, binary: boolean) => void): unknown;
  on(event: "close", listener: (code?: number) => void): unknown;
  on(event: "pong", listener: () => void): unknown;
  ping?(): void;
}
export interface DirectTerminalDeps {
  /** A fresh single-use terminal grant (POST …/terminal/grant with this Mac's device headers); throws the route's refusal. */
  grant(workspaceId: string): Promise<DirectGrantLifeReply>;
  dial(url: string, protocol: string, headers: Record<string, string>): TerminalSocket;
  /** A worker frame for one of this workspace's attached terminals (or a synthesized lost-host exit). */
  frame(workspaceId: string, frame: Record<string, unknown>): void;
  /** The socket came back after a drop: the workspace's terminals reattach (as after a relay reconnect). */
  reconnected(workspaceId: string): void;
  census(outcome: DirectTerminalOutcome): void;
  log(line: string): void;
  /** Whether the Mac has a network; without it, a socket is only checked by its own close. */
  online?(): boolean;
}

interface Link {
  workspaceId: string; revision?: string;
  sessions: Set<string>;
  socket?: TerminalSocket;
  connecting?: Promise<DirectTerminalReason | null>;
  /** The next renewal tick: once under RENEW_UNDER_MS of the socket's life remains. */
  renew?: ReturnType<typeof setTimeout>;
  renewRetry?: ReturnType<typeof setTimeout>;
  redial?: ReturnType<typeof setTimeout>;
  probe?: ReturnType<typeof setTimeout>;
  /** A renewal failed since the last one that passed. */
  suspect?: boolean;
  /** Every retry of the last renewal failed: renew as soon as the socket proves alive. */
  renewDue?: boolean;
  /** A renewal tick passed with no view shown; a returning view renews at once. */
  renewSkipped?: boolean;
  /** The worker closed the socket while no view was shown: no redial until a view returns. */
  dormant?: boolean;
  attempt: number;
  ended: boolean;
}

/** Electron main's direct terminal sockets: one per cloud workspace, open only while one of its terminals is attached.
 * The renderer sees worker frames and a transport choice, never a grant, port token or URL. */
export class DirectTerminals {
  private readonly links = new Map<string, Link>();
  private routeMissing = false;
  /** A grant has succeeded in this app run, so the route exists and a later 404 is one workspace's refusal. */
  private granted = false;
  private readonly held = new Map<string, { reason: DirectTerminalReason; revision?: string; until: number }>();
  private network?: ReturnType<typeof setInterval>;
  private wasOnline = true;
  /** Whether the renderer shows a terminal view of the workspace. Unreported counts as shown. */
  private readonly viewing = new Map<string, boolean>();
  constructor(private readonly deps: DirectTerminalDeps) {}

  isOpen(workspaceId: string): boolean { return this.links.get(workspaceId)?.socket?.readyState === 1; }

  /** Whether a new or reattaching terminal runs on the direct socket; the caller keeps that choice for the pty's life. */
  async open(input: { workspaceId: string; sessionId: string; revision?: string }): Promise<{ direct: true } | { direct: false; reason: DirectTerminalReason }> {
    const { workspaceId, sessionId, revision } = input;
    const refused = this.refusal(workspaceId, revision);
    if (refused) return this.relay(refused);
    let link = this.links.get(workspaceId);
    // A drop's redial belongs to the terminals already attached; a new one uses the relay meanwhile.
    if (link && !link.socket && (link.attempt > 0 || link.redial || !link.connecting)) return this.relay("redialing");
    if (!link) {
      link = { workspaceId, revision, sessions: new Set(), attempt: 0, ended: false };
      this.links.set(workspaceId, link);
      const current = link;
      link.connecting = this.connect(current, DIRECT_TERMINAL_OPEN_BUDGET_MS).finally(() => { current.connecting = undefined; });
    }
    const failed = link.connecting ? await link.connecting : null;
    if (failed) {
      if (this.links.get(workspaceId) === link) this.links.delete(workspaceId);
      this.hold(workspaceId, failed, revision);
      return this.relay(failed);
    }
    if (link.ended || this.links.get(workspaceId) !== link) return this.relay("redialing");
    link.sessions.add(sessionId);
    this.deps.census("direct");
    return { direct: true };
  }

  /** A terminal client frame for an attached session of this workspace; false when it was not sent. */
  send(workspaceId: string, frame: unknown): boolean {
    const link = this.links.get(workspaceId);
    if (!link?.socket || link.socket.readyState !== 1 || !frame || typeof frame !== "object") return false;
    const message = frame as { type?: unknown; sessionId?: unknown };
    if (!(TERMINAL_CLIENT_FRAME_TYPES as readonly unknown[]).includes(message.type) || message.type === "PTY_LIST") return false;
    if (typeof message.sessionId !== "string" || !link.sessions.has(message.sessionId)) return false;
    const raw = JSON.stringify(frame);
    if (raw.length > MAX_FRAME_CHARS) return false;
    link.socket.send(raw);
    return true;
  }

  /** The grant is renewed only while a terminal view of the workspace is shown. Without one the worker closes the
   * socket at its deadline and the link waits; a returning view renews at once, or redials and reattaches. */
  setViewing(workspaceId: string, viewing: boolean): void {
    this.viewing.set(workspaceId, viewing);
    const link = this.links.get(workspaceId);
    if (!viewing || !link || link.ended) return;
    if (link.dormant) { this.wake(link); return; }
    if (link.renewSkipped && link.socket?.readyState === 1) {
      link.renewSkipped = false;
      clearTimeout(link.renewRetry);
      this.renew(link, link.socket, Date.now(), 0);
    }
  }
  private viewed(workspaceId: string): boolean { return this.viewing.get(workspaceId) !== false; }

  detach(workspaceId: string, sessionId: string): void {
    const link = this.links.get(workspaceId);
    if (!link) return;
    link.sessions.delete(sessionId);
    if (link.sessions.size === 0 && !link.connecting) this.close(link);
  }

  /** Sign-out, account switch or a reloaded renderer: close every socket, end its terminals and forget every refusal. */
  reset(): void {
    for (const link of [...this.links.values()]) {
      const sessions = [...link.sessions];
      this.close(link);
      for (const sessionId of sessions) this.lost(link.workspaceId, sessionId);
    }
    this.held.clear(); this.viewing.clear(); this.routeMissing = false; this.granted = false;
  }

  private refusal(workspaceId: string, revision: string | undefined): DirectTerminalReason | null {
    if (this.routeMissing) return "route_missing";
    const held = this.held.get(workspaceId);
    if (!held) return null;
    if (UNTIL_CHANGED.has(held.reason) ? held.revision === revision : Date.now() < held.until) return held.reason;
    this.held.delete(workspaceId);
    return null;
  }
  private hold(workspaceId: string, reason: DirectTerminalReason, revision: string | undefined): void {
    if (reason === "route_missing") { this.routeMissing = true; return; }
    this.held.set(workspaceId, { reason, revision, until: Date.now() + RETRY_AFTER_MS });
  }
  private grantReason(error: unknown): DirectTerminalReason {
    const reason = terminalGrantReason(error);
    return reason === "route_missing" && this.granted ? "workspace_gone" : reason;
  }
  private relay(reason: DirectTerminalReason): { direct: false; reason: DirectTerminalReason } {
    this.deps.census(`relay.${reason}`);
    this.deps.log(`relay reason=${reason}`);
    return { direct: false, reason };
  }

  /** Grant, then dial, within the budget. Null on success (the link's socket is open and renewing). */
  private async connect(link: Link, budgetMs: number): Promise<DirectTerminalReason | null> {
    let socket: TerminalSocket | undefined, timer: ReturnType<typeof setTimeout> | undefined, abandoned = false;
    let grantedAt = 0, life = 0;
    const deadline = new Promise<DirectTerminalReason>(resolve => { timer = setTimeout(() => resolve("dial_timeout"), budgetMs); });
    const attempt = (async (): Promise<DirectTerminalReason | null> => {
      let grant: DirectGrantLifeReply;
      try { grant = await this.deps.grant(link.workspaceId); }
      catch (error) { return this.grantReason(error); }
      this.granted = true;
      grantedAt = Date.now(); life = grantLife(grant);
      // Past the budget nobody would terminate this socket; it would hold one of the worker's few until its deadline.
      if (link.ended || abandoned) return "dial_failed";
      const url = new URL(grant.url); url.protocol = "wss:"; url.pathname = TERMINAL_BRIDGE_PATH;
      socket = this.deps.dial(url.toString(), TERMINAL_BRIDGE_PROTOCOL, { Cookie: `_port_auth=${grant.portAuth}`, "X-Zeros-Worker-Auth": grant.grant });
      const opened = socket;
      return new Promise<DirectTerminalReason | null>(resolve => {
        opened.on("open", () => resolve(null));
        opened.on("error", () => resolve("dial_failed"));
        opened.on("close", () => resolve("dial_failed"));
      });
    })();
    const result = await Promise.race([attempt, deadline]);
    clearTimeout(timer);
    abandoned = result !== null;
    if (result !== null || link.ended) {
      socket?.terminate();
      return result ?? "dial_failed";
    }
    this.attach(link, socket!, grantedAt, life);
    return null;
  }

  private attach(link: Link, socket: TerminalSocket, grantedAt: number, life: number): void {
    link.socket = socket; link.attempt = 0;
    socket.on("message", (data, binary) => { if (!binary && link.socket === socket) this.receive(link, String(data)); });
    socket.on("close", () => { if (link.socket === socket) this.dropped(link); });
    socket.on("pong", () => { if (link.socket === socket) this.answered(link, socket); });
    this.scheduleRenew(link, socket, grantedAt, life);
    this.watchNetwork();
    this.deps.log("direct_open");
  }

  private watchNetwork(): void {
    const online = this.deps.online;
    if (!online || this.network) return;
    this.wasOnline = online();
    this.network = setInterval(() => {
      if (![...this.links.values()].some(link => link.socket)) { clearInterval(this.network); this.network = undefined; return; }
      const up = online(), back = up && !this.wasOnline;
      this.wasOnline = up;
      if (!up) return;
      for (const link of this.links.values()) if (back || link.suspect) this.probe(link);
    }, NETWORK_CHECK_MS);
    this.network.unref?.();
  }
  private probe(link: Link): void {
    const socket = link.socket;
    if (!socket?.ping || socket.readyState !== 1 || link.probe) return;
    link.probe = setTimeout(() => {
      link.probe = undefined;
      if (link.socket !== socket) return;
      this.deps.log("probe_timeout");
      socket.terminate();
      this.dropped(link);
    }, PROBE_TIMEOUT_MS);
    link.probe.unref?.();
    try { socket.ping(); } catch { /* Closing already: its close event redials. */ }
  }
  private answered(link: Link, socket: TerminalSocket): void {
    clearTimeout(link.probe); link.probe = undefined;
    if (!link.renewDue || link.ended) return;
    link.renewDue = false;
    clearTimeout(link.renewRetry);
    this.renew(link, socket, Date.now(), 0);
  }

  /** The next tick for the newest grant. A tick that cannot renew (no view shown, or every retry failed) ticks again
   * renewEveryMs later, as a fixed cadence would. */
  private scheduleRenew(link: Link, socket: TerminalSocket, grantedAt: number, life: number): void {
    clearTimeout(link.renew);
    const at = Math.max(grantedAt + TERMINAL_LIMITS.renewEveryMs, grantedAt + life - RENEW_UNDER_MS);
    link.renew = setTimeout(() => {
      if (link.socket !== socket || link.ended) return;
      const now = Date.now();
      this.scheduleRenew(link, socket, now, TERMINAL_LIMITS.renewEveryMs);
      if (!this.viewed(link.workspaceId)) { link.renewSkipped = true; return; }
      clearTimeout(link.renewRetry); this.renew(link, socket, now, 0);
    }, Math.max(0, at - Date.now()));
    link.renew.unref?.();
  }

  private renew(link: Link, socket: TerminalSocket, tickAt: number, attempt: number): void {
    void this.deps.grant(link.workspaceId).then(next => {
      this.granted = true;
      if (link.socket === socket) { link.suspect = false; link.renewDue = false; }
      if (link.socket === socket && !link.ended) { const now = Date.now(); this.scheduleRenew(link, socket, now, grantLife(next)); }
      if (link.socket === socket && socket.readyState === 1) socket.send(JSON.stringify({ t: "renew", grant: next.grant }));
    }, error => {
      const reason = this.grantReason(error);
      if (link.socket !== socket) return;
      link.suspect = true;
      const retryAt = RENEW_RETRY_AT_MS[attempt];
      // A permanent refusal (or the last retry): the worker closes the socket at its deadline, and the drop decides what follows.
      if (PERMANENT.has(reason) || retryAt === undefined) {
        link.renewDue = !PERMANENT.has(reason);
        this.deps.log(`renew_refused reason=${reason}`);
        return;
      }
      this.deps.log(`renew_retry attempt=${attempt + 1} reason=${reason}`);
      link.renewRetry = setTimeout(() => {
        link.renewRetry = undefined;
        if (link.socket === socket && !link.ended) this.renew(link, socket, tickAt, attempt + 1);
      }, Math.max(0, tickAt + retryAt - Date.now()));
      link.renewRetry.unref?.();
    });
  }

  private receive(link: Link, raw: string): void {
    if (raw.length > MAX_FRAME_CHARS) return;
    let frame: Record<string, unknown>;
    try { frame = JSON.parse(raw); } catch { return; }
    if (!frame || typeof frame !== "object" || !(TERMINAL_SERVER_FRAME_TYPES as readonly unknown[]).includes(frame.type)) return;
    if (typeof frame.sessionId !== "string" || !link.sessions.has(frame.sessionId)) return;
    this.deps.frame(link.workspaceId, frame);
  }

  private dropped(link: Link): void {
    clearTimeout(link.renew); clearTimeout(link.renewRetry); clearTimeout(link.probe);
    link.renew = undefined; link.renewRetry = undefined; link.probe = undefined; link.socket = undefined;
    link.suspect = false; link.renewDue = false; link.renewSkipped = false;
    if (link.ended) return;
    if (link.sessions.size === 0) { this.close(link); return; }
    if (!this.viewed(link.workspaceId)) { link.dormant = true; this.deps.log("dormant"); return; }
    this.scheduleRedial(link);
  }
  /** A view came back to a dormant link: dial at once (new terminals join this dial), then reattach. */
  private wake(link: Link): void {
    link.dormant = false; link.attempt = 0;
    this.redialNow(link);
  }
  private scheduleRedial(link: Link): void {
    const delay = REDIAL_DELAYS_MS[link.attempt];
    if (delay === undefined) { this.end(link, "workspace_unavailable"); return; }
    link.attempt++;
    this.deps.log(`redial attempt=${link.attempt}`);
    link.redial = setTimeout(() => {
      link.redial = undefined;
      if (!link.ended) this.redialNow(link);
    }, delay);
  }
  private redialNow(link: Link): void {
    link.connecting = this.connect(link, REDIAL_BUDGET_MS).finally(() => { link.connecting = undefined; });
    void link.connecting.then(failed => {
      if (link.ended) return;
      if (link.sessions.size === 0) { this.close(link); return; }
      if (!failed) { this.deps.reconnected(link.workspaceId); return; }
      if (PERMANENT.has(failed)) this.end(link, failed);
      else this.scheduleRedial(link);
    });
  }

  /** The direct socket is gone for good: its terminals end as a lost host, as when the relay drops one. */
  private end(link: Link, reason: DirectTerminalReason): void {
    const sessions = [...link.sessions];
    this.close(link);
    this.hold(link.workspaceId, reason, link.revision);
    this.deps.log(`ended reason=${reason}`);
    for (const sessionId of sessions) this.lost(link.workspaceId, sessionId);
  }
  private lost(workspaceId: string, sessionId: string): void {
    this.deps.frame(workspaceId, { type: "PTY_EXIT", sessionId, exitCode: null, signal: null, reason: "host-lost" });
  }

  private close(link: Link): void {
    link.ended = true;
    clearTimeout(link.renew); clearTimeout(link.redial); clearTimeout(link.renewRetry); clearTimeout(link.probe);
    link.renew = undefined; link.redial = undefined; link.renewRetry = undefined; link.probe = undefined;
    const socket = link.socket;
    link.socket = undefined; link.sessions.clear();
    if (socket && socket.readyState < 2) socket.close(1000);
    if (this.links.get(link.workspaceId) === link) this.links.delete(link.workspaceId);
    if (this.links.size === 0) { clearInterval(this.network); this.network = undefined; }
  }
}
