import { DESIGN_EDIT_FEATURE, DESIGN_APP_FEATURE, DESIGN_INTERACTION_FEATURE, DESIGN_BOARD_FEATURE, DESIGN_STRUCTURE_FEATURE, DESIGN_COMPACT_TOOLS_FEATURE, DESIGN_TOOLS_FEATURE, DESIGN_LAYOUT_FEATURE, DESIGN_LAYER_FEATURE, DESIGN_SHEET_FEATURE, DESIGN_CANVAS_FEATURE, DESIGN_BRIDGE_PATH, DESIGN_BRIDGE_PROTOCOL, DESIGN_LIMITS, DIRECT_DESIGN_FEATURE, DESIGN_PREVIEW_FEATURE, DesignRequestSchema } from "@zeros/protocol/cloud-design";
import { DESIGN_ENGINE_FEATURE, DESIGN_ENGINE_LIMITS, DesignEngineRequestSchema, designEngineCapabilitiesSchema } from "@zeros/protocol/cloud-design-engine";
import { randomUUID } from "node:crypto";
import { DIRECT_GITHUB_CAPABILITY, DIRECT_GITHUB_PR_OPERATION, DIRECT_READ_REFUSED_CODE, isDirectGithubFrame, isDirectReadFrame,
  READ_BRIDGE_PATH, READ_BRIDGE_PROTOCOL, READ_LIMITS, type DirectGithubPrReadParams } from "@zeros/protocol/cloud-v2-reads";
import type { DirectGrantLifeReply } from "@zeros/protocol/workspace-sync";
import { directGrantLifeMs, RENEW_UNDER_MS } from "../direct-grant-life";
import { MAC_DIRECT_READ_OPS, type CloudReadDialReply, type CloudReadRelayReason, type CloudReadRequestReply } from "../../shared/cloud-reads";

/** Grant, dial and the worker's ENGINE_READY; past it the workspace keeps reading over the relay. */
const DIAL_BUDGET_MS = 10_000;
/** A request is not sent this close to the socket's deadline: it would only be resent when the socket closes. */
const EXPIRY_MARGIN_MS = 5_000;
/** A request unanswered this long makes main ping the socket; no pong and no byte in PROBE_TIMEOUT_MS ends it, and its
 * requests go over the relay. A changed network otherwise leaves a dead socket open until its deadline. */
const STALL_MS = 5_000;
/** A GitHub PR read on the VM unanswered this long is dropped, and its parts read the way they did before. */
export const DIRECT_GITHUB_TIMEOUT_MS = 8_000;
const PROBE_TIMEOUT_MS = 3_000;
/** A refused renewal is tried again this long after each failure, then given up: the socket closes at its deadline. */
const RENEW_RETRY_MS = [5_000, 10_000];
/** A socket's life from a grant's receipt: direct-grant-life-v1's when the reply carries one, else READ_LIMITS.renewMs. */
const grantLife = (reply: DirectGrantLifeReply) => directGrantLifeMs(reply) ?? READ_LIMITS.renewMs;
/** Renew once under RENEW_UNDER_MS of the socket's life remains, never sooner than renewEveryMs after the grant. */
const renewAt = (link: { grantedAt: number; deadlineAt: number }) =>
  Math.max(link.grantedAt + READ_LIMITS.renewEveryMs, link.deadlineAt - RENEW_UNDER_MS);
/** Main ends a socket this long past its deadline when the worker's close never arrived (a sleep or network change). */
const DEADLINE_GRACE_MS = 3_000;
/** Close codes main records for sockets it ends itself. */
const PROBE_TIMEOUT_CLOSE = 4900, DEADLINE_CLOSE = 4901;
/** Refusals that say this workspace (or, before any grant passed, this control plane) has no direct reads. */
const LONG_HOLD_MS = 30 * 60_000;
/** Passing failures (401, 429, 5xx, a failed dial) back off from this, doubling, to MAX_HOLD_MS. */
const FIRST_HOLD_MS = 60_000;
const MAX_HOLD_MS = 15 * 60_000;
/** Reads go over the relay meanwhile. Design has no other way, so after a line that broke it dials again this soon,
 * doubling until the VM answers: to OFFLINE_MAX_HOLD_MS while the control plane isn't reached at all, else to
 * DESIGN_MAX_HOLD_MS, since a device gets 12 grants a minute. */
const DESIGN_FIRST_HOLD_MS = 500, OFFLINE_MAX_HOLD_MS = 4_000, DESIGN_MAX_HOLD_MS = 8_000;
const CENSUS_MS = 60_000;
const MAX_FRAME_CHARS = 1024 * 1024;
/** Codes the census and hold log may carry; anything else is its HTTP status. */
const CODE = /^[a-z_]{1,48}$/;

