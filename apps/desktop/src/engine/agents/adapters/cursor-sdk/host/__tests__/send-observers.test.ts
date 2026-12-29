import { afterEach, describe, expect, it, vi } from "vitest";
import { CursorHostClient, type HostTransport } from "../host-client";
import type { CursorSdkSendOptions } from "../../adapter";

class Transport implements HostTransport {
  requests: Array<{ id: number; op: string; args: Record<string, unknown> }> = [];
  writes: Array<((error?: Error | null) => void) | undefined> = [];
  onSend?: () => void;
  line?: (line: string) => void;
  send(line: string, onWrite?: (error?: Error | null) => void) { this.onSend?.(); this.requests.push(JSON.parse(line)); this.writes.push(onWrite); }
  onLine(listener: (line: string) => void) { this.line = listener; }
  onExit(_listener: () => void) {}
  dispose() {}
  reply(result: unknown) { this.line?.(JSON.stringify({ k: "res", id: this.requests.at(-1)!.id, ok: true, result }) + "\n"); }
}
const clients: CursorHostClient[] = [];
afterEach(async () => { for (const client of clients.splice(0)) await client.dispose(); });
async function setup() {
  const transport = new Transport(), client = new CursorHostClient(() => transport); clients.push(client);
  const creating = client.module().Agent.create({}); transport.reply({ agentId: "native" });
  return { client, transport, agent: await creating };
}
describe("Cursor host send observers", () => {
  it("registers the summarize run before early summary events and retains its native identity", async () => {
    const f = await setup();
    const pending = f.agent.summarize!();
    const request = f.transport.requests.at(-1)!;
    expect(request.op).toBe("agent.summarize");
    expect(request.args).toMatchObject({ agentId: "native" });
    expect(request.args).not.toHaveProperty("message");
    const summary = { type: "summary", agent_id: "native", run_id: "native-summary", status: "completed" };
    f.transport.line?.(JSON.stringify({ k: "ev", ev: "run.msg", runId: request.args.runId, msg: summary }) + "\n");
    f.transport.reply({ sdkRunId: "native-summary" });
    const run = await pending;
    f.transport.line?.(JSON.stringify({ k: "ev", ev: "run.streamEnd", runId: request.args.runId }) + "\n");
    const items = []; for await (const item of run.stream()) items.push(item);
    expect(run.id).toBe("native-summary"); expect(items).toEqual([summary]);
    const waiting = run.wait(); expect(f.transport.requests.at(-1)!.op).toBe("run.wait");
    f.transport.reply({ status: "finished" }); await waiting;
  });
  it("reports the native write and run creation outside the wire options", async () => {
    const f = await setup(), observer = vi.fn();
    const pending = f.agent.send({ text: "Synthetic" }, { onNativePromptStage: observer } satisfies CursorSdkSendOptions);
    expect(f.transport.requests.at(-1)!.args.options).toEqual({});
    expect(observer).not.toHaveBeenCalled(); f.transport.writes.at(-1)?.();
    f.transport.reply({ sdkRunId: "native-run" }); await pending;
    expect(observer.mock.calls).toEqual([["native_write"], ["sdk_run_created"]]);
  });
  it("does not claim a native write when the transport write throws", async () => {
    const f = await setup(), observer = vi.fn();
    f.transport.onSend = () => { throw new Error("Synthetic transport failure"); };
    await expect(f.agent.send({ text: "Synthetic" }, { onNativePromptStage: observer } satisfies CursorSdkSendOptions)).rejects.toThrow("Synthetic transport failure");
    expect(observer).not.toHaveBeenCalled();
  });
  it.each(["send", "resumeTurn"])("pauses %s for an approval, answers and handles withdrawal", async op => {
    const f = await setup();
    const signals: AbortSignal[] = [];
    let approve!: () => void;
    const onToolApproval = vi.fn((_request: Record<string, unknown>, context: { signal: AbortSignal }) => {
      signals.push(context.signal);
      return signals.length === 1
        ? new Promise<{ kind: "approved" }>((resolve) => { approve = () => resolve({ kind: "approved" }); })
        : new Promise<never>(() => {});
    });
    vi.useFakeTimers();
    const options = { local: { force: true, onToolApproval } } satisfies CursorSdkSendOptions;
    const pending = op === "send" ? f.agent.send({ text: "Synthetic" }, options) : f.agent.resumeTurn!(options);
    const failed = vi.fn();
    void pending.catch(failed);
    const sent = f.transport.requests.at(-1)!;
    expect(sent.args.options).toEqual({ local: { force: true } });
    expect(sent.args.observers).toMatchObject({ toolApproval: true });
    const runId = sent.args.runId;
    const request = { kind: "shell", command: "rm -rf build", workingDirectory: "/repo" };
    f.transport.line?.(JSON.stringify({ k: "ev", ev: "run.toolApproval", runId, approvalId: "a1", request }) + "\n");
    await vi.waitFor(() => expect(onToolApproval).toHaveBeenCalledWith(request, expect.anything()));
    try { await vi.advanceTimersByTimeAsync(2 * 60 * 60_000); } finally { vi.useRealTimers(); }
    expect(failed).not.toHaveBeenCalled();
    approve();
    await vi.waitFor(() => expect(f.transport.requests.at(-1)).toMatchObject({
      op: "approval.respond", args: { approvalId: "a1", decision: { kind: "approved" } },
    }));
    f.transport.line?.(JSON.stringify({ k: "ev", ev: "run.toolApproval", runId, approvalId: "a2", request }) + "\n");
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    f.transport.line?.(JSON.stringify({ k: "ev", ev: "run.toolApprovalSettled", runId, approvalId: "a2" }) + "\n");
    expect(signals[1]!.aborted).toBe(true);
    expect(signals[0]!.aborted).toBe(false);
    f.transport.line?.(JSON.stringify({ k: "res", id: sent.id, ok: true, result: { sdkRunId: "native-run" } }) + "\n");
    await pending;
  });
  it("rejects a tool approval for a run without a handler", async () => {
    const f = await setup(), pending = f.agent.send({ text: "Synthetic" }, { model: "explicit-model" });
    const sent = f.transport.requests.at(-1)!, runId = sent.args.runId;
    f.transport.line?.(JSON.stringify({ k: "ev", ev: "run.toolApproval", runId, approvalId: "a3", request: { kind: "delete", path: "/x" } }) + "\n");
    expect(f.transport.requests.at(-1)).toMatchObject({
      op: "approval.respond", args: { approvalId: "a3", decision: { kind: "rejected", reason: "This action needs approval and no one approved it." } },
    });
    f.transport.line?.(JSON.stringify({ k: "res", id: sent.id, ok: true, result: { sdkRunId: "native-run" } }) + "\n");
    await pending;
  });
  it("sends plain options unchanged", async () => {
    const f = await setup(), pending = f.agent.send({ text: "Synthetic" }, { model: "explicit-model" });
    expect(f.transport.requests.at(-1)!.args.options).toEqual({ model: "explicit-model" });
    f.transport.reply({ sdkRunId: "native-run" }); await pending;
  });
});
