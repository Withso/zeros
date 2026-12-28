// ──────────────────────────────────────────────────────────
// Cursor host client — engine-side driver for the Node @cursor/sdk subprocess
// ──────────────────────────────────────────────────────────
//
// The engine runs under bun, where @cursor/sdk's agent-run streaming is broken:
// it rides @connectrpc/connect-node → node:http2, and bun's node:http2 + TLS
// compat layer can't reliably connect to api2.cursor.sh (cert SAN mis-parse +
// flaky ALPN — see cursor-host.cjs for the full story). So instead of loading
// @cursor/sdk in-process, the engine spawns a tiny **Node** subprocess
// (cursor-host.cjs) that owns the SDK and talks to it over stdio with a
// newline-delimited JSON protocol.
//
// This module is the bun-side half. It exposes `getCursorHostModule()`, which
// returns an object shaped exactly like the slice of @cursor/sdk the adapter
// uses (CursorSdkModule) — Agent.create/resume/list, Cursor.models.list,
// localStore.open — but every call is proxied to the host subprocess.
// Because the adapter already programs against those structural interfaces, the
// adapter's logic (model resolution, classify, translator, retry) is unchanged:
// only the transport for the raw SDK calls moved out of process.
//
// Production sessions use one host per prepared execution boundary, so SDK
// tools, local MCP, plugins and shell descendants share its process lifecycle
// and any selected kernel policy. A shared
// host remains only for non-session probes and legacy direct-adapter tests.
//
// Runtime resolution reuses the PTY host's (set by apps/desktop/electron/sidecar.ts; both
// hosts just need a real Node, not bun):
//   - ZEROS_PTY_HOST_RUNTIME           binary that runs the host (the Electron
//                                      app binary, run as Node) — else `node`.
//   - ZEROS_PTY_HOST_RUNTIME_ELECTRON  "1" ⇒ add ELECTRON_RUN_AS_NODE=1.
//   - ZEROS_CURSOR_HOST_SCRIPT         absolute path to cursor-host.cjs — else
//                                      the sibling .cjs (source mode).
//   - ZEROS_CURSOR_SDK_ENTRY           absolute @cursor/sdk entry, forwarded to
//                                      the host (read there) — else "@cursor/sdk".
// A remote host names every one of these files itself (CursorHostFiles), so
// none is found through the environment, beside a bundle or on a PATH.
// ──────────────────────────────────────────────────────────

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { privateStartDirectory } from "../../../../env/private-directory";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  preserveAmbientConfigRoots,
  stripEngineAuthorityEnv,
} from "../../shared/config-isolation";
import type {
  BoundaryProcess,
  PreparedBoundary,
} from "../../../containment/types";
import { localAgentCpuPriority } from "../../../containment/agent-cpu-priority";
import type {
  CursorSdkModule,
  SdkAgent,
  SdkRun,
  CursorLocalStore,
  CursorModelListItem,
  CursorNativeCallOptions,
  CursorSdkSendOptions,
  CursorAgentUsage,
  CursorLocalSendCallbacks,
  CursorMcpElicitation,
  CursorMcpElicitationAction,
  CursorToolApprovalRequest,
} from "../adapter";
import { CURSOR_TOOL_APPROVAL_UNANSWERED, type CursorToolApprovalDecision } from "@zeros/protocol/cursor-tool-approval";

/** A reconstructed SDK error carrying the fields the adapter's classifier
 *  keys on (status / name / code), rebuilt from the host's JSON serialization
 *  so auth / rate-limit / session-expired detection survives the boundary. */
export interface SerializedHostError {
  message?: string;
  name?: string;
  status?: number;
  code?: string;
  isRetryable?: boolean;
  retryAfterMs?: number;
  rateLimit?: { limit?: number; remaining?: number; reset?: number };
  servers?: Array<{ name: string; reason?: string; message?: string }>;
}

/** `code` stamped on the rejection when the host process dies UNEXPECTEDLY
 *  (crash/kill — no `fatal` line). The classifier routes it to
 *  `transport-closed` (RECOVERABLE): the next call lazily respawns the host,
 *  so the renderer's silent rebuild+resend is the right response, not a hard
 *  error toast. A `fatal`-preceded death (e.g. @cursor/sdk failed to load)
 *  and a spawn failure stay untagged — a respawn would fail identically, so
 *  those remain terminal. */
export const CURSOR_HOST_EXITED_CODE = "CURSOR_HOST_EXITED";

/** `code` stamped when the crash-loop guard trips (MAX_CONSECUTIVE_EARLY_DEATHS
 *  boot crashes in a row). TERMINAL, but distinctly tagged so the classifier
 *  can attach `failure.advice` — the toast layer suppresses technical message
 *  detail, and advice is the only channel that still reaches the user. */
export const CURSOR_HOST_CRASH_LOOP_CODE = "CURSOR_HOST_CRASH_LOOP";

/** The user-facing fix instructions for a crash-looping host. Single source —
 *  embedded in the rejection message (logs) AND carried as `failure.advice`
 *  (toast description) by classifyCursorSdkError. */
export const CURSOR_HOST_CRASH_LOOP_ADVICE =
  "The Cursor SDK host keeps crashing at startup. Check [cursor-host] lines " +
  "in the engine log, reinstall the app/dependencies, or point " +
  "ZEROS_PTY_HOST_RUNTIME at a working Node.";

// ── Crash-loop guard ──────────────────────────────────────
// A host that dies EARLY (before its `ready` line, or within this window of
// spawn) is probably crash-looping (broken install, incompatible runtime) —
// respawning it on every message would machine-gun subprocesses forever.
/** Deaths within this many ms of spawn count as "early" (boot crashes). */
const EARLY_DEATH_WINDOW_MS = 5_000;
/** After this many CONSECUTIVE early deaths, rejections turn TERMINAL
 *  (CRASH_LOOP tag, not the recoverable EXITED tag) so the renderer stops
 *  silently retrying into a dead host and the user sees the actionable
 *  advice (failure.advice → toast description) instead. */
