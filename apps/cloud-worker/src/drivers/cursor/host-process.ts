import { spawn, type ChildProcess } from "node:child_process";
import type { HostEvent } from "./native-types";
import { nativeFailureFields, turnFailureOf, withTurnFailure, type TurnFailureDiagnostics } from "../shared/turn-failure-reason";

interface Options {
  path: string; cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number;
  onEvent(event: HostEvent): void; onClose(error: Error): void;
  redact(message: string): string;
  /** SDK diagnostics the host writes to stderr, one line at a time. */
  onStderr?(line: string): void;
}
interface Pending { method: string; resolve(value: unknown): void; reject(error: Error): void; clean(): void }
const marked = (message: string, diagnostics: TurnFailureDiagnostics): Error => withTurnFailure(new Error(message), diagnostics);
const exit = (exitCode: number | null, signal: NodeJS.Signals | null): Pick<TurnFailureDiagnostics, "exitCode" | "signal"> =>
  ({ ...(exitCode !== null ? { exitCode } : {}), ...(signal ? { signal } : {}) });
const kinds = new Set(["started", "delta", "step", "message", "connection", "result", "error"]);
/** Diagnostics are bounded: long lines are cut and a chatty host is muted
 *  for the rest of the minute. */
const STDERR_LINE_CHARS = 2_000;
const STDERR_LINES_PER_MINUTE = 120;
const DISCONNECT_EXIT_GRACE_MS = 250;

/** SDK logs cannot become protocol frames. A dedicated IPC channel is bounded
 * in both directions; the complete native process group dies with its host. */
export class CursorProcess {
  private readonly child: ChildProcess;
  private readonly pending = new Map<number, Pending>();
  private readonly exited: Promise<void>;
  private nextId = 0;
  private pendingBytes = 0;
  private closed = false;
  /** While Cursor reconnects, a pending request is not timed out. */
  private reconnecting = false;
  private disposing?: Promise<void>;
  private exitStatus?: Pick<TurnFailureDiagnostics, "exitCode" | "signal">;

  constructor(private readonly options: Options) {
    this.child = spawn(process.execPath, [options.path], { cwd: options.cwd, env: options.env,
      stdio: ["ignore", "ignore", options.onStderr ? "pipe" : "ignore", "ipc"], detached: true, windowsHide: true });
    if (options.onStderr) this.forwardStderr(options.onStderr);
    this.exited = new Promise(resolve => this.child.once("close", (exitCode, signal) => {
      this.fail(marked("Cursor host exited before the session closed.", { reason: "host_exited", ...exit(exitCode, signal) })); resolve();
    }));
    this.child.on("error", error => this.fail(marked("Could not start Cursor host.", { reason: "host_start_failed", ...nativeFailureFields(error) })));
    this.child.once("exit", (exitCode, signal) => { this.exitStatus = exit(exitCode, signal); });
    // A dying host's IPC channel closes just before its exit status is known. A short grace lets that exit (and its
    // signal) name the failure; a host that disconnects and stays alive still fails.
    this.child.on("disconnect", () => {
      setTimeout(() => this.fail(marked("Cursor host disconnected.", { reason: "host_disconnected", ...this.exitStatus })), DISCONNECT_EXIT_GRACE_MS);
    });
    this.child.on("message", raw => this.receive(raw));
  }

  /** False from the IPC disconnect on, including the grace before the host fails. */
  get connected(): boolean { return !this.closed && this.child.connected; }

