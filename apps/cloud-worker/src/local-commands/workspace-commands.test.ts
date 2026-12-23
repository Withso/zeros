import { describe, expect, it, vi } from "vitest";
import type { LocalCommandMacResult } from "@zeros/protocol/local-commands";
import type { WorkspaceCommandRun } from "@zeros/protocol/workspace-commands";
import { WorkspaceCommands } from "./workspace-commands";

const command = (n: number): WorkspaceCommandRun => ({ workspaceId: "11111111-1111-4111-8111-111111111111", requestId: `22222222-2222-4222-8222-22222222222${n}`,
  command: `echo ${n}`, cwd: "/home/user/zeros/app", timeoutMs: 60_000 });
const failure = (status: number) => Object.assign(new Error("refused"), { status });
const done: LocalCommandMacResult = { outcome: "completed", code: 0, stdout: "", stderr: "" };

/** A control plane with approved commands: one start id always answers with the same command. */
function setup(waiting: WorkspaceCommandRun[], options: { run?: (command: WorkspaceCommandRun, signal: AbortSignal) => Promise<LocalCommandMacResult>; admit?: () => (() => void) | Promise<() => void> } = {}) {
  const started = new Map<string, WorkspaceCommandRun | null>(), results: Array<{ path: string; body: unknown }> = [], ended = new Set<string>(), changed = vi.fn();
  const wake = new Set<() => void>();
  const faults: Partial<Record<"start" | "watch" | "result", unknown[]>> = {};
  let held = 0;
  const call = vi.fn(async (method: "GET" | "POST", path: string, body: unknown, _timeoutMs: number, signal?: AbortSignal): Promise<Record<string, unknown>> => {
    const kind = path.endsWith("/start") ? "start" : path.endsWith("/result") ? "result" : "watch";
    if (kind === "start") { const { startId } = body as { startId: string }; if (!started.has(startId)) started.set(startId, waiting.shift() ?? null); }
    const fault = faults[kind]?.shift();
    if (fault) throw fault;
    if (kind === "start") return { command: started.get((body as { startId: string }).startId)! };
    if (kind === "result") { results.push({ path, body }); return {}; }
    if (!ended.has(path)) await new Promise<void>((resolve, reject) => { wake.add(resolve); signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }); });
    return { running: !ended.has(path) };
  });
  const run = vi.fn(options.run ?? (async () => done));
  const commands = new WorkspaceCommands({ call, run, changed, admit: options.admit ?? (() => { held++; let open = true; return () => { if (open) { open = false; held--; } }; }) });
  return { commands, call, run, results, faults, changed, waiting, held: () => held, started,
    end: (item: WorkspaceCommandRun) => { ended.add(`workspace-commands/${item.workspaceId}/${item.requestId}`); for (const resolve of wake) resolve(); wake.clear(); } };
}
const untilAborted = (signal: AbortSignal) => new Promise<void>(resolve => { if (signal.aborted) resolve(); else signal.addEventListener("abort", () => resolve(), { once: true }); });

describe("commands approved for this workspace", () => {
  it("runs every waiting one once, reports each, and holds a runtime replacement off meanwhile", async () => {
    let finish!: () => void; const gate = new Promise<void>(resolve => { finish = resolve; });
    const f = setup([command(1), command(2)], { run: async () => { await gate; return done; } });
    f.commands.hint(); f.commands.hint();
    // The second doesn't wait behind the first.
    await expect.poll(() => f.run.mock.calls.map(([item]) => item.requestId)).toEqual([command(1).requestId, command(2).requestId]);
    expect(f.commands.busy).toBe(true); await expect.poll(f.held).toBe(2);
    finish();
    await expect.poll(() => f.results.map(item => item.path)).toEqual([1, 2].map(n => `workspace-commands/${command(n).workspaceId}/${command(n).requestId}/result`));
    await expect.poll(() => f.commands.busy).toBe(false);
    expect(f.held()).toBe(0); expect(f.results[0]!.body).toEqual(done); expect(f.run).toHaveBeenCalledTimes(2); expect(f.changed).toHaveBeenCalled();
  });

  it("asks again under the same id after a lost reply, so the command it took is the one it runs", async () => {
    const f = setup([command(1)]); f.faults.start = [new Error("socket hang up"), failure(503)];
    f.commands.hint();
    await expect.poll(() => f.results.length).toBe(1);
    expect([...f.started.values()]).toEqual([command(1), null]); expect(f.run).toHaveBeenCalledOnce();
  });

  it("takes one that is approved while it is asking", async () => {
    const f = setup([]);
    f.commands.hint(); f.waiting.push(command(3)); f.commands.hint();
    await expect.poll(() => f.results.length).toBe(1);
  });

  it("stops one that ended for its asker, or that the control plane no longer lets it watch", async () => {
    for (const how of ["ended", "refused"] as const) {
      const f = setup([command(1)], { run: async (_command, signal) => { await untilAborted(signal); return { outcome: "cancelled" }; } });
      if (how === "refused") f.faults.watch = [new Error("offline"), failure(404)];
      f.commands.hint();
      await expect.poll(() => f.run.mock.calls.length).toBe(1);
      if (how === "ended") f.end(command(1));
      await expect.poll(() => f.results.map(item => item.body)).toEqual([{ outcome: "cancelled" }]);
      await expect.poll(() => f.commands.busy).toBe(false);
    }
  });

  it("repeats a result until it is taken, drops a refused one, and says when a command could not start", async () => {
    const f = setup([command(1), command(2)], { run: async item => { if (item.requestId === command(1).requestId) throw new Error("no environment"); return done; } });
    f.faults.result = [new Error("offline"), failure(409)];
    f.commands.hint();
    await expect.poll(() => f.commands.busy).toBe(false);
    expect(f.results).toHaveLength(1);
    expect(f.call.mock.calls.filter(([, path]) => path.endsWith("/result")).map(([, , body]) => body)).toContainEqual({ outcome: "failed", error: "spawn_failed" });
  });

  it("asks nothing where the control plane doesn't know these commands", async () => {
    const f = setup([command(1)]); f.faults.start = [failure(404)];
    f.commands.hint();
    await expect.poll(() => f.commands.busy).toBe(false);
    expect(f.call).toHaveBeenCalledOnce(); expect(f.run).not.toHaveBeenCalled(); expect(f.held()).toBe(0);
  });

  it("ends what runs when the worker stops, without a report, and never waits for a sealed gate", async () => {
    const f = setup([command(1)], { run: async (_command, signal) => { await untilAborted(signal); return { outcome: "cancelled" }; } });
    f.commands.hint();
    await expect.poll(() => f.run.mock.calls.length).toBe(1);
    await f.commands.dispose();
    expect(f.results).toEqual([]); expect(f.held()).toBe(0);
    f.commands.hint(); expect(f.commands.busy).toBe(false);
    let admitted!: (leave: () => void) => void; const leave = vi.fn();
    const sealed = setup([command(1)], { admit: () => new Promise(resolve => { admitted = resolve; }) });
    sealed.commands.hint(); await sealed.commands.dispose();
    admitted(leave); await expect.poll(() => leave.mock.calls.length).toBe(1);
    expect(sealed.call).not.toHaveBeenCalled();
  });
});