const MAX_CONSECUTIVE_EARLY_DEATHS = 3;
/** Exponential respawn hold-off after repeated early deaths (2nd: 1s,
 *  3rd: 2s, …, capped). Requests during the hold-off fail fast without
 *  spawning. A single early death gets NO hold-off — the renderer's one
 *  silent retry should still heal a one-off boot blip seamlessly. */
const RESPAWN_BACKOFF_BASE_MS = 1_000;
const RESPAWN_BACKOFF_CAP_MS = 30_000;
/** Ceiling on run.msg events buffered for a consumer that stopped iterating —
 *  see AsyncMsgQueue.push. */
const MAX_QUEUED_MSGS = 10_000;
/** Ceiling for a partial (un-newline-terminated) protocol line — see onLine. */
const MAX_PARTIAL_LINE_CHARS = 32 * 1024 * 1024;
/** A control-plane reply (create/resume/list/send/store) should arrive well
 * before a model turn completes. Bound it independently so a lost NDJSON
 * response or wedged HTTP/2 CONNECT cannot leave session admission in
 * `warming` forever. `run.wait` explicitly opts out because it spans the
 * user-visible model turn and is cancelled by the owning prompt lifecycle. */
const CONTROL_REQUEST_TIMEOUT_MS = 30_000;

type HostRunQueueItem =
  | { zerosCursorHostEvent: "message"; value: unknown }
  | { zerosCursorHostEvent: "delta"; value: unknown }
  | { zerosCursorHostEvent: "step"; value: unknown };

export function toHostError(e: SerializedHostError | undefined): Error {
  const err = new Error(e?.message ?? "cursor host error") as Error & {
    status?: number;
    code?: string;
  };
  if (e?.name) err.name = e.name;
  if (typeof e?.status === "number") err.status = e.status;
  if (e?.code != null) err.code = e.code;
  // Rate-limit and blocked-server details the host extracted from the SDK's
  // typed error; the provider-error normalizer reads them by name.
  const detail = err as Error & Pick<SerializedHostError, "isRetryable" | "retryAfterMs" | "rateLimit" | "servers">;
  if (typeof e?.isRetryable === "boolean") detail.isRetryable = e.isRetryable;
  if (typeof e?.retryAfterMs === "number") detail.retryAfterMs = e.retryAfterMs;
  if (e?.rateLimit && typeof e.rateLimit === "object") detail.rateLimit = { ...e.rateLimit };
  if (Array.isArray(e?.servers)) detail.servers = e.servers.map((server) => ({ ...server }));
  return err;
}

/** Single-consumer async queue fed by the host's `run.msg` events. The
 *  adapter iterates `run.stream()` exactly once, so a one-consumer queue is
 *  sufficient. push() appends + wakes; the iterator drains the buffer, then
 *  throws on failure, returns on end, else awaits the next wake. */
export class AsyncMsgQueue<T = unknown> {
  private buffer: T[] = [];
  private resolveNext: (() => void) | null = null;
  private ended = false;
  private failure: unknown = null;

  push(msg: T): void {
    if (this.ended || this.failure !== null) return;
    // The consumer (one adapter turn) normally drains as fast as the host
    // produces; a backlog this deep means the turn stopped iterating (retry
    // `continue`, cancel, classified failure) while the host keeps streaming.
    // Fail the stream instead of buffering decoded messages without bound.
    if (this.buffer.length >= MAX_QUEUED_MSGS) {
      this.fail(
        new Error(
          `cursor run stream backlog exceeded ${MAX_QUEUED_MSGS} messages with no consumer`,
        ),
      );
      this.buffer = [];
      return;
    }
    this.buffer.push(msg);
    this.wake();
  }
  end(): void {
    this.ended = true;
    this.wake();
  }
  fail(err: unknown): void {
    if (this.ended) return;
    this.failure = err ?? new Error("cursor run stream error");
    this.wake();
  }
  private wake(): void {
    const r = this.resolveNext;
    this.resolveNext = null;
    if (r) r();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T, void> {
    for (;;) {
      while (this.buffer.length > 0) yield this.buffer.shift() as T;
      if (this.failure !== null) throw this.failure;
      if (this.ended) return;
      await new Promise<void>((resolve) => {
        this.resolveNext = resolve;
      });
    }
  }
}

/** Minimal stdio transport the client drives. Abstracted so unit tests can
 *  inject an in-memory fake instead of a real subprocess. */
export interface HostTransport {
  send(line: string, onWrite?: (error?: Error | null) => void): void;
  onLine(cb: (line: string) => void): void;
  onExit(cb: () => void): void;
  dispose(): void | Promise<void>;
  /** The process everything this host starts runs below. */
  pid?: number;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
  timer?: ReturnType<typeof setTimeout>;
  sendingRun?: string;
  arm?: () => void;
}

function clearPendingTimer(pending: Pending): void {
  if (pending.timer) clearTimeout(pending.timer);
  pending.timer = undefined;
}

/** Drives one Cursor host subprocess: correlates request/response, routes run
 *  stream events to per-run queues, and surfaces host death cleanly. */
export class CursorHostClient {
  private transport: HostTransport | null = null;
  private buf = "";
  private nextReqId = 1;
  private nextRunId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly queues = new Map<string, AsyncMsgQueue<HostRunQueueItem>>();
  /** Callback-shaped local send options, keyed by run. Delivered outside the
   *  stream queue: an elicitation blocks the SDK until it is answered. */
  private readonly runCallbacks = new Map<string, CursorLocalSendCallbacks>();
  /** Tool approvals the person has not answered yet; the host withdraws one
   *  when its run is cancelled or ends. */
  private readonly toolApprovals = new Map<string, { runId: string; controller: AbortController }>();
  private readonly hostCalls = new Map<string, { runId: string; controller: AbortController }>();
  /** Captured from a `fatal` line so the rejection that follows host death can
   *  explain WHY (e.g. @cursor/sdk couldn't load) instead of "host exited". */
  private fatalMessage: string | null = null;
  private spawnFailed = false;
  /** Crash-loop accounting: consecutive deaths that happened before the host
   *  proved healthy (`ready` seen AND ≥ EARLY_DEATH_WINDOW_MS uptime). A
   *  healthy death resets it. */
  private consecutiveEarlyDeaths = 0;
  /** Respawn hold-off deadline (ms epoch). While in the future, requests fail
   *  fast instead of spawning. */
  private respawnBlockedUntil = 0;
  private sawReady = false;
  private spawnedAt = 0;

