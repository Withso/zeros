import { spawn, type ChildProcess } from "node:child_process";
import type { HostEvent } from "./native-types";

interface Options {
  path: string; cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number;
  onEvent(event: HostEvent): void; onClose(error: Error): void;
  redact(message: string): string;
  /** SDK diagnostics the host writes to stderr, one line at a time. */
  onStderr?(line: string): void;
}
interface Pending { resolve(value: unknown): void; reject(error: Error): void; clean(): void }
const kinds = new Set(["started", "delta", "step", "message", "connection", "result", "error"]);
/** Diagnostics are bounded: long lines are cut and a chatty host is muted
 *  for the rest of the minute. */
const STDERR_LINE_CHARS = 2_000;
const STDERR_LINES_PER_MINUTE = 120;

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

  constructor(private readonly options: Options) {
    this.child = spawn(process.execPath, [options.path], { cwd: options.cwd, env: options.env,
      stdio: ["ignore", "ignore", options.onStderr ? "pipe" : "ignore", "ipc"], detached: true, windowsHide: true });
    if (options.onStderr) this.forwardStderr(options.onStderr);
    this.exited = new Promise(resolve => this.child.once("close", () => {
      this.fail(new Error("Cursor host exited before the session closed.")); resolve();
    }));
    this.child.on("error", () => this.fail(new Error("Could not start Cursor host.")));
    this.child.on("disconnect", () => this.fail(new Error("Cursor host disconnected.")));
    this.child.on("message", raw => this.receive(raw));
  }

  request<T>(method: string, params: unknown, signal?: AbortSignal): Promise<T> {
    if (this.closed || signal?.aborted) return Promise.reject(new Error("Cursor host request was interrupted."));
    if (this.pending.size >= 128) return Promise.reject(new Error("Too many pending Cursor controls."));
    const id = ++this.nextId, frame = { id, method, params };
    const bytes = Buffer.byteLength(JSON.stringify(frame));
    if (bytes > 16 * 1024 * 1024 || this.pendingBytes + bytes > 32 * 1024 * 1024)
      return Promise.reject(new Error("Cursor host input exceeded its limit."));
    return new Promise<T>((resolve, reject) => {
      const abort = () => { this.take(id)?.reject(new Error("Cursor host request was interrupted.")); };
      let timer: ReturnType<typeof setTimeout>;
      const arm = () => { timer = setTimeout(() => {
        if (this.reconnecting) { arm(); return; }
        const error = new Error(`Cursor ${method} timed out.`);
        this.take(id)?.reject(error);
        // A timed-out send may already have reached the model. Retire it;
        // steering uncertainty is a receipt outcome, never an automatic retry.
        if (method !== "steer") this.fail(error);
      }, this.options.timeoutMs); };
      arm();
      this.pending.set(id, { resolve: value => resolve(value as T), reject,
        clean: () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); } });
      signal?.addEventListener("abort", abort, { once: true });
      this.pendingBytes += bytes;
      try {
        this.child.send(frame, error => {
          this.pendingBytes -= bytes;
          if (error) this.fail(new Error("Cursor host input closed."));
        });
      } catch { this.pendingBytes -= bytes; this.fail(new Error("Cursor host input failed.")); }
    });
  }

  dispose(): Promise<void> {
    if (this.disposing) return this.disposing;
    this.disposing = Promise.resolve().then(async () => {
      this.fail(new Error("Cursor host was disposed."));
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
          pending.reject(Object.assign(new Error(this.options.redact(frame.error)), fields));
        }
        else pending.resolve(frame.value);
      } else if (frame.t === "event" && typeof frame.turnId === "string" && kinds.has(frame.kind as string)) {
        if (frame.kind === "connection") this.reconnecting = (frame.value as { state?: unknown } | null)?.state === "reconnecting";
        else if (frame.kind === "result" || frame.kind === "error") this.reconnecting = false;
        this.options.onEvent(frame as unknown as HostEvent);
      } else throw new Error();
    } catch { this.fail(new Error("Invalid Cursor host frame.")); }
  }
  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const id of this.pending.keys()) this.take(id)?.reject(error);
    this.options.onClose(error);
    void this.dispose();
  }
}