export interface ReadSocket {
  readonly readyState: number; send(data: string): void; close(code?: number): void; terminate(): void;
  on(event: "open" | "error" | "pong", listener: () => void): unknown;
  on(event: "message", listener: (data: unknown, binary: boolean) => void): unknown;
  on(event: "close", listener: (code?: number) => void): unknown;
  ping?(): void;
  /** Bytes read from the connection so far, those of an unfinished message included. */
  received?(): number;
}
export interface DirectReadDeps {
  /** A separate instance with its own grants, links and allowlist. */
  design?: boolean;
  /** A fresh single-use read grant (POST …/read/grant with this Mac's device headers); throws the route's refusal. */
  grant(workspaceId: string): Promise<DirectGrantLifeReply>;
  dial(url: string, protocol: string, headers: Record<string, string>): ReadSocket;
  /** The socket closed: the renderer's next read for this workspace goes over the relay. */
  closed(workspaceId: string): void;
  log(line: string): void;
  now?(): number;
}

interface Link {
  workspaceId: string;
  /** The workspace revision it was dialled for: a refusal while it is open holds against that revision. */
  revision?: string;
  socket?: ReadSocket;
  /** The worker's ENGINE_READY instance: the renderer uses the socket only while its relay peer names the same one. */
  instanceId?: string;
  /** Its ENGINE_READY listed DIRECT_GITHUB_CAPABILITY: the worker answers github.prRead on it. */
  github?: boolean;
  preview?: boolean;
  canvas?: boolean;
  sheets?: boolean;
  layers?: boolean;
  layout?: boolean;
  board?: boolean;
  interaction?: boolean;
  editing?: boolean;
  liveApp?: boolean;
  tools?: boolean | 2 | 3;
  /** direct-design-engine-v1: the desktop Design capabilities the VM serves; the desktop's own design.* requests ride this socket. */
  engine?: string[];
  connecting?: Promise<CloudReadDialReply>;
  pending: Map<string, (reply: CloudReadRequestReply) => void>;
  sentAt: Map<string, number>;
  /** When the newest grant was received here, and when the worker closes the socket on it, on this Mac's clock. */
  grantedAt: number;
  deadlineAt: number;
  /** A kept request was sent since the newest grant: the only thing that renews. */
  requested: boolean;
  renewing: boolean;
  /** The earliest the next renewal may be tried: renewEveryMs after a grant, or a retry step after a refusal. */
  renewNextAt: number;
  /** Refused renewals in a row; past the last retry step the socket is left to its deadline. */
  renewFailures: number;
  renewGaveUp: boolean;
  renewTimer?: ReturnType<typeof setTimeout>;
  deadline?: ReturnType<typeof setTimeout>;
  stall?: ReturnType<typeof setTimeout>;
  probe?: ReturnType<typeof setTimeout>;
  /** The last pong: a stall is measured from it as well as from the oldest unanswered request. */
  lastPong: number;
  /** No longer the workspace's socket (it was about to expire); kept only until its own requests are answered. */
  retired?: boolean;
  ended: boolean;
}
interface Hold { until: number; revision?: string; untilChanged: boolean; failures: number; lost: boolean }

/** Electron main's direct read sockets: at most one per cloud workspace, dialled for the selected visible workspace and
 * left to close at its deadline once reads stop. The renderer sees replies and closures, never a grant, port token or URL. */
export class DirectReads {
  private readonly links = new Map<string, Link>();
  private readonly holds = new Map<string, Hold>();
  /** A 404 before any grant passed for two different workspaces: this control plane has no read route (or its flag
   * is off). One alone may be a workspace the route cannot find; both answer the same `not_found`. */
  private routeMissingUntil = 0;
  private readonly notFound = new Set<string>();
  /** Every unanswered request's socket, including a retired one's, so a cancel finds it. */
  private readonly byRequest = new Map<string, Link>();
  /** Retired sockets still finishing their own reads: out of `links`, but a reset must end them too. */
  private readonly retiredLinks = new Set<Link>();
  private granted = false;
  private census = emptyCensus();
  private censusTimer?: ReturnType<typeof setInterval>;
  constructor(private readonly deps: DirectReadDeps) {}

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  /** Open (or reuse) this workspace's read socket. Never throws: a refusal holds the workspace and answers closed. */
  dial(input: { workspaceId: string; revision?: string; retry?: boolean }): Promise<CloudReadDialReply> {
    const { workspaceId, revision } = input;
    if (this.deps.design) {
      // The Design tab's Retry is a person asking for this socket now, so it passes a failed dial's hold.
      if (input.retry) this.holds.delete(workspaceId);
      for (const existing of this.links.values()) {
        if (existing.workspaceId !== workspaceId || existing.revision !== revision) this.end(existing, undefined);
        else if (existing.socket && !existing.renewing && this.now() >= existing.deadlineAt - EXPIRY_MARGIN_MS) this.retire(existing);
      }
    }
    const link = this.links.get(workspaceId);
    if (link?.socket && link.instanceId) return Promise.resolve({ open: true, instanceId: link.instanceId, ...(link.engine ? { engine: link.engine } : {}) });
    if (link?.connecting) return link.connecting;
    if (this.held(workspaceId, revision)) return Promise.resolve(this.refused(workspaceId));
    const next: Link = { workspaceId, ...(revision !== undefined ? { revision } : {}), pending: new Map(), sentAt: new Map(), grantedAt: 0, deadlineAt: 0,
      requested: false, renewing: false, renewNextAt: 0, renewFailures: 0, renewGaveUp: false, lastPong: 0, ended: false };
    this.links.set(workspaceId, next);
    next.connecting = this.connect(next).finally(() => { next.connecting = undefined; });
    return next.connecting;
  }

