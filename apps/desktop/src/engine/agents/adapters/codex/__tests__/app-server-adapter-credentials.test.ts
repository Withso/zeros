// Local provider connection changes for a live Codex thread. The app-server
// reads its credential and CODEX_HOME only at spawn, so a change must restart
// this execution's child under the new connection and resume the SAME thread
// before the next turn — never interrupt a running turn, never require the
// user to reconnect the chat.

import { addresses } from "../../shared/__tests__/network-fixture";
import { JsonRpcRequestError } from "../../shared/jsonrpc";
import * as sessionPaths from "../../../session-paths";
import { LocalRuntimeClocks } from "../../../local-runtime-idle";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AgentAdapterContext, ContentBlock, ProviderCredentialUpdate } from "../../../types";

const rt = vi.hoisted(() => ({
  compact: vi.fn(async () => ({})),
  calls: vi.fn(),
  replies: new Map<string, unknown>(),
  stop: null as null | (() => Promise<void>),
  boots: [] as Array<{
    nativeTurn?: Record<string, unknown>;
    nativeResume?: Record<string, unknown>;
    servers?: unknown;
    notify(method: string, params: unknown): void;
    exit(): void;
    env?: Record<string, string>;
    cliBinary?: string;
    disposed: boolean;
    resumed: Array<{ threadId: string }>;
    turns: Array<{ threadId?: string }>;
  }>,
  runTurnImpl: null as
    | null
    | ((boot: number, params: { threadId?: string }) => Promise<unknown>),
  /** Thread a boot's `thread/start` creates; resume failures fall back to it. */
  startedThread: (boot: number) => (boot === 0 ? "thread-1" : `thread-${boot + 1}`),
  resumeFailure: null as null | Error,
  /** Managed `configRequirements/read` answer per boot; unrestricted when null. */
  requirements: null as null | ((boot: number) => unknown),
}));