  /** @param spawnTransport returns a fresh transport, or null when the host
   *  can't be located/spawned (→ requests fail with an actionable error). */
  constructor(private readonly spawnTransport: () => HostTransport | null) {}

  private ensure(): boolean {
    if (this.transport) return true;
    // Crash-loop hold-off: don't machine-gun respawns for a host that keeps
    // dying at boot. request() shapes the rejection (recoverable vs terminal).
    if (Date.now() < this.respawnBlockedUntil) {
      this.spawnFailed = false;
      return false;
    }
    this.fatalMessage = null;
    const t = this.spawnTransport();
    if (!t) {
      this.spawnFailed = true;
      return false;
    }
    this.spawnFailed = false;
    this.sawReady = false;
    this.spawnedAt = Date.now();
    this.transport = t;
    this.buf = "";
    t.onLine((line) => {if(this.transport===t)this.onLine(line);});
    t.onExit(() => {if(this.transport===t)this.onExit();});
    return true;
  }

  private onLine(chunk: string): void {
    // `chunk` is a raw stdout slice, NOT a whole line — chunks may arrive
    // coalesced (several lines) OR split mid-line (a line larger than the pipe
    // buffer, or under load). Append raw and let the loop below extract only
    // complete newline-terminated lines, leaving any trailing partial in
    // `this.buf` for the next chunk. Appending a `\n` here would force-terminate
    // a split line, so both halves fail JSON.parse and the message is dropped —
    // a lost `res` hangs a request forever, a lost `run.streamEnd` hangs the
    // stream. (Mirrors cursor-host.cjs's own stdin parser.)
    this.buf += chunk;
    let nl = this.buf.indexOf("\n");
    while (nl !== -1) {
      const one = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      if (one.length > 0) this.dispatch(one);
      nl = this.buf.indexOf("\n");
    }
    // A newline never arriving (host wedged mid-write, garbage on stdout)
    // would grow this partial-line buffer without bound. Legit protocol lines
    // sit far below this cap; past it the line is already unparseable — drop
    // it rather than let the engine's memory follow a broken host.
    if (this.buf.length > MAX_PARTIAL_LINE_CHARS) {
      console.error(
        `[cursor-host] dropped ${this.buf.length}-char partial protocol line (no newline)`,
      );
      this.buf = "";
    }
  }

  private dispatch(line: string): void {
    let m: Record<string, unknown> | null = null;
    try {
      m = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!m || typeof m.k !== "string") return;
    switch (m.k) {
      case "ready":
        // Ready-line gate for the crash-loop guard: the host booted far
        // enough to load @cursor/sdk. A death before this line is always an
        // "early" (boot) crash regardless of timing.
        this.sawReady = true;
        return;
      case "fatal":
        this.fatalMessage = typeof m.message === "string" ? m.message : null;
        if (this.fatalMessage)
          console.error(`[cursor-host] fatal: ${this.fatalMessage}`);
        return;
      case "res": {
        const id = typeof m.id === "number" ? m.id : Number(m.id);
        const p = this.pending.get(id);
        if (!p) return;
        this.pending.delete(id);
        clearPendingTimer(p);
        if (m.ok) p.resolve(m.result);
        else p.reject(toHostError(m.error as SerializedHostError | undefined));
        return;
      }
      case "ev": {
        const runId = typeof m.runId === "string" ? m.runId : String(m.runId);
        if (m.ev === "run.connection" || m.ev === "run.elicitation" || m.ev === "run.toolApproval" || m.ev === "run.toolApprovalSettled" || m.ev === "run.hostCall" || m.ev === "run.hostCallStopped") {
          this.runCallback(runId, m);
          return;
        }
        const q = this.queues.get(runId);
        if (!q) return;
        if (m.ev === "run.msg") {
          q.push({ zerosCursorHostEvent: "message", value: m.msg });
        } else if (m.ev === "run.delta") {
          q.push({ zerosCursorHostEvent: "delta", value: m.update });
        } else if (m.ev === "run.step") {
          q.push({ zerosCursorHostEvent: "step", value: m.step });
        } else if (m.ev === "run.streamEnd") {
          q.end();
          this.queues.delete(runId);
        } else if (m.ev === "run.streamError") {
          q.fail(toHostError(m.error as SerializedHostError | undefined));
          this.queues.delete(runId);
        }
        return;
      }
      default:
        return;
    }
  }

  private runCallback(runId: string, m: Record<string, unknown>): void {
    const callbacks = this.runCallbacks.get(runId);
    if (m.ev === "run.connection") {
      if (m.state !== "reconnecting" && m.state !== "connected") return;
      try {
        callbacks?.onConnectionStateChange?.({ state: m.state });
      } catch {
        /* observation is inert */
      }
      return;
    }
    if (m.ev === "run.hostCall" || m.ev === "run.hostCallStopped") {
      this.hostCall(runId, m, callbacks);
      return;
    }
    if (m.ev === "run.toolApproval" || m.ev === "run.toolApprovalSettled") {
      this.toolApproval(runId, m, callbacks);
      return;
    }
    const elicitationId = typeof m.elicitationId === "string" ? m.elicitationId : null;
    if (!elicitationId) return;
    const answer = (action: CursorMcpElicitationAction) =>
      void this.request("elicitation.respond", { elicitationId, action }).catch(() => {});
    const request = m.request as Partial<CursorMcpElicitation> | undefined;
    const handler = callbacks?.onMcpElicitation;
    if (!handler || !request || typeof request.url !== "string") {
      answer("decline");
      return;
    }
    void Promise.resolve()
      .then(() =>
        handler({
          serverName: String(request.serverName ?? ""),
          ...(typeof request.toolName === "string" ? { toolName: request.toolName } : {}),
          url: request.url!,
          host: String(request.host ?? ""),
          message: String(request.message ?? ""),
        }),
      )
      .then(
        (response) => answer(response?.action ?? "decline"),
        () => answer("decline"),
      );
  }

