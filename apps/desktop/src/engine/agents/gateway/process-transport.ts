// ──────────────────────────────────────────────────────────
// A command MCP server as a gateway upstream (task 9 part 2, D17)
// ──────────────────────────────────────────────────────────
//
// One process per agent connection, started only when the agent connects
// (lazily) and stopped with that connection or the chat. Messages are
// newline-delimited JSON-RPC on stdin/stdout with a size bound, so a server
// that floods stdout is stopped instead of growing the engine's memory. Its
// stderr goes only to the route's `output` (McpServerLogs: masked, bounded,
// private to this Mac, PR 2366), else it is drained and dropped; nothing from
// the process reaches application logs.
// ──────────────────────────────────────────────────────────

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { MAX_MCP_RESPONSE_BYTES } from "./response-limit";
import type { RepoTaskBoundaryFactory } from "../containment/types";

/** What a route needs to start one command server process. */
export interface McpProcessSpec {
  command: string;
  args: readonly string[];
  /** Absolute working folder: the server's own, else the chat's workspace (D17). */
  cwd: string;
  /** The whole process environment (already projected; nothing else is inherited). */
  env: Readonly<Record<string, string>>;
  /** The chat's workspace and repository, for the execution boundary. */
  workspaceRoot: string;
  repoRoot: string;
}

/** A started process: pipes, and a stop that ends the whole process tree. */
export interface McpProcessHandle {
  stdin: Writable | null;
  stdout: Readable | null;
  stderr: Readable | null;
  /** Resolves when the process exits, with its exit code when known. */
  wait(): Promise<{ code: number | null } | void>;
  stop(): Promise<void>;
}

export type McpProcessLauncher = (spec: McpProcessSpec, signal: AbortSignal) => Promise<McpProcessHandle>;

const KILL_AFTER_MS = 2_000;

/** Plain child process launcher (tests and runtimes without a boundary). The
 * environment is exactly `spec.env`; TERM, then KILL after a timeout. */
export const childProcessLauncher: McpProcessLauncher = async (spec, signal) => {
  signal.throwIfAborted();
  const child = spawn(spec.command, [...spec.args], { cwd: spec.cwd, env: { ...spec.env }, stdio: ["pipe", "pipe", "pipe"], shell: false });
  const exited = new Promise<{ code: number | null }>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve({ code: child.exitCode });
    else child.once("exit", (code) => resolve({ code }));
  });
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", () => resolve());
    child.once("error", reject);
  });
  return {
    stdin: child.stdin, stdout: child.stdout, stderr: child.stderr,
    wait: () => exited,
    stop: async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), KILL_AFTER_MS);
      await exited;
      clearTimeout(timer);
    },
  };
};

/** The engine's launcher: each process runs inside the execution boundary the
 * listen_url launcher uses (same containment, below-normal CPU), which owns
 * TERM/KILL of the whole process tree and proves it stopped. */
export function boundaryProcessLauncher(boundaryFactory: RepoTaskBoundaryFactory): McpProcessLauncher {
  return async (spec, signal) => {
    signal.throwIfAborted();
    const env = { ...spec.env };
    const boundary = await boundaryFactory({ executionId: `mcp-${randomUUID()}`, cwd: spec.cwd, workspaceRoot: spec.workspaceRoot, repoRoot: spec.repoRoot, env });
    try {
      signal.throwIfAborted();
      const child = await boundary.spawn({ command: spec.command, args: [...spec.args], cwd: spec.cwd, env, stdio: "pipe", cpuPriority: "below-normal" });
      return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, wait: () => child.wait(), stop: () => boundary.stopAndProve() };
    } catch (error) {
      await boundary.stopAndProve().catch(() => {});
      throw error;
    }
  };
}

export class McpProcessTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private handle?: McpProcessHandle;
  private readonly buffer = new ReadBuffer({ maxBufferSize: MAX_MCP_RESPONSE_BYTES });
  private closing?: Promise<void>;
  private outputEnded: Promise<void> = Promise.resolve();
  /** Why the process stopped answering, once it has: for Customize's "Couldn't start". */
  failure?: string;

  /** `output` takes the process's stderr (McpServerLogs.capture). */
  constructor(private readonly launch: () => Promise<McpProcessHandle>, private readonly output?: (stderr: Readable) => void) {}

  async start(): Promise<void> {
    if (this.handle) throw new Error("This MCP process already started.");
    let handle: McpProcessHandle;
    try {
      handle = await this.launch();
    } catch (error) {
      this.failure = (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" ? "The command was not found." : "The command could not start.";
      throw error;
    }
    this.handle = handle;
    const stderr = handle.stderr;
    if (stderr) {
      this.outputEnded = new Promise((resolve) => { stderr.once("close", () => resolve()); stderr.once("end", () => resolve()); stderr.once("error", () => resolve()); });
      this.output?.(stderr);
      stderr.resume();
    }
    handle.stdin?.on("error", (error) => this.onerror?.(error));
    handle.stdout?.on("data", (chunk: Buffer) => {
      try {
        this.buffer.append(chunk);
        for (let message = this.buffer.readMessage(); message; message = this.buffer.readMessage()) this.onmessage?.(message);
      } catch {
        // Too much output without a message boundary, or not JSON-RPC.
        this.failure ??= "The server wrote output that is not a valid MCP message.";
        this.onerror?.(new Error(this.failure));
        void this.close();
      }
    });
    handle.stdout?.on("error", (error) => this.onerror?.(error));
    void handle.wait().then((exit) => {
      if (!this.closing) this.failure ??= typeof exit?.code === "number" ? `The command exited with code ${exit.code}.` : "The command exited before it answered.";
      void this.close();
    }, () => { void this.close(); });
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const stdin = this.handle?.stdin;
    if (!stdin || this.closing) throw new Error("The MCP server process is not running.");
    await new Promise<void>((resolve, reject) => {
      if (stdin.write(serializeMessage(message))) resolve();
      else stdin.once("drain", resolve).once("error", reject);
    });
  }

  /** Resolves once the process's last output was read, or after `ms`. */
  async drained(ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.outputEnded, new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); })]);
    clearTimeout(timer);
  }

  close(): Promise<void> {
    this.closing ??= (async () => {
      this.buffer.clear();
      const handle = this.handle;
      handle?.stdin?.end();
      await handle?.stop().catch((error: unknown) => this.onerror?.(error instanceof Error ? error : new Error(String(error))));
      this.onclose?.();
    })();
    return this.closing;
  }
}