vi.mock("../app-server", () => ({
  bootCodexAppServerRuntime: vi.fn(
    async (opts: { onExit(): void; mcpServers?: unknown; env?: Record<string, string>; cliBinary?: string }) => {
      const boot = rt.boots.length;
      const handlers = new Map<string, Set<(params: unknown) => void>>();
      const record: (typeof rt.boots)[number] = {
        servers: opts.mcpServers,
        notify: (method: string, params: unknown) => handlers.get(method)?.forEach(handler => handler(params)),
        exit: () => opts.onExit(),
        env: opts.env,
        cliBinary: opts.cliBinary,
        disposed: false,
        resumed: [] as Array<{ threadId: string }>,
        turns: [] as Array<{ threadId?: string }>,
      };
      rt.boots.push(record);
      const request = vi.fn(async (method: string, params?: { threadId?: string }) => {
        rt.calls(method, params);
        if (method === "thread/compact/start") return rt.compact();
        if (rt.replies.has(method)) {
          const reply = rt.replies.get(method);
          return typeof reply === "function" ? reply() : reply;
        }
        if (method === "thread/turns/list") return { data: [{ id: "saved-turn", status: "completed" }] };
        if (method === "thread/read") return { thread: { id: params?.threadId ?? rt.startedThread(boot), path: "/fixture/thread", ephemeral: false, status: { type: "idle" } } };
        if (method === "thread/queue/list") return { data: [], nextCursor: null };
        if (method === "thread/goal/get") return { goal: null };
        if (method === "thread/backgroundTerminals/list" || method === "thread/list") return { data: [], nextCursor: null };
        if (method === "config/read") return { config: {} };
        if (method === "configRequirements/read") return rt.requirements?.(boot) ?? { requirements: null };
        if (method === "model/list") return { data: [] };
        return {};
      });
      return {
        idle: true,
        initializeResponse: { userAgent: "codex_cli 0.162.1", codexHome: "/tmp" },
        cliVersion: "0.162.1",
        binarySource: { source: "path", path: "codex" },
        child: { pid: 1000 + boot, killed: false },
        startThread: async () => ({ threadId: rt.startedThread(boot), model: "gpt-5", raw: {} }),
        resumeThread: async (params: { threadId: string; initialTurnsPage?: unknown }) => {
          record.nativeResume = { ...params };
          record.resumed.push({ threadId: params.threadId });
          if (rt.resumeFailure) throw rt.resumeFailure;
          const initialTurnsPage = params.initialTurnsPage
            ? rt.replies.has("initialTurnsPage") ? rt.replies.get("initialTurnsPage") : { data: [{ id: "saved-turn", status: "completed" }] }
            : null;
          return { threadId: params.threadId, raw: { initialTurnsPage } };
        },
        runTurn: async (
          params: { threadId?: string },
          o: { onTurnStarted?: (id: string) => void },
        ) => {
          record.nativeTurn = { ...params };
          record.turns.push({ threadId: params.threadId });
          o.onTurnStarted?.(`turn-${boot}`);
          if (rt.runTurnImpl) return rt.runTurnImpl(boot, params);
          return { turnId: "saved-turn", status: "completed", raw: {} };
        },
        interruptTurn: async () => {},
        respondToPermission: () => {},
        onNotification(method: string, handler: (params: unknown) => void) {
          const listeners = handlers.get(method) ?? new Set();
          handlers.set(method, listeners);
          listeners.add(handler);
          return () => listeners.delete(handler);
        },
        request,
        requestTyped: request,
        dispose: async () => {
          record.disposed = true;
          await rt.stop?.();
        },
      };
    },
  ),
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

import { CodexAppServerAdapter, type CodexSession } from "../app-server-adapter";

const TEXT = (text: string): ContentBlock[] => [{ type: "text", text } as never];
const KEYS = ["OPENAI_API_KEY", "CODEX_HOME"] as const;
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  rt.boots = [];
  rt.compact.mockReset();
  rt.calls.mockClear();
  rt.replies.clear();
  rt.stop = null;
  vi.useRealTimers();
  rt.runTurnImpl = null;
  rt.resumeFailure = null;
  rt.requirements = null;
});

function makeAdapter(localRuntimeIdle?: () => boolean, onHost = false) {
  const emit = {
    onSessionUpdate: vi.fn(),
    onPermissionRequest: vi.fn(),
    onQuestionRequest: vi.fn(),
    onAgentStderr: vi.fn(),
    onAgentExit: vi.fn(),
  };
  const ctx: AgentAdapterContext = {
    ...(onHost ? { onHost: true } : {}),
    localRuntimeIdle, localRuntimeClocks: new LocalRuntimeClocks(),
    projectRoot: "/tmp/proj",
    mcpServers: [],
    sessionDirRoot: "/tmp/sessions",
    emit,
    authenticationContext: () => "account-b",
  };
  const adapter = new CodexAppServerAdapter(ctx);
  cleanups.push(() => adapter.dispose());
  const update = (sessionId: string, env: Record<string, string>): Promise<void> =>
    adapter.capabilityPorts.runtimeConfiguration.updateCredentials({
      sessionId,
      keys: KEYS,
      env,
      authenticationContext: "account-b",
    } satisfies ProviderCredentialUpdate);
  return { adapter, emit, update, clocks: ctx.localRuntimeClocks! };
}

describe("resuming a saved Codex chat", () => {
  const load = { cwd: "/tmp/proj", sessionId: "thread-1", executionId: "execution" };
  const archived = (id = load.sessionId, code = -32600) => new JsonRpcRequestError("thread/resume", {
    code, message: `session ${id} is archived. Run \`codex unarchive ${id}\` to unarchive it first.`,
  });

  it("resumes on a remote host without fetching turns or arming Local retirement", async () => {
    const { adapter } = makeAdapter(() => true, true);
    await adapter.loadSession(load);
    expect(rt.boots[0].nativeResume).toMatchObject({ threadId: load.sessionId, excludeTurns: true });
    expect(rt.calls).not.toHaveBeenCalledWith("thread/turns/list", expect.anything());
  });

  it("lets the first send finish before the last-turn lookup and ignores its late result", async () => {
    const { adapter } = makeAdapter(() => true);
    let finish!: (value: unknown) => void;
    rt.replies.set("thread/turns/list", new Promise(resolve => { finish = resolve; }));
    await adapter.loadSession(load);
    expect(rt.calls).toHaveBeenCalledWith("thread/turns/list", {
      threadId: load.sessionId, limit: 1, sortDirection: "desc", itemsView: "notLoaded",
    });
    await adapter.prompt({ sessionId: load.executionId, prompt: TEXT("continue") });
    expect(rt.boots[0].turns).toEqual([{ threadId: load.sessionId }]);
    finish({ data: [{ id: "older", status: "interrupted" }] });
    await new Promise(resolve => setImmediate(resolve));
    expect(adapter["sessions"].get(load.executionId)?.idleTurn).toEqual({ id: "saved-turn", status: "completed" });
  });

  it.each(["completed", "interrupted", "failed", "inProgress", "unsupported"])(
    "only arms a restored chat with confirmed terminal metadata (%s)", async status => {
      const { adapter, clocks } = makeAdapter(() => true);
      const arm = vi.spyOn(clocks, "arm");
      rt.replies.set("thread/turns/list", status === "unsupported" ? () => { throw new Error("unsupported"); }
        : { data: [{ id: "last", status }] });
      await adapter.loadSession(load);
      await new Promise(resolve => setImmediate(resolve));
      const safe = status === "completed" || status === "interrupted";
      expect(arm).toHaveBeenCalledTimes(safe ? 1 : 0);
      expect(adapter["sessions"].get(load.executionId)?.idleTurn).toEqual(safe ? { id: "last", status } : undefined);
    },
  );

  it("rests after a manual compaction supersedes the pending load lookup", async () => {
    vi.useFakeTimers();
    const { adapter, clocks } = makeAdapter(() => true);
    const arm = vi.spyOn(clocks, "arm");
    let finish!: (value: unknown) => void;
    rt.replies.set("thread/turns/list", new Promise(resolve => { finish = resolve; }));
    await adapter.loadSession(load);
    await adapter.compactContext({ sessionId: load.executionId });
    const child = rt.boots[0];
    const turn = { id: "compact", status: "completed" };
    child.notify("turn/started", { threadId: load.sessionId, turn: { ...turn, status: "inProgress" } });
    const item = { threadId: load.sessionId, turnId: turn.id, item: { id: "summary", type: "contextCompaction" } };
    child.notify("item/started", item);
    child.notify("item/completed", item);
    child.notify("turn/completed", { threadId: load.sessionId, turn });
    finish({ data: [{ id: "older", status: "completed" }] });
    rt.replies.set("thread/turns/list", { data: [turn] });
    expect(arm).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_799_999);
    expect(adapter["sessions"].get(load.executionId)?.idleTurn).toEqual(turn);
    expect(child.disposed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(child.disposed).toBe(true);
  });

  it("does not arm a replacement execution from a previous load", async () => {
    const { adapter, clocks } = makeAdapter(() => true);
    const arm = vi.spyOn(clocks, "arm");
    let finish!: (value: unknown) => void;
    rt.replies.set("thread/turns/list", new Promise(resolve => { finish = resolve; }));
    await adapter.loadSession(load);
    rt.replies.set("thread/turns/list", { data: [] });
    await adapter.loadSession({ ...load, sessionId: "thread-2" });
    finish({ data: [{ id: "old", status: "completed" }] });
    await new Promise(resolve => setImmediate(resolve));
    expect(arm).not.toHaveBeenCalled();
  });

  it.each(["success", "still archived", "missing on retry", "wrong thread", "refused"])(
    "only unarchives once and never replaces an archived chat (%s)", async outcome => {
      const { adapter } = makeAdapter();
      rt.resumeFailure = archived();
      rt.replies.set("thread/unarchive", () => {
        if (outcome === "refused") throw new Error("no rollout found");
        if (outcome === "missing on retry") rt.resumeFailure = new Error("no rollout found");
        if (outcome === "success") rt.resumeFailure = null;
        return { thread: { id: outcome === "wrong thread" ? "other" : load.sessionId } };
      });
      const loading = adapter.loadSession(load);
      if (outcome === "success") {
        await expect(loading).resolves.toMatchObject({ resumedFresh: false, providerBinding: { resumeId: load.sessionId } });
        expect(rt.boots[0].nativeResume).toMatchObject({ excludeTurns: true, cwd: load.cwd });
      } else {
        await expect(loading).rejects.toMatchObject({ failure: { kind: "protocol-error" } });
        expect(rt.boots[0].disposed).toBe(true);
      }
      expect(rt.calls.mock.calls.filter(([method]) => method === "thread/unarchive")).toEqual([
        ["thread/unarchive", { threadId: load.sessionId }],
      ]);
      expect(rt.boots[0].resumed).toHaveLength(["refused", "wrong thread"].includes(outcome) ? 1 : 2);
    },
  );

  it.each([archived("other"), archived("thread-1", -32000), new Error("session thread-1 is archived"),
    new JsonRpcRequestError("thread/resume", { code: -32600, message: "session thread-1 is archived elsewhere" })])(
    "does not unarchive on a different error (%s)", async error => {
      const { adapter } = makeAdapter();
      rt.resumeFailure = error;
      await expect(adapter.loadSession(load)).rejects.toThrow();
      expect(rt.calls).not.toHaveBeenCalledWith("thread/unarchive", expect.anything());
    },
  );
});

describe("Codex Local connection changes", () => {
  it("resumes the same thread in a new app-server under the new connection", async () => {
    const { adapter, emit, update } = makeAdapter();
    const { session } = await adapter.newSession({
      cwd: "/tmp/proj",
      env: { OPENAI_API_KEY: "old-fixture-key", ZEROS_THINKING_EFFORT: "high" },
    });
    await adapter.setMode({ sessionId: session.sessionId, modeId: "read-only" });
    await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT("first") });

    await update(session.sessionId, { OPENAI_API_KEY: "new-fixture-key" });

    expect(rt.boots).toHaveLength(2);
    expect(rt.boots[0]!.disposed).toBe(true);
    expect(rt.boots[1]!.env).toMatchObject({
      OPENAI_API_KEY: "new-fixture-key",
      // Composer configuration survives; only connection variables change.
      ZEROS_THINKING_EFFORT: "high",
    });
    expect(rt.boots[1]!.nativeResume).toMatchObject({ excludeTurns: true });
    expect(rt.boots[1]!.resumed).toEqual([{ threadId: "thread-1" }]);

    await expect(
      adapter.prompt({ sessionId: session.sessionId, prompt: TEXT("second") }),
    ).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(rt.boots[1]!.turns).toEqual([{ threadId: "thread-1" }]);
    const internal = adapter as unknown as {
      sessions: Map<string, { modeId: string }>;
    };
    expect(internal.sessions.get(session.sessionId)?.modeId).toBe("read-only");
    // An in-place restart is not a crash the chat should reconnect from.
    expect(emit.onAgentExit).not.toHaveBeenCalled();
  });

  it("bounds the live mode, not the spawn-time one, by the new account's managed policy", async () => {
    // Account B allows on-request with workspace-write only: Ask (untrusted)
    // and read-only are blocked, Approve for me (auto-edit) is allowed.
    rt.requirements = (boot) => boot === 0 ? { requirements: null }
      : { requirements: { allowedApprovalPolicies: ["on-request"], allowedSandboxModes: ["workspace-write"] } };
    const { adapter, update } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj", env: { OPENAI_API_KEY: "old-fixture-key", ZEROS_PERMISSION_MODE: "ask" } });
    await adapter.setMode({ sessionId: session.sessionId, modeId: "auto-edit" });

    await update(session.sessionId, { OPENAI_API_KEY: "new-fixture-key" });

    expect(rt.boots[1]!.env).toMatchObject({ ZEROS_PERMISSION_MODE: "auto-edit" });
    const internal = adapter as unknown as { sessions: Map<string, { modeId: string }> };
    expect(internal.sessions.get(session.sessionId)?.modeId).toBe("auto-edit");
  });

  it("lets a running turn finish on its process and switches at the next turn", async () => {
    const { adapter, update } = makeAdapter(() => true);
    const { session } = await adapter.newSession({
      cwd: "/tmp/proj",
      env: { OPENAI_API_KEY: "old-fixture-key" },
    });
    let finish!: () => void;
    rt.runTurnImpl = (boot) =>
      boot === 0
        ? new Promise((resolve) => {
            finish = () => resolve({ turnId: "turn-0", status: "completed", raw: {} });
          })
        : Promise.resolve({ turnId: `turn-${boot}`, status: "completed", raw: {} });
    const running = adapter.prompt({ sessionId: session.sessionId, prompt: TEXT("long") });
    await vi.waitFor(() => expect(rt.boots[0]!.turns).toHaveLength(1));

    await update(session.sessionId, { OPENAI_API_KEY: "new-fixture-key" });
    expect(rt.boots).toHaveLength(1);
    expect(rt.boots[0]!.disposed).toBe(false);

    finish();
    await expect(running).resolves.toMatchObject({ stopReason: "end_turn" });
    await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT("next") });
    expect(rt.boots).toHaveLength(2);
    expect(rt.boots[1]!.env?.OPENAI_API_KEY).toBe("new-fixture-key");
    expect(rt.boots[1]!.resumed).toEqual([{ threadId: "thread-1" }]);
    expect(rt.calls).not.toHaveBeenCalledWith("thread/turns/list", expect.anything());
    expect(rt.boots[1]!.turns).toEqual([{ threadId: "thread-1" }]);
  });

  it("carries the thread's rollout when the new account uses another CODEX_HOME", async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "zeros-codex-switch-")));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const accountA = path.join(root, "account-a"), accountB = path.join(root, "account-b");
    const relative = path.join("sessions", "2026", "10", "18", "rollout-2026-10-18T07-45-57-thread-1.jsonl");
    await mkdir(path.dirname(path.join(accountA, relative)), { recursive: true });
    await writeFile(path.join(accountA, relative), '{"type":"session_meta","payload":{"id":"thread-1"}}\n');
    const { adapter, update } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj", env: { CODEX_HOME: accountA } });

    await update(session.sessionId, { CODEX_HOME: accountB });

    expect(rt.boots[1]!.env?.CODEX_HOME).toBe(accountB);
    await expect(readFile(path.join(accountB, relative), "utf8")).resolves.toContain('"id":"thread-1"');
    // The original account keeps its history.
    await expect(readFile(path.join(accountA, relative), "utf8")).resolves.toContain("thread-1");
  });

  it.each([false, true])("honors Stop while the next prompt restarts a staged connection (fresh thread: %s)", async (fresh) => {
    const { adapter, update } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj", env: { OPENAI_API_KEY: "old-fixture-key" } });
    let finishTurn!: () => void;
    rt.runTurnImpl = (boot) => boot === 0
      ? new Promise((resolve) => { finishTurn = () => resolve({ turnId: "turn-0", status: "completed", raw: {} }); })
      : Promise.resolve({ turnId: `turn-${boot}`, status: "completed", raw: {} });
    const first = adapter.prompt({ sessionId: session.sessionId, prompt: TEXT("first") });
    await vi.waitFor(() => expect(rt.boots[0]!.turns).toHaveLength(1));
    await update(session.sessionId, { OPENAI_API_KEY: "new-fixture-key" });
    finishTurn();
    await first;
    if (fresh) rt.resumeFailure = new Error("no rollout found for thread id thread-1");

    const internals = adapter as unknown as { sessions: Map<string, CodexSession> };
    const old = internals.sessions.get(session.sessionId)!;
    let finishDispose!: () => void;
    vi.spyOn(old.runtime, "dispose").mockImplementationOnce(
      () => new Promise<void>((resolve) => { finishDispose = resolve; }),
    );
    const next = adapter.prompt({ sessionId: session.sessionId, prompt: TEXT("must not run after Stop") });
    try {
      await vi.waitFor(() => expect(internals.sessions.has(session.sessionId)).toBe(false));
      await adapter.cancel({ sessionId: session.sessionId });
      finishDispose();
      await expect(next).resolves.toMatchObject({ stopReason: "cancelled" });
      expect(rt.boots[1]?.turns ?? []).toHaveLength(0);
      if (fresh) {
        await expect(adapter.prompt({ sessionId: session.sessionId, prompt: TEXT("new user send") }))
          .rejects.toMatchObject({ failure: { kind: "session-expired" } });
        expect(rt.boots[1]!.turns).toHaveLength(0);
      }
      await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT("new user send") });
      expect(rt.boots[1]!.turns).toHaveLength(1);
    } finally {
      finishDispose?.();
      await next.catch(() => {});
    }
  });

  it("publishes the new thread when the new home cannot resume the old one", async () => {
    const { adapter, emit, update } = makeAdapter();
    const { session } = await adapter.newSession({
      cwd: "/tmp/proj",
      env: { OPENAI_API_KEY: "old-fixture-key" },
    });
    rt.resumeFailure = new Error("no rollout found for thread id thread-1");
    await update(session.sessionId, { OPENAI_API_KEY: "new-fixture-key" });
    expect(rt.boots[1]!.resumed).toEqual([{ threadId: "thread-1" }]);
    expect(emit.onSessionUpdate).toHaveBeenCalledWith("codex", {
      executionId: session.sessionId,
      sessionId: session.sessionId,
      update: {
        sessionUpdate: "provider_binding_update",
        providerBinding: expect.objectContaining({ providerId: "codex", resumeId: "thread-2" }),
        resumedFresh: true,
      },
    });
    // This prompt was built before adoption knew it needed history. Recover
    // through loadSession so the renderer can prepend its bounded replay.
    await expect(adapter.prompt({ sessionId: session.sessionId, prompt: TEXT("next") }))
      .rejects.toMatchObject({ failure: { kind: "session-expired", stage: "prompt" } });
    expect(rt.boots[1]!.turns).toHaveLength(0);
    await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT("previous conversation, then next") });
    expect(rt.boots[1]!.turns).toEqual([{ threadId: "thread-2" }]);
  });

  it("keeps an empty thread's replay pending across another connection change", async () => {
    const { adapter, update } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj", env: { OPENAI_API_KEY: "fixture-a" } });
    rt.resumeFailure = new Error("no rollout found for thread id thread-1");
    await update(session.sessionId, { OPENAI_API_KEY: "fixture-b" });
    rt.resumeFailure = null;
    await update(session.sessionId, { OPENAI_API_KEY: "fixture-c" });
    expect(rt.boots[2]!.resumed).toEqual([{ threadId: "thread-2" }]);
    await expect(adapter.prompt({ sessionId: session.sessionId, prompt: TEXT("next") }))
      .rejects.toMatchObject({ failure: { kind: "session-expired" } });
    expect(rt.boots[2]!.turns).toHaveLength(0);
    await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT("previous conversation, then next") });
    expect(rt.boots[2]!.turns).toEqual([{ threadId: "thread-2" }]);
  });

  it("returns to the default CLI home when a saved account is deselected", async () => {
    const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "zeros-codex-home-")));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    const { adapter, update } = makeAdapter();
    const { session } = await adapter.newSession({
      cwd: "/tmp/proj",
      env: { HOME: home, CODEX_HOME: path.join(home, "account"), OPENAI_API_KEY: "" },
    });
    await update(session.sessionId, { OPENAI_API_KEY: "" });
    expect(rt.boots[1]!.env).not.toHaveProperty("CODEX_HOME");
    expect(rt.boots[1]!.env?.OPENAI_API_KEY).toBe("");
  });
});