  /** Send one read on the open socket. Resolves with the worker's reply, or the reason it must go over the relay. */
  request(input: { workspaceId: string; instanceId: string; frame: Record<string, unknown>; keep: boolean }): Promise<CloudReadRequestReply> {
    const { workspaceId, frame } = input;
    const relay = (reason: CloudReadRelayReason) => Promise.resolve({ relay: reason } as const);
    const id = frame.id;
    if (typeof id !== "string") return relay("invalid");
    if (this.deps.design && frame.type === "DESIGN_ENGINE_REQUEST") {
      const parsed = DesignEngineRequestSchema.safeParse(frame);
      if (!parsed.success || String(parsed.data.params.workspaceId).split("/")[3] !== workspaceId || this.byRequest.size >= DESIGN_ENGINE_LIMITS.pending) return relay("invalid");
      const link = this.links.get(workspaceId), socket = link?.socket;
      if (!link || !socket || socket.readyState !== 1 || !link.instanceId) return relay("not_open");
      if (!link.engine) return relay("invalid");
      if (link.instanceId !== input.instanceId) return relay("instance");
      return this.send(link, socket, id, frame, input.keep);
    }
    if (this.deps.design) {
      const parsed = DesignRequestSchema.safeParse(frame);
      if (!parsed.success || parsed.data.params.workspaceId !== workspaceId || this.byRequest.size >= DESIGN_LIMITS.pending) return relay("invalid");
    } else if (!MAC_DIRECT_READ_OPS.has(String(frame.op)) || !isDirectReadFrame(frame)) return relay("invalid");
    const link = this.links.get(workspaceId), socket = link?.socket;
    if (!link || !socket || socket.readyState !== 1 || !link.instanceId) return relay("not_open");
    if (this.deps.design && String(frame.op).startsWith("design.preview.") && !link.preview) return relay("invalid");
    if (link.instanceId !== input.instanceId) return relay("instance");
    // Old workers reject unknown fields and old desktops reject extra response fields.
    if (this.deps.design) {
      const params = frame.params as Record<string, unknown>;
      if ((!link.preview || !link.canvas || !link.layers) && (String(frame.op).startsWith("design.layers.") || "layers" in params))
        return relay("invalid");
      if ((frame.op === "design.canvas.apply" || frame.op === "design.preview.live" || "board" in params) && !link.board) return relay("invalid");
      if (frame.op === "design.library" && (!link.editing || !link.board)) return relay("invalid");
      const operation = (params.action as { kind?: string } | undefined)?.kind;
      if (!link.editing && ("editing" in params || "inspect" in params || operation === "frames" || operation === "page")) return relay("invalid");
      const command = params.input as { kind?: string; app?: boolean } | undefined;
      if (command?.kind === "watch" && (!link.editing || !link.liveApp)) return relay("invalid");
      if (!link.liveApp && (command?.kind === "next" || command?.app || "playback" in params || "liveApp" in params)) return relay("invalid");
      if (!link.interaction && ("interaction" in params || "input" in params ||
          (frame.op === "design.canvas.apply" && (params.action as { fragment?: string })?.fragment !== undefined))) return relay("invalid");
      if (("tools" in params && !link.tools) || (typeof params.tools === "number" && params.tools !== link.tools)) return relay("invalid");
      if (frame.op === "design.layers.read" || frame.op === "design.layers.apply") {
        const patch = params.patch as Record<string, unknown> | undefined;
        if (!link.editing && patch && ("name" in patch || "variant" in patch || "slot" in patch)) return relay("invalid");
        if (patch?.structure && (link.tools !== 3 || !link.layout)) return relay("invalid");
        if ((!link.tools || !link.layout) && (params.tools || patch?.updates || patch?.transfer)) return relay("invalid");
        if (link.layout) return this.send(link, socket, id,
          { ...frame, params: { ...params, layout: true, ...(link.editing ? { editing: true } : {}), ...(link.tools ? { tools: link.tools } : {}) } }, input.keep);
        if (params.layout || patch?.restore || patch?.move || patch?.options) return relay("invalid");
      }
      if (!link.sheets && (frame.op === "design.preview.sheet" || "sheets" in params || params.maxDimension === 32))
        return relay("invalid");
      if (!link.canvas && ("canvas" in params || "maxDimension" in params)) return relay("invalid");
      if (frame.op === "design.preview.catalog" && link.canvas)
        return this.send(link, socket, id, { ...frame, params: { ...params, canvas: true, ...(link.board ? { board: true, ...(link.editing ? { editing: true } : {}), ...(link.interaction ? { interaction: true, ...(link.liveApp ? { liveApp: true } : {}) } : {}) } : {}), ...(link.tools ? { tools: true } : {}), ...(link.sheets ? { sheets: true } : {}), ...(link.layers ? { layers: true } : {}) } }, input.keep);
    }
    return this.send(link, socket, id, frame, input.keep);
  }

