import { TURN_CONTINUATION_PREAMBLE } from "@zeros/protocol/turn-continuation";
import { createHash } from "node:crypto";
import { LocalRuntimeClocks } from "../../../local-runtime-idle";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CursorSdkAdapter, type CursorSdkSendOptions } from "../adapter";
import type { AgentAdapterContext, SessionNotification } from "../../../types";

const sdk = vi.hoisted(() => ({
  create: vi.fn(),
  resume: vi.fn(),
  send: vi.fn(),
  storeGet: vi.fn(),
}));
vi.mock("@cursor/sdk", () => ({
  Agent: { create: sdk.create, resume: sdk.resume, list: vi.fn() },
  Cursor: { models: { list: vi.fn(async () => []) } },
  JsonlLocalAgentStore: class {
    runs = { get: sdk.storeGet };
  },
  getDefaultSdkStateRoot: () => "/synthetic-cursor-credentials",
}));

function setup(localRuntimeIdle?: () => boolean) {
  const events: SessionNotification[] = [];
  const ctx: AgentAdapterContext = {
    localRuntimeIdle, localRuntimeClocks: new LocalRuntimeClocks(),
    projectRoot: "/tmp/cursor-credential-fixture",
    mcpServers: [],
    sessionDirRoot: "/tmp/fixture-sessions",
    emit: {
      onSessionUpdate: (_id, event) => events.push(event),
      onPermissionRequest: () => {},
      onQuestionRequest: () => {},
      onAgentStderr: () => {},
      onAgentExit: () => {},
    },
  };
  return { adapter: new CursorSdkAdapter(ctx), events, clocks: ctx.localRuntimeClocks! };
}
const options = {
  cwd: "/tmp/cursor-credential-fixture",
  env: { CURSOR_API_KEY: "fixture-key" },
};
const prompt = [{ type: "text" as const, text: "Continue" }];
function run(error?: unknown) {
  return {
    id: "run-fixture",
    cancel: vi.fn(async () => {}),
    stream: async function* () {
      yield { type: "status", status: error ? "ERROR" : "FINISHED" };
    },
    wait: async () =>
      error
        ? { status: "error", error }
        : { status: "finished", result: "Done" },
  };
}
beforeEach(() => {
  vi.stubEnv("CURSOR_API_KEY", "");
  vi.stubEnv("CURSOR_RIPGREP_PATH", "/usr/bin/rg");
  const agent = { agentId: "parent", send: sdk.send, close: vi.fn() };
  sdk.create.mockReset().mockResolvedValue(agent);
  sdk.resume.mockReset().mockResolvedValue(agent);
  sdk.send.mockReset().mockResolvedValue(run());
  sdk.storeGet.mockReset().mockResolvedValue(null);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("Cursor credential lifecycle", () => {
  it("keeps a long turn and the next send on the same session after native renewal", async () => {
    const c = setup();
    let release!: () => void;
    const renewed = new Promise<void>((resolve) => {
      release = resolve;
    });
    let streaming = false;
    sdk.send.mockImplementationOnce(
      async (_message, callbacks: CursorSdkSendOptions) => ({
        ...run(),
        stream: async function* () {
          await callbacks.onDelta?.({
            update: { type: "text-delta", text: "Working" },
          });
          streaming = true;
          yield { type: "status", status: "RUNNING" };
          await renewed;
          await callbacks.onDelta?.({
            update: { type: "text-delta", text: " after renewal" },
          });
          yield { type: "status", status: "FINISHED" };
        },
      }),
    );
    const { session } = await c.adapter.newSession(options);
    const settled = vi.fn();
    const pending = c.adapter
      .prompt({ sessionId: session.sessionId, prompt })
      .then((value) => {
        settled();
        return value;
      });
    try {
      await vi.waitFor(() => expect(streaming).toBe(true));
      const later = Date.now() + 61 * 60_000;
      vi.spyOn(Date, "now").mockReturnValue(later);
      expect(settled).not.toHaveBeenCalled();
      release();
      await expect(pending).resolves.toMatchObject({ stopReason: "end_turn" });
      await expect(
        c.adapter.prompt({ sessionId: session.sessionId, prompt }),
      ).resolves.toMatchObject({ stopReason: "end_turn" });
      expect(sdk.create).toHaveBeenCalledOnce();
      expect(sdk.resume).not.toHaveBeenCalled();
      expect(
        c.events.some((event) => event.update.sessionUpdate === "error_notice"),
      ).toBe(false);
    } finally {
      release();
      await pending.catch(() => {});
      await c.adapter.dispose();
    }
  });

  it.each([
    // Captured from the installed 1.0.31 local SDK after a controlled 503 at
    // token renewal. wait() omitted error/code; its run store retained this.
    [
      '[unknown] Server error during API key exchange: {"error":{"message":"Temporary fixture outage."}}',
      "transport-closed",
    ],
    [
      "[unknown] Failed to connect to API key exchange endpoint: Unknown error",
      "transport-closed",
    ],
    ["[unknown] The fixture credential was revoked.", "auth-required"],
    // SDK 1.1 persists native codes in the store's single error string. The
    // neutral message must not erase classification when wait has no detail.
    ["[unauthenticated] Request rejected.", "auth-required"],
    ["[resource_exhausted] Request rejected.", "rate-limited"],
    ["Context mentions [resource_exhausted] in prose.", "protocol-error"],
    [
      { code: "unauthenticated", message: "The access token has expired." },
      "auth-required",
    ],
    [
      { code: "resource_exhausted", message: "Refresh requests are limited." },
      "rate-limited",
    ],
    [
      {
        code: "permission_denied",
        message: "This operation is not permitted.",
      },
      "protocol-error",
    ],
  ])("preserves refresh failure recovery: %j", async (error, kind) => {
    const c = setup();
    // Establish a usable session before its renewal fails.
    const { session } = await c.adapter.newSession(options);
    await c.adapter.prompt({ sessionId: session.sessionId, prompt });
    if (typeof error === "string") {
      const failed = run(error);
      sdk.send.mockResolvedValueOnce({
        ...failed,
        wait: async () => ({ status: "error" }),
      });
      sdk.storeGet.mockResolvedValue({ error });
    } else sdk.send.mockResolvedValueOnce(run(error));
    try {
      await expect(
        c.adapter.prompt({ sessionId: session.sessionId, prompt }),
      ).rejects.toMatchObject({ failure: { kind } });
      expect(sdk.send).toHaveBeenCalledTimes(2);
      expect(sdk.create).toHaveBeenCalledOnce();
      expect(sdk.resume).not.toHaveBeenCalled();
      expect(
        c.events.some(
          (event) =>
            event.update.sessionUpdate === "error_notice" &&
            /Connection lost/.test(event.update.message),
        ),
      ).toBe(kind === "transport-closed");
    } finally {
      await c.adapter.dispose();
    }
  });

  it("resumes the same provider conversation with the replacement credential after reconnect", async () => {
    const c = setup();
    const { session } = await c.adapter.newSession(options);
    await c.adapter.prompt({ sessionId: session.sessionId, prompt });
    await c.adapter.disposeSession(session.sessionId);
    try {
      await c.adapter.loadSession({
        ...options,
        sessionId: "parent",
        env: { CURSOR_API_KEY: "replacement-fixture-key" },
      });
      await expect(
        c.adapter.prompt({ sessionId: "parent", prompt }),
      ).resolves.toMatchObject({ stopReason: "end_turn" });
      expect(sdk.resume).toHaveBeenCalledWith(
        "parent",
        expect.objectContaining({ apiKey: "replacement-fixture-key" }),
      );
      expect(sdk.create).toHaveBeenCalledOnce();
    } finally {
      await c.adapter.dispose();
    }
  });

  const replace = (c: ReturnType<typeof setup>, sessionId: string, key: string) =>
    c.adapter.capabilityPorts.runtimeConfiguration.updateCredentials({
      sessionId,
      keys: ["CURSOR_API_KEY"],
      env: { CURSOR_API_KEY: key },
      authenticationContext: "replacement",
    });

  it("runs the next send under a replacement key without reconnecting", async () => {
    const c = setup();
    const { session } = await c.adapter.newSession(options);
    try {
      await c.adapter.prompt({ sessionId: session.sessionId, prompt });
      await replace(c, session.sessionId, "replacement-fixture-key");
      await expect(
        c.adapter.prompt({ sessionId: session.sessionId, prompt }),
      ).resolves.toMatchObject({ stopReason: "end_turn" });
      // The same agent conversation, now bound to the replacement key.
      expect(sdk.resume).toHaveBeenCalledExactlyOnceWith(
        "parent",
        expect.objectContaining({ apiKey: "replacement-fixture-key" }),
      );
      expect(sdk.create).toHaveBeenCalledOnce();
      expect(sdk.send).toHaveBeenCalledTimes(2);
      // Unchanged keys do not rebuild the agent again.
      await replace(c, session.sessionId, "replacement-fixture-key");
      await c.adapter.prompt({ sessionId: session.sessionId, prompt });
      expect(sdk.resume).toHaveBeenCalledOnce();
    } finally {
      await c.adapter.dispose();
    }
  });

  it("asks for a connection instead of falling back to the previous key", async () => {
    const c = setup();
    const { session } = await c.adapter.newSession(options);
    try {
      await expect(replace(c, session.sessionId, "")).rejects.toMatchObject({
        failure: { kind: "auth-required" },
      });
      await c.adapter.prompt({ sessionId: session.sessionId, prompt });
      // A refused change leaves the session exactly as it was.
      expect(sdk.resume).not.toHaveBeenCalled();
    } finally {
      await c.adapter.dispose();
    }
  });
});

describe("Local Cursor host retirement", () => {
  let adapter: CursorSdkAdapter;
  afterEach(async () => {
    vi.useRealTimers();
    await adapter?.dispose();
  });

  async function finished(allowed = () => true) {
    vi.useFakeTimers();
    const fixture = setup(allowed);
    adapter = fixture.adapter;
    const dispose = vi.fn(async () => {});
    const checkpoint = vi.fn(async (): Promise<string | null> => "saved-root");
    const idle = vi.fn(() => true);
    const runtime = adapter["createSessionRuntime"].bind(adapter);
    vi.spyOn(adapter as unknown as { createSessionRuntime: typeof runtime }, "createSessionRuntime")
      .mockImplementation(async opts => ({ ...await runtime(opts), dispose, hostState: { idle, checkpoint } }));
    const { session: { sessionId } } = await adapter.newSession({
      ...options, env: { ...options.env, ZEROS_PERMISSION_MODE: "ask", CURSOR_MODEL: "auto", ZEROS_THINKING_EFFORT: "high" },
      mcpServers: [{ name: "fixture", transport: "stdio", command: "fixture" }],
    });
    const send = () => adapter.prompt({ sessionId, prompt });
    await send();
    return { ...fixture, dispose, checkpoint, idle, sessionId, send };
  }

  it("does not use a previous execution's checkpoint for an unprompted load", async () => {
    const { dispose, checkpoint, sessionId, clocks } = await finished();
    await adapter.disposeSession(sessionId);
    dispose.mockClear();
    const arm = vi.spyOn(clocks, "arm");
    await adapter.loadSession({ ...options, sessionId: "parent" });
    await vi.advanceTimersByTimeAsync(1_800_000);
    expect(arm).not.toHaveBeenCalled();
    expect(checkpoint).not.toHaveBeenCalled();
    expect(dispose).not.toHaveBeenCalled();
  });

  it.each(["finished", "cancelled"])("times Stop from native %s settlement, including delayed cancellation", async status => {
    const { dispose, send, sessionId, checkpoint } = await finished();
    let finish!: () => void, release!: () => void;
    const cancelling = new Promise<void>(resolve => { release = resolve; });
    const done = new Promise<void>(resolve => { finish = resolve; });
    sdk.send.mockResolvedValueOnce({ ...run(), id: "stopped", cancel: () => cancelling,
      wait: async () => { await done; return { status }; } });
    const prompt = send();
    await vi.advanceTimersByTimeAsync(0);
    const cancel = adapter.cancel({ sessionId });
    finish();
    expect(await prompt).toMatchObject({ stopReason: "cancelled" });
    await vi.advanceTimersByTimeAsync(1_830_000);
    expect(dispose).not.toHaveBeenCalled();
    release();
    await cancel;
    if (status === "cancelled") {
      // A completed predecessor or an unreadable store cannot prove this Stop.
      await vi.advanceTimersByTimeAsync(1_800_000);
      expect(dispose).not.toHaveBeenCalled();
      checkpoint.mockResolvedValue("cancelled:" + createHash("sha256").update("Continue").digest("hex") + ":saved");
    }
    await vi.advanceTimersByTimeAsync(1_799_999);
    expect(dispose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(dispose).toHaveBeenCalledOnce();
    expect(checkpoint).toHaveBeenLastCalledWith(options.cwd, "parent", "stopped");
    if (status === "cancelled") sdk.resume.mockImplementationOnce(async () => {
      checkpoint.mockResolvedValue("changed");
      return { agentId: "parent", send: sdk.send, close: vi.fn() };
    });
    else checkpoint.mockResolvedValueOnce("changed");
    await expect(send()).rejects.toMatchObject({ failure: { kind: "protocol-error" } });
    expect(sdk.send).toHaveBeenCalledTimes(2);
  });

  it.each(["refused", "missing"])("never resends a restored Stop when native continuation is %s", async reason => {
    const { dispose, send, sessionId, checkpoint } = await finished();
    const resumeTurn = vi.fn().mockRejectedValue(Object.assign(new Error("unavailable"), { code: "resume_nothing_saved" }));
    if (reason === "refused") {
      adapter["sessions"].get(sessionId)!.agent.resumeTurn = resumeTurn;
      sdk.resume.mockResolvedValueOnce({ agentId: "parent", send: sdk.send, resumeTurn });
    }
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    sdk.send.mockResolvedValueOnce({ ...run(), id: "stopped", cancel: async () => finish(),
      wait: async () => { await done; return { status: "cancelled" }; } });
    const pending = send();
    await vi.advanceTimersByTimeAsync(0);
    await adapter.cancel({ sessionId });
    expect(await pending).toMatchObject({ stopReason: "cancelled" });
    checkpoint.mockResolvedValue("cancelled:" + createHash("sha256").update("Continue").digest("hex") + ":saved");
    await vi.advanceTimersByTimeAsync(1_800_000);
    expect(dispose).toHaveBeenCalledOnce();
    await expect(adapter.prompt({ sessionId, prompt: [{ type: "text", text: TURN_CONTINUATION_PREAMBLE + "continue" }] }))
      .rejects.toMatchObject({ failure: { kind: "protocol-error" } });
    expect(sdk.send).toHaveBeenCalledTimes(2);
    expect(sdk.create).toHaveBeenCalledOnce();
  });

  it("keeps a failed or unadmitted run alive until a new prompt settles", async () => {
    const { dispose, send, sessionId } = await finished();
    const pending = send();
    await adapter.cancel({ sessionId });
    expect(await pending).toMatchObject({ stopReason: "cancelled" });
    expect(sdk.send).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_800_000);
    expect(dispose).not.toHaveBeenCalled();
    sdk.send.mockResolvedValueOnce(run("terminal failure"));
    await expect(send()).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(1_800_000);
    expect(dispose).not.toHaveBeenCalled();
    expect(await send()).toMatchObject({ stopReason: "end_turn" });
  });

  it("retires a finished Local Cursor host at thirty minutes and resumes only on send", async () => {
    const { sessionId, dispose, send, checkpoint } = await finished();
    await vi.advanceTimersByTimeAsync(1_799_999);
    expect(dispose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(checkpoint).toHaveBeenCalledWith(options.cwd, "parent", "run-fixture");
    expect(sdk.create.mock.calls[0][0].mcpServers).toHaveProperty("fixture");
    await adapter.initializeSession(sessionId);
    expect(sdk.resume).not.toHaveBeenCalled();
    await send();
    const { model, local, cwd, mcpServers } = sdk.create.mock.calls[0][0];
    expect(sdk.resume.mock.calls[0].slice(0, 2)).toMatchObject(["parent", { cwd, model, local, mcpServers }]);
    expect(sdk.send).toHaveBeenCalledTimes(2);
  });

  it("leaves another Local host in the same folder running", async () => {
    const { dispose, checkpoint } = await finished();
    await vi.advanceTimersByTimeAsync(1);
    sdk.create.mockResolvedValueOnce({ agentId: "second", send: sdk.send, close: vi.fn() });
    const { session: { sessionId } } = await adapter.newSession(options);
    await adapter.prompt({ sessionId, prompt });
    await vi.advanceTimersByTimeAsync(1_799_999);
    expect(checkpoint.mock.calls).toEqual([[options.cwd, "parent", "run-fixture"]]);
    expect(dispose).toHaveBeenCalledOnce();
    await adapter.prompt({ sessionId, prompt });
    expect(sdk.resume).not.toHaveBeenCalled();
  });

  it("keeps a finished run with no restorable checkpoint and rechecks host activity after reading", async () => {
    const { dispose, checkpoint, idle } = await finished();
    checkpoint.mockResolvedValueOnce(null);
    await vi.advanceTimersByTimeAsync(1_800_000);
    expect(dispose).not.toHaveBeenCalled();
    checkpoint.mockImplementationOnce(async () => { idle.mockReturnValue(false); return "saved-root"; });
    await vi.advanceTimersByTimeAsync(1_800_000);
    expect(dispose).not.toHaveBeenCalled();
  });

  it("waits a full interval after clearing the last paused queue or late command", async () => {
    let allowed = false;
    const { sessionId, dispose, clocks } = await finished(() => allowed);
    await vi.advanceTimersByTimeAsync(1_800_000);
    expect(dispose).not.toHaveBeenCalled();
    allowed = true;
    clocks.changed(sessionId);
    const state = adapter["sessions"].get(sessionId)!;
    const tasks = [{ id: "command" }];
    state.backgroundShells = { tasks, look: async () => {}, close: () => {}, confirmedIdle: true } as unknown as typeof state.backgroundShells;
    await vi.advanceTimersByTimeAsync(1_800_000);
    expect(dispose).not.toHaveBeenCalled();
    tasks.pop();
    adapter["emitBackgroundTasks"](sessionId);
    await vi.advanceTimersByTimeAsync(1_799_999);
    expect(dispose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("checks shell evidence again if a new scan starts during checkpoint validation", async () => {
    const { sessionId, dispose, checkpoint } = await finished();
    const state = adapter["sessions"].get(sessionId)!;
    const scan = { tasks: [], look: async () => {}, close: () => {}, confirmedIdle: true };
    state.backgroundShells = scan as unknown as typeof state.backgroundShells;
    checkpoint.mockImplementationOnce(async () => { scan.confirmedIdle = false; return "saved-root"; });
    await vi.advanceTimersByTimeAsync(1_800_000);
    expect(dispose).not.toHaveBeenCalled();
    scan.confirmedIdle = true;
    await vi.advanceTimersByTimeAsync(1_799_999);
    expect(dispose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("accepts only the same child's native completion after a background handoff", async () => {
    const task = (callId: string, agentId: string, isBackground: boolean) =>
      sdk.send.mockImplementationOnce(async (_message, callbacks: CursorSdkSendOptions) => ({
        ...run(),
        stream: async function* () {
          await callbacks.onDelta?.({ update: { type: "tool-call-completed", callId,
            toolCall: { type: "task", args: { agentId }, result: { status: "success", value: { agentId, isBackground } } } } });
          yield { type: "status", status: "FINISHED" };
        },
      }));
    task("launch", "child", true);
    const { dispose, send } = await finished();
    for (const [call, child] of [["other", "child"], ["launch", "other"]] as const) {
      task(call, child, false);
      await send();
      await vi.advanceTimersByTimeAsync(1_800_000);
      expect(dispose).not.toHaveBeenCalled();
    }
    task("launch", "child", false);
    await send();
    await vi.advanceTimersByTimeAsync(1_799_999);
    expect(dispose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it.each([false, true])("keeps a background launch alive even with an incomplete mirror (%s)", async mirror => {
    sdk.send.mockImplementationOnce(async (_message, callbacks: CursorSdkSendOptions) => ({
      ...run(),
      stream: async function* () {
        await callbacks.onDelta?.({ update: { type: "tool-call-completed", callId: "call",
          toolCall: { type: "task", args: { agentId: "child" },
            result: { status: "success", value: { isBackground: true, agentId: "child" } } } } });
        if (mirror) await callbacks.onDelta?.({ update: { type: "tool-call-completed", callId: "call",
          toolCall: { type: "task", result: { status: "success", value: { agentId: "child" } } } } });
        yield { type: "status", status: "FINISHED" };
      },
    }));
    const { dispose } = await finished();
    await vi.advanceTimersByTimeAsync(1_800_000);
    expect(dispose).not.toHaveBeenCalled();
  });

  it("keeps compaction, preparation, approvals, steering and sign-in alive", async () => {
    const { sessionId, dispose } = await finished();
    const session = adapter["sessions"].get(sessionId)!;
    for (const field of ["compacting", "preparingPrompt", "configurationRefresh", "activeRun",
      "pendingSteers", "pendingToolApprovals", "mcpSignIns"] as const) {
      const previous = session[field];
      Object.assign(session, { [field]: { size: 1 } });
      await vi.advanceTimersByTimeAsync(1_800_000);
      Object.assign(session, { [field]: previous });
      expect(dispose).not.toHaveBeenCalled();
    }
  });

  it("does not retire a fresh send during a late checkpoint read", async () => {
    const { checkpoint, dispose, send } = await finished();
    let release!: (key: string) => void;
    checkpoint.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await vi.advanceTimersByTimeAsync(1_800_000);
    await send();
    release("saved-root");
    await vi.advanceTimersByTimeAsync(1_799_999);
    expect(dispose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(dispose).toHaveBeenCalledOnce();
    expect(sdk.resume).not.toHaveBeenCalled();
  });

  it("joins a failing teardown and refuses a changed checkpoint or rejected resume", async () => {
    const { checkpoint, dispose, send } = await finished();
    let reject!: (error: Error) => void;
    dispose.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    await vi.advanceTimersByTimeAsync(1_800_000);
    const next = send();
    await vi.advanceTimersByTimeAsync(1);
    expect(sdk.resume).not.toHaveBeenCalled();
    checkpoint.mockResolvedValueOnce("different");
    reject(new Error("lost exit"));
    await expect(next).rejects.toMatchObject({ failure: { kind: "protocol-error" } });
    expect(sdk.resume).not.toHaveBeenCalled();
    sdk.resume.mockRejectedValueOnce(new Error("agent not found"));
    await expect(send()).rejects.toMatchObject({ failure: { kind: "protocol-error" } });
    expect(sdk.send).toHaveBeenCalledOnce();
    expect(sdk.create).toHaveBeenCalledOnce();
    await send();
    expect(sdk.resume.mock.calls.map(call => call[0])).toEqual(["parent", "parent"]);
    expect(sdk.send).toHaveBeenCalledTimes(2);
  });
});
