import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { CloudWorker } from "../worker";
import { FakeDriver, FakeRelay, config } from "./worker-fixtures";
import { repositoryFixture } from "../workspace/__tests__/repository-fixture";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const command = (n: number, cwd: string, line: string) => ({ workspaceId: "11111111-1111-4111-8111-111111111111", requestId: `22222222-2222-4222-8222-22222222222${n}`, command: line, cwd, timeoutMs: 60_000 });

async function setup() {
  const f = await repositoryFixture();
  const waiting: ReturnType<typeof command>[] = [], results: Record<string, unknown>[] = [];
  let hinted: (() => void) | undefined;
  const aborted = (signal?: AbortSignal) => new Promise<never>((_resolve, reject) => { const stop = () => reject(new Error("aborted")); if (signal?.aborted) stop(); else signal?.addEventListener("abort", stop, { once: true }); });
  const relay = Object.assign(new FakeRelay(), {
    promptRequest: async (operation: string, _body: unknown, signal?: AbortSignal) => {
      if (operation !== "pull") return {};
      if (!waiting.length) await Promise.race([new Promise<void>(resolve => { hinted = resolve; }), aborted(signal)]);
      return { prompts: [], stops: [], ...(waiting.length ? { commands: true } : {}) };
    },
    workspaceCommand: async (_method: string, path: string, body: unknown, _timeoutMs: number, signal?: AbortSignal): Promise<Record<string, unknown>> => {
      if (path.endsWith("/start")) return { command: waiting.shift() ?? null };
      if (path.endsWith("/result")) { results.push(body as Record<string, unknown>); return {}; }
      return aborted(signal);
    },
  });
  const worker = new CloudWorker({ directory: f.state, homeDirectory: f.directory, transport: relay, prepareCheckout: async () => {},
    workspaceServices: { watch: false }, drivers: { codex: () => new FakeDriver() } });
  let disposed = false;
  const dispose = async () => { if (!disposed) { disposed = true; await worker.dispose(); } };
  cleanups.push(dispose);
  worker.start();
  await relay.receive({ ...config, workspace: f.scope.workspace, promptOutbox: 1 });
  return { f, worker, results, dispose, approve: (item: ReturnType<typeof command>) => { waiting.push(item); hinted?.(); } };
}

it("runs an approved command in its folder with this workspace's own environment, and nothing of the worker's", async () => {
  process.env.ZEROS_ONLY_THE_WORKER = "hidden";
  cleanups.push(async () => { delete process.env.ZEROS_ONLY_THE_WORKER; });
  const { f, results, approve, worker } = await setup();
  approve(command(1, f.root, "pwd; echo \"[$ZEROS_ONLY_THE_WORKER]\"; git rev-parse --is-inside-work-tree"));
  await expect.poll(() => results.length, { timeout: 10_000 }).toBe(1);
  expect(results[0]).toMatchObject({ outcome: "completed", code: 0, stdout: `${await realpath(f.root)}\n[]\ntrue\n` });
  await expect.poll(() => worker.runtimeCensus.tools).toBe(false);
});

it("counts a running command as work, and ends it when the worker stops", async () => {
  const { f, worker, results, approve, dispose } = await setup();
  approve(command(2, f.root, "echo $$ > pid; sleep 300"));
  const pid = async () => Number(await readFile(join(f.root, "pid"), "utf8").catch(() => ""));
  await expect.poll(pid, { timeout: 10_000 }).toBeGreaterThan(0);
  expect(worker.runtimeCensus.tools).toBe(true);
  const running = await pid();
  await dispose();
  expect(() => process.kill(running, 0)).toThrow();
  expect(results).toEqual([]);
});