  /** A cloud PR's parts read by the workspace's VM (direct-github-v1) over its open read socket, as the result frame's
   * `result`; null when the socket is not open, did not list the capability, refused or stayed silent past
   * `timeoutMs`, so the caller reads the way it did before. It never dials, and never renews the socket: Review alone
   * keeps no socket open. */
  async github(workspaceId: string, params: DirectGithubPrReadParams, timeoutMs = DIRECT_GITHUB_TIMEOUT_MS): Promise<{ result: unknown } | null> {
    const link = this.links.get(workspaceId), socket = link?.socket;
    if (!link || !socket || socket.readyState !== 1 || !link.instanceId || !link.github) return null;
    // An expiring socket is left for the renderer's next file read to retire (it learns of it from that reply).
    if (this.now() >= link.deadlineAt - EXPIRY_MARGIN_MS && !link.renewing) return null;
    const id = randomUUID();
    const frame = { type: "WORKSPACE_REQUEST", source: "browser", timestamp: this.now(), id, op: DIRECT_GITHUB_PR_OPERATION, params };
    if (!isDirectGithubFrame(frame)) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const startedAt = this.now();
    const sent = this.send(link, socket, id, frame, false);
    const timeout = new Promise<null>(resolve => {
      timer = setTimeout(() => { this.cancel({ workspaceId, id }); resolve(null); }, timeoutMs);
      timer.unref?.();
    });
    const reply = await Promise.race([sent, timeout]);
    clearTimeout(timer);
    const answer = reply && "frame" in reply ? reply.frame as { type?: unknown; result?: unknown } : null;
    if (answer?.type !== "WORKSPACE_RESPONSE") { this.hop("vm_miss", this.now() - startedAt); return null; }
    this.hop("vm", this.now() - startedAt);
    this.census.github++;
    return { result: answer.result };
  }

  /** How long one hop of a cloud PR read took, for the census line. */
  hop(name: CloudPrHop, ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    this.bump();
    const held = this.census.hops[name] ??= { count: 0, total: 0, max: 0 };
    held.count++; held.total += ms; held.max = Math.max(held.max, ms);
  }

  private send(link: Link, socket: ReadSocket, id: string, frame: Record<string, unknown>, keep: boolean): Promise<CloudReadRequestReply> {
    const relay = (reason: CloudReadRelayReason) => Promise.resolve({ relay: reason } as const);
    if (this.now() >= link.deadlineAt - EXPIRY_MARGIN_MS && !link.renewing) { this.retire(link); return relay("expiring"); }
    if (link.pending.has(id)) return relay("invalid");
    const raw = JSON.stringify(frame);
    if (this.deps.design ? Buffer.byteLength(raw) > (frame.type === "DESIGN_ENGINE_REQUEST" ? DESIGN_ENGINE_LIMITS.requestBytes : DESIGN_LIMITS.bytes)
      : raw.length > MAX_FRAME_CHARS) return relay("invalid");
    return new Promise<CloudReadRequestReply>(resolve => {
      link.pending.set(id, resolve);
      this.byRequest.set(requestKey(link.workspaceId, id), link);
      link.sentAt.set(id, this.now());
      try { socket.send(raw); } catch {
        this.settle(link, id, { relay: "closed" });
        return;
      }
      this.watchStall(link);
      if (keep) { link.requested = true; this.maybeRenew(link); }
    });
  }

  /** The renderer stopped waiting (its timeout or abort): forget the request, so it neither keeps the socket probing
   * nor is delivered late. */
  cancel(input: { workspaceId: string; id: string }): void {
    const link = this.byRequest.get(requestKey(input.workspaceId, input.id));
    if (!link) return;
    if (this.deps.design) {
      try { link.socket?.send(JSON.stringify({ type: "DESIGN_CANCEL", id: input.id })); } catch { this.end(link, undefined); }
    }
    this.settle(link, input.id, { relay: "closed" });
    // A read its caller gave up on is itself a sign of silence: prove the socket alive before it is used again.
    this.probe(link);
  }

  /** The renderer's reads of eligible operations that went over the relay, for the census. */
  relayed(count: number): void {
    if (!Number.isSafeInteger(count) || count <= 0) return;
    this.bump(); this.census.relay += Math.min(count, 100_000);
  }

  /** Sign-out, account switch or a reloaded renderer: close every socket and forget every hold. */
  reset(): void {
    for (const link of [...this.links.values(), ...this.retiredLinks]) this.end(link, undefined);
    this.holds.clear(); this.notFound.clear(); this.routeMissingUntil = 0; this.granted = false;
  }

  dispose(): void {
    this.reset();
    this.flushCensus();
    clearInterval(this.censusTimer); this.censusTimer = undefined;
  }

  private held(workspaceId: string, revision: string | undefined): boolean {
    const now = this.now();
    if (now < this.routeMissingUntil) return true;
    const hold = this.holds.get(workspaceId);
    if (!hold || now >= hold.until || (hold.untilChanged && hold.revision !== revision)) return false;
    return true;
  }

