import { createServer } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Readable } from "node:stream";
import * as stats from "../resources/process-stat";
import { McpHttpLauncher, resolveMcpCwd } from "./launcher";

vi.mock("../resources/process-stat", async importOriginal => ({ ...await importOriginal<typeof import("../resources/process-stat")>() }));
const running = (pid: number) => { const stat = stats.processStat(pid); return !!stat && !["Z", "X"].includes(stat.state); };

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "zeros-mcp-launch-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const server = createServer(socket => socket.end());
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return { root, server, port, url: `http://127.0.0.1:${port}/mcp` };
}
const close = (server: ReturnType<typeof createServer>) => new Promise<void>(resolve => server.close(() => resolve()));

describe("launched loopback MCP lifecycle", () => {
  it("starts once on demand, passes literal args/env/cwd, and stops on dispose", async () => {
    const { root, server, port, url } = await fixture();
    await close(server);
    const marker = join(root, "launch.json");
    const launcher = new McpHttpLauncher({ command: process.execPath, args: ["-e",
      `require('node:fs').appendFileSync(process.env.MCP_MARKER, JSON.stringify([process.cwd(),process.argv[1],process.env.MCP_VALUE])); require('node:net').createServer(s=>s.end()).listen(${port},'127.0.0.1');`,
      "$(must-stay-literal)"], env: { MCP_MARKER: marker, MCP_VALUE: "fixture-value" }, listenUrl: url, workspaceRoot: root });
    cleanups.push(() => launcher.dispose());
    await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
    await Promise.all([launcher.ensureRunning(), launcher.ensureRunning()]);
    expect(JSON.parse(await readFile(marker, "utf8"))).toEqual([root, "$(must-stay-literal)", "fixture-value"]);
    await launcher.dispose();
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
    await close(server);
    await expect(launcher.ensureRunning()).rejects.toThrow("closed");
  });

  it("hands a launched server's stdout and stderr to its output sink (U11)", async () => {
    const { root, server, port, url } = await fixture();
    await close(server);
    const seen: string[] = [];
    const launcher = new McpHttpLauncher({ command: process.execPath, args: ["-e",
      `console.log('out line'); console.error('err line'); require('node:net').createServer(s=>s.end()).listen(${port},'127.0.0.1');`],
      listenUrl: url, workspaceRoot: root,
      onOutput: (streams: readonly Readable[]) => { for (const stream of streams) stream.on("data", (chunk: Buffer) => seen.push(chunk.toString().trim())); } });
    cleanups.push(() => launcher.dispose());
    await launcher.ensureRunning();
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(seen.sort()).toEqual(["err line", "out line"]);
  });

  it("does not hand the worker's own environment to a launched server", async () => {
    const { root, server, port, url } = await fixture();
    await close(server);
    const marker = join(root, "env.json");
    process.env.ZEROS_FIXTURE_WORKER_SECRET = "worker-secret";
    cleanups.push(async () => { delete process.env.ZEROS_FIXTURE_WORKER_SECRET; });
    const launcher = new McpHttpLauncher({ command: process.execPath, args: ["-e",
      `require('node:fs').writeFileSync(process.argv[1], JSON.stringify(process.env)); require('node:net').createServer(s=>s.end()).listen(${port},'127.0.0.1');`,
      marker], env: { MCP_VALUE: "fixture-value" }, listenUrl: url, workspaceRoot: root });
    cleanups.push(() => launcher.dispose());
    await launcher.ensureRunning();
    const env = JSON.parse(await readFile(marker, "utf8")) as Record<string, string>;
    expect(env).toMatchObject({ MCP_VALUE: "fixture-value", PATH: process.env.PATH });
    expect(env).not.toHaveProperty("ZEROS_FIXTURE_WORKER_SECRET");
  });

  it("refuses an occupied endpoint before executing a command", async () => {
    const { root, server, url } = await fixture();
    cleanups.push(() => close(server));
    const marker = join(root, "unexpected");
    const launcher = new McpHttpLauncher({ command: process.execPath, args: ["-e", `require('node:fs').writeFileSync(process.argv[1], 'launched')`, marker], listenUrl: url, workspaceRoot: root });
    cleanups.push(() => launcher.dispose());
    await expect(launcher.ensureRunning()).rejects.toThrow("already in use");
    await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("bounds startup and cancels an abandoned launch without idle retries", async () => {
    const { root, server, url } = await fixture();
    await close(server);
    const launcher = new McpHttpLauncher({ command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], listenUrl: url,
      workspaceRoot: root, startupTimeoutMs: 150, terminateTimeoutMs: 100 });
    cleanups.push(() => launcher.dispose());
    await expect(launcher.ensureRunning()).rejects.toThrow("start");
    const controller = new AbortController();
    const pending = launcher.ensureRunning(controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow();
    await launcher.dispose();
  });

  describe("when a server ends by itself", () => {
    /** Listens until `stop` appears, and leaves `leaves` behind in its group. Each start adds its numbers to `started`. */
    async function endingServer(leaves = "", sink = false) {
      const { root, server, port, url } = await fixture();
      await close(server);
      const launcher = new McpHttpLauncher({ command: process.execPath, args: ["-e",
        `const fs = require('node:fs'), child = ${leaves ? `require('node:child_process').spawn('sleep', ['60'], { stdio: '${leaves}' })` : "{}"};
         fs.appendFileSync('started', JSON.stringify([process.pid, child.pid ?? 0]) + '\\n');
         require('node:net').createServer(s=>s.end()).listen(${port},'127.0.0.1');
         setInterval(() => { if (fs.existsSync('stop')) { fs.rmSync('stop'); process.exit(); } }, 20);`],
        listenUrl: url, workspaceRoot: root, ...(sink ? { onOutput: (streams: readonly Readable[]) => { for (const stream of streams) stream.resume(); } } : {}) });
      cleanups.push(() => launcher.dispose());
      const started = async () => (await readFile(join(root, "started"), "utf8")).trim().split("\n").map(line => JSON.parse(line) as [number, number]);
      const gone = (pid: number) => expect.poll(() => running(pid), { timeout: 3_000 }).toBe(false);
      await launcher.ensureRunning();
      return { launcher, started, gone, end: async () => {
        const [pid] = (await started()).at(-1)!;
        await writeFile(join(root, "stop"), "");
        await gone(pid);
      } };
    }

    it("sends nothing to its number at the next start, as another process may have it by then", async () => {
      const f = await endingServer();
      await f.end();
      const [[pid]] = await f.started() as [[number, number]], { processStat } = stats;
      vi.spyOn(stats, "processStat").mockImplementation(number => number === pid
        ? stats.parseProcessStat(`${pid} (somebody) S 1 ${pid} ${pid} ${"0 ".repeat(15)}99999999999`) : processStat(number));
      const kill = process.kill.bind(process), signals: unknown[] = [];
      vi.spyOn(process, "kill").mockImplementation((number, signal) => {
        if (Math.abs(number) !== pid) return kill(number, signal);
        if (signal !== 0) signals.push([number, signal]);
        return true;
      });
      await f.launcher.ensureRunning();
      await f.launcher.dispose();
      expect(await f.started()).toHaveLength(2);
      expect(signals).toEqual([]);
    });

    it("ends what it left behind at once", async () => {
      const f = await endingServer("ignore");
      const [[, left]] = await f.started() as [[number, number]];
      expect(running(left)).toBe(true);
      await f.end();
      await f.gone(left);
    });

    it("stays up while something it started holds its output, and ends that on dispose", async () => {
      const f = await endingServer("inherit", true);
      const [[, left]] = await f.started() as [[number, number]];
      await f.end();
      await f.launcher.ensureRunning();
      expect(await f.started()).toHaveLength(1);
      expect(running(left)).toBe(true);
      await f.launcher.dispose();
      await f.gone(left);
    });
  });

  it("rejects remote endpoints and expands cwd relative to the runtime", () => {
    for (const listenUrl of ["https://127.0.0.1:123/mcp", "http://example.test/mcp", "http://user@127.0.0.1/mcp", "http://127.0.0.1/mcp#x"])
      expect(() => new McpHttpLauncher({ command: "node", listenUrl, workspaceRoot: "/repo" })).toThrow();
    expect(resolveMcpCwd("../tools", "/workspace/repo", "/home/runtime")).toBe("/workspace/tools");
    expect(resolveMcpCwd("~/tools", "/workspace/repo", "/home/runtime")).toBe("/home/runtime/tools");
    expect(resolveMcpCwd(undefined, "/workspace/repo", "/home/runtime")).toBe("/workspace/repo");
  });
});
