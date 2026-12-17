import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { McpServerStartError } from "../../mcp-registration";
import { McpCommandRuns, runMcpCommandOnce, type McpCommandServer, type McpCommandRunDeps } from "../command-check";
import type { McpProcessHandle, McpProcessSpec } from "../process-transport";

const SERVER: McpCommandServer = { name: "notes", transport: "stdio", command: "notes-mcp", args: ["--stdio"], envFromEnv: { NOTES_TOKEN: "ZEROS_MCP_NOTES_TOKEN" } };

/** A command server on pipes: answers initialize and tools/list unless told to stay silent or exit. */
function fakeProcess(mode: "answers" | "silent" | "exits") {
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  let exit!: (value: { code: number | null }) => void;
  const exited = new Promise<{ code: number | null }>((resolve) => { exit = resolve; });
  const stop = vi.fn(async () => { exit({ code: null }); stderr.end(); });
  let pending = "";
  stdin.on("data", (chunk: Buffer) => {
    pending += chunk.toString();
    for (let index = pending.indexOf("\n"); index >= 0; index = pending.indexOf("\n")) {
      const message = JSON.parse(pending.slice(0, index)) as { id?: number; method: string };
      pending = pending.slice(index + 1);
      if (mode !== "answers" || message.id === undefined) continue;
      const result = message.method === "initialize"
        ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "notes", version: "1" } }
        : { tools: [{ name: "search", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }, { name: "write", inputSchema: { type: "object" } }] };
      stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`);
    }
  });
  const handle: McpProcessHandle = { stdin, stdout, stderr, wait: () => exited, stop };
  if (mode === "exits") setTimeout(() => { stderr.end("missing module\n"); exit({ code: 1 }); }, 5);
  return { handle, stop };
}

function deps(mode: "answers" | "silent" | "exits", extra: Partial<McpCommandRunDeps> = {}) {
  const process = fakeProcess(mode);
  const specs: McpProcessSpec[] = [];
  const logs = { capture: vi.fn(), recordFailure: vi.fn(), started: vi.fn() };
  const value: McpCommandRunDeps = {
    launch: vi.fn(async (spec: McpProcessSpec) => { specs.push(spec); return process.handle; }),
    logs,
    baseEnv: async () => ({ PATH: "/usr/bin", HOME: "/Users/arun", ANTHROPIC_API_KEY: "never" }),
    resolveSecrets: (_servers, env) => { env.ZEROS_MCP_NOTES_TOKEN = "s3cret"; },
    timeoutMs: 2_000,
    ...extra,
  };
  return { deps: value, logs, specs, stop: process.stop };
}

describe("Retry runs a saved command server once", () => {
  it("starts it like a chat would, lists its tools, stops it and clears its last failure", async () => {
    const run = deps("answers");
    const result = await runMcpCommandOnce(SERVER, "/work/atlanta", "/repo", run.deps);
    expect(result).toMatchObject({ status: "connected", toolCount: 2, tools: ["search", "write"], readOnlyTools: ["search"] });
    expect(run.specs[0]).toEqual({
      command: "notes-mcp", args: ["--stdio"], cwd: "/work/atlanta", workspaceRoot: "/work/atlanta", repoRoot: "/repo",
      // Only the command basics and the server's own saved variable: never a provider key.
      env: { PATH: "/usr/bin", HOME: "/Users/arun", NOTES_TOKEN: "s3cret" },
    });
    expect(run.logs.capture).toHaveBeenCalledWith("notes", [expect.anything()], ["s3cret"]);
    expect(run.logs.started).toHaveBeenCalledWith(["notes"]);
    expect(run.logs.recordFailure).not.toHaveBeenCalled();
    expect(run.stop).toHaveBeenCalled();
  });

  it("never reports a run as started when its process couldn't be proven stopped", async () => {
    const run = deps("answers");
    run.stop.mockImplementation(async () => { throw new Error("boundary could not prove the stop"); });
    const result = await runMcpCommandOnce(SERVER, "/work/atlanta", "/repo", run.deps);
    expect(result.status).toBe("failed");
    expect(run.stop).toHaveBeenCalledTimes(2);
    expect(run.logs.started).not.toHaveBeenCalled();
    expect(run.logs.recordFailure).toHaveBeenCalledWith("notes", "Zeros couldn’t confirm the command stopped.");
  });

  it("keeps an unproven stop and stops that process before the server runs again", async () => {
    const unstopped = new Map<string, () => Promise<void>>();
    const first = deps("answers", { unstopped });
    first.stop.mockImplementation(async () => { throw new Error("boundary could not prove the stop"); });
    await runMcpCommandOnce(SERVER, "/work/atlanta", "/repo", first.deps);
    expect(unstopped.has("notes")).toBe(true);
    // Still unproven: the next run never starts a second process.
    const blocked = deps("answers", { unstopped });
    expect((await runMcpCommandOnce(SERVER, "/work/atlanta", "/repo", blocked.deps)).status).toBe("failed");
    expect(blocked.deps.launch).not.toHaveBeenCalled();
    // Proven now: the old process is gone and the run goes ahead.
    first.stop.mockImplementation(async () => {});
    const next = deps("answers", { unstopped });
    expect((await runMcpCommandOnce(SERVER, "/work/atlanta", "/repo", next.deps)).status).toBe("connected");
    expect(unstopped.has("notes")).toBe(false);
  });

  it("tries a failed stop once more, and reports the run when that one is proven", async () => {
    const run = deps("answers");
    const stop = run.stop.getMockImplementation()!;
    run.stop.mockImplementationOnce(async () => { throw new Error("boundary could not prove the stop"); }).mockImplementationOnce(stop);
    const result = await runMcpCommandOnce(SERVER, "/work/atlanta", "/repo", run.deps);
    expect(result.status).toBe("connected");
    expect(run.stop).toHaveBeenCalledTimes(2);
    expect(run.logs.started).toHaveBeenCalledWith(["notes"]);
  });

  it("records why a command that exits couldn't start", async () => {
    const run = deps("exits");
    const result = await runMcpCommandOnce(SERVER, "/work/atlanta", "/repo", run.deps);
    expect(result.status).toBe("failed");
    expect(result.stages).toContainEqual({ stage: "transport", status: "passed" });
    expect(run.logs.recordFailure).toHaveBeenCalledWith("notes", "The command exited with code 1.");
    expect(run.logs.started).not.toHaveBeenCalled();
  });

  it("stops a command that never answers and says so", async () => {
    const run = deps("silent", { timeoutMs: 50 });
    const result = await runMcpCommandOnce(SERVER, "/work/atlanta", "/repo", run.deps);
    expect(result.status).toBe("failed");
    expect(run.stop).toHaveBeenCalled();
    expect(run.logs.recordFailure).toHaveBeenCalledWith("notes", expect.stringMatching(/did not answer|exited before/));
  });

  it("never launches when a saved variable is gone, and names it", async () => {
    const run = deps("answers", { resolveSecrets: () => { throw new McpServerStartError("The saved variable NOTES_TOKEN is unavailable. Edit the server to enter it again."); } });
    const result = await runMcpCommandOnce(SERVER, "/work/atlanta", "/repo", run.deps);
    expect(result).toEqual({ status: "failed", stages: [{ stage: "validation", status: "failed" }] });
    expect(run.deps.launch).not.toHaveBeenCalled();
    expect(run.logs.recordFailure).toHaveBeenCalledWith("notes", expect.stringContaining("NOTES_TOKEN"));
  });

  it("records nothing for a cancelled retry", async () => {
    const run = deps("silent");
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 20);
    const result = await runMcpCommandOnce(SERVER, "/work/atlanta", "/repo", run.deps, abort.signal);
    expect(result.status).toBe("failed");
    expect(run.stop).toHaveBeenCalled();
    expect(run.logs.recordFailure).not.toHaveBeenCalled();
  });
});

describe("Retry runs on this Mac", () => {
  const held = () => { let settle!: () => void; const done = new Promise<void>((resolve) => { settle = resolve; }); return { done, settle }; };

  it("keep a cancelled run's slot and id until it has settled", async () => {
    const runs = new McpCommandRuns(2);
    const stopping = held();
    let aborted = false;
    const first = runs.run("r1", async (signal) => { signal.addEventListener("abort", () => { aborted = true; }); await stopping.done; return "first"; });
    runs.cancel("r1");
    expect(aborted).toBe(true);
    // Still stopping: the same id can't start a second run, and it still counts.
    await expect(runs.run("r1", async () => "again")).rejects.toThrow(/still stopping/);
    expect(runs.size).toBe(1);
    const other = held();
    const second = runs.run("r2", async () => { await other.done; return "second"; });
    await expect(runs.run("r3", async () => "third")).rejects.toThrow(/Wait for the current retry/);
    stopping.settle(); other.settle();
    await expect(first).resolves.toBe("first");
    await expect(second).resolves.toBe("second");
    expect(runs.size).toBe(0);
    await expect(runs.run("r1", async () => "again")).resolves.toBe("again");
  });

  it("hold a second Retry for the same server until the first has stopped", async () => {
    const runs = new McpCommandRuns(2);
    const stopping = held();
    const first = runs.run("r1", async () => { await stopping.done; return "first"; }, "notes");
    runs.cancel("r1");
    // The first run is cancelled but its stop hasn't settled: a new request id for the same server must not launch.
    await expect(runs.run("r2", async () => "second", "notes")).rejects.toThrow(/still stopping/);
    await expect(runs.run("r3", async () => "other", "calendar")).resolves.toBe("other");
    stopping.settle();
    await expect(first).resolves.toBe("first");
    await expect(runs.run("r4", async () => "again", "notes")).resolves.toBe("again");
  });

  it("reserve the slot before the run's first await, and free it when the run throws", async () => {
    const runs = new McpCommandRuns(1);
    const lookup = held();
    const pending = runs.run("r1", async (signal) => { await lookup.done; if (signal.aborted) return "skipped"; return "ran"; });
    runs.cancel("r1");
    await expect(runs.run("r2", async () => "late")).rejects.toThrow(/Wait for the current retry/);
    lookup.settle();
    await expect(pending).resolves.toBe("skipped");
    await expect(runs.run("r3", async () => { throw new Error("gone"); })).rejects.toThrow("gone");
    expect(runs.size).toBe(0);
  });
});