  private refused(workspaceId: string): CloudReadDialReply {
    const hold = this.holds.get(workspaceId);
    return { open: false, ...(hold?.lost ? { again: Math.max(0, hold.until - this.now()) } : {}) };
  }

  private hold(workspaceId: string, reason: string, revision: string | undefined, status?: number): void {
    const now = this.now();
    if (status === 404 && !this.granted) {
      this.notFound.add(workspaceId);
      if (this.notFound.size >= 2) {
        this.routeMissingUntil = now + LONG_HOLD_MS;
        this.deps.log(`hold all reason=${reason} ms=${LONG_HOLD_MS}`);
        return;
      }
    }
    const previous = this.holds.get(workspaceId);
    const untilChanged = reason === "direct_reads_unavailable" || reason === "worker_update_required" || reason === "cloud_workspace_not_running";
    const failures = (previous?.failures ?? 0) + 1;
    const long = status === 404 || untilChanged || reason === "protocol";
    const lost = !!this.deps.design && !long && (status === undefined || status >= 500);
    const ms = long ? LONG_HOLD_MS
      : lost ? Math.min(reason === "error" ? OFFLINE_MAX_HOLD_MS : DESIGN_MAX_HOLD_MS, DESIGN_FIRST_HOLD_MS * 2 ** (failures - 1))
      : Math.min(MAX_HOLD_MS, FIRST_HOLD_MS * 2 ** (failures - 1));
    this.holds.set(workspaceId, { until: now + ms, revision, untilChanged, failures, lost });
    this.deps.log(`hold ws=${workspaceId.slice(0, 8)} reason=${reason} ms=${ms}`);
  }

  private async connect(link: Link): Promise<CloudReadDialReply> {
    let socket: ReadSocket | undefined, timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<"timeout">(resolve => { timer = setTimeout(() => resolve("timeout"), DIAL_BUDGET_MS); });
    const attempt = (async (): Promise<{ instanceId: string } | { reason: string; status?: number }> => {
      let grant: DirectGrantLifeReply;
      try { grant = await this.deps.grant(link.workspaceId); }
      catch (error) { const refusal = grantRefusal(error); this.countGrantRefused(refusal.code); return { reason: refusal.code, status: refusal.status }; }
      this.passed(); this.countGrant();
      if (link.ended) return { reason: "ended" };
      const url = new URL(grant.url); url.protocol = "wss:"; url.pathname = this.deps.design ? DESIGN_BRIDGE_PATH : READ_BRIDGE_PATH;
      link.grantedAt = this.now(); link.deadlineAt = link.grantedAt + grantLife(grant);
      const opened = this.deps.dial(url.toString(), this.deps.design ? DESIGN_BRIDGE_PROTOCOL : READ_BRIDGE_PROTOCOL, { Cookie: `_port_auth=${grant.portAuth}`, "X-Zeros-Worker-Auth": grant.grant });
      socket = opened;
      return new Promise(resolve => {
        opened.on("message", (data, binary) => {
          if (binary || link.instanceId) return;
          const ready = readyFrame(String(data), this.deps.design);
          if (this.deps.design && !ready) { resolve({ reason: "protocol" }); return; }
          if (ready) { link.instanceId = ready.instanceId; link.github = ready.github; link.preview = ready.preview; link.canvas = ready.canvas; link.sheets = ready.sheets; link.layers = ready.layers; link.layout = ready.layout; link.tools = ready.tools; link.board = ready.board; link.interaction = ready.interaction; link.editing = ready.editing; link.liveApp = ready.liveApp;
            if (ready.engine) link.engine = ready.engine;
            resolve({ instanceId: ready.instanceId }); }
        });
        opened.on("error", () => resolve({ reason: "dial_failed" }));
        opened.on("close", code => resolve({ reason: code === 4003 ? "protocol" : "dial_failed" }));
      });
    })();
    const result = await Promise.race([attempt, budget]);
    clearTimeout(timer);
    if (result === "timeout" || "reason" in result || link.ended || this.links.get(link.workspaceId) !== link) {
      socket?.terminate();
      link.instanceId = undefined;
      if (this.links.get(link.workspaceId) === link) this.links.delete(link.workspaceId);
      if (!link.ended) {
        const failed = result === "timeout" ? { reason: "dial_timeout" } : "reason" in result ? result : { reason: "ended" };
        if (failed.reason !== "ended") this.hold(link.workspaceId, failed.reason, link.revision, "status" in failed ? failed.status : undefined);
      }
      link.ended = true;
      return this.refused(link.workspaceId);
    }
    // A Design socket that breaks before the VM answered anything goes on counting.
    const hold = this.deps.design && this.holds.get(link.workspaceId);
    if (hold) this.holds.set(link.workspaceId, { ...hold, until: 0 }); else this.holds.delete(link.workspaceId);
    this.attach(link, socket!);
    return { open: true, instanceId: result.instanceId, ...(link.engine ? { engine: link.engine } : {}) };
  }