describe("network changes between Codex answers", () => {
  const wifi = { en0: ["192.0.2.1"] };
  const mobile = { en0: ["198.51.100.2"] };
  const vpn = { ...wifi, utun3: ["10.0.0.5"] };

  async function changedNetwork() {
    const network = addresses(wifi);
    const { adapter } = makeAdapter(undefined, true);
    const { session: { sessionId } } = await adapter.newSession({
      cwd: "/tmp/proj", env: { OPENAI_MODEL: "gpt-5", ZEROS_PERMISSION_MODE: "ask" },
    });
    const send = () => adapter.prompt({ sessionId, prompt: TEXT("continue") });
    await send();
    network.set(mobile);
    return { adapter, sessionId, send, network };
  }

  it.each(["thread/queue/changed", "thread/goal/updated"])("keeps work announced by %s during the last read", async method => {
    const { send } = await changedNetwork();
    rt.replies.set("thread/turns/list", () => {
      rt.boots[0].notify(method, { threadId: "thread-1", goal: { status: "active" } });
      return { data: [{ id: "saved-turn", status: "completed" }] };
    });
    await send();
    expect(rt.boots[0].disposed).toBe(false);
    expect(rt.boots[0].turns).toHaveLength(2);
  });

  it.each(["stop", "timeout"])("bounds the entire check and ignores late replies after %s", async reason => {
    vi.useFakeTimers();
    const { adapter, sessionId, send } = await changedNetwork();
    rt.replies.set("thread/queue/list", () => new Promise(resolve =>
      setTimeout(() => resolve({ data: [], nextCursor: null }), 1_500)));
    let release!: () => void;
    rt.replies.set("thread/goal/get", () => new Promise(resolve => { release = () => resolve({ goal: null }); }));
    let settled: string | undefined;
    const pending = send().then(result => { settled = result.stopReason; });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(release).toBeDefined();
    try {
      if (reason === "stop") await adapter.cancel({ sessionId });
      await vi.advanceTimersByTimeAsync(reason === "stop" ? 0 : 500);
      expect(settled).toBe(reason === "stop" ? "cancelled" : "end_turn");
      expect(rt.boots[0].turns).toHaveLength(reason === "stop" ? 1 : 2);
    } finally {
      release();
      rt.replies.clear();
      await pending;
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(rt.boots[0].disposed).toBe(false);
    if (reason === "timeout") {
      await send();
      expect(rt.boots[0].disposed).toBe(true);
    }
  });

  it("resumes a host chat at the summary the parent wrote after its child", async () => {
    const { send } = await changedNetwork();
    const notify = (threadId: string, id: string, status: string) =>
      rt.boots[0].notify(status === "completed" ? "turn/completed" : "turn/started", { threadId, turn: { id, status } });
    notify("child", "task", "inProgress");
    notify("child", "task", "completed");
    notify("thread-1", "summary", "inProgress");
    notify("thread-1", "summary", "completed");
    const saved = { data: [{ id: "summary", status: "completed" }] };
    rt.replies.set("thread/turns/list", saved);
    rt.replies.set("initialTurnsPage", saved);
    await send();
    expect(rt.boots[0].disposed).toBe(true);
    expect(rt.boots[1].turns).toEqual([{ threadId: "thread-1" }]);
  });

  it.each(["model", "mode"])("uses the %s accepted while resume was pending", async change => {
    const { adapter, sessionId, send } = await changedNetwork();
    let release!: () => void;
    rt.replies.set("configRequirements/read", () => new Promise(resolve => {
      release = () => resolve({ requirements: null });
    }));
    const pending = send();
    await vi.waitFor(() => expect(release).toBeDefined());
    try {
      if (change === "model") {
        await adapter.setModel({ sessionId, model: "gpt-5.4" });
        await adapter.updateConfig({ sessionId, env: { ZEROS_THINKING_EFFORT: "high" } });
      } else await adapter.setMode({ sessionId, modeId: "read-only" });
    } finally { release(); }
    expect(await pending).toMatchObject({ stopReason: "end_turn" });
    expect(rt.boots[1].nativeTurn).toMatchObject(change === "model"
      ? { model: "gpt-5.4", effort: "high" } : { sandboxPolicy: { type: "readOnly" } });
  });

  it("ignores an empty address list and compares the next real network to the last real one", async () => {
    const { send, network } = await changedNetwork();
    network.set({});
    await send();
    expect(rt.boots[0].disposed).toBe(false);
    network.set(mobile);
    await send();
    expect(rt.boots[0].disposed).toBe(true);
  });

  it.each([false, true])("resumes exactly once on the same thread before the next send (host=%s)", async onHost => {
    const network = addresses(wifi);
    const { adapter } = makeAdapter(onHost ? undefined : () => false, onHost);
    const { session: { sessionId } } = await adapter.newSession({ cwd: "/tmp/proj" });
    const send = () => adapter.prompt({ sessionId, prompt: TEXT("continue") });
    expect(network.read).not.toHaveBeenCalled();
    await send();
    network.set(mobile);
    await send();
    await send();
    expect(rt.boots).toHaveLength(2);
    expect(rt.boots[0].disposed).toBe(true);
    expect(rt.boots[0].turns).toHaveLength(1);
    expect(rt.boots[1].resumed).toEqual([{ threadId: "thread-1" }]);
    expect(rt.boots[1].turns).toEqual([{ threadId: "thread-1" }, { threadId: "thread-1" }]);
    expect(network.read).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["Mac tunnel added", wifi, vpn, true],
    ["Mac tunnel removed", vpn, wifi, true],
    ["Linux tunnel added", wifi, { ...wifi, tun0: ["10.2.0.1"] }, true],
    ["WireGuard added", wifi, { ...wifi, wg0: ["10.2.0.1"] }, true],
    ["IPv6 VPN added", wifi, { ...wifi, tailscale0: ["fd00::1"] }, true],
    ["Ethernet added", wifi, { ...wifi, en1: ["192.0.2.2"] }, false],
    ["one address lost", { ...wifi, en1: ["192.0.2.2"] }, wifi, true],
    ["temporary IPv6 rotated", { en0: ["2001:db8:12:1::1"] }, { en0: ["2001:db8:12:1:1234::2"] }, false],
    ["IPv6 network changed", { en0: ["2001:db8::1"] }, { en0: ["2001:db8:1::1"] }, true],
    ["link local only", { ...wifi, utun3: ["fe80::1"], en2: ["169.254.1.1"] }, wifi, false],
    ["virtual interfaces removed", { ...wifi, docker0: ["172.17.0.1"], "br-abc": ["172.18.0.1"],
      bridge100: ["192.168.64.1"], virbr0: ["192.168.122.1"], veth7: ["10.0.0.2"], vmnet1: ["10.0.0.3"] }, wifi, false],
  ] as const)("%s", async (_label, before, after, renew) => {
    const network = addresses(before);
    const { adapter } = makeAdapter();
    const { session: { sessionId } } = await adapter.newSession({ cwd: "/tmp/proj" });
    const send = () => adapter.prompt({ sessionId, prompt: TEXT("continue") });
    await send();
    network.set(after);
    await send();
    expect(rt.boots[0].disposed).toBe(renew);
  });

  it("leaves a failed read alone and keeps each session's last known network", async () => {
    const network = addresses(wifi);
    const { adapter } = makeAdapter();
    const send = (sessionId: string) => adapter.prompt({ sessionId, prompt: TEXT("continue") });
    const a = (await adapter.newSession({ cwd: "/tmp/proj" })).session.sessionId;
    await send(a);
    network.read.mockImplementationOnce(() => { throw new Error("unavailable"); });
    await send(a);
    expect(rt.boots[0].disposed).toBe(false);
    network.set(mobile);
    const b = (await adapter.newSession({ cwd: "/tmp/proj" })).session.sessionId;
    await send(b);
    await send(a);
    expect(rt.boots[0].disposed).toBe(true);
    expect(rt.boots[1].disposed).toBe(false);
  });

  it.each(["terminal", "child turn", "command", "missing history"])("leaves a %s alone", async reason => {
    const network = addresses(wifi);
    const { adapter } = makeAdapter();
    const { session: { sessionId } } = await adapter.newSession({ cwd: "/tmp/proj" });
    const send = () => adapter.prompt({ sessionId, prompt: TEXT("continue") });
    await send();
    const state = adapter["sessions"].get(sessionId)!;
    if (reason === "terminal") rt.replies.set("thread/backgroundTerminals/list", { data: [{ processId: "live" }], nextCursor: null });
    if (reason === "child turn") state.activeTurns.set("child", "running");
    if (reason === "command") state.backgroundTasks.set("live", {} as never);
    if (reason === "missing history") rt.replies.set("thread/turns/list", { data: [] });
    network.set(mobile);
    await send();
    expect(rt.boots).toHaveLength(1);
    expect(rt.boots[0].disposed).toBe(false);
  });

  it("keeps the runtime when a child finishes during the check and its terminal list is pending", async () => {
    const network = addresses(wifi);
    const { adapter } = makeAdapter();
    const { session: { sessionId } } = await adapter.newSession({ cwd: "/tmp/proj" });
    const send = () => adapter.prompt({ sessionId, prompt: TEXT("continue") });
    await send();
    network.set(mobile);
    let release!: () => void;
    rt.replies.set("thread/turns/list", () => {
      const child = { threadId: "child", turn: { id: "command", status: "completed" } };
      rt.replies.set("thread/backgroundTerminals/list", new Promise(resolve => {
        release = () => resolve({ data: [], nextCursor: null });
      }));
      rt.boots[0].notify("turn/started", child);
      rt.boots[0].notify("turn/completed", child);
      return { data: [{ id: "saved-turn", status: "completed" }] };
    });
    try {
      await send();
      expect(rt.boots[0].disposed).toBe(false);
    } finally { release(); }
  });

  it("forgets the old network when a restored chat starts fresh", async () => {
    const network = addresses(wifi);
    const { adapter } = makeAdapter();
    const { session: { sessionId } } = await adapter.newSession({ cwd: "/tmp/proj" });
    const send = () => adapter.prompt({ sessionId, prompt: TEXT("continue") });
    await send();
    rt.resumeFailure = new Error("no rollout found for thread id thread-1");
    const loaded = await adapter.loadSession({ cwd: "/tmp/proj", sessionId: "thread-1", executionId: sessionId });
    expect(loaded.resumedFresh).toBe(true);
    rt.resumeFailure = null;
    network.set(mobile);
    await send();
    expect(rt.boots[1].turns).toEqual([{ threadId: "thread-2" }]);
    network.set(wifi);
    await send();
    expect(rt.boots[2].resumed).toEqual([{ threadId: "thread-2" }]);
  });

  it("does not send into a fresh thread if the saved one disappears during renewal", async () => {
    const network = addresses(wifi);
    const { adapter } = makeAdapter();
    const { session: { sessionId } } = await adapter.newSession({ cwd: "/tmp/proj" });
    const send = () => adapter.prompt({ sessionId, prompt: TEXT("continue") });
    await send();
    rt.resumeFailure = new Error("no rollout found for thread id thread-1");
    network.set(mobile);
    await expect(send()).rejects.toMatchObject({ failure: { kind: "protocol-error" } });
    expect(rt.boots[1].turns).toHaveLength(0);
  });
});

it("retires a finished Local Codex child at thirty minutes and resumes only on send", async () => {
  vi.useFakeTimers();
  try {
    const { adapter } = makeAdapter(() => true);
    const { session: { sessionId } } = await adapter.newSession({
      cwd: "/tmp/proj", env: { OPENAI_MODEL: "gpt-5", ZEROS_THINKING_EFFORT: "high", ZEROS_PERMISSION_MODE: "read-only" },
      mcpServers: [{ name: "fixture", transport: "stdio", command: "fixture" }],
    });
    await adapter.prompt({ sessionId, prompt: TEXT("first") });
    await vi.advanceTimersByTimeAsync(1_799_999);
    expect(rt.boots[0].disposed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(rt.boots[0].disposed).toBe(true);
    await adapter.initializeSession(sessionId);
    expect(rt.boots).toHaveLength(1);
    await adapter.prompt({ sessionId, prompt: TEXT("next") });
    expect(rt.boots[1].resumed).toEqual([{ threadId: "thread-1" }]);
    expect(rt.boots[1].turns).toEqual([{ threadId: "thread-1" }]);
    expect(rt.boots[1].nativeResume).toMatchObject({ excludeTurns: true, cwd: "/tmp/proj", threadId: "thread-1" });
    expect(rt.boots[1].servers).toEqual(rt.boots[0].servers);
    expect(rt.boots[1].nativeTurn).toMatchObject({ model: "gpt-5", effort: "high",
      approvalPolicy: rt.boots[0].nativeTurn!.approvalPolicy, sandboxPolicy: rt.boots[0].nativeTurn!.sandboxPolicy });
  } finally { vi.useRealTimers(); }
});

describe("finished Local Codex threads", () => {
  async function finished(allowed = () => true) {
    vi.useFakeTimers();
    const fixture = makeAdapter(allowed);
    const { session: { sessionId } } = await fixture.adapter.newSession({ cwd: "/tmp/proj" });
    const send = () => fixture.adapter.prompt({ sessionId, prompt: TEXT("continue") });
    await send();
    return { ...fixture, sessionId, send, child: rt.boots[0]! };
  }

  it.each(["saved-turn", "other"])("checks a rested turn separately when an older server omits the page (%s)", async id => {
    const { child, send } = await finished();
    await vi.advanceTimersByTimeAsync(1_800_000);
    expect(child.disposed).toBe(true);
    rt.calls.mockClear();
    rt.replies.set("initialTurnsPage", undefined);
    rt.replies.set("thread/turns/list", { data: [{ id, status: "completed" }] });
    if (id === "saved-turn") await send();
    else await expect(send()).rejects.toMatchObject({ failure: { kind: "protocol-error" } });
    expect(rt.calls).toHaveBeenCalledWith("thread/turns/list", {
      threadId: "thread-1", limit: 1, sortDirection: "desc", itemsView: "notLoaded",
    });
    expect(rt.boots[1].turns).toHaveLength(id === "saved-turn" ? 1 : 0);
  });

  it("verifies a rested turn on resume without waiting for a second lookup", async () => {
    const { child, send } = await finished();
    await vi.advanceTimersByTimeAsync(1_800_000);
    expect(child.disposed).toBe(true);
    rt.calls.mockClear();
    let release!: () => void;
    rt.replies.set("thread/turns/list", new Promise(resolve => {
      release = () => resolve({ data: [{ id: "saved-turn", status: "completed" }] });
    }));
    const next = send();
    try {
      await vi.waitFor(() => expect(rt.boots[1]?.turns).toEqual([{ threadId: "thread-1" }]));
      expect(rt.boots[1].nativeResume).toMatchObject({ excludeTurns: true,
        initialTurnsPage: { limit: 1, sortDirection: "desc", itemsView: "notLoaded" } });
      expect(rt.calls).not.toHaveBeenCalledWith("thread/turns/list", expect.anything());
    } finally { release(); await next; }
  });

  it.each(["completed", "failed", "interrupted", "child only", "untracked"])(
    "checks the latest parent turn after a child drains (%s)", async ending => {
      const { adapter, child, sessionId, send } = await finished();
      const parent = adapter["sessions"].get(sessionId)!.threadId;
      const notify = (threadId: string, id: string, status: string) =>
        child.notify(status === "inProgress" ? "turn/started" : "turn/completed", { threadId, turn: { id, status } });
      rt.runTurnImpl = async () => {
        notify(parent, "turn-0", "inProgress");
        notify("child", "task", "inProgress");
        notify(parent, "turn-0", "completed");
        return { turnId: "turn-0", status: "completed" };
      };
      let settledAt = 0;
      const prompt = send().then(result => { settledAt = Date.now(); return result; });
      await vi.advanceTimersByTimeAsync(100);
      notify("child", "task", "completed");
      await vi.advanceTimersByTimeAsync(200);
      if (ending !== "child only") {
        if (ending !== "untracked") notify(parent, "summary", "inProgress");
        notify(parent, "turn-0", "completed");
        await vi.advanceTimersByTimeAsync(200);
        notify(parent, "summary", ending === "untracked" ? "completed" : ending);
        notify(parent, "turn-0", "completed");
      }
      // A stale rollout can still show the first success after a failed report.
      const latest = ending === "completed" || ending === "untracked" ? "summary" : "turn-0";
      rt.replies.set("thread/turns/list", { data: [{ id: latest, status: "completed" }] });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await prompt).toMatchObject({ stopReason: ending === "interrupted" ? "cancelled" : "end_turn" });
      await vi.advanceTimersByTimeAsync(1_799_999 - (Date.now() - settledAt));
      expect(child.disposed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(child.disposed).toBe(ending === "completed" || ending === "child only");
      if (ending === "completed") {
        rt.replies.set("initialTurnsPage", { data: [{ id: "turn-0", status: "completed" }] });
        await expect(send()).rejects.toMatchObject({ failure: { kind: "protocol-error" } });
        expect(rt.boots[1].turns).toEqual([]);
      }
    },
  );

  it.each(["interrupted", "completed"])("waits for a matching %s receipt after Stop and verifies it again on wake", async status => {
    const { adapter, child, sessionId, send } = await finished();
    const turn = { id: "turn-0", status, completedAt: 1, items: [{ type: "userMessage", content: [{ type: "text", text: "continue" }] }] };
    const state = adapter["sessions"].get(sessionId)!;
    let settle!: () => void;
    rt.runTurnImpl = () => new Promise(resolve => {
      child.notify("turn/started", { threadId: state.threadId, turn });
      settle = () => resolve({ turnId: turn.id, status: status === "interrupted" ? "cancelled" : status });
    });
    const turnDone = send();
    await vi.advanceTimersByTimeAsync(0);
    await adapter.cancel({ sessionId });
    await vi.advanceTimersByTimeAsync(1_800_000);
    expect(child.disposed).toBe(false);
    child.notify("turn/completed", { threadId: state.threadId, turn });
    child.notify("turn/completed", { threadId: state.threadId, turn: { id: "previous", status: "completed" } });
    settle();
    expect(await turnDone).toMatchObject({ stopReason: "cancelled" });
    for (const wrong of [[], [{ ...turn, id: "old" }], [{ ...turn, status: "failed" }]]) {
      rt.replies.set("thread/turns/list", { data: wrong });
      await vi.advanceTimersByTimeAsync(1_800_000);
      expect(child.disposed).toBe(false);
    }
    rt.replies.set("thread/turns/list", { data: [turn] });
    state.pendingApprovals.set("pending", {} as never);
    await vi.advanceTimersByTimeAsync(1_800_000);
    expect(child.disposed).toBe(false);
    state.pendingApprovals.clear();
    await vi.advanceTimersByTimeAsync(1_799_999);
    expect(child.disposed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(child.disposed).toBe(true);
    rt.replies.set("initialTurnsPage", { data: [{ ...turn, status: "failed" }] });
    await expect(send()).rejects.toMatchObject({ failure: { kind: "protocol-error" } });
    expect(rt.boots[1].turns).toEqual([]);
  });

  it("waits a full interval after a late orphan interrupt settles without disturbing a second send", async () => {
    const { adapter, child, sessionId, send } = await finished();
    const state = adapter["sessions"].get(sessionId)!;
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const interrupt = vi.spyOn(state.runtime, "interruptTurn").mockReturnValue(pending);
    state.postCancelInterruptUntil = Date.now() + 5000;
    const orphan = { threadId: state.threadId, turn: { id: "orphan", status: "interrupted" } };
    child.notify("turn/started", orphan);
    expect(interrupt).toHaveBeenCalledWith(state.threadId, "orphan");
    child.notify("turn/completed", orphan);
    expect(await send()).toMatchObject({ stopReason: "end_turn" });
    await vi.advanceTimersByTimeAsync(1_799_999);
    finish();
    await vi.advanceTimersByTimeAsync(1_799_999);
    expect(child.disposed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(child.disposed).toBe(true);
    expect(interrupt).toHaveBeenCalledOnce();
  });

  it("does not interrupt manual compaction after Stop during image preparation", async () => {
    const { adapter, child, sessionId, send } = await finished();
    const state = adapter["sessions"].get(sessionId)!;
    const interrupt = vi.spyOn(state.runtime, "interruptTurn");
    const root = await mkdtemp(path.join(os.tmpdir(), "codex-image-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    let release!: () => void;
    const preparing = new Promise<void>(resolve => { release = resolve; });
    const dir = vi.spyOn(sessionPaths, "ensureSessionDir").mockImplementationOnce(async () => {
      await preparing;
      return { root, env: root, log: root, telemetry: root };
    });
    const pending = adapter.prompt({
      sessionId, prompt: [{ type: "image", mimeType: "image/png", data: "AA==" }],
    });
    try {
      await vi.waitFor(() => expect(dir).toHaveBeenCalledWith(sessionId));
      await adapter.cancel({ sessionId });
    } finally {
      release();
      dir.mockRestore();
    }
    expect(await pending).toMatchObject({ stopReason: "cancelled" });
    expect(child.turns).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(15_001);
    await adapter.compactContext({ sessionId });
    expect(rt.compact).toHaveBeenCalledOnce();
    const compact = { threadId: state.threadId, turn: { id: "compact", status: "inProgress" } };
    child.notify("turn/started", compact);
    expect(interrupt).not.toHaveBeenCalled();
    const item = { threadId: state.threadId, turnId: "compact", item: { id: "summary", type: "contextCompaction" } };
    child.notify("item/started", item);
    child.notify("item/completed", item);
    child.notify("turn/completed", { ...compact, turn: { id: "compact", status: "completed" } });
    await vi.advanceTimersByTimeAsync(1_800_000);
    expect(child.disposed).toBe(false);
    expect(await send()).toMatchObject({ stopReason: "end_turn" });
    await vi.advanceTimersByTimeAsync(1_800_000);
    expect(child.disposed).toBe(true);
  });

  it("stops before admission without reusing an older deadline or cancelling the next send", async () => {
    const { adapter, child, sessionId, send } = await finished();
    const pending = send();
    await adapter.cancel({ sessionId });
    expect(await pending).toMatchObject({ stopReason: "cancelled" });
    expect(child.turns).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_800_000);
    expect(child.disposed).toBe(false);
    expect(await send()).toMatchObject({ stopReason: "end_turn" });
    expect(child.turns).toHaveLength(2);
  });

  it("keeps an interrupted acknowledgement with no native completion and does not reuse an earlier success", async () => {
    const { child, send } = await finished();
    rt.runTurnImpl = async () => ({ turnId: "turn-0", status: "cancelled" });
    await send();
    await vi.advanceTimersByTimeAsync(1_800_000);
    expect(child.disposed).toBe(false);
  });

  it.each([
    ["thread/queue/list", { data: [{}], nextCursor: null }],
    ["thread/read", { thread: { id: "thread-1", path: null, status: { type: "idle" } } }],
    ["thread/turns/list", { data: [{ id: "earlier", status: "completed" }] }],
    ["thread/goal/get", { goal: { status: "active" } }],
    ["thread/backgroundTerminals/list", { data: [{ processId: "shell" }] }],
  ] as const)("stays alive on uncertain or busy %s", async (method, response) => {
    const { child } = await finished();
    rt.replies.set(method, response);
    await vi.advanceTimersByTimeAsync(1_800_000);
    expect(child.disposed).toBe(false);
  });

  it("keeps pending interactions, sleep, sign-in, compaction and child turns", async () => {
    const { adapter, sessionId, child } = await finished();
    const state = adapter["sessions"].get(sessionId)!;
    const advance = async () => {
      await vi.advanceTimersByTimeAsync(1_800_000);
      expect(child.disposed).toBe(false);
    };
    for (const pending of [state.pendingApprovals, state.pendingQuestions, state.pendingAsyncQuestions, state.guardianRetryOperations]) {
      pending.set("request", {} as never);
      await advance();
      pending.clear();
    }
    state.activeTurns.set("child", "working");
    await advance();
    state.activeTurns.clear();
    state.translator.expectManualCompaction();
    await advance();
    state.translator.disarmManualCompaction();
    const login = state.translator.beginMcpOauthLogin("server");
    await advance();
    state.translator.failMcpOauthLogin("server", login);
    state.translator.handle("item/started", { threadId: "thread-1", item: { id: "sleep", type: "sleep" } });
    await advance();
  });

  it.each([true, false])("resets only the owner of a settled permission (stale id %s)", async stale => {
    const { adapter, child } = await finished();
    const { session: { sessionId } } = await adapter.newSession({ cwd: "/tmp/proj" });
    await adapter.prompt({ sessionId, prompt: TEXT("another") });
    const other = adapter["sessions"].get(sessionId)!;
    if (!stale) other.pendingApprovals.set("approval", {
      method: "item/commandExecution/requestApproval", params: {}, runtime: other.runtime,
    });
    await vi.advanceTimersByTimeAsync(1_799_999);
    expect(adapter.respondToPermission({
      permissionId: "approval", response: { outcome: { outcome: "cancelled" } },
    })).toBe(!stale);
    await vi.advanceTimersByTimeAsync(1);
    expect(child.disposed).toBe(true);
    expect(rt.boots[1]!.disposed).toBe(stale);
    if (!stale) {
      await vi.advanceTimersByTimeAsync(1_799_998);
      expect(rt.boots[1]!.disposed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(rt.boots[1]!.disposed).toBe(true);
    }
  });

  it("waits for the compact acknowledgement when a send joins its wake", async () => {
    const { adapter, sessionId, send } = await finished();
    await vi.advanceTimersByTimeAsync(1_800_000);
    let release!: () => void;
    const ack = new Promise<object>(resolve => { release = () => resolve({}); });
    rt.compact.mockReturnValueOnce(ack);
    const compacting = adapter.compactContext({ sessionId });
    const next = send();
    try {
      await vi.waitFor(() => expect(rt.compact).toHaveBeenCalledOnce());
      expect(rt.boots[1]!.turns).toEqual([]);
    } finally { release(); await compacting; await next; }
    expect(rt.boots[1]!.turns).toHaveLength(1);
  });

  it("reports a refused compact only to its caller after the thread wakes", async () => {
    const { adapter, sessionId, send } = await finished();
    await vi.advanceTimersByTimeAsync(1_800_000);
    rt.compact.mockRejectedValueOnce(new Error("compact refused"));
    const [compact, next] = await Promise.allSettled([adapter.compactContext({ sessionId }), send()]);
    expect(compact.status).toBe("rejected");
    expect(next).toMatchObject({ status: "fulfilled", value: { stopReason: "end_turn" } });
  });

  it("does not retry a refused wake from a prompt waiting for compaction", async () => {
    const { adapter, sessionId, send } = await finished();
    await vi.advanceTimersByTimeAsync(1_800_000);
    rt.resumeFailure = new Error("no rollout found for thread id thread-1");
    const results = await Promise.allSettled([adapter.compactContext({ sessionId }), send()]);
    expect(results.map(result => result.status)).toEqual(["rejected", "rejected"]);
    expect(rt.compact).not.toHaveBeenCalled();
    expect(rt.boots).toHaveLength(2);
    rt.resumeFailure = null;
    await expect(send()).resolves.toMatchObject({ stopReason: "end_turn" });
  });

  it.each(["cancel", "disposeSession"] as const)("%s during compaction wake leaves no late compact request", async action => {
    const { adapter, sessionId, send } = await finished();
    await vi.advanceTimersByTimeAsync(1_800_000);
    const compacting = adapter.compactContext({ sessionId });
    const next = send().catch(error => error);
    if (action === "cancel") await adapter.cancel({ sessionId });
    else await adapter.disposeSession(sessionId);
    await compacting;
    expect(await next).toMatchObject({ stopReason: "cancelled" });
    expect(rt.compact).not.toHaveBeenCalled();
  });

  it("starts over after fresh work and isolates two executions", async () => {
    const { adapter, child, send } = await finished();
    const { session: { sessionId } } = await adapter.newSession({ cwd: "/tmp/proj" });
    await adapter.prompt({ sessionId, prompt: TEXT("another") });
    await vi.advanceTimersByTimeAsync(1_799_999);
    await send();
    await vi.advanceTimersByTimeAsync(1);
    expect(child.disposed).toBe(false);
    expect(rt.boots[1]!.disposed).toBe(true);
    await vi.advanceTimersByTimeAsync(1_799_999);
    expect(child.disposed).toBe(true);
  });

  it("restarts the full clock on native queue changes, child completion and Local queue clearance", async () => {
    let idle = false;
    const { clocks, sessionId, child } = await finished(() => idle);
    await vi.advanceTimersByTimeAsync(1_800_000);
    expect(child.disposed).toBe(false);
    idle = true;
    clocks.changed(sessionId);
    await vi.advanceTimersByTimeAsync(1_799_999);
    child.notify("thread/queue/changed", { threadId: "thread-1" });
    await vi.advanceTimersByTimeAsync(1_799_999);
    child.notify("turn/started", { threadId: "thread-1", turn: { id: "late" } });
    await vi.advanceTimersByTimeAsync(1_800_000);
    expect(child.disposed).toBe(false);
    rt.replies.set("thread/turns/list", { data: [{ id: "late", status: "completed" }] });
    child.notify("turn/completed", { threadId: "thread-1", turn: { id: "late", status: "completed" } });
    await vi.advanceTimersByTimeAsync(1_799_999);
    expect(child.disposed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(child.disposed).toBe(true);
  });

  it("waits for teardown and ignores a late exit after a failed stop", async () => {
    const { send, child, emit } = await finished();
    let reject!: (error: Error) => void;
    rt.stop = () => new Promise((_, fail) => { reject = fail; });
    await vi.advanceTimersByTimeAsync(1_800_000);
    const next = send();
    await vi.advanceTimersByTimeAsync(1);
    expect(rt.boots).toHaveLength(1);
    rt.stop = null;
    reject(new Error("lost exit"));
    await next;
    child.exit();
    expect(emit.onAgentExit).not.toHaveBeenCalled();
    expect(rt.boots[1]!.turns).toEqual([{ threadId: "thread-1" }]);
  });

  it("refuses a missing rollout and retries only the original id", async () => {
    const { send } = await finished();
    await vi.advanceTimersByTimeAsync(1_800_000);
    rt.resumeFailure = new Error("no rollout found for thread id thread-1");
    await expect(send()).rejects.toMatchObject({ failure: { kind: "protocol-error" } });
    expect(rt.boots[1]!.turns).toEqual([]);
    rt.resumeFailure = null;
    await send();
    expect(rt.boots[2]!.resumed).toEqual([{ threadId: "thread-1" }]);
  });
});