  request<T>(method: string, params: unknown, signal?: AbortSignal): Promise<T> {
    if (this.closed || signal?.aborted) return Promise.reject(marked("Cursor host request was interrupted.", { reason: "host_request_interrupted", method }));
    // Refused without failing the host: its disconnect grace (or exit) names that failure.
    if (!this.child.connected) return Promise.reject(marked("Cursor host disconnected.", { reason: "host_disconnected", method }));
    if (this.pending.size >= 128) return Promise.reject(marked("Too many pending Cursor controls.", { reason: "host_controls_limit", method }));
    const id = ++this.nextId, frame = { id, method, params };
    const bytes = Buffer.byteLength(JSON.stringify(frame));
    if (bytes > 16 * 1024 * 1024 || this.pendingBytes + bytes > 32 * 1024 * 1024)
      return Promise.reject(marked("Cursor host input exceeded its limit.", { reason: "host_input_limit", method }));
    return new Promise<T>((resolve, reject) => {
      const abort = () => { this.take(id)?.reject(marked("Cursor host request was interrupted.", { reason: "host_request_interrupted", method })); };
      let timer: ReturnType<typeof setTimeout>;
      const arm = () => { timer = setTimeout(() => {
        if (this.reconnecting) { arm(); return; }
        const error = marked(`Cursor ${method} timed out.`, { reason: "host_request_timeout", method });
        this.take(id)?.reject(error);
        // A timed-out send may already have reached the model. Retire it;
        // steering uncertainty is a receipt outcome, never an automatic retry.
        if (method !== "steer") this.fail(error);
      }, this.options.timeoutMs); };
      arm();
      this.pending.set(id, { method, resolve: value => resolve(value as T), reject,
        clean: () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); } });
      signal?.addEventListener("abort", abort, { once: true });
      this.pendingBytes += bytes;
      try {
        this.child.send(frame, error => {
          this.pendingBytes -= bytes;
          if (error) this.fail(marked("Cursor host input closed.", { reason: "host_input_closed", method, ...nativeFailureFields(error) }));
        });
      } catch (error) { this.pendingBytes -= bytes; this.fail(marked("Cursor host input failed.", { reason: "host_input_failed", method, ...nativeFailureFields(error) })); }
    });
  }

  dispose(): Promise<void> {
    if (this.disposing) return this.disposing;
    this.disposing = Promise.resolve().then(async () => {
      this.fail(marked("Cursor host was disposed.", { reason: "host_disposed" }));
      this.signal("SIGTERM");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { await Promise.race([this.exited, new Promise<void>(resolve => { timer = setTimeout(resolve, 500); })]); }
      finally { clearTimeout(timer); this.signal("SIGKILL"); }
      await this.exited;
    });
    return this.disposing;
  }

  private forwardStderr(onLine: (line: string) => void): void {
    let buffer = "", windowStart = Date.now(), lines = 0, muted = false;
    const emit = (line: string) => {
      const now = Date.now();
      if (now - windowStart >= 60_000) { windowStart = now; lines = 0; muted = false; }
      if (!line.trim() || muted) return;
      if (++lines > STDERR_LINES_PER_MINUTE) {
        muted = true;
        onLine("Cursor host diagnostics muted for the rest of this minute.");
        return;
      }
      onLine(this.options.redact(line.slice(0, STDERR_LINE_CHARS)));
    };
    this.child.stderr?.setEncoding("utf8");
    this.child.stderr?.on("data", (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        emit(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
      }
      // A line with no newline yet cannot grow without bound.
      if (buffer.length > STDERR_LINE_CHARS) { emit(buffer); buffer = ""; }
    });
    this.child.stderr?.on("end", () => { if (buffer) emit(buffer); buffer = ""; });
  }

  private signal(signal: NodeJS.Signals): void {
    if (!this.child.pid) return;
    try { process.kill(-this.child.pid, signal); } catch { /* Already reaped. */ }
  }
  private take(id: number): Pending | undefined {
    const pending = this.pending.get(id);
    if (pending) { this.pending.delete(id); pending.clean(); }
    return pending;
  }
  private receive(raw: unknown): void {
    if (this.closed) return;
    let event: HostEvent;
    try {
      if (!raw || typeof raw !== "object" || Array.isArray(raw) || Buffer.byteLength(JSON.stringify(raw)) > 16 * 1024 * 1024) throw new Error();
      const frame = raw as Record<string, unknown>;
      if (frame.t === "reply" && Number.isSafeInteger(frame.id)) {
        const pending = this.take(frame.id as number);
        if (!pending) return;
        if (typeof frame.error === "string") {
          const detail = frame.errorDetail && typeof frame.errorDetail === "object" && !Array.isArray(frame.errorDetail)
            ? frame.errorDetail as Record<string, unknown> : {};
          // Only classification fields; the message stays the redacted one.
          const fields = Object.fromEntries(["name", "status", "code", "isRetryable", "retryAfterMs", "rateLimit", "servers"]
            .filter(key => detail[key] !== undefined).map(key => [key, detail[key]]));
          pending.reject(withTurnFailure(Object.assign(new Error(this.options.redact(frame.error)), fields),
            { reason: "host_request_failed", method: pending.method, ...nativeFailureFields(fields) }));
        }
        else pending.resolve(frame.value);
        return;
      }
      if (frame.t !== "event" || typeof frame.turnId !== "string" || !kinds.has(frame.kind as string)) throw new Error();
      if (frame.kind === "connection") this.reconnecting = (frame.value as { state?: unknown } | null)?.state === "reconnecting";
      else if (frame.kind === "result" || frame.kind === "error") this.reconnecting = false;
      event = frame as unknown as HostEvent;
    } catch { this.fail(marked("Invalid Cursor host frame.", { reason: "host_frame_invalid" })); return; }
    // A valid frame whose consumer throws (driver, translator or a session listener) is not the host's fault,
    // but it still ends the turn; its mark says so.
    try { this.options.onEvent(event); }
    catch (error) {
      this.fail(withTurnFailure(new Error("Invalid Cursor host frame."), turnFailureOf(error) ?? { reason: "host_event_failed", ...nativeFailureFields(error) }));
    }
  }
  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const id of this.pending.keys()) this.take(id)?.reject(error);
    this.options.onClose(error);
    void this.dispose();
  }
}
