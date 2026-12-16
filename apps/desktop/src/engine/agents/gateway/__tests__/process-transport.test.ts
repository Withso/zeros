import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { BoundaryProcess, PreparedBoundary, RepoTaskBoundaryFactory } from "../../containment/types";
import { boundaryProcessLauncher, McpProcessTransport, type McpProcessHandle, type McpProcessSpec } from "../process-transport";
import { MAX_MCP_RESPONSE_BYTES } from "../response-limit";

const SPEC: McpProcessSpec = { command: "notes-mcp", args: ["--stdio"], cwd: "/work/atlanta", env: { PATH: "/usr/bin", TOKEN: "t" }, workspaceRoot: "/work/atlanta", repoRoot: "/repo" };

function fakeBoundary(spawnError?: Error) {
  const stopAndProve = vi.fn(async () => {});
  const spawn = vi.fn(async () => {
    if (spawnError) throw spawnError;
    return { pid: 1, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), wait: () => new Promise(() => {}) } as unknown as BoundaryProcess;
  });
  const factory = vi.fn(async () => ({ spawn, stopAndProve }) as unknown as PreparedBoundary) as unknown as RepoTaskBoundaryFactory & ReturnType<typeof vi.fn>;
  return { factory, spawn, stopAndProve };
}

describe("command server processes", () => {
  it("start inside the execution boundary with exactly the projected environment, and stop through it", async () => {
    const { factory, spawn, stopAndProve } = fakeBoundary();
    const handle = await boundaryProcessLauncher(factory)(SPEC, new AbortController().signal);
    expect(factory).toHaveBeenCalledWith(expect.objectContaining({ cwd: "/work/atlanta", workspaceRoot: "/work/atlanta", repoRoot: "/repo", env: SPEC.env }));
    expect(spawn).toHaveBeenCalledWith({ command: "notes-mcp", args: ["--stdio"], cwd: "/work/atlanta", env: SPEC.env, stdio: "pipe", cpuPriority: "below-normal" });
    await handle.stop();
    expect(stopAndProve).toHaveBeenCalledOnce();
  });

  it("stop the boundary when the spawn fails, and never start for a cancelled chat", async () => {
    const failing = fakeBoundary(new Error("spawn ENOENT"));
    await expect(boundaryProcessLauncher(failing.factory)(SPEC, new AbortController().signal)).rejects.toThrow(/ENOENT/);
    expect(failing.stopAndProve).toHaveBeenCalledOnce();
    const cancelled = fakeBoundary();
    const abort = new AbortController();
    abort.abort();
    await expect(boundaryProcessLauncher(cancelled.factory)(SPEC, abort.signal)).rejects.toThrow();
    expect(cancelled.factory).not.toHaveBeenCalled();
  });

  it("bounds stdout: output past the message limit without a newline stops the process", async () => {
    const stdout = new PassThrough();
    const stop = vi.fn(async () => {});
    const handle: McpProcessHandle = { stdin: new PassThrough(), stdout, stderr: new PassThrough(), wait: () => new Promise(() => {}), stop };
    const transport = new McpProcessTransport(async () => handle);
    const errors: Error[] = [];
    transport.onerror = (error) => errors.push(error);
    const closed = new Promise<void>((resolve) => { transport.onclose = resolve; });
    await transport.start();
    stdout.write(Buffer.alloc(MAX_MCP_RESPONSE_BYTES + 1, 120));
    await closed;
    expect(stop).toHaveBeenCalledOnce();
    expect(errors[0]?.message).toMatch(/not a valid MCP message/);
  });
});
