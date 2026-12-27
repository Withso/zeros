// Mid-turn reconnect + per-session crash signalling for the Codex app-server
// adapter. The `codex app-server` child can die
// under a live session; the adapter must:
//
//   - mid-turn crash → throw a RECOVERABLE transport-closed (not the
//     generic protocol-error) so the renderer auto-rebuilds + resends,
//     WITHOUT broadcasting an agent-wide exit that would flip sibling
//     Codex chats to reconnecting;
//   - idle crash → broadcast a SESSION-SCOPED exit (carries the
//     sessionId) so only that one chat blips;
//   - a send after the child died → self-heal (throw transport-closed)
//     instead of writing turn/start to a dead JSON-RPC client;
//   - a healthy turn → return normally (no false transport-closed).
//
// The real runtime needs a codex binary + auth, so `bootCodexAppServerRuntime`
// is mocked with a controllable fake handle whose runTurn + onExit the
// tests drive directly.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PROVIDER_OUTAGE_CODE } from "@zeros/protocol/provider-notice-policy";
import type { AgentAdapterContext, ContentBlock } from "../../../types";
import { AgentFailureError } from "../../../types";
import type { CodexApprovalRequest } from "../app-server";

// Controllable fake-runtime state shared with the (hoisted) mock factory.
const rt = vi.hoisted(() => ({
  lastOnExit: null as null | ((code: number | null, signal: unknown) => void),
  lastOnApprovalRequest: null as null | ((request: CodexApprovalRequest) => void),
  lastOnUserInputRequest: null as
    | null
    | ((request: {
        questionId: string;
        rpcRequestId: string;
        method: "item/tool/requestUserInput" | "mcpServer/elicitation/request";
        params: Record<string, unknown>;
      }) => void),
  runTurnImpl: null as
    | null
    | ((
        params: unknown,
        opts: { onTurnStarted?: (id: string) => void },
      ) => Promise<unknown>),
  /** Generic JSON-RPC requests the adapter fires (method, params) — e.g.
   *  compactContext → thread/compact/start. */
  requests: [] as Array<[string, unknown]>,
  revert: null as null | ((params: unknown) => unknown),
  /** `model/list` payload. Overridable so a test can model an app-server that
   *  omits the capability fields entirely, which must read as "unknown" rather
   *  than as an authoritative "no effort knob / no Fast". */
  modelList: null as null | { data?: unknown[] },
  modelListReader: null as null | ((params: unknown) => Promise<unknown>),
  notificationHandlers: new Map<string, (params: unknown) => void>(),
}));

vi.mock("../app-server", () => ({
  bootCodexAppServerRuntime: vi.fn(
    async (opts: {
      onExit?: typeof rt.lastOnExit;
      onApprovalRequest?: typeof rt.lastOnApprovalRequest;
      onUserInputRequest?: typeof rt.lastOnUserInputRequest;
    }) => {
      rt.lastOnExit = opts.onExit ?? null;
      rt.lastOnApprovalRequest = opts.onApprovalRequest ?? null;
      rt.lastOnUserInputRequest = opts.onUserInputRequest ?? null;
      const request = vi.fn(async (method: string, params: unknown) => {
        rt.requests.push([method, params]);
        if (method === "thread/revert") return rt.revert?.(params);
        if (method === "config/read") return { config: {} };
        if (method === "model/list") {
          if (rt.modelListReader) return rt.modelListReader(params);
          return (
            rt.modelList ?? {
              data: [
                {
                  id: "gpt-5.6-sol",
                  displayName: "GPT-5.6 Sol",
                  supportedReasoningEfforts: [
                    { reasoningEffort: "xhigh" },
                    { reasoningEffort: "max" },
                  ],
                  serviceTiers: [],
                },
              ],
            }
          );
        }
        return {};
      });
      return {
        initializeResponse: {
          userAgent: "codex_cli 0.139.0",
          codexHome: "/tmp",
          platformFamily: "unix",
          platformOs: "linux",
        },
        cliVersion: "0.139.0",
        binarySource: { source: "path", path: "codex" },
        child: { pid: 1234, killed: false },
        startThread: async (params: { model?: string }) => ({
          threadId: "thread-1",
          model: params.model ?? "gpt-5",
          approvalPolicy: "on-request",
          sandbox: { type: "workspaceWrite" },
          raw: {},
        }),
        resumeThread: async (p: { threadId: string }) => ({
          threadId: p.threadId,
          raw: {},
        }),
        runTurn: async (
          params: unknown,
          o: { onTurnStarted?: (id: string) => void },
        ) => {
          if (!rt.runTurnImpl)
            throw new Error("test did not set rt.runTurnImpl");
          return rt.runTurnImpl(params, o);
        },
        interruptTurn: async () => {},
        respondToPermission: () => {},
        onNotification: (
          method: string,
          handler: (params: unknown) => void,
        ) => {
          // Runtime subscriptions fan out: tracking and translation both
          // listen to turn/completed and neither replaces the other.
          const previous = rt.notificationHandlers.get(method);
          rt.notificationHandlers.set(method, (params) => {
            previous?.(params);
            handler(params);
          });
          return () => rt.notificationHandlers.delete(method);
        },
        request,
        requestTyped: request,
        dispose: async () => {},
      };
    },
  ),
}));

// Avoid real filesystem work for the per-session dir.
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