  private attach(link: Link, socket: ReadSocket): void {
    link.socket = socket;
    socket.on("message", (data, binary) => { if (!binary && link.socket === socket) this.receive(link, String(data)); });
    socket.on("close", code => { if (link.socket === socket) this.closed(link, code); });
    socket.on("pong", () => {
      if (link.socket !== socket) return;
      clearTimeout(link.probe); link.probe = undefined;
      link.lastPong = this.now();
      this.watchStall(link);
    });
    link.renewNextAt = renewAt(link);
    this.armRenew(link);
    this.armDeadline(link);
  }

  private receive(link: Link, raw: string): void {
    let frame: Record<string, unknown>;
    try { frame = JSON.parse(raw); } catch { return; }
    if (!frame || typeof frame !== "object") return;
    if (frame.type === "ENGINE_READY") {
      if (this.deps.design) { this.end(link, undefined); return; }
      const ready = readyFrame(raw);
      if (ready) { link.instanceId = ready.instanceId; link.github = ready.github; link.preview = ready.preview; link.canvas = ready.canvas; link.sheets = ready.sheets; link.layers = ready.layers; link.layout = ready.layout; link.tools = ready.tools; link.board = ready.board; link.interaction = ready.interaction; link.editing = ready.editing; link.liveApp = ready.liveApp; }
      return;
    }
    if (frame.type === "CONNECTION_REJECTED") {
      this.hold(link.workspaceId, "protocol", link.revision);
      link.socket?.close(1000);
      return;
    }
    if (frame.type !== "WORKSPACE_RESPONSE" && frame.type !== "WORKSPACE_ERROR" &&
        !(link.engine && (frame.type === "DESIGN_ENGINE_RESPONSE" || frame.type === "DESIGN_ENGINE_ERROR"))) return;
    const id = frame.requestId;
    if (typeof id !== "string" || !link.pending.has(id)) return;
    if (this.holds.get(link.workspaceId)?.until === 0) this.holds.delete(link.workspaceId);
    this.bump();
    if (frame.type === "WORKSPACE_ERROR" && frame.code === DIRECT_READ_REFUSED_CODE) { this.census.refused++; this.settle(link, id, { relay: "refused" }); }
    else { this.census.direct++; this.settle(link, id, { frame }); }
  }

  /** Deliver one request's outcome once; a retired socket ends with its last request. */
  private settle(link: Link, id: string, reply: CloudReadRequestReply): void {
    const resolve = link.pending.get(id);
    if (!resolve) return;
    link.pending.delete(id); link.sentAt.delete(id);
    this.byRequest.delete(requestKey(link.workspaceId, id));
    resolve(reply);
    if (link.pending.size) return;
    clearTimeout(link.stall); link.stall = undefined;
    if (link.retired) this.end(link, undefined);
  }

  /** About to expire with no renewal coming: no longer the workspace's socket, so the next dial opens a fresh one. */
  private retire(link: Link): void {
    if (this.links.get(link.workspaceId) === link) this.links.delete(link.workspaceId);
    link.retired = true;
    this.retiredLinks.add(link);
    if (!link.pending.size) this.end(link, undefined);
  }

  private armDeadline(link: Link): void {
    clearTimeout(link.deadline);
    link.deadline = setTimeout(() => {
      link.deadline = undefined;
      const socket = link.socket;
      if (!socket) return;
      this.deps.log(`deadline_passed ws=${link.workspaceId.slice(0, 8)}`);
      socket.terminate();
      this.closed(link, DEADLINE_CLOSE);
    }, Math.max(0, link.deadlineAt + DEADLINE_GRACE_MS - this.now()));
    link.deadline.unref?.();
  }

  /** Renew when under RENEW_UNDER_MS of the socket's life remains, at most once per renewEveryMs, and only after a
   * kept request since the newest grant; an idle socket is left
   * to close at its deadline (4001). A refused renewal is retried on RENEW_RETRY_MS, never once per read. */
  private armRenew(link: Link): void {
    clearTimeout(link.renewTimer);
    link.renewTimer = setTimeout(() => { link.renewTimer = undefined; this.maybeRenew(link); }, Math.max(0, link.renewNextAt - this.now()));
    link.renewTimer.unref?.();
  }
  private maybeRenew(link: Link): void {
    const socket = link.socket;
    if (!socket || link.ended || link.retired || link.renewing || link.renewGaveUp || !link.requested || this.now() < link.renewNextAt) return;
    // A completed Design request must never cause a later background grant transaction.
    // A new request re-enters here after it joins the pending set.
    if (this.deps.design && !link.pending.size) return;
    link.renewing = true; link.requested = false;
    void this.deps.grant(link.workspaceId).then(next => {
      this.passed(); this.countGrant();
      link.renewing = false;
      if (link.socket !== socket || socket.readyState !== 1) return;
      socket.send(JSON.stringify({ t: "renew", grant: next.grant }));
      link.grantedAt = this.now(); link.deadlineAt = link.grantedAt + grantLife(next); link.renewFailures = 0;
      link.renewNextAt = renewAt(link);
      this.holds.delete(link.workspaceId);
      this.armRenew(link);
      this.armDeadline(link);
    }, error => {
      link.renewing = false;
      const refusal = grantRefusal(error);
      this.countGrantRefused(refusal.code);
      if (link.socket !== socket) return;
      // The reads since the last grant still want one.
      link.requested = true;
      const retry = PERMANENT_RENEWAL_REFUSALS.has(refusal.code) || refusal.status === 404 || refusal.status === 401
        ? undefined : RENEW_RETRY_MS[link.renewFailures];
      link.renewFailures++;
      if (retry === undefined) {
        // The socket closes at its deadline; the next dial waits out this refusal.
        link.renewGaveUp = true;
        this.hold(link.workspaceId, refusal.code, link.revision, refusal.status);
        return;
      }
      link.renewNextAt = this.now() + retry;
      this.armRenew(link);
    });
  }

