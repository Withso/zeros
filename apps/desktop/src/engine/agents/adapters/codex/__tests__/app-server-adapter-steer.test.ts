import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentAdapterContext, ContentBlock } from "../../../types";

const rt = vi.hoisted(() => ({
  version: "0.146.0",
  handlers: new Map<string, Set<(params: unknown) => void>>(),
  requests: [] as Array<{
    method: string;
    params: Record<string, unknown>;
  }>,
  interruptCalls: [] as Array<{ threadId: string; turnId: string }>,
  resolveTurn: null as null | ((value: unknown) => void),
}));

vi.mock("../app-server", () => ({
  bootCodexAppServerRuntime: vi.fn(async () => {
    const request = vi.fn(
      async (method: string, params: Record<string, unknown>) => {
        rt.requests.push({ method, params });
        if (method === "config/read") return { config: {} };
        if (method === "skills/list") return { data: [] };
        if (method === "turn/steer") return { turnId: "turn-active" };
        return {};
      },
    );
    return {
      initializeResponse: {
        userAgent: "codex_cli 0.146.0",
        codexHome: "/tmp",
        platformFamily: "unix",
        platformOs: "linux",
      },
      cliVersion: rt.version,
      binarySource: { source: "path", path: "codex" },
      child: { pid: 1234, killed: false },
      startThread: async () => ({
        threadId: "thread-steer",
        model: "gpt-5",
        approvalPolicy: "on-request",
        sandbox: { type: "workspaceWrite" },
        raw: {},
      }),
      resumeThread: async (params: { threadId: string }) => ({
        threadId: params.threadId,
        raw: {},
      }),
      runTurn: async (
        _params: unknown,
        options: { onTurnStarted?: (turnId: string) => void },
      ) => {
        options.onTurnStarted?.("turn-active");
        return new Promise<unknown>((resolve) => {
          rt.resolveTurn = resolve;
        });
      },
      interruptTurn: async (threadId: string, turnId: string) => {
        rt.interruptCalls.push({ threadId, turnId });
      },
      respondToPermission: vi.fn(),
      respondToUserInput: vi.fn(),
      onNotification: (method: string, handler: (params: unknown) => void) => {
        let handlers = rt.handlers.get(method);
        if (!handlers) {
          handlers = new Set();
          rt.handlers.set(method, handlers);
        }
        handlers.add(handler);
        return () => handlers?.delete(handler);
      },
      request,
      requestTyped: request,
      dispose: vi.fn(async () => {}),
    };
  }),
}));

vi.mock("../../session-paths", () => ({
  ensureSessionDir: vi.fn(async () => ({
    root: "/tmp/s",
    env: "/tmp/s/env",
    log: "/tmp/s/log",
    telemetry: "/tmp/s/tel",
  })),
  writeSessionMeta: vi.fn(async () => {}),
  removeSessionDir: vi.fn(async () => {}),
}));

import { CodexAppServerAdapter } from "../app-server-adapter";

const text = (value: string): ContentBlock[] => [
  { type: "text", text: value } as ContentBlock,
];

const tick = async (count = 8): Promise<void> => {
  for (let index = 0; index < count; index += 1) await Promise.resolve();
};

function makeAdapter(
  onSessionUpdate: AgentAdapterContext["emit"]["onSessionUpdate"] = vi.fn(),
  onHost = false,
): CodexAppServerAdapter {
  const ctx: AgentAdapterContext = {
    ...(onHost ? { onHost: true as const, personAnswersPermissions: true as const } : {}),
    projectRoot: "/tmp/proj",
    mcpServers: [],
    sessionDirRoot: "/tmp/sessions",
    emit: {
      onSessionUpdate,
      onPermissionRequest: vi.fn(),
      onQuestionRequest: vi.fn(),
      onAgentStderr: vi.fn(),
      onAgentExit: vi.fn(),
    },
  };
  return new CodexAppServerAdapter(ctx);
}