// Import AFTER the mocks are registered (vi.mock is hoisted above imports).
import { CodexAppServerAdapter } from "../app-server-adapter";

const TEXT = (t: string): ContentBlock[] => [
  { type: "text", text: t } as never,
];

function makeAdapter(authenticationContext?: () => string) {
  const emit = {
    onSessionUpdate: vi.fn(),
    onPermissionRequest: vi.fn(),
    onQuestionRequest: vi.fn(),
    onAgentStderr: vi.fn(),
    onAgentExit: vi.fn(),
  };
  const ctx: AgentAdapterContext = {
    projectRoot: "/tmp/proj",
    mcpServers: [],
    sessionDirRoot: "/tmp/sessions",
    emit,
    authenticationContext,
  };
  return { adapter: new CodexAppServerAdapter(ctx), emit };
}

describe("codex mid-turn reconnect + per-session crash signalling", () => {
  it("refreshes an expired catalog through an existing runtime without another boot", async () => {
    const { adapter } = makeAdapter();
    try {
      await adapter.newSession({ cwd: "/tmp/proj" });
      rt.modelList = { data: [{ id: "gpt-6-astra" }] };
      await adapter.initialize();
      expect(rt.requests.filter(([method]) => method === "model/list")).toHaveLength(1);
      vi.setSystemTime(Date.now() + 15 * 60 * 1_000);
      await vi.waitFor(async () => {
        expect((await adapter.initialize())._meta?.models?.map(model => model.value)).toEqual(["gpt-6-astra"]);
      });
      expect(rt.requests.filter(([method]) => method === "model/list")).toHaveLength(2);
    } finally { await adapter.dispose(); }
  });

  it("publishes an authoritative empty account catalog and caches the answer", async () => {
    const { adapter } = makeAdapter();
    try {
      rt.modelList = { data: [] };
      const first = await adapter.newSession({ cwd: "/tmp/proj" });
      expect(first.initialize._meta).toMatchObject({ models: [], modelsAccountScoped: true });
      await adapter.newSession({ cwd: "/tmp/proj" });
      expect(rt.requests.filter(([method]) => method === "model/list")).toHaveLength(1);
    } finally { await adapter.dispose(); }
  });

  it("collects every model page before publishing account eligibility", async () => {
    const { adapter } = makeAdapter();
    try {
      rt.modelListReader = async params => (params as { cursor?: string }).cursor === "second"
        ? { data: [{ id: "gpt-6-astra" }], nextCursor: null }
        : { data: [{ id: "gpt-5.6-sol" }], nextCursor: "second" };
      const result = await adapter.newSession({ cwd: "/tmp/proj" });
      expect(result.initialize._meta?.models?.map(model => model.value)).toEqual(["gpt-5.6-sol", "gpt-6-astra"]);
      expect(rt.requests.filter(([method]) => method === "model/list")).toHaveLength(2);
    } finally { await adapter.dispose(); }
  });

  it("keeps confirmed models when a later page fails instead of publishing a partial list", async () => {
    const { adapter } = makeAdapter();
    try {
      const first = await adapter.newSession({ cwd: "/tmp/proj" });
      const confirmed = first.initialize._meta?.models;
      vi.setSystemTime(Date.now() + 15 * 60 * 1_000);
      rt.modelListReader = async params => {
        if ((params as { cursor?: string }).cursor) throw new Error("offline");
        return { data: [{ id: "gpt-6-astra" }], nextCursor: "second" };
      };
      await adapter.newSession({ cwd: "/tmp/proj" });
      expect((await adapter.initialize())._meta?.models).toBe(confirmed);
      expect(rt.requests.filter(([method]) => method === "model/list")).toHaveLength(3);
    } finally { await adapter.dispose(); }
  });

  it.each(["rpc", "completion"] as const)("refreshes once after a %s model rejection without replaying or replacing the selected model", async kind => {
    const { adapter } = makeAdapter();
    try {
      const { session } = await adapter.newSession({ cwd: "/tmp/proj", env: { OPENAI_MODEL: "gpt-5.6-sol", ZEROS_REQUIRE_EXACT_MODEL: "1" } });
      rt.modelList = { data: [{ id: "gpt-6-astra" }] };
      const rejection = { code: "model_not_found", message: "The selected model is unavailable." };
      const turns: unknown[] = [];
      rt.runTurnImpl = async params => {
        turns.push(params);
        if (kind === "rpc") throw rejection;
        return { turnId: "rejected", status: "failed", raw: { turn: { error: rejection } } };
      };
      await expect(adapter.prompt({ sessionId: session.sessionId, prompt: TEXT("hi") })).rejects.toMatchObject({ failure: { kind: "protocol-error", advice: expect.stringContaining("Pick another model.") } });
      await vi.waitFor(async () => expect((await adapter.initialize())._meta?.models?.map(model => model.value)).toEqual(["gpt-6-astra"]));
      expect(turns).toHaveLength(1);
      expect(turns[0]).toMatchObject({ model: "gpt-5.6-sol" });
      expect(rt.requests.filter(([method]) => method === "model/list")).toHaveLength(2);
    } finally { await adapter.dispose(); }
  });

  it("does not publish models from admission that began under a previous account", async () => {
    const { adapter } = makeAdapter(() => "account-b");
    rt.modelList = {
      data: [{ id: "gpt-5.6-sol", serviceTiers: [{ id: "fast" }] }],
    };
    await adapter.newSession({
      cwd: "/tmp/proj",
      authenticationContext: "account-a",
    });
    expect((await adapter.initialize())._meta?.models).toBeUndefined();
    rt.modelList = { data: [{ id: "gpt-5.6-sol", serviceTiers: [] }] };
    const second = await adapter.newSession({
      cwd: "/tmp/proj",
      authenticationContext: "account-b",
    });
    expect(second.initialize._meta?.models).toMatchObject([
      { supportsFast: false },
    ]);
    await adapter.dispose();
  });
  it("discovers the new account's models and clears the previous initialize snapshot", async () => {
    let account = "account-a";
    const { adapter } = makeAdapter(() => account);
    rt.modelList = {
      data: [{ id: "gpt-5.6-sol", serviceTiers: [{ id: "fast" }] }],
    };
    const first = await adapter.newSession({
      cwd: "/tmp/proj",
      env: { CODEX_HOME: "/profiles/a" },
    });
    expect(first.initialize._meta?.models).toMatchObject([
      { supportsFast: true },
    ]);
    account = "account-b";
    expect((await adapter.initialize())._meta?.models).toBeUndefined();
    rt.modelList = { data: [{ id: "gpt-5.6-sol", serviceTiers: [] }] };
    const second = await adapter.newSession({
      cwd: "/tmp/proj",
      env: { CODEX_HOME: "/profiles/b" },
    });
    expect(second.initialize._meta?.models).toMatchObject([
      { supportsFast: false },
    ]);
    expect(
      rt.requests.filter(([method]) => method === "model/list"),
    ).toHaveLength(2);
    await adapter.dispose();
  });
  beforeEach(() => {
    // Fake timers so bootSession's [1.5s/4s/9s] slash-command re-poll timers
    // don't linger past the test. Real microtasks/promises are unaffected.
    vi.useFakeTimers();
    rt.lastOnExit = null;
    rt.lastOnApprovalRequest = null;
    rt.lastOnUserInputRequest = null;
    rt.runTurnImpl = null;
    rt.requests = [];
    rt.revert = null;
    rt.modelList = null;
    rt.modelListReader = null;
    rt.notificationHandlers.clear();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("advertises explicit live max and unsupported Fast capabilities", async () => {
    const { adapter } = makeAdapter();
    const { initialize } = await adapter.newSession({ cwd: "/tmp/proj" });
    const model = (
      initialize._meta as {
        models?: Array<{
          value: string;
          effortLevels?: string[];
          supportsFast?: boolean;
        }>;
      }
    ).models?.find((entry) => entry.value === "gpt-5.6-sol");

    expect(model?.effortLevels).toEqual(["xhigh", "max"]);
    // serviceTiers: [] is an ANSWER ("this account has no fast tier"), so it
    // must survive as an explicit false rather than fall back to the heuristic.
    expect(model?.supportsFast).toBe(false);
  });

  it("advertises Astra's shipped Ultra and Fast capabilities exactly", async () => {
    rt.modelList = {
      data: [
        {
          id: "gpt-6-astra",
          displayName: "GPT-6 Astra",
          supportedReasoningEfforts: [
            { reasoningEffort: "low" },
            { reasoningEffort: "medium" },
            { reasoningEffort: "high" },
            { reasoningEffort: "xhigh" },
            { reasoningEffort: "max" },
            { reasoningEffort: "ultra" },
          ],
          serviceTiers: [{ id: "fast" }],
        },
      ],
    };
    const { adapter } = makeAdapter();
    const { initialize } = await adapter.newSession({ cwd: "/tmp/proj" });
    const model = (
      initialize._meta as {
        models?: Array<{
          value: string;
          effortLevels?: string[];
          supportsFast?: boolean;
        }>;
      }
    ).models?.find((entry) => entry.value === "gpt-6-astra");

    expect(model).toMatchObject({
      effortLevels: ["low", "medium", "high", "xhigh", "max", "ultracode"],
      supportsFast: true,
    });
  });

  it("leaves omitted capability fields unknown instead of answering none", async () => {
    // An app-server that never mentions reasoning efforts or service tiers has
    // told us nothing. Reporting [] / false here would out-rank the bundled
    // catalog in the renderer's overlay and strip the Effort and Fast pills off
    // a model that really does support them.
    rt.modelList = {
      data: [{ id: "gpt-5.6-sol", displayName: "GPT-5.6 Sol" }],
    };
    const { adapter } = makeAdapter();
    const { initialize } = await adapter.newSession({ cwd: "/tmp/proj" });
    const model = (
      initialize._meta as {
        models?: Array<{ value: string }>;
      }
    ).models?.find((entry) => entry.value === "gpt-5.6-sol");

    expect(model).toBeDefined();
    expect(model).not.toHaveProperty("effortLevels");
    expect(model).not.toHaveProperty("supportsFast");
  });

  it("treats a ladder Zeros cannot express as an authoritative empty one", async () => {
    // Codex advertised only tiers the composer has no token for. There is no
    // effort the user could pick that this model would accept, so [] is the
    // honest answer — unlike the omitted-field case above.
    rt.modelList = {
      data: [
        {
          id: "gpt-5.6-sol",
          displayName: "GPT-5.6 Sol",
          supportedReasoningEfforts: [
            { reasoningEffort: "none" },
            { reasoningEffort: "minimal" },
          ],
          additionalSpeedTiers: ["fast"],
        },
      ],
    };
    const { adapter } = makeAdapter();
    const { initialize } = await adapter.newSession({ cwd: "/tmp/proj" });
    const model = (
      initialize._meta as {
        models?: Array<{
          value: string;
          effortLevels?: string[];
          supportsFast?: boolean;
        }>;
      }
    ).models?.find((entry) => entry.value === "gpt-5.6-sol");

    expect(model?.effortLevels).toEqual([]);
    // additionalSpeedTiers alone answers the Fast question.
    expect(model?.supportsFast).toBe(true);
  });

  it("clears a stale effort when the authoritative config omits it", async () => {
    const { adapter } = makeAdapter();
    const { session } = await adapter.newSession({
      cwd: "/tmp/proj",
      env: {
        OPENAI_MODEL: "gpt-5.6-sol",
        ZEROS_THINKING_EFFORT: "max",
      },
    });
    let sent: { effort?: string } | undefined;
    rt.runTurnImpl = async (params, o) => {
      sent = params as { effort?: string };
      o.onTurnStarted?.("turn-1");
      return { turnId: "turn-1", status: "completed", raw: {} };
    };

    await adapter.updateConfig({
      sessionId: session.sessionId,
      env: { OPENAI_MODEL: "gpt-5.6-sol" },
    });
    await adapter.prompt({
      sessionId: session.sessionId,
      prompt: TEXT("hi"),
    });

    expect(sent?.effort).toBeUndefined();
  });

  it.each([{}, { serviceTiers: [] }, { additionalSpeedTiers: [] },
    { serviceTiers: [], additionalSpeedTiers: ["fast"] }])("omits unadvertised Fast at turn start (%j)", async (tiers) => {
    rt.modelList = { data: [{ id: "gpt-5.6-sol", ...tiers }] };
    const { adapter } = makeAdapter();
    const { session } = await adapter.newSession({
      cwd: "/tmp/proj", env: { OPENAI_MODEL: "gpt-5.6-sol", ZEROS_FAST_MODE: "1" },
    });
    let sent: unknown;
    rt.runTurnImpl = async (params, options) => {
      sent = params;
      options.onTurnStarted?.("turn-1");
      return { turnId: "turn-1", status: "completed", raw: {} };
    };
    await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT("work") });
    expect(sent).toMatchObject({ model: "gpt-5.6-sol" });
    expect(sent).not.toHaveProperty("serviceTierForTurn", "fast");
  });

  it("uses the per-turn service tier so disabling Astra Fast cannot inherit a stale fast thread", async () => {
    rt.modelList = { data: [{ id: "gpt-6-astra", serviceTiers: [{ id: "fast" }] }] };
    const { adapter } = makeAdapter();
    const { session } = await adapter.newSession({
      cwd: "/tmp/proj",
      env: {
        OPENAI_MODEL: "gpt-6-astra",
        ZEROS_FAST_MODE: "1",
      },
    });
    const turns: Array<Record<string, unknown>> = [];
    rt.runTurnImpl = async (params, options) => {
      turns.push(params as Record<string, unknown>);
      options.onTurnStarted?.(`turn-${turns.length}`);
      return {
        turnId: `turn-${turns.length}`,
        status: "completed",
        raw: {},
      };
    };

    await adapter.prompt({
      sessionId: session.sessionId,
      prompt: TEXT("fast"),
    });
    await adapter.updateConfig({
      sessionId: session.sessionId,
      env: { OPENAI_MODEL: "gpt-6-astra" },
    });
    await adapter.prompt({
      sessionId: session.sessionId,
      prompt: TEXT("standard"),
    });

    expect(turns[0]).toMatchObject({
      model: "gpt-6-astra",
      serviceTierForTurn: "fast",
    });
    expect(turns[1]).toMatchObject({
      model: "gpt-6-astra",
      serviceTierForTurn: "default",
    });
    expect(turns[0]).not.toHaveProperty("serviceTier");
    expect(turns[1]).not.toHaveProperty("serviceTier");
  });

  it("throws a recoverable transport-closed when the child dies mid-turn", async () => {
    const { adapter, emit } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj" });

    // Simulate the runtime's proc.exited path: fire onExit (child died),
    // then resolve the turn waiter "failed".
    rt.runTurnImpl = async (_params, o) => {
      o.onTurnStarted?.("turn-1");
      rt.lastOnExit?.(1, null);
      return { turnId: "turn-1", status: "failed", raw: {} };
    };

    const err = await adapter
      .prompt({ sessionId: session.sessionId, prompt: TEXT("hi") })
      .catch((e) => e);

    expect(err).toBeInstanceOf(AgentFailureError);
    expect((err as AgentFailureError).failure).toMatchObject({ kind: "transport-closed", exit: { code: 1, signal: null, stderrTail: "" } });
    // A mid-turn crash is owned by this prompt's recoverable throw — it must
    // NOT broadcast an agent-wide exit that flips sibling Codex chats.
    expect(emit.onAgentExit).not.toHaveBeenCalled();
  });

  it("throws transport-closed when an early crash makes turn/start REJECT (not resolve failed)", async () => {
    const { adapter } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj" });

    // The child dies during the turn/start RPC: onExit fires, then runTurn
    // REJECTS (the JSON-RPC client closed) rather than resolving "failed".
    rt.runTurnImpl = async (_params, o) => {
      o.onTurnStarted?.("turn-1");
      rt.lastOnExit?.(1, null);
      throw new Error("JSON-RPC client closed: codex exited code=1");
    };

    const err = await adapter
      .prompt({ sessionId: session.sessionId, prompt: TEXT("hi") })
      .catch((e) => e);

    expect(err).toBeInstanceOf(AgentFailureError);
    expect((err as AgentFailureError).failure.kind).toBe("transport-closed");
  });

  it("broadcasts a session-scoped exit when the child dies while idle", async () => {
    const { adapter, emit } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj" });

    // No turn in flight — an idle crash.
    rt.lastOnExit?.(1, "SIGKILL");

    expect(emit.onAgentExit).toHaveBeenCalledTimes(1);
    expect(emit.onAgentExit).toHaveBeenCalledWith(
      "codex",
      1,
      "SIGKILL",
      session.sessionId,
    );
  });

  it("reflects a native Ultra settings change for the exact parent thread", async () => {
    const { adapter, emit } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj" });
    const settingsUpdated = rt.notificationHandlers.get(
      "thread/settings/updated",
    );
    expect(settingsUpdated).toBeDefined();

    settingsUpdated?.({
      threadId: "thread-1",
      threadSettings: { effort: "ultra" },
    });
    expect(emit.onSessionUpdate).toHaveBeenCalledWith("codex", {
      sessionId: session.sessionId,
      update: {
        sessionUpdate: "current_effort_update",
        effort: "ultracode",
      },
    });

    emit.onSessionUpdate.mockClear();
    settingsUpdated?.({
      threadId: "collab-helper-thread",
      threadSettings: { effort: "ultra" },
    });
    expect(emit.onSessionUpdate).not.toHaveBeenCalled();
  });

  it("self-heals a send that lands after the child died (no write to a dead client)", async () => {
    const { adapter } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj" });

    rt.lastOnExit?.(1, null); // idle crash → runtimeAlive=false
    rt.runTurnImpl = async () => {
      throw new Error("runTurn must not be called on a dead runtime");
    };

    const err = await adapter
      .prompt({ sessionId: session.sessionId, prompt: TEXT("hi") })
      .catch((e) => e);

    expect(err).toBeInstanceOf(AgentFailureError);
    expect((err as AgentFailureError).failure.kind).toBe("transport-closed");
  });

  it("prompting an UNKNOWN session is recoverable (transport-closed), not a hard error", async () => {
    const { adapter } = makeAdapter();
    // No newSession — the session was never created / already disposed
    // (e.g. superseded by a rebuild while a stale AGENT_PROMPT was in flight).
    const err = await adapter
      .prompt({ sessionId: "does-not-exist", prompt: TEXT("hi") })
      .catch((e) => e);

    expect(err).toBeInstanceOf(AgentFailureError);
    // Must NOT be the old plain "unknown codex session" Error (→ protocol-error
    // → hard "Agent error" toast + stranded composer). Recoverable → the
    // renderer rebuilds + resends.
    expect((err as AgentFailureError).failure.kind).toBe("transport-closed");
  });

  it("returns normally for a healthy turn (no false transport-closed, no exit)", async () => {
    const { adapter, emit } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj" });

    rt.runTurnImpl = async (_params, o) => {
      o.onTurnStarted?.("turn-1");
      return { turnId: "turn-1", status: "completed", raw: {} };
    };

    const res = await adapter.prompt({
      sessionId: session.sessionId,
      prompt: TEXT("hi"),
    });

    expect(res.stopReason).toBe("end_turn");
    expect(emit.onAgentExit).not.toHaveBeenCalled();
  });

  it("maps Codex request_user_input options to single-select by default", async () => {
    const { adapter, emit } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj" });

    rt.lastOnUserInputRequest?.({
      questionId: "question-1",
      rpcRequestId: "rpc-question-1",
      method: "item/tool/requestUserInput",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "ask-1",
        questions: [
          {
            id: "q0",
            header: "Validation",
            question: "How much validation do you want?",
            isOther: true,
            isSecret: false,
            options: [
              { label: "Targeted", description: "Focused checks" },
              { label: "Full suite", description: "Everything relevant" },
            ],
          },
        ],
      },
    });

    expect(emit.onQuestionRequest).toHaveBeenCalledTimes(1);
    const [, , request] = emit.onQuestionRequest.mock.calls[0];
    expect(request.sessionId).toBe(session.sessionId);
    expect(emit.onSessionUpdate.mock.calls.map(([, event]) => event.update)).toContainEqual(
      expect.objectContaining({ sessionUpdate: "tool_call", nativeToolCallId: "ask-1", toolCallId: request.toolCallId }),
    );
    expect(request.questions[0]).toMatchObject({
      id: "q0",
      prompt: "How much validation do you want?",
      multiSelect: false,
      allowOther: true,
    });
  });

  it("still surfaces a generic protocol-error when a turn fails WITHOUT a child exit", async () => {
    const { adapter } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj" });

    // Turn fails (e.g. codex `error` notification) but the child is alive.
    rt.runTurnImpl = async (_params, o) => {
      o.onTurnStarted?.("turn-1");
      return { turnId: "turn-1", status: "failed", raw: {} };
    };

    const err = await adapter
      .prompt({ sessionId: session.sessionId, prompt: TEXT("hi") })
      .catch((e) => e);

    expect(err).toBeInstanceOf(AgentFailureError);
    // Not a transport drop — must stay the non-recoverable protocol-error so
    // we don't mask a real turn failure as a silent retry.
    expect((err as AgentFailureError).failure.kind).toBe("protocol-error");
  });

  it.each([true, false])("retries one exhausted Codex turn (second attempt succeeds: %s)", async (recovers) => {
    vi.useRealTimers();
    const { adapter, emit } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj" });
    let attempts = 0;
    const history = new Map<string, unknown>();
    rt.revert = params => {
      const { beforeTurnId } = params as { beforeTurnId: string };
      history.delete(beforeTurnId);
      return { thread: { id: "thread-1" } };
    };
    rt.runTurnImpl = async (params, options) => {
      const turnId = `turn-${++attempts}`;
      history.set(turnId, params);
      options.onTurnStarted?.(turnId);
      const error = { codexErrorInfo: "rateLimitExceeded", message: "rate limit exceeded" };
      const failed = attempts === 1 || !recovers;
      if (failed) {
        for (const willRetry of [true, false]) {
          rt.notificationHandlers.get("error")?.({ threadId: "thread-1", turnId, error, willRetry });
        }
      }
      const status = failed ? "failed" : "completed";
      rt.notificationHandlers.get("turn/completed")?.({
        threadId: "thread-1", turn: { id: turnId, status, error: failed ? error : null },
      });
      return { turnId, status, raw: {} };
    };
    try {
      const prompt = adapter.prompt({ sessionId: session.sessionId, prompt: TEXT("hi") });
      if (recovers) await expect(prompt).resolves.toMatchObject({ stopReason: "end_turn" });
      else await expect(prompt).rejects.toMatchObject({ failure: { kind: "rate-limited" } });
      expect(attempts).toBe(2);
      expect([...history.keys()]).toEqual(["turn-2"]);
      const severities = emit.onSessionUpdate.mock.calls.flatMap(([, notification]) =>
        notification.update.sessionUpdate === "error_notice" ? [notification.update.severity] : []);
      expect(severities).toEqual(recovers ? ["warning"] : ["warning", "error"]);
    } finally {
      await adapter.dispose();
    }
  });

  it.each(["disconnect", "question", "approval", "late output"] as const)(
    "keeps the terminal notice after an exhausted turn cannot retry (%s)", async (reason) => {
      vi.useRealTimers();
      const { adapter, emit } = makeAdapter();
      const { session } = await adapter.newSession({ cwd: "/tmp/proj" });
      const runTurn = vi.fn(async (_params, options) => {
        const turnId = "turn-1", threadId = "thread-1";
        options.onTurnStarted?.(turnId);
        if (runTurn.mock.calls.length > 1) return { turnId, status: "completed", raw: {} };
        if (reason === "question") rt.lastOnUserInputRequest?.({
          questionId: "question", rpcRequestId: "question", method: "item/tool/requestUserInput",
          params: { threadId, turnId, itemId: "ask", questions: [{ id: "route", question: "Which route?", options: [] }] },
        });
        if (reason === "approval") rt.lastOnApprovalRequest?.({
          permissionId: "approval", method: "item/permissions/requestApproval",
          params: { threadId, turnId, itemId: "approval", permissions: { network: { enabled: true } } },
        });
        const error = { codexErrorInfo: "rateLimitExceeded", message: "rate limit exceeded" };
        for (const willRetry of [true, false]) {
          rt.notificationHandlers.get("error")?.({ threadId, turnId, error, willRetry });
        }
        if (reason === "disconnect") rt.lastOnExit?.(1, null);
        if (reason === "late output") setImmediate(() => {
          rt.notificationHandlers.get("item/completed")?.({
            threadId, turnId, item: { id: "answer", type: "agentMessage", text: "original turn output" },
          });
        });
        return { turnId, status: "failed", raw: {} };
      });
      rt.runTurnImpl = runTurn;
      try {
        await expect(adapter.prompt({ sessionId: session.sessionId, prompt: TEXT("hi") }))
          .rejects.toMatchObject({ failure: { kind: reason === "disconnect" ? "transport-closed" : "rate-limited" } });
        expect(runTurn).toHaveBeenCalledTimes(1);
        if (reason === "question") expect(emit.onQuestionRequest).toHaveBeenCalledTimes(1);
        if (reason === "approval") expect(emit.onPermissionRequest).toHaveBeenCalledTimes(1);
        if (reason === "late output") {
          expect(emit.onSessionUpdate.mock.calls.map(([, event]) => event.update)).toContainEqual(
            expect.objectContaining({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "original turn output" } }),
          );
        }
        const severities = emit.onSessionUpdate.mock.calls.flatMap(([, notification]) =>
          notification.update.sessionUpdate === "error_notice" ? [notification.update.severity] : []);
        expect(severities).toEqual(["warning", "error"]);
      } finally {
        await adapter.dispose();
      }
    },
  );

  it("preserves a completion-only provider error for the recovery card", async () => {
    const { adapter } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj" });
    rt.runTurnImpl = async (_params, options) => {
      options.onTurnStarted?.("turn-1");
      rt.notificationHandlers.get("turn/completed")?.({
        threadId: "thread-1",
        turn: {
          id: "turn-1",
          status: "failed",
          error: {
            message:
              "Selected model is at capacity. Please try a different model.",
          },
        },
      });
      return { turnId: "turn-1", status: "failed", raw: {} };
    };
    await expect(
      adapter.prompt({ sessionId: session.sessionId, prompt: TEXT("hi") }),
    ).rejects.toThrow("Selected model is at capacity.");
    await adapter.dispose();
  });

  it.each([["openai", PROVIDER_OUTAGE_CODE], ["company-gateway", undefined]])(
    "points to OpenAI only for a chat that OpenAI serves: %s", async (modelProvider, providerCode) => {
      const { adapter } = makeAdapter();
      const { session } = await adapter.newSession({ cwd: "/tmp/proj" });
      (adapter as unknown as { sessions: Map<string, { modelProvider: string | null }> }).sessions.get(session.sessionId)!.modelProvider = modelProvider;
      const failed = async (attempt: () => Promise<{ turnId: string; status: string; raw: object }>) => {
        rt.runTurnImpl = async (_params, options) => { options.onTurnStarted?.("turn-1"); return attempt(); };
        return adapter.prompt({ sessionId: session.sessionId, prompt: TEXT("hi") }).catch((failure: unknown) => failure);
      };
      const error = { codexErrorInfo: "serverOverloaded", message: "Selected model is at capacity." };
      try {
        for (const result of [
          await failed(async () => ({ turnId: "turn-1", status: "failed", raw: { turn: { error } } })),
          await failed(async () => { throw Object.assign(new Error(error.message), { data: error }); }),
        ]) {
          expect(result).toMatchObject({ failure: { kind: "rate-limited", message: "Codex is temporarily unavailable: Selected model is at capacity." } });
          expect((result as { failure: { providerCode?: string } }).failure.providerCode).toBe(providerCode);
        }
      } finally { await adapter.dispose(); }
    });

  it.each([
    ["https://chatgpt.com/backend-api/codex/responses, cf-ray: fixture-ray", PROVIDER_OUTAGE_CODE],
    ["https://us.api.openai.com/v1/responses", PROVIDER_OUTAGE_CODE],
    ["https://proxy.example.test/v1/responses, request id: fixture", undefined],
    ["https://api.openai.com.example.test/v1/responses", undefined],
  ])("points to OpenAI only when Codex called OpenAI's own address: %s", async (address, providerCode) => {
    const { adapter } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj" });
    // `openai_base_url` in Codex's own config keeps the provider's name.
    (adapter as unknown as { sessions: Map<string, { modelProvider: string | null }> }).sessions.get(session.sessionId)!.modelProvider = "openai";
    const error = { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } },
      message: `unexpected status 503 Service Unavailable: Service Unavailable, url: ${address}` };
    try {
      for (const attempt of [
        async () => ({ turnId: "turn-1", status: "failed", raw: { turn: { error } } }),
        async () => { throw Object.assign(new Error(error.message), { data: error }); },
      ]) {
        rt.runTurnImpl = async (_params, options) => { options.onTurnStarted?.("turn-1"); return attempt(); };
        const result = await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT("hi") }).catch((failure: unknown) => failure);
        expect(result).toMatchObject({ failure: { kind: "transport-closed", message: expect.stringContaining(error.message) } });
        expect((result as { failure: { providerCode?: string } }).failure.providerCode).toBe(providerCode);
      }
    } finally { await adapter.dispose(); }
  });

  it.each([
    ["the full five-hour limit", "openai", { primary: 100, secondary: 40 }, 1],
    ["the full weekly limit", "openai", { primary: 20, secondary: 100 }, 48],
    ["no time when no limit is full", "openai", { primary: 20, secondary: 40 }, undefined],
    ["no time for another model provider", "company-gateway", { primary: 100, secondary: 40 }, undefined],
  ] as const)("keeps when the usage limit resets: %s", async (_, modelProvider, used, hours) => {
    const { adapter } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj" });
    const resets = (after: number) => Math.floor(Date.now() / 1000) + after * 3600;
    const hourly = resets(1), weekly = resets(48);
    Object.assign((adapter as unknown as { sessions: Map<string, object> }).sessions.get(session.sessionId)!, { modelProvider,
      latestRateLimits: { limitId: "codex", primary: { usedPercent: used.primary, windowDurationMins: 300, resetsAt: hourly },
        secondary: { usedPercent: used.secondary, windowDurationMins: 10_080, resetsAt: weekly } } });
    const message = "You've hit your usage limit. Try again later.";
    const failure = async (attempt: () => Promise<{ turnId: string; status: string; raw: object }>) => {
      rt.runTurnImpl = async (_params, options) => { options.onTurnStarted?.("turn-1"); return attempt(); };
      return (await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT("hi") }).catch((error: unknown) => error) as AgentFailureError).failure;
    };
    const error = { codexErrorInfo: "usageLimitExceeded", message };
    try {
      for (const result of [
        await failure(async () => ({ turnId: "turn-1", status: "failed", raw: { turn: { error } } })),
        await failure(async () => { throw Object.assign(new Error(message), { data: error }); }),
      ]) {
        expect(result).toMatchObject({ kind: "rate-limited", message: `Codex rate limit: ${message}` });
        expect(result.limitResetsAt).toBe(hours === undefined ? undefined : (hours === 1 ? hourly : weekly) * 1000);
        expect(result.retryAt).toBeUndefined();
      }
    } finally { await adapter.dispose(); }
  });

  it.each([
    ["unauthorized", "The account credential expired.", "auth-required"],
    ["rateLimitExceeded", "Request rejected. Check your API key settings.", "rate-limited"],
    [{ httpConnectionFailed: { httpStatusCode: 403 } }, "The model `private-model` is not available.", "protocol-error"],
    [{ responseStreamDisconnected: { httpStatusCode: null } }, "Request interrupted.", "transport-closed"],
    ["cyberPolicy", "Sign-in required documentation was blocked.", "protocol-error"],
    ["policyCapacityUnavailable", "server overloaded", "protocol-error"],
  ])("settles native completion errors without replacing their explanation: %j", async (info, message, kind) => {
    const { adapter } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj" });
    rt.runTurnImpl = async (_params, options) => {
      options.onTurnStarted?.("turn-1");
      rt.notificationHandlers.get("turn/completed")?.({
        threadId: "thread-1", turn: { id: "turn-1", status: "failed", error: { codexErrorInfo: info, message, additionalDetails: "Additional provider explanation." } },
      });
      return { turnId: "turn-1", status: "failed", raw: {} };
    };
    try {
      const error = await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT("hi") }).catch((failure: unknown) => failure);
      expect(error).toMatchObject({ failure: { kind } });
      if (message === "The model `private-model` is not available.") {
        expect((error as Error).message).toBe("Your Codex connection can't use the selected model. Pick another model.");
      } else {
        expect((error as Error).message).toContain(message);
        expect((error as Error).message).toContain("Additional provider explanation.");
      }
    } finally { await adapter.dispose(); }
  });

  it.each([undefined, "inProgress"])(
    "rejects a runtime result without completion evidence: %s",
    async (status) => {
      const { adapter } = makeAdapter();
      const { session } = await adapter.newSession({ cwd: "/tmp/proj" });
      rt.runTurnImpl = async () => ({ turnId: "turn-1", status, raw: {} });
      await expect(
        adapter.prompt({ sessionId: session.sessionId, prompt: TEXT("hi") }),
      ).rejects.toMatchObject({ failure: { kind: "transport-closed" } });
      await adapter.dispose();
    },
  );

  it("preserves an error returned directly in the turn acknowledgement", async () => {
    const { adapter } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj" });
    rt.runTurnImpl = async () => ({
      turnId: "turn-1",
      status: "failed",
      raw: {
        turn: {
          status: "failed",
          error: { message: "Selected model is at capacity." },
        },
      },
    });
    await expect(
      adapter.prompt({ sessionId: session.sessionId, prompt: TEXT("hi") }),
    ).rejects.toThrow("Selected model is at capacity.");
    await adapter.dispose();
  });

  it("preserves cancellation when turn/start rejects during Stop", async () => {
    const { adapter } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj" });
    let rejectTurn!: (error: Error) => void;
    rt.runTurnImpl = async (_params, options) => {
      options.onTurnStarted?.("turn-1");
      return new Promise((_resolve, reject) => { rejectTurn = reject; });
    };
    const result = adapter.prompt({ sessionId: session.sessionId, prompt: TEXT("hi") });
    await vi.waitFor(() => expect(rejectTurn).toBeTypeOf("function"));
    await adapter.cancel({ sessionId: session.sessionId });
    rejectTurn(new Error("The transport closed during cancellation"));
    await expect(result).resolves.toMatchObject({ stopReason: "cancelled", response: { stopReason: "cancelled", effectiveModel: "gpt-5" } });
    await adapter.dispose();
  });

  it.each(["session", "adapter"])(
    "keeps a late failed result cancelled after %s disposal",
    async (scope) => {
      const { adapter } = makeAdapter();
      const { session } = await adapter.newSession({ cwd: "/tmp/proj" });
      let finishTurn!: (result: unknown) => void;
      rt.runTurnImpl = async (_params, options) => {
        options.onTurnStarted?.("turn-1");
        return new Promise((resolve) => { finishTurn = resolve; });
      };
      const settled = vi.fn();
      const result = adapter.prompt({
        sessionId: session.sessionId,
        prompt: TEXT("hi"),
      });
      void result.then(settled, settled);
      await vi.waitFor(() => expect(finishTurn).toBeTypeOf("function"));
      if (scope === "session") await adapter.disposeSession(session.sessionId);
      else await adapter.dispose();
      finishTurn({ turnId: "turn-1", status: "failed", raw: {} });
      await expect(result).resolves.toMatchObject({
        stopReason: "cancelled",
        response: { stopReason: "cancelled" },
      });
      finishTurn({ turnId: "turn-1", status: "completed", raw: {} });
      await Promise.resolve();
      expect(settled).toHaveBeenCalledTimes(1);
    },
  );
});

describe("codex compactContext", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    rt.requests = [];
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("routes to thread/compact/start with the session's threadId", async () => {
    const { adapter } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj" });

    await adapter.compactContext({ sessionId: session.sessionId });

    const compact = rt.requests.filter(([m]) => m === "thread/compact/start");
    expect(compact).toHaveLength(1);
    expect(compact[0][1]).toEqual({ threadId: "thread-1" });
  });

  it("throws the disconnected failure for an unknown session (no dead-child write)", async () => {
    const { adapter } = makeAdapter();
    const err = await adapter
      .compactContext({ sessionId: "nope" })
      .catch((e) => e);
    expect(err).toBeInstanceOf(AgentFailureError);
  });
});
