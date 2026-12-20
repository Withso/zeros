import { randomUUID } from "node:crypto";
import type { BoundaryProcess, PreparedBoundary, RepoTaskBoundaryFactory } from "../containment/types";
import { McpServerStartError } from "../mcp-registration";
import { validateMcpWorkingDirectory } from "../mcp-working-directory";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

export interface McpHttpLaunchOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  listenUrl: string;
  workspaceRoot: string;
  homeDirectory?: string;
  startupTimeoutMs?: number;
  repoRoot?: string;
  boundaryFactory: RepoTaskBoundaryFactory;
  /** Takes the process's output streams (McpServerLogs). Without it the
   * output is drained and dropped. */
  output?: (streams: readonly (Readable | null)[]) => void;
}

export function resolveMcpCwd(cwd: string | undefined, workspaceRoot: string, homeDirectory = homedir()): string {
  return !cwd ? workspaceRoot : cwd === "~" ? homeDirectory
    : cwd.startsWith("~/") ? resolve(homeDirectory, cwd.slice(2)) : resolve(workspaceRoot, cwd);
}

export function loopbackMcpUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) || url.username || url.password || url.hash)
    throw new McpServerStartError("A launched MCP endpoint must be a loopback HTTP URL.");
  // Do not resolve a user-controlled localhost DNS answer outside loopback.
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  return url;
}

function listening(url: URL, signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port || 80) });
    const finish = (result: boolean) => { signal.removeEventListener("abort", abort); socket.destroy(); resolve(result); };
    const abort = () => { socket.destroy(); reject(signal.reason); };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.setTimeout(150, () => finish(false));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}

function untilAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/** One explicitly configured process. No shell, background retry or health
 * polling: startup work exists only while a caller needs the endpoint. */
export class McpHttpLauncher {
  readonly endpoint: string;
  private readonly url: URL;
  private child?: BoundaryProcess;
  private boundary?: PreparedBoundary;
  private starting?: Promise<void>;
  private controller?: AbortController;
  private waiters = 0;
  private ready = false;
  private closed = false;
  private disposing?: Promise<void>;

  constructor(private readonly options: McpHttpLaunchOptions) {
    this.url = loopbackMcpUrl(options.listenUrl);
    this.endpoint = this.url.href;
    if (!options.command.trim() || [options.command, ...(options.args ?? []), options.cwd ?? ""].some(value => value.includes("\0")))
      throw new McpServerStartError("Invalid MCP launch configuration.");
  }

  /** Holds no process, startup or unproven cleanup. */
  get idle(): boolean { return !this.boundary && !this.starting; }

  async ensureRunning(signal?: AbortSignal): Promise<void> {
    if (this.closed) throw new Error("MCP launcher is closed.");
    signal?.throwIfAborted();
    if (this.ready) return;
    if (!this.starting) {
      this.controller = new AbortController();
      const controller = this.controller;
      this.starting = this.start(controller.signal).finally(() => {
        if (this.controller === controller) { this.starting = undefined; this.controller = undefined; }
      });
    }
    this.waiters++;
    try { await untilAborted(this.starting, signal); }
    finally { if (--this.waiters === 0 && !this.ready) this.controller?.abort(); }
  }

  private async start(cancel: AbortSignal): Promise<void> {
    const signal = AbortSignal.any([cancel, AbortSignal.timeout(this.options.startupTimeoutMs ?? 15_000)]);
    try {
      await this.stopProcess();
      if (await listening(this.url, signal)) throw new McpServerStartError("Its Also listens on address is already in use by another process.");
      signal.throwIfAborted();
      const cwd = await validateMcpWorkingDirectory(this.options.cwd || this.options.workspaceRoot, this.options.workspaceRoot);
      signal.throwIfAborted();
      const env = this.options.env ?? {};
      const boundary = await this.options.boundaryFactory({ executionId: `mcp-${randomUUID()}`, cwd,
        workspaceRoot: this.options.workspaceRoot, repoRoot: this.options.repoRoot ?? this.options.workspaceRoot, env });
      this.boundary = boundary;
      signal.throwIfAborted();
      const child = await boundary.spawn({ command: this.options.command, args: this.options.args ?? [], cwd, env,
        stdio: "pipe", cpuPriority: "below-normal" });
      this.child = child;
      // A server may log credentials. Its output goes only to its own masked,
      // bounded log on this Mac (`output`), never into application logs;
      // without one the OS pipes are drained and nothing is kept.
      if (this.options.output) this.options.output([child.stdout, child.stderr]);
      else { child.stdout?.resume(); child.stderr?.resume(); }
      child.stdin?.end();
      let exited: { code: number | null } | null = null;
      void child.wait().then((exit) => { exited = exit; if (this.child === child) this.ready = false; }, () => { exited = { code: null }; });
      const exitError = (exit: { code: number | null }) => new McpServerStartError(exit.code === null
        ? "The server exited before it started listening." : `The command exited with code ${exit.code}.`);
      while (!signal.aborted) {
        if (exited) throw exitError(exited);
        if (await listening(this.url, signal)) {
          if (exited || this.closed) throw exitError(exited ?? { code: null });
          this.ready = true;
          return;
        }
        await delay(75, undefined, { signal });
      }
      throw new McpServerStartError("The server did not start listening in time.");
    } catch (error) {
      await this.stopProcess();
      if (signal.aborted) throw new McpServerStartError("The server did not start listening in time.");
      throw error;
    }
  }

  private async stopProcess(): Promise<void> {
    this.ready = false;
    const boundary = this.boundary;
    if (!boundary) return;
    // The existing execution boundary owns TERM/KILL, descendants and proof.
    // Keep the handle if proof fails so a later dispose can retry cleanup.
    await boundary.stopAndProve();
    if (this.boundary === boundary) { this.boundary = undefined; this.child = undefined; }
  }

  dispose(): Promise<void> {
    if (this.disposing) return this.disposing;
    this.closed = true; this.controller?.abort();
    return this.disposing = (async () => { await this.starting?.catch(() => {}); await this.stopProcess(); })().catch(error => {
      this.disposing = undefined;
      throw error;
    });
  }
}