  private toolApproval(runId: string, m: Record<string, unknown>, callbacks: CursorLocalSendCallbacks | undefined): void {
    const approvalId = typeof m.approvalId === "string" ? m.approvalId : null;
    if (!approvalId) return;
    // The SDK can ask before send or resumeTurn returns its run handle.
    const sending = !callbacks?.hostTools && [...this.pending.values()].find(p => p.sendingRun === runId);
    const release = () => {
      if (!this.toolApprovals.delete(approvalId) || !sending) return;
      if (![...this.toolApprovals.values()].some(card => card.runId === runId)) sending.arm?.();
    };
    if (m.ev === "run.toolApprovalSettled") {
      this.toolApprovals.get(approvalId)?.controller.abort();
      release();
      return;
    }
    const answer = (decision: CursorToolApprovalDecision) => {
      release();
      void this.request("approval.respond", { approvalId, decision }).catch(() => {});
    };
    const rejected: CursorToolApprovalDecision = { kind: "rejected", reason: CURSOR_TOOL_APPROVAL_UNANSWERED };
    const handler = callbacks?.onToolApproval;
    const request = m.request;
    if (!handler || !request || typeof request !== "object" || Array.isArray(request)) {
      answer(rejected);
      return;
    }
    const controller = new AbortController();
    if (sending) clearPendingTimer(sending);
    this.toolApprovals.set(approvalId, { runId, controller });
    void Promise.resolve()
      .then(() => handler(request as CursorToolApprovalRequest, { signal: controller.signal }))
      .then(
        (decision) => answer(
          decision?.kind === "approved" ? { kind: "approved" }
            : decision?.kind === "rejected" && typeof decision.reason === "string" && decision.reason ? { kind: "rejected", reason: decision.reason }
              : rejected,
        ),
        () => answer(rejected),
      );
  }

  /** A host session's file or command tool, which this engine runs. */
  private hostCall(runId: string, m: Record<string, unknown>, callbacks: CursorLocalSendCallbacks | undefined): void {
    const { callId, call, args, toolCallId } = m;
    if (typeof callId !== "string") return;
    if (m.ev === "run.hostCallStopped") {
      this.hostCalls.get(callId)?.controller.abort();
      this.hostCalls.delete(callId);
      return;
    }
    const answer = (settled: { result: unknown } | { error: string }) => {
      this.hostCalls.delete(callId);
      void this.request("hostCall.respond", { callId, ...settled }).catch(() => {});
    };
    const run = callbacks?.hostTools?.run;
    if (!run || typeof call !== "string") return answer({ error: "Not available on this computer." });
    const controller = new AbortController();
    this.hostCalls.set(callId, { runId, controller });
    void Promise.resolve()
      .then(() => run(call, args, { signal: controller.signal, ...(typeof toolCallId === "string" ? { toolCallId } : {}) }))
      .then(result => answer({ result: result ?? null }), error => answer({ error: error instanceof Error ? error.message : "This tool failed." }));
  }

  private stopHostCalls(runId?: string): void {
    for (const [callId, pending] of this.hostCalls) {
      if (runId !== undefined && pending.runId !== runId) continue;
      this.hostCalls.delete(callId);
      pending.controller.abort();
    }
  }

  private withdrawToolApprovals(runId?: string): void {
    this.stopHostCalls(runId);
    for (const [approvalId, pending] of this.toolApprovals) {
      if (runId !== undefined && pending.runId !== runId) continue;
      this.toolApprovals.delete(approvalId);
      pending.controller.abort();
    }
  }

  /** The host vanished: reject every in-flight request and fail every live run
   *  stream, then reset so the next call respawns. */
  private onExit(): void {
    this.transport = null;
    this.buf = "";
    // Crash-loop accounting. A death before the ready line, or within the
    // early window of spawn, counts toward the loop; a death after a healthy
    // run resets it (a long-lived host crashing once is a blip, not a loop).
    const uptime = Date.now() - this.spawnedAt;
    const early = !this.sawReady || uptime < EARLY_DEATH_WINDOW_MS;
    if (early) {
      this.consecutiveEarlyDeaths += 1;
      // No hold-off on the FIRST early death (the renderer's one silent
      // retry heals a one-off blip); exponential from the second.
      this.respawnBlockedUntil =
        this.consecutiveEarlyDeaths >= 2
          ? Date.now() +
            Math.min(
              RESPAWN_BACKOFF_CAP_MS,
              RESPAWN_BACKOFF_BASE_MS * 2 ** (this.consecutiveEarlyDeaths - 2),
            )
          : 0;
    } else {
      this.consecutiveEarlyDeaths = 0;
      this.respawnBlockedUntil = 0;
    }
    const crashLooping =
      this.consecutiveEarlyDeaths >= MAX_CONSECUTIVE_EARLY_DEATHS;
    const fatal = this.fatalMessage;
    const reason =
      fatal ?? "the Cursor SDK host (Node subprocess) exited unexpectedly";
    const err = new Error(
      crashLooping
        ? `cursor host: ${reason} — and has now crashed ` +
            `${this.consecutiveEarlyDeaths} times in a row at boot. Respawn is ` +
            `held off; it will be retried automatically. ` +
            CURSOR_HOST_CRASH_LOOP_ADVICE
        : `cursor host: ${reason}`,
    ) as Error & { code?: string };
    // Unexpected death (no fatal line) → recoverable: the next call respawns
    // the host, so classifyCursorSdkError routes this to transport-closed and
    // the renderer silently rebuilds + resends instead of a hard error toast.
    // TERMINAL otherwise — but distinctly tagged: a crash-looping host gets
    // CRASH_LOOP (classifier attaches the user-facing advice; stop feeding
    // the silent-retry loop), while a fatal-preceded death (respawn fails
    // identically) stays untagged.
    if (crashLooping) err.code = CURSOR_HOST_CRASH_LOOP_CODE;
    else if (!fatal) err.code = CURSOR_HOST_EXITED_CODE;
    for (const p of this.pending.values()) {
      clearPendingTimer(p);
      p.reject(err);
    }
    this.pending.clear();
    for (const q of this.queues.values()) q.fail(err);
    this.queues.clear();
    this.runCallbacks.clear();
    this.withdrawToolApprovals();
  }

