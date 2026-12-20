import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentGateway } from "../gateway";
import type { AgentAdapter, NativePromptOutputKind } from "../types";
import type { PreparedBoundary } from "../containment/types";
import { testExecutionBoundary } from "./helpers/test-execution-boundary";

const blocks = [{ type: "text" as const, text: "Synthetic" }];
const completed = { stopReason: "end_turn" as const, response: { stopReason: "end_turn" as const } };
const gateways: AgentGateway[] = [];
afterEach(async () => { for (const gateway of gateways.splice(0)) await gateway.dispose(); });
function setup(capabilityPorts?: AgentAdapter["capabilityPorts"]) {
  const gateway = new AgentGateway({ projectRoot: "/tmp/zeros-output-fixture", executionBoundary: testExecutionBoundary(),
    events: { onSessionUpdate() {}, onPermissionRequest() {}, onQuestionRequest() {}, onAgentStderr() {}, onAgentExit() {} } });
  gateways.push(gateway);
  const prompt = vi.fn<AgentAdapter["prompt"]>();
  const internal = gateway as unknown as { adapters: Map<string, AgentAdapter>; executionToAgent: Map<string, string>;
    executionBoundaries: Map<string, PreparedBoundary>; executionToCwd: Map<string, string>;
    browserEnabled(agentId: string, executionId: string): boolean };
  const unused = async () => { throw new Error("Unexpected adapter startup in prompt fixture"); };
  const adapter: AgentAdapter = { agentId: "fixture", capabilityPorts, initialize: unused, newSession: unused, loadSession: unused, listSessions: unused,
    cancel: async () => {}, prompt, disposeSession: async () => {}, dispose: async () => {} };
  internal.adapters.set("fixture", adapter);
  internal.executionToAgent.set("execution", "fixture");
  return { gateway, prompt, internal };
}
describe("Local background prompt handoff", () => {
  it("drops a stale reservation before handoff and releases it for the next turn", async () => {
    const { gateway, prompt } = setup({ backgroundWork: { promptAdmission: () => "reuse" } });
    const admission = gateway.admitLocalPrompt("fixture", "execution");
    if (admission.kind !== "reserved") throw new Error("Expected a handoff reservation");
    const desktop = new AbortController();
    desktop.abort();
    prompt.mockResolvedValue(completed);
    await expect(gateway.prompt("fixture", "execution", blocks, "old", undefined, undefined,
      admission, desktop.signal)).resolves.toEqual({ stopReason: "cancelled" });
    expect(prompt).not.toHaveBeenCalled();
    await admission.settled;
  });

  it("does not dispatch after a desktop change during browser reconciliation", async () => {
    const desktop = new AbortController();
    const updateUse = vi.fn(async () => { desktop.abort(); });
    const { gateway, prompt, internal } = setup({ browser: { updateUse, nativeSession: true } });
    internal.executionToCwd.set("execution", "/tmp/zeros-output-fixture");
    vi.spyOn(internal, "browserEnabled").mockReturnValue(true);
    prompt.mockResolvedValue(completed);
    await expect(gateway.prompt("fixture", "execution", blocks, "old", undefined, undefined,
      undefined, desktop.signal)).resolves.toEqual({ stopReason: "cancelled" });
    expect(updateUse).toHaveBeenCalledOnce();
    expect(prompt).not.toHaveBeenCalled();
  });

  it("keeps the response and output of a turn already dispatched when the desktop leaves", async () => {
    const desktop = new AbortController();
    const { gateway, prompt } = setup();
    const output = vi.fn();
    prompt.mockImplementationOnce(async opts => {
      desktop.abort();
      opts.onNativeOutput?.("text", 42);
      return completed;
    });
    await expect(gateway.prompt("fixture", "execution", blocks, "live", undefined, output,
      undefined, desktop.signal)).resolves.toEqual(completed.response);
    expect(prompt).toHaveBeenCalledOnce();
    expect(output).toHaveBeenCalledWith("text", 42);
  });

  it("keeps the admitted browser setting and blocks an automatic refresh during handoff", async () => {
    const updateUse = vi.fn();
    let processOwnsTask = true;
    const { gateway, prompt, internal } = setup({
      browser: { updateUse, nativeSession: true },
      backgroundWork: { promptAdmission: ({ browserEnabled }) =>
        processOwnsTask ? browserEnabled ? "restart" : "reuse" : undefined },
    });
    internal.executionToCwd.set("execution", "/tmp/zeros-output-fixture");
    const browser = vi.spyOn(internal, "browserEnabled").mockReturnValue(false);
    const admission = gateway.admitLocalPrompt("fixture", "execution");
    if (admission.kind !== "reserved") throw new Error("Expected a handoff reservation");
    browser.mockReturnValue(true);
    expect(gateway.blocksLocalCapabilityRefresh("fixture", "execution")).toBe(true);
    prompt.mockResolvedValue(completed);
    await gateway.prompt("fixture", "execution", blocks, "turn", undefined, undefined, admission);
    expect(updateUse).not.toHaveBeenCalled();
    expect(gateway.admitLocalPrompt("fixture", "execution").kind).toBe("deferred");
    expect(gateway.blocksLocalCapabilityRefresh("fixture", "execution")).toBe(true);
    processOwnsTask = false;
    expect(gateway.blocksLocalCapabilityRefresh("fixture", "execution")).toBe(false);
  });

  it.each(["native_write", "native_acceptance_ack"] as const)("holds a restart-setting mutation until %s", async (stage) => {
    let restart = false;
    const setMode = vi.fn(async () => { restart = true; });
    const { gateway, prompt } = setup({
      backgroundWork: { promptAdmission: () => restart ? "restart" : "reuse" },
      turnControl: { setMode },
    });
    const admission = gateway.admitLocalPrompt("fixture", "execution");
    expect(admission.kind).toBe("reserved");
    if (admission.kind !== "reserved") throw new Error("Expected a handoff reservation");
    // The checkpoint awaits Git. A user changes mode before it has completed.
    const modeChange = gateway.setMode("fixture", "execution", "plan");
    let finish!: () => void;
    const completion = new Promise<void>(resolve => { finish = resolve; });
    prompt.mockImplementation(async opts => {
      expect(restart).toBe(false);
      opts.onNativePromptStage?.("sdk_run_created");
      await Promise.resolve();
      expect(setMode).not.toHaveBeenCalled();
      opts.onNativePromptStage?.(stage);
      await completion;
      return completed;
    });
    const inFlight = gateway.prompt("fixture", "execution", blocks, "turn", undefined, undefined, admission);
    try {
      await modeChange;
      expect(prompt).toHaveBeenCalledOnce();
      expect(setMode).toHaveBeenCalledOnce();
      expect(gateway.admitLocalPrompt("fixture", "execution").kind).toBe("deferred");
    } finally {
      finish();
      await inFlight;
    }
  });
});
describe("original native prompt output observer", () => {
  it("keeps the trusted original frame arrival sample through a delayed ownership ACK", async () => {
    const f = setup(), output = vi.fn();
    f.prompt.mockImplementation(async opts => {
      // The native producer observed this original frame at40ms, and only
      // proved its ownership at200ms. Gateway must not resample it as200.
      opts.onNativeOutput?.("text", 40);
      return completed;
    });
    await f.gateway.prompt("fixture", "execution", blocks, "turn", undefined, output);
    expect(output).toHaveBeenCalledExactlyOnceWith("text", 40);
  });
  it("forwards only explicit text/tool observations, independently of credential-use stage", async () => {
    const f = setup(), output = vi.fn(), stage = vi.fn();
    f.prompt.mockImplementation(async opts => {
      expect(output).not.toHaveBeenCalled();
      opts.onNativeOutput?.("text"); opts.onNativeOutput?.("tool");
      opts.onNativeOutput?.("thought" as NativePromptOutputKind);
      return completed;
    });
    await f.gateway.prompt("fixture", "execution", blocks, "turn", stage, output);
    expect(output.mock.calls).toEqual([["text"], ["tool"]]); expect(stage).not.toHaveBeenCalled();
  });
  it("does not relabel a prior turn callback as the newer warm turn", async () => {
    const f = setup(), first = vi.fn(), second = vi.fn();
    let prior: AgentAdapter["prompt"] extends (opts: infer P) => unknown ? P : never;
    f.prompt.mockImplementationOnce(async opts => { prior = opts; return completed; });
    await f.gateway.prompt("fixture", "execution", blocks, "turn-1", undefined, first);
    f.prompt.mockImplementationOnce(async opts => {
      prior.onNativeOutput?.("text"); opts.onNativeOutput?.("tool"); return completed;
    });
    await f.gateway.prompt("fixture", "execution", blocks, "turn-2", undefined, second);
    expect(first).not.toHaveBeenCalled(); expect(second).toHaveBeenCalledExactlyOnceWith("tool");
  });
  it("fences replaced execution/boundary ownership and keeps observer failures inert", async () => {
    const f = setup(), output = vi.fn(() => { throw new Error("Synthetic observer failure"); });
    f.prompt.mockImplementation(async opts => {
      opts.onNativeOutput?.("text"); f.internal.executionToAgent.set("execution", "replacement");
      opts.onNativeOutput?.("tool"); return completed;
    });
    await expect(f.gateway.prompt("fixture", "execution", blocks, "turn", undefined, output)).resolves.toEqual(completed.response);
    expect(output).toHaveBeenCalledExactlyOnceWith("text");
  });
  it("preserves ordinary Personal Local and organization-local prompt options", async () => {
    const f = setup(); f.prompt.mockResolvedValue(completed);
    await f.gateway.prompt("fixture", "execution", blocks, "turn");
    expect(f.prompt).toHaveBeenCalledExactlyOnceWith({ sessionId: "execution", turnId: "turn", prompt: blocks });
  });
});