  /** A grant passed: the read route exists, so a later 404 is one workspace's. */
  private passed(): void { this.granted = true; this.notFound.clear(); }

  /** Measured from the oldest unanswered request or the last pong, whichever is later: a slow read on a live socket
   * is pinged once per STALL_MS, not once per round trip. */
  private stallFrom(link: Link): number { return Math.max(Math.min(...link.sentAt.values()), link.lastPong); }
  private watchStall(link: Link): void {
    if (link.stall || link.probe || !link.pending.size) return;
    link.stall = setTimeout(() => {
      link.stall = undefined;
      const socket = link.socket;
      if (!socket || !link.pending.size) return;
      if (this.now() - this.stallFrom(link) < STALL_MS) { this.watchStall(link); return; }
      this.probe(link);
    }, Math.max(0, this.stallFrom(link) + STALL_MS - this.now()));
    link.stall.unref?.();
  }
  /** Ping once; no pong in PROBE_TIMEOUT_MS ends the socket. It runs to its end even when the reads that started it are
   * answered or cancelled, so a socket that went silent is never handed back as open. A pong waits behind the reply
   * already on its way, so on a slow line arriving bytes give it another PROBE_TIMEOUT_MS. */
  private probe(link: Link): void {
    const socket = link.socket;
    if (!socket?.ping || link.probe) return;
    let received = socket.received?.() ?? 0;
    const wait = () => {
      link.probe = setTimeout(() => {
        link.probe = undefined;
        if (link.socket !== socket) return;
        const now = socket.received?.() ?? 0;
        if (now > received) { received = now; wait(); return; }
        this.deps.log(`probe_timeout ws=${link.workspaceId.slice(0, 8)}`);
        socket.terminate();
        this.closed(link, PROBE_TIMEOUT_CLOSE);
      }, PROBE_TIMEOUT_MS);
      link.probe.unref?.();
    };
    wait();
    try { socket.ping(); } catch { /* Closing already: its close event resends. */ }
  }

  private closed(link: Link, code: number | undefined): void {
    this.bump();
    const name = String(code ?? 1005);
    this.census.closes[name] = (this.census.closes[name] ?? 0) + 1;
    // 4001 is an idle socket at its deadline, 1001 a stopping worker and DEADLINE_CLOSE the same deadline whose close
    // never arrived: none is a failure. A retired socket's close says nothing about its successor.
    if (link.retired) { /* no hold */ }
    else if (code === 4003) this.hold(link.workspaceId, "protocol", link.revision);
    else if (code !== 4001 && code !== 1001 && code !== 1000 && code !== DEADLINE_CLOSE) this.hold(link.workspaceId, "closed", link.revision);
    this.end(link, code);
  }

  private end(link: Link, code: number | undefined): void {
    if (link.ended && !link.socket) return;
    link.ended = true;
    this.retiredLinks.delete(link);
    clearTimeout(link.renewTimer); clearTimeout(link.deadline); clearTimeout(link.stall); clearTimeout(link.probe);
    link.renewTimer = undefined; link.deadline = undefined; link.stall = undefined; link.probe = undefined;
    const socket = link.socket;
    link.socket = undefined; link.instanceId = undefined; link.github = false;
    if (socket && code === undefined && socket.readyState < 2) socket.close(1000);
    const current = this.links.get(link.workspaceId) === link;
    if (current) this.links.delete(link.workspaceId);
    const pending = [...link.pending.values()];
    for (const id of link.pending.keys()) this.byRequest.delete(requestKey(link.workspaceId, id));
    link.pending.clear(); link.sentAt.clear();
    for (const resolve of pending) resolve({ relay: "closed" });
    if (socket && current) this.deps.closed(link.workspaceId);
  }