  request<T = unknown>(
    op: string,
    args: unknown,
    timeoutMs = CONTROL_REQUEST_TIMEOUT_MS,
    onWritten?: () => void,
  ): Promise<T> {
    if (!this.ensure()) {
      // Respawn hold-off (crash-loop guard): fail fast without spawning.
      // Below the loop threshold the rejection stays RECOVERABLE (a blip the
      // renderer may silently absorb); at the threshold it's TERMINAL with
      // the actionable message so the user isn't strung along. A death the
      // host itself declared fatal (this.fatalMessage — ensure() only clears
      // it when it actually spawns, so it still names the LAST death here) is
      // terminal at ANY count: a respawn would fail identically, so tagging
      // it recoverable would feed the silent-retry loop a known-broken host.
      const now = Date.now();
      if (!this.spawnFailed && now < this.respawnBlockedUntil) {
        const waitS = Math.max(
          1,
          Math.ceil((this.respawnBlockedUntil - now) / 1000),
        );
        const crashLooping =
          this.consecutiveEarlyDeaths >= MAX_CONSECUTIVE_EARLY_DEATHS;
        const fatal = this.fatalMessage;
        const err = new Error(
          `cursor host: ${fatal ?? "the Cursor SDK host"} — crashed ` +
            `${this.consecutiveEarlyDeaths} times in a row at boot — holding ` +
            `off respawn for ~${waitS}s.` +
            (crashLooping ? ` ${CURSOR_HOST_CRASH_LOOP_ADVICE}` : ""),
        ) as Error & { code?: string };
        if (crashLooping) err.code = CURSOR_HOST_CRASH_LOOP_CODE;
        else if (!fatal) err.code = CURSOR_HOST_EXITED_CODE;
        return Promise.reject(err);
      }
      return Promise.reject(
        new Error(
          "cursor host: couldn't start the Cursor SDK host (Node subprocess). " +
            "Cursor needs a Node runtime because the engine's bun runtime can't " +
            "establish the SDK's HTTP/2 connection. " +
            (this.spawnFailed
              ? "Set ZEROS_CURSOR_HOST_SCRIPT / ZEROS_PTY_HOST_RUNTIME, or run the packaged app."
              : ""),
        ),
      );
    }
    const transport = this.transport!;
    const id = this.nextReqId++;
    return new Promise<T>((resolve, reject) => {
      const pending: Pending = {
        resolve: resolve as (v: unknown) => void,
        reject,
      };
      this.pending.set(id, pending);
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        if (op === "agent.send" || op === "agent.resumeTurn") pending.sendingRun = (args as { runId: string }).runId;
        pending.arm = () => {
          if (this.pending.get(id) !== pending || pending.timer) return;
          pending.timer = setTimeout(() => {
            if (this.pending.get(id) !== pending) return;
            this.pending.delete(id);
            pending.timer = undefined;
            reject(
              new Error(
                `cursor host request ${op} timed out after ${timeoutMs}ms`,
              ),
            );
          }, timeoutMs);
        };
        pending.arm();
      }
      try {
        const line = JSON.stringify({ k: "req", id, op, args });
        if (onWritten) transport.send(line, error => {
          if (!error && this.transport === transport) {
            try { onWritten(); } catch { /* observation is inert */ }
          }
        });
        else transport.send(line);
      } catch (err) {
        this.pending.delete(id);
        clearPendingTimer(pending);
        reject(err);
      }
    });
  }

  get pid(): number | undefined { return this.transport?.pid; }

  idle(): boolean {
    return !!this.transport && !this.pending.size && !this.queues.size && !this.runCallbacks.size &&
      !this.toolApprovals.size && !this.hostCalls.size;
  }

  checkpoint(cwd: string, agentId: string, runId: string): Promise<string | null> {
    return this.request("store.checkpoint", { cwd, agentId, runId });
  }

  async dispose(): Promise<void> {
    const t = this.transport;
    this.transport = null;
    for (const p of this.pending.values()) {
      clearPendingTimer(p);
      p.reject(new Error("cursor host: disposed"));
    }
    this.pending.clear();
    for (const q of this.queues.values()) q.end();
    this.queues.clear();
    this.runCallbacks.clear();
    this.withdrawToolApprovals();
    if (t) await t.dispose();
  }

  // ── CursorSdkModule proxy ─────────────────────────────────

