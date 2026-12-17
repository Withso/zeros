// ──────────────────────────────────────────────────────────
// Retry for a This computer command server (Customize)
// ──────────────────────────────────────────────────────────
//
// A connection check never launches a command (probe.ts). Retry on a command
// server that couldn't start is the one exception the person asks for: it runs
// the SAVED command once, as a chat would (same environment projection, same
// execution boundary, same masked output capture), asks for its tools, and
// stops it. The result replaces the server's last start failure, so the row
// reads the same as after the next chat.
// ──────────────────────────────────────────────────────────

import type { McpServerRegistration } from "../types";
import { McpServerStartError, materializeMcpServerRegistration } from "../mcp-registration";
import { mcpServerEnvironment } from "../mcp-process-env";
import { McpWorkingDirectoryError, validateMcpWorkingDirectory } from "../mcp-working-directory";
import { CatalogClient } from "./list-tools";
import { McpProcessTransport, type McpProcessLauncher } from "./process-transport";
import { isReadOnlyTool } from "./tool-permissions";
import { reportedServerIcons } from "./server-icons";
import type { McpProbeResult } from "./probe";
import type { McpServerLogs } from "./server-logs";

export type McpCommandServer = Extract<McpServerRegistration, { transport: "stdio" }>;

export interface McpCommandRunDeps {
  launch: McpProcessLauncher;
  logs?: Pick<McpServerLogs, "capture" | "recordFailure" | "started">;
  /** The scrubbed command basics a repository command gets (login-shell PATH). */
  baseEnv: () => Promise<Record<string, string>>;
  /** Fills the server's saved variables from the vault into `env`; throws when one is gone. */
  resolveSecrets?: (servers: McpServerRegistration[], env: Record<string, string>) => void;
  /** How long the command gets to answer initialize and tools/list (tests shorten it). */
  timeoutMs?: number;
  /** Stops not yet proven, by server name, kept by the caller across runs: a new
   *  run of that server first stops the old process, and never starts while it can't. */
  unstopped?: Map<string, () => Promise<void>>;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const NOT_ANSWERED = "The server did not answer in time.";
const NOT_STOPPED = "Zeros couldn’t confirm the command stopped.";

/** Runs one saved command server until it lists its tools, then stops it.
 *  `workspace` is the folder a chat would start it in; `repoRoot` is the
 *  repository the execution boundary covers. A cancelled run records nothing. */
export async function runMcpCommandOnce(
  server: McpCommandServer,
  workspace: string,
  repoRoot: string,
  deps: McpCommandRunDeps,
  signal?: AbortSignal,
): Promise<McpProbeResult> {
  const { logs } = deps;
  const stages: McpProbeResult["stages"] = [];
  const fail = (detail: string): McpProbeResult => {
    if (!signal?.aborted) logs?.recordFailure(server.name, detail);
    return { status: "failed", stages };
  };

  const pending = deps.unstopped?.get(server.name);
  if (pending) {
    try { await pending(); deps.unstopped!.delete(server.name); } catch {
      stages.push({ stage: "validation", status: "failed" });
      return fail(NOT_STOPPED);
    }
  }

  let env: Record<string, string>;
  let own: McpCommandServer;
  let cwd = workspace;
  try {
    env = await deps.baseEnv();
    deps.resolveSecrets?.([server], env);
    const materialized = materializeMcpServerRegistration(server, env);
    if (materialized.transport !== "stdio") throw new McpServerStartError("This server is not a command.");
    own = materialized;
    if (server.cwd) cwd = await validateMcpWorkingDirectory(server.cwd, workspace);
  } catch (error) {
    stages.push({ stage: "validation", status: "failed" });
    return fail(error instanceof McpServerStartError || error instanceof McpWorkingDirectoryError
      ? error.message
      : "Could not start this server. Check its settings, then try again.");
  }
  stages.push({ stage: "validation", status: "passed" });

  const redact = Object.keys(server.envFromEnv ?? {}).flatMap((name) => own.env?.[name] ?? []);
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
  const spec = { command: own.command, args: own.args ?? [], cwd, env: mcpServerEnvironment(env, own.env), workspaceRoot: workspace, repoRoot };
  let started = false;
  let stopFailed = false;
  const transport = new McpProcessTransport(async () => {
    const handle = await deps.launch(spec, combined);
    started = true;
    // The transport reports a failed stop only to onerror; Retry must know, so it never says "started" for a process still running.
    // One more attempt before giving up; the boundary that owns the process tree keeps it after that.
    return { ...handle, stop: () => handle.stop().catch(() => handle.stop()).catch((error: unknown) => {
      stopFailed = true;
      deps.unstopped?.set(server.name, () => handle.stop());
      throw error;
    }) };
  },
    logs ? (stderr) => logs.capture(server.name, [stderr], redact) : undefined);
  const client = new CatalogClient({ name: "Zeros command check", version: "1.0.0" });
  const close = () => { void transport.close().catch(() => {}); };
  combined.addEventListener("abort", close, { once: true });
  try {
    await client.connect(transport, { signal: combined, timeout: deps.timeoutMs ?? DEFAULT_TIMEOUT_MS });
    stages.push({ stage: "transport", status: "passed" }, { stage: "initialize", status: "passed" });
    const result = client.getServerCapabilities()?.tools ? await client.listTools(undefined, { signal: combined }) : { tools: [] };
    stages.push({ stage: "tools", status: "passed" });
    await transport.close();
    if (stopFailed) return fail(NOT_STOPPED);
    logs?.started([server.name]);
    const icons = reportedServerIcons(client.getServerVersion());
    const readOnlyTools = result.tools.filter(isReadOnlyTool).map((tool) => tool.name);
    return { status: "connected", stages, toolCount: result.tools.length, tools: result.tools.map((tool) => tool.name),
      ...(readOnlyTools.length ? { readOnlyTools } : {}), ...(icons ? { icons } : {}) };
  } catch {
    if (!stages.some((row) => row.stage === "transport")) stages.push({ stage: "transport", status: started ? "passed" : "failed" });
    stages.push({ stage: stages.some((row) => row.stage === "initialize") ? "tools" : "initialize", status: "failed" });
    await transport.drained(500);
    await transport.close();
    return fail(stopFailed ? NOT_STOPPED : transport.failure ?? NOT_ANSWERED);
  } finally {
    clearTimeout(timer);
    combined.removeEventListener("abort", close);
    await transport.close().catch(() => {});
  }
}

/** At most `limit` Retry runs at once, one per request id. A cancel aborts its
 *  run; the slot stays taken until the run settles, so a cancelled run that is
 *  still stopping keeps counting and its id can't start a second run. */
export class McpCommandRuns {
  private readonly runs = new Map<string, AbortController>();
  /** Servers with a run in flight, stop included: a second Retry for one waits until the first has settled. */
  private readonly servers = new Set<string>();

  constructor(private readonly limit = 2) {}

  get size(): number { return this.runs.size; }

  cancel(id: string): void { this.runs.get(id)?.abort(); }

  async run<T>(id: string, task: (signal: AbortSignal) => Promise<T>, server?: string): Promise<T> {
    if (this.runs.has(id)) throw new Error("This retry is still stopping. Try again in a moment.");
    if (server !== undefined && this.servers.has(server)) throw new Error("This server is still stopping. Try again in a moment.");
    if (this.runs.size >= this.limit) throw new Error("Wait for the current retry to finish.");
    // Reserved before any await, so a cancel during the task's first await reaches it.
    const abort = new AbortController();
    this.runs.set(id, abort);
    if (server !== undefined) this.servers.add(server);
    try { return await task(abort.signal); } finally {
      this.runs.delete(id);
      if (server !== undefined) this.servers.delete(server);
    }
  }
}