describe("CodexAppServerAdapter.steer", () => {
  it("does not adopt an old turn's reroute while preparing a newer manually selected model", async () => {
    const onSessionUpdate = vi.fn();
    const adapter = makeAdapter(onSessionUpdate);
    const { session: info } = await adapter.newSession({
      cwd: "/tmp/proj",
      env: { OPENAI_MODEL: "gpt-6-astra" },
    });
    const internal = adapter as unknown as {
      sessions: Map<string, {
        runtime: { runTurn: (...args: unknown[]) => Promise<unknown> };
        env: { OPENAI_MODEL: string };
      }>;
      buildUserInput: (...args: unknown[]) => Promise<unknown[]>;
    };
    const session = internal.sessions.get(info.sessionId)!;
    const fire = (method: string, params: unknown) =>
      rt.handlers.get(method)?.forEach(fn => fn(params));
    const first = adapter.prompt({ sessionId: info.sessionId, prompt: text("First") });
    await tick();
    fire("turn/started", { threadId: "thread-steer", turn: { id: "old", status: "inProgress", items: [] } });
    fire("turn/completed", { threadId: "thread-steer", turn: { id: "old", status: "completed", items: [] } });
    rt.resolveTurn?.({ turnId: "old", status: "completed", raw: {} });
    await first;
    await adapter.setModel({ sessionId: info.sessionId, model: "gpt-6-luna" });
    await adapter.setModel({ sessionId: info.sessionId, model: "gpt-6-astra" });
    onSessionUpdate.mockClear();

    let release!: (input: unknown[]) => void;
    vi.spyOn(internal, "buildUserInput").mockImplementationOnce(
      () => new Promise(resolve => { release = resolve; }),
    );
    const run = vi.spyOn(session.runtime, "runTurn");
    const next = adapter.prompt({ sessionId: info.sessionId, prompt: text("Next") });
    const reroute = { threadId: "thread-steer", turnId: "old", fromModel: "gpt-6-astra", toModel: "gpt-6.2-sol", reason: "highRiskCyberActivity" };
    fire("model/rerouted", reroute);
    release([{ type: "text", text: "Next", text_elements: [] }]);
    await tick();
    expect(run).toHaveBeenCalledWith(expect.objectContaining({
      model: "gpt-6-astra",
      collaborationMode: expect.objectContaining({ settings: expect.objectContaining({ model: "gpt-6-astra" }) }),
    }), expect.anything());
    expect(onSessionUpdate.mock.calls.some(([, event]) => event.update.sessionUpdate === "current_model_update")).toBe(false);

    // A reroute owned by the new native turn still updates the selection.
    fire("turn/started", { threadId: "thread-steer", turn: { id: "new", status: "inProgress", items: [] } });
    fire("model/rerouted", { ...reroute, turnId: "new" });
    expect(session.env.OPENAI_MODEL).toBe("gpt-6.2-sol");
    expect(onSessionUpdate).toHaveBeenCalledWith("codex", expect.objectContaining({
      update: expect.objectContaining({ sessionUpdate: "current_model_update", model: "gpt-6.2-sol" }),
    }));
    rt.resolveTurn?.({ turnId: "new", status: "completed", raw: {} });
    await next;
    await adapter.dispose();
  });

  it("does not deliver prepared input after Stop", async () => {
    const adapter = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj" });
    const turn = adapter.prompt({ sessionId: session.sessionId, prompt: text("initial") });
    await tick();
    let ready!: (input: unknown[]) => void;
    vi.spyOn(adapter as unknown as { buildUserInput: () => Promise<unknown[]> }, "buildUserInput")
      .mockImplementationOnce(() => new Promise((resolve) => { ready = resolve; }));
    const steering = adapter.steer({ sessionId: session.sessionId, prompt: text("follow-up") });
    await adapter.cancel({ sessionId: session.sessionId });
    ready([{ type: "text", text: "follow-up", text_elements: [] }]);
    await expect(steering).resolves.toBe("queued");
    expect(rt.requests.filter((request) => request.method === "turn/steer")).toEqual([]);
    rt.resolveTurn?.({ turnId: "turn-active", status: "interrupted", raw: {} });
    await turn;
    await adapter.dispose();
  });

  beforeEach(() => {
    vi.useFakeTimers();
    rt.version = "0.146.0";
    rt.handlers.clear();
    rt.requests = [];
    rt.interruptCalls = [];
    rt.resolveTurn = null;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ...["read", "stop", "end", "read during Stop", "dispose", "shutdown"].map(action => ({ action, place: "Local" })),
    ...["read", "stop"].map(action => ({ action, place: "Remote" })),
  ])(
    "$place waits for the matching native user item and settles each send once ($action)", async ({ action, place }) => {
      rt.version = "0.180.0";
      const adapter = makeAdapter(vi.fn(), place === "Remote");
      const { session: { sessionId } } = await adapter.newSession({ cwd: "/tmp/proj" });
      const prompt = adapter.prompt({ sessionId, prompt: text("initial") });
      await tick();
      const outcomes: string[] = [];
      const send = () => adapter.steer({ sessionId, prompt: text("same words") }).then(result => outcomes.push(result));
      const first = send(), second = send();
      await tick();
      const ids = () => rt.requests.filter(r => r.method === "turn/steer").map(r => r.params.clientUserMessageId);
      expect(ids()).toEqual([expect.any(String)]);
      const fire = (method: string, params: unknown) => rt.handlers.get(method)?.forEach(handler => handler(params));
      const owner = { threadId: "thread-steer", turnId: "turn-active" };
      const item = { type: "userMessage", id: "native", clientId: ids()[0], content: [] };
      fire("item/completed", { ...owner, threadId: "child", item });
      fire("item/completed", { ...owner, turnId: "older", item });
      fire("item/started", { ...owner, item: { ...item, clientId: null } });
      await tick();
      expect(outcomes).toEqual([]);
      const stopped = action === "stop" || action === "read during Stop";
      if (stopped) await adapter.cancel({ sessionId });
      const read = action === "read" || action === "read during Stop";
      if (read) {
        fire("item/started", { ...owner, item });
        fire("item/completed", { ...owner, item });
        await tick();
        expect(outcomes[0]).toBe("delivered");
        expect(ids()).toHaveLength(stopped ? 1 : 2);
        if (!stopped) {
          expect(ids()[1]).not.toBe(ids()[0]);
          fire("item/completed", { ...owner, item: { ...item, clientId: ids()[1] } });
        }
      }
      if (action === "dispose") await adapter.disposeSession(sessionId);
      if (action === "shutdown") await adapter.dispose();
      const status = stopped ? "interrupted" : "completed";
      fire("turn/completed", { threadId: owner.threadId, turn: { id: owner.turnId, status, items: [] } });
      fire("item/completed", { ...owner, item: { ...item, clientId: ids()[1] } });
      rt.resolveTurn?.({ turnId: owner.turnId, status: stopped ? "cancelled" : status, raw: {} });
      await Promise.all([first, second, prompt]);
      expect(outcomes).toEqual(action === "dispose" || action === "shutdown" ? ["interrupted", "queued"] : [read ? "delivered" : "queued", action === "read" ? "delivered" : "queued"]);
      await adapter.dispose();
    },
  );

  it("injects into the active turn without interrupting or starting another", async () => {
    const adapter = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj" });
    const prompt = adapter.prompt({
      sessionId: session.sessionId,
      prompt: text("initial"),
    });
    await tick();

    await adapter.steer({
      sessionId: session.sessionId,
      prompt: text("mid-turn direction"),
    });

    expect(rt.requests).toContainEqual({
      method: "turn/steer",
      params: {
        threadId: "thread-steer",
        input: [
          { type: "text", text: "mid-turn direction", text_elements: [] },
        ],
        expectedTurnId: "turn-active",
      },
    });
    expect(rt.interruptCalls).toEqual([]);

    rt.resolveTurn?.({
      turnId: "turn-active",
      status: "completed",
      raw: {},
    });
    await prompt;
    await adapter.dispose();
  });
});