  private makeRun(
    runId: string,
    sdkRunId: string | null,
    queue: AsyncMsgQueue<HostRunQueueItem>,
    observers: Pick<CursorSdkSendOptions, "onDelta" | "onStep">,
  ): SdkRun {
    return {
      id: sdkRunId ?? undefined,
      stream: async function* () {
        for await (const item of queue) {
          if (item.zerosCursorHostEvent === "delta") {
            await observers.onDelta?.({ update: item.value });
          } else if (item.zerosCursorHostEvent === "step") {
            await observers.onStep?.({ step: item.value });
          } else {
            yield item.value;
          }
        }
      },
      wait: () =>
        this.request<Awaited<ReturnType<SdkRun["wait"]>> | null>(
          "run.wait",
          { runId },
          0,
        ).then((r) => r ?? undefined).finally(() => {
          this.runCallbacks.delete(runId);
          this.withdrawToolApprovals(runId);
        }),
      steer: (text) => this.request<"complete_delivered" | "revert_to_followup" | "queued">(
        "run.steer", { runId, text }, 0,
      ),
      cancel: async () => {
        this.runCallbacks.delete(runId);
        this.withdrawToolApprovals(runId);
        try {
          await this.request<void>("run.cancel", { runId });
        } finally {
          // Cancellation is a hard local ordering boundary. End/delete first
          // so provider callbacks already in flight cannot mutate a stopped
          // turn after the host acknowledges the abort.
          queue.end();
          this.queues.delete(runId);
        }
      },
    };
  }

  private makeAgent(agentId: string, handleId?: string): SdkAgent {
    const identity = { agentId, ...(handleId ? { handleId } : {}) };
    const send = this.sendRun(identity);
    return {
      agentId,
      summarize: async (): Promise<SdkRun> => {
        const runId = String(this.nextRunId++);
        const queue = new AsyncMsgQueue<HostRunQueueItem>();
        this.queues.set(runId, queue);
        try {
          const result = await this.request<{ sdkRunId: string | null }>("agent.summarize", { ...identity, runId });
          return this.makeRun(runId, result?.sdkRunId ?? null, queue, {});
        } catch (error) {
          this.queues.delete(runId);
          throw error;
        }
      },
      resumeTurn: (options?: Omit<CursorSdkSendOptions, "mode">, native?: CursorNativeCallOptions): Promise<SdkRun> =>
        send("agent.resumeTurn", undefined, options, native),
      send: (message: unknown, options?: CursorSdkSendOptions, native?: CursorNativeCallOptions): Promise<SdkRun> =>
        send("agent.send", message, options, native),
      getUsage: (options) =>
        this.request<CursorAgentUsage>("agent.getUsage", {
          ...identity,
          options: options ?? {},
        }),
      close: () => {
        // Fire-and-forget; swallow rejection (host may already be gone).
        void this.request("agent.close", identity).catch(() => {});
      },
    };
  }

  private sendRun(
    identity: { agentId: string; handleId?: string },
  ): (
    op: "agent.send" | "agent.resumeTurn",
    message: unknown,
    options?: CursorSdkSendOptions,
    native?: CursorNativeCallOptions,
  ) => Promise<SdkRun> {
    return async (op, message, options, native) => {
      // Assign the runId + register its stream queue BEFORE the request, so a
      // run.msg event can never arrive before its queue exists.
      const runId = String(this.nextRunId++);
      const queue = new AsyncMsgQueue<HostRunQueueItem>();
      this.queues.set(runId, queue);
      const { onDelta, onStep, onNativePromptStage, local, ...rest } = options ?? {};
      const { onConnectionStateChange, onMcpElicitation, onToolApproval, hostTools, ...wireLocal } = local ?? {};
      const wireOptions = local ? { ...rest, local: wireLocal } : rest;
      if (onConnectionStateChange || onMcpElicitation || onToolApproval || hostTools)
        this.runCallbacks.set(runId, { onConnectionStateChange, onMcpElicitation, onToolApproval, hostTools });
      const observe = (stage: "native_write" | "sdk_run_created") => {
        try { void Promise.resolve(onNativePromptStage?.(stage)).catch(() => {}); } catch { /* observation is inert */ }
      };
      try {
        const sending = this.request<{ sdkRunId: string | null }>(
          op,
          {
            ...identity,
            runId,
            ...(op === "agent.send" ? { message } : {}),
            options: wireOptions,
            ...(native ? { zerosLocalModelCatalog: native.localModelCatalog } : {}),
            observers: {
              delta: typeof onDelta === "function",
              step: typeof onStep === "function",
              ...(typeof onConnectionStateChange === "function" ? { connection: true } : {}),
              ...(typeof onMcpElicitation === "function" ? { elicitation: true } : {}),
              ...(typeof onToolApproval === "function" ? { toolApproval: true } : {}),
              ...(hostTools ? { hostTools: hostTools.offered } : {}),
            },
          },
          CONTROL_REQUEST_TIMEOUT_MS,
          onNativePromptStage ? () => observe("native_write") : undefined,
        );
        const transport = this.transport;
        const res = await sending;
        // The pinned host's successful agent.send response proves SDK run
        // creation, not executor/provider acceptance.
        if (onNativePromptStage && transport && this.transport === transport) observe("sdk_run_created");
        return this.makeRun(runId, res?.sdkRunId ?? null, queue, {
          onDelta,
          onStep,
        });
      } catch (err) {
        this.queues.delete(runId);
        this.runCallbacks.delete(runId);
        throw err;
      }
    };
  }

  private makeStore(storeId: string | null): CursorLocalStore {
    return {
      runs: {
        get: (input) =>
          storeId == null
            ? Promise.resolve(null)
            : this.request("store.runGet", {
                storeId,
                agentId: input.agentId,
                runId: input.runId,
              }),
      },
      dispose: () =>
        storeId == null
          ? Promise.resolve()
          : this.request<void>("store.dispose", { storeId }).then(() => {}),
    };
  }