  private countGrant(): void { this.bump(); this.census.grants++; }
  private countGrantRefused(code: string): void {
    this.bump(); this.census.grantRefused[code] = (this.census.grantRefused[code] ?? 0) + 1;
  }
  private bump(): void {
    if (this.censusTimer) return;
    this.censusTimer = setInterval(() => { if (!this.flushCensus()) { clearInterval(this.censusTimer); this.censusTimer = undefined; } }, CENSUS_MS);
    this.censusTimer.unref?.();
  }
  /** One line for the minute just ended; false when nothing happened in it. */
  private flushCensus(): boolean {
    const census = this.census;
    this.census = emptyCensus();
    if (!census.direct && !census.relay && !census.refused && !census.grants && !census.github && !Object.keys(census.grantRefused).length &&
      !Object.keys(census.closes).length && !Object.keys(census.hops).length) return false;
    const list = (counts: Record<string, number>) => Object.entries(counts).map(([name, count]) => `${name}:${count}`).join(",") || "-";
    const hops = HOPS.flatMap(name => {
      const held = census.hops[name];
      return held ? [`${name}:${held.count}/${Math.round(held.total / held.count)}/${Math.round(held.max)}`] : [];
    }).join(",");
    this.deps.log(`direct=${census.direct} relay=${census.relay} refused=${census.refused} grants=${census.grants} ` +
      `grant_refused=${list(census.grantRefused)} closes=${list(census.closes)}${census.github ? ` github=${census.github}` : ""}` +
      (hops ? ` hops=${hops}` : ""));
    return true;
  }
}

/** The hops of a cloud PR read, in order: the VM's GitHub read (`vm` answered, `vm_miss` refused or silent), then on
 * this Mac the control-plane workspace document read and the GitHub query. */
export type CloudPrHop = "vm" | "vm_miss" | "document" | "github";
const HOPS: readonly CloudPrHop[] = ["vm", "vm_miss", "document", "github"];

/** Renewal refusals that will not pass on a retry. */
const PERMANENT_RENEWAL_REFUSALS: ReadonlySet<string> = new Set(["direct_reads_unavailable", "worker_update_required",
  "cloud_workspace_not_running", "session_revoked", "device_registration_changed"]);
const requestKey = (workspaceId: string, id: string) => `${workspaceId}\u0000${id}`;

/** `github`: PR reads the VM answered (also counted in `direct`); `hops`: milliseconds per cloud PR read hop. */
interface Census { direct: number; relay: number; refused: number; grants: number; github: number; grantRefused: Record<string, number>;
  closes: Record<string, number>; hops: Partial<Record<CloudPrHop, { count: number; total: number; max: number }>> }
function emptyCensus(): Census { return { direct: 0, relay: 0, refused: 0, grants: 0, github: 0, grantRefused: {}, closes: {}, hops: {} }; }

/** The grant route's refusal as a closed name (its error code, else its HTTP status) and status. */
function grantRefusal(error: unknown): { code: string; status?: number } {
  const refusal = error as { status?: unknown; code?: unknown } | null;
  const status = typeof refusal?.status === "number" ? refusal.status : undefined;
  const code = typeof refusal?.code === "string" && CODE.test(refusal.code) ? refusal.code : status !== undefined ? String(status) : "error";
  return { code, ...(status !== undefined ? { status } : {}) };
}

/** A Design socket's desktop Design capabilities, when its VM serves the desktop Design engine. */
function designEngine(features: unknown[]): { engine?: string[] } {
  if (!features.includes(DESIGN_ENGINE_FEATURE)) return {};
  const parsed = designEngineCapabilitiesSchema.safeParse(features.filter(feature => typeof feature === "string" && feature.startsWith("design.")));
  return parsed.success ? { engine: parsed.data } : {};
}

function readyFrame(raw: string, design = false): { instanceId: string; github: boolean; preview: boolean; canvas: boolean; sheets: boolean; layers: boolean; layout: boolean; board: boolean; interaction: boolean; editing: boolean; liveApp: boolean; tools: boolean | 2 | 3; engine?: string[] } | undefined {
  try {
    const frame = JSON.parse(raw) as { type?: unknown; instanceId?: unknown; capabilities?: unknown };
    if (frame?.type !== "ENGINE_READY" || typeof frame.instanceId !== "string" || !frame.instanceId) return undefined;
    if (design && (!Array.isArray(frame.capabilities) || !frame.capabilities.includes(DIRECT_DESIGN_FEATURE))) return undefined;
    const features = Array.isArray(frame.capabilities) ? frame.capabilities : [];
    return { instanceId: frame.instanceId, canvas: features.includes(DESIGN_CANVAS_FEATURE),
      editing: features.includes(DESIGN_EDIT_FEATURE),
      liveApp: features.includes(DESIGN_APP_FEATURE),
      interaction: features.includes(DESIGN_INTERACTION_FEATURE),
      board: features.includes(DESIGN_BOARD_FEATURE), tools: features.includes(DESIGN_STRUCTURE_FEATURE) ? 3 : features.includes(DESIGN_COMPACT_TOOLS_FEATURE) ? 2 : features.includes(DESIGN_TOOLS_FEATURE), layout: features.includes(DESIGN_LAYOUT_FEATURE), layers: features.includes(DESIGN_LAYER_FEATURE), sheets: features.includes(DESIGN_SHEET_FEATURE), preview: features.includes(DESIGN_PREVIEW_FEATURE),
      github: features.includes(DIRECT_GITHUB_CAPABILITY), ...(design ? designEngine(features) : {}) };
  } catch { return undefined; }
}