  module(): CursorSdkModule {
    return {
      Agent: {
        // The host strips `zerosLocalModelCatalog` before calling the SDK.
        create: async (opts, native) => {
          const res = await this.request<{ agentId: string; handleId?: string }>(
            "agent.create",
            native ? { ...opts, zerosLocalModelCatalog: native.localModelCatalog } : opts,
          );
          return this.makeAgent(res.agentId, res.handleId);
        },
        resume: async (agentId, opts, native) => {
          const res = await this.request<{ agentId: string; handleId?: string }>("agent.resume", {
            agentId,
            opts: opts ?? {},
            ...(native ? { zerosLocalModelCatalog: native.localModelCatalog } : {}),
          });
          return this.makeAgent(res.agentId, res.handleId);
        },
        list: (opts) =>
          this.request<{ items?: Array<Record<string, unknown>> }>(
            "agent.list",
            { opts: opts ?? {} },
          ),
      },
      Cursor: {
        models: {
          list: (opts) =>
            this.request<CursorModelListItem[]>("models.list", {
              opts: opts ?? {},
            }),
        },
      },
      localStore: {
        open: async (opts) => {
          const res = await this.request<{ storeId: string | null }>(
            "store.open",
            opts,
          );
          return this.makeStore(res?.storeId ?? null);
        },
      },
      platform: {
        // Building the workspace executor can outlast the ordinary control
        // budget on a cold host — that IS the cost being moved off
        // the turn — and nothing waits on the reply, so it opts out of the
        // 30s timeout the way `run.wait` does.
        prewarm: (opts) =>
          this.request<{ prewarmed: boolean; elapsedMs?: number }>(
            "platform.prewarm",
            opts,
            Number.POSITIVE_INFINITY,
          ),
      },
    };
  }
}

// ── Real subprocess transport ─────────────────────────────

function resolveHostScript(): string | null {
  const explicit = process.env.ZEROS_CURSOR_HOST_SCRIPT;
  if (explicit && existsSync(explicit)) return explicit;
  // Source mode (`bun apps/desktop/src/cli.ts` with no Electron host): the .cjs sits next to
  // this module. import.meta.url is a real file URL there; in a bun-compiled
  // binary fileURLToPath throws, so this is best-effort.
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const sibling = path.join(here, "cursor-host.cjs");
    if (existsSync(sibling)) return sibling;
  } catch {
    /* compiled binary — no source path on disk */
  }
  return null;
}

function resolveRuntime(): { cmd: string; electron: boolean } {
  const explicit = process.env.ZEROS_PTY_HOST_RUNTIME;
  if (explicit && explicit.length > 0) {
    return {
      cmd: explicit,
      electron: process.env.ZEROS_PTY_HOST_RUNTIME_ELECTRON === "1",
    };
  }
  return { cmd: "node", electron: false };
}

function resolveExecutable(command: string, pathValue = process.env.PATH): string | null {
  if (path.isAbsolute(command)) return existsSync(command) ? command : null;
  for (const entry of (pathValue ?? "").split(path.delimiter)) {
    if (!entry) continue;
    const candidate = path.join(entry, command);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function resolveCursorHostExecutable(env: Readonly<Record<string, string>>): string | null {
  return resolveExecutable(resolveRuntime().cmd, env.PATH);
}

/**
 * The cwd to spawn the host subprocess in. **Must NOT be a git repository.**
 *
 * One host process serves EVERY Cursor session across EVERY worktree, so its
 * `process.cwd()` can't be any one session's directory. Per-session cwd is
 * carried as data instead: the adapter passes `local.cwd` into
 * `Agent.create`/`Agent.resume`, and @cursor/sdk's local executor roots shell
 * commands at `this.options.local.cwd`.
 *
 * The danger: that SDK lookup is `getCwd(this.options) ?? process.cwd()` — it
 * silently falls back to the HOST's process cwd whenever the per-agent cwd is
 * absent for ANY reason (an un-threaded code path, SDK version drift, a re-lease
 * before options settle). If the host inherited the engine's own repo root (the
 * default when spawned with no `cwd`), that fallback turns a missing cwd into an
 * agent running `git commit` / writing files inside Zeros' OWN source tree —
 * exactly the "commit landed in the root checkout instead of the worktree" bug.
 *
 * Anchoring the host at a neutral, guaranteed-non-repo dir makes the fallback
 * fail LOUD and HARMLESS instead (`fatal: not a git repository`, writes land in
 * an empty folder of Zeros') — it never corrupts a real checkout. The happy path is
 * unchanged: when `local.cwd` is present (the norm), shells still run in the
 * worktree; this only changes where the *fallback* points.
 */
export function resolveHostCwd(ownMachine = true): string {
  const override = process.env.ZEROS_CURSOR_HOST_CWD;
  if (override && override.length > 0) return override;
  // Where the runtime is another user, it can't enter Zeros' data folder.
  return ownMachine ? privateStartDirectory() : os.tmpdir();
}

/**
 * The files a Cursor session host runs, each an absolute path chosen by
 * whoever packaged them: the host script, the Node that runs it, the SDK
 * entry it loads and the SDK's ripgrep. `sandbox` is its sandbox helper, when
 * the package has one.
 */
export interface CursorHostFiles {
  script: string;
  runtime: string;
  sdkEntry: string;
  ripgrep: string;
  sandbox?: string;
}

export interface CursorHostSpawnOptions {
  executionBoundary: PreparedBoundary;
  cwd: string;
  /** Complete, already-scrubbed provider environment. */
  env: Record<string, string>;
  /** Named files replace every lookup below. */
  files?: CursorHostFiles;
}

/** Turn one raw stderr chunk from the host into engine log lines.
 *
 *  The host already tags its own diagnostics `[cursor-host] …`, while lines
 *  from inside @cursor/sdk arrive bare, so a chunk carries a mix. Prefixing
 *  the whole chunk (what this used to do) produced `[cursor-host]
 *  [cursor-host] ready in 132ms` on the first line of every multi-line report
 *  and left the rest of the chunk's SDK lines untagged. Split per line and
 *  normalize to exactly one prefix. */
export function formatHostStderrLines(chunk: string): string[] {
  return chunk
    .split("\n")
    .map((line) => line.replace(/\s+$/, ""))
    .filter((line) => line.length > 0)
    .map(
      (line) => `[cursor-host] ${line.replace(/^(?:\[cursor-host\]\s?)+/, "")}`,
    );
}

export function spawnSubprocessTransport(
  options?: CursorHostSpawnOptions,
): HostTransport | null {
  const files = options?.files;
  const script = files ? (existsSync(files.script) ? files.script : null) : resolveHostScript();
  if (!script) {
    console.error(files
      ? "[cursor-host] this host package has no cursor-host.cjs — Cursor unavailable"
      : "[cursor-host] cannot locate cursor-host.cjs (set ZEROS_CURSOR_HOST_SCRIPT) — Cursor unavailable",
    );
    return null;
  }
  const runtime = files ? { cmd: files.runtime, electron: false } : resolveRuntime();
  const cmd = files ? resolveExecutable(files.runtime, "")
    : options ? resolveExecutable(runtime.cmd, options.env.PATH) : runtime.cmd;
  if (!cmd) {
    console.error(
      `[cursor-host] cannot resolve host runtime ${runtime.cmd} to an absolute executable`,
    );
    return null;
  }
  // A session host receives the gateway's complete environment verbatim
  // (minus engine authority). The legacy shared probe host constructs ambient
  // compatibility here because it has no session admission edge.
  const env: Record<string, string> = options
    ? stripEngineAuthorityEnv({ ...options.env })
    : preserveAmbientConfigRoots({
        ...(process.env as Record<string, string>),
      });
  if (runtime.electron) env.ELECTRON_RUN_AS_NODE = "1";
  if (files) {
    // The SDK would otherwise find its sandbox helper and shell natives through these.
    for (const name of ["ELECTRON_RUN_AS_NODE", "CURSOR_SDK_SANDBOX_BINARY", "CURSOR_TREE_SITTER_VENDOR_DIR"]) delete env[name];
    env.ZEROS_CURSOR_SDK_ENTRY = files.sdkEntry;
  }

  // cwd is deliberately a non-repo dir — see resolveHostCwd(). NEVER inherit the
  // engine's cwd here, or a missing per-agent cwd corrupts the Zeros repo.
  const hostCwd = options?.cwd ?? resolveHostCwd(!options || options.executionBoundary.status.backend === "none");
  // A host's runtime runs only the files it names: a require those don't
  // satisfy never reaches the account's global module folders, which its
  // agents may write.
  const args = files ? ["--no-global-search-paths", script] : [script];

  const launch = options?.executionBoundary.wrapSpawn({
    command: cmd,
    args,
    cwd: hostCwd,
    env,
    stdio: "pipe",
    cpuPriority: localAgentCpuPriority(),
  });

  let child: ChildProcess;
  try {
    child = spawn(launch?.command ?? cmd, launch?.args ?? args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: launch?.env ?? env,
      cwd: launch?.cwd ?? hostCwd,
      detached: Boolean(options),
    });
  } catch (err) {
    if(launch)options?.executionBoundary.cancelUnstartedLaunch?.(launch);
    console.error(
      `[cursor-host] failed to spawn host runtime (${cmd}): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return null;
  }
  child.on("error",()=>{});
  if(!child.pid){if(launch)options?.executionBoundary.cancelUnstartedLaunch?.(launch);return null;}
  const boundaryProcess: BoundaryProcess | undefined =
    options?.executionBoundary.trackProcess(child);

  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    for (const line of formatHostStderrLines(String(chunk)))
      console.error(line);
  });

  return {
    pid: child.pid,
    send: (line: string, onWrite?: (error?: Error | null) => void) => {
      if (child.stdin && !child.stdin.destroyed) {
        try {
          if (onWrite) child.stdin.write(line + "\n", onWrite);
          else child.stdin.write(line + "\n");
        } catch {
          /* pipe broke — onExit reconciles */
        }
      }
    },
    onLine: (cb) => {
      child.stdout?.on("data", (chunk: string) => cb(chunk));
    },
    onExit: (cb) => {
      child.on("exit", () => cb());
      child.on("error", (err) => {
        console.error(`[cursor-host] runtime error: ${err.message}`);
        cb();
      });
    },
    dispose: async () => {
      try {
        child.stdin?.end();
      } catch {
        /* already closed */
      }
      if (!child.killed && !boundaryProcess) {
        try {
          child.kill("SIGTERM");
        } catch {
          /* already dead */
        }
      }
      if (boundaryProcess) {
        await boundaryProcess.stopAndProve();
      }
    },
  };
}

export interface CursorHostRuntime {
  idle(): boolean;
  checkpoint(cwd: string, agentId: string, runId: string): Promise<string | null>;
  module: CursorSdkModule;
  dispose(): Promise<void>;
  pid(): number | undefined;
}

/** Create a dedicated Cursor host rooted below one prepared execution
 * boundary. No singleton or in-process escape hatch is used on this path. */
export function createCursorHostRuntime(
  options: CursorHostSpawnOptions,
): CursorHostRuntime {
  const client = new CursorHostClient(() => spawnSubprocessTransport(options));
  return { module: client.module(), dispose: () => client.dispose(), pid: () => client.pid,
    idle: () => client.idle(), checkpoint: (cwd, agentId, runId) => client.checkpoint(cwd, agentId, runId) };
}

let singleton: CursorHostClient | null = null;

/** The shared CursorSdkModule backed by the Node host subprocess. */
export function getCursorHostModule(): CursorSdkModule {
  if (!singleton) singleton = new CursorHostClient(spawnSubprocessTransport);
  return singleton.module();
}

/** Tear down the host subprocess (engine stop + process-exit safety net). */
export function disposeCursorHost(): void {
  void singleton?.dispose();
  singleton = null;
}

// Safety net: if the engine exits without an explicit stop, take the host down
// too so it never strands an orphan. The host also self-exits on stdin EOF.
process.once("exit", () => disposeCursorHost());
