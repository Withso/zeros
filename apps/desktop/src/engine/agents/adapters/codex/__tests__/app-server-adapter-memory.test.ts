import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentAdapterContext } from "../../../types";

// The native MCP read walks $CODEX_HOME/plugins/cache on the real filesystem.
// A connector installed on the machine running the suite must not exclude the
// servers these cases sign in to.
const realCodexHome = process.env.CODEX_HOME;
beforeAll(() => {
  process.env.CODEX_HOME = "/nonexistent/zeros-test-codex-home";
});
afterAll(() => {
  if (realCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = realCodexHome;
});

describe("Codex fallback selection", () => {
  it("rejects a different model reported by thread creation before a prompt can run", async () => {
    const instance = new CodexAppServerAdapter({ projectRoot: "/tmp/proj", mcpServers: [], sessionDirRoot: "/tmp/sessions",
      emit: { onSessionUpdate: vi.fn(), onPermissionRequest: vi.fn(), onQuestionRequest: vi.fn(), onAgentStderr: vi.fn(), onAgentExit: vi.fn() } });
    try {
      await expect(instance.newSession({ cwd: "/tmp/proj", env: {
        OPENAI_MODEL: "gpt-5.6-sol", ZEROS_REQUIRE_EXACT_MODEL: "1",
      } })).rejects.toThrow(/exact model/i);
    } finally { await instance.dispose(); }
  });

  it("stops an exact-model qualification and refuses another turn after native rerouting", async () => {
    const instance = new CodexAppServerAdapter({ projectRoot: "/tmp/proj", mcpServers: [], sessionDirRoot: "/tmp/sessions",
      emit: { onSessionUpdate: vi.fn(), onPermissionRequest: vi.fn(), onQuestionRequest: vi.fn(), onAgentStderr: vi.fn(), onAgentExit: vi.fn() } });
    try {
      const { session: info } = await instance.newSession({ cwd: "/tmp/proj", env: { OPENAI_MODEL: "gpt-5", ZEROS_REQUIRE_EXACT_MODEL: "1" } });
      const session = (instance as unknown as { sessions: Map<string, import("../app-server-adapter").CodexSession> }).sessions.get(info.sessionId)!;
      vi.mocked(session.runtime.runTurn).mockImplementation(async () => {
        native.state.notificationHandlers.get("model/rerouted")?.({ threadId: session.threadId, turnId: "exact-turn", fromModel: "gpt-5", toModel: "gpt-5.6-sol", reason: "highRiskCyberActivity" });
        return { status: "completed", turnId: "exact-turn", raw: {} } as never;
      });
      const send = () => instance.prompt({ sessionId: info.sessionId, prompt: [{ type: "text", text: "qualification" }] });
      await expect(send()).rejects.toThrow(/exact model/i);
      await expect(send()).rejects.toThrow(/exact model/i);
      expect(session.runtime.runTurn).toHaveBeenCalledOnce();
      expect(session.runtime.dispose).toHaveBeenCalled();
      expect(session.env?.OPENAI_MODEL).toBe("gpt-5");
    } finally { await instance.dispose(); }
  });

  it.each([false, true])("uses the fallback on the next send unless manually changed: %s", async (manual) => {
    const updates: unknown[] = [];
    const instance = new CodexAppServerAdapter({ projectRoot: "/tmp/proj", mcpServers: [], sessionDirRoot: "/tmp/sessions",
      emit: { onSessionUpdate: (_a, n) => updates.push(n.update), onPermissionRequest: vi.fn(), onQuestionRequest: vi.fn(), onAgentStderr: vi.fn(), onAgentExit: vi.fn() } });
    const { session: info } = await instance.newSession({ cwd: "/tmp/proj", env: { OPENAI_MODEL: "gpt-6-astra" } });
    const session = (instance as unknown as { sessions: Map<string, import("../app-server-adapter").CodexSession> }).sessions.get(info.sessionId)!;
    let calls = 0;
    vi.mocked(session.runtime.runTurn).mockImplementation(async () => {
      if (calls++ === 0) {
        if (manual) await instance.setModel({ sessionId: info.sessionId, model: "gpt-6-luna" });
        const fallback = { threadId: session.threadId, turnId: "native-turn", fromModel: "gpt-6-astra", toModel: "gpt-6.2-sol", reason: "highRiskCyberActivity" };
        native.state.notificationHandlers.get("model/rerouted")?.(fallback);
        native.state.notificationHandlers.get("model/rerouted")?.(fallback);
      }
      return { status: "completed", turnId: "native-turn", raw: {} } as never;
    });
    await instance.prompt({ sessionId: info.sessionId, prompt: [{ type: "text", text: "First" }] });
    await instance.prompt({ sessionId: info.sessionId, prompt: [{ type: "text", text: "Next" }] });
    const model = manual ? "gpt-6-luna" : "gpt-6.2-sol";
    expect(vi.mocked(session.runtime.runTurn).mock.calls.at(-1)?.[0]).toMatchObject({ model, collaborationMode: { settings: { model } } });
    expect(updates.filter((u) => (u as { sessionUpdate: string }).sessionUpdate === "current_model_update")).toHaveLength(manual ? 0 : 1);
    await instance.dispose();
  });

  it("keeps the curated selection when Codex reroutes to a model outside the catalog", async () => {
    const updates: unknown[] = [];
    const instance = new CodexAppServerAdapter({ projectRoot: "/tmp/proj", mcpServers: [], sessionDirRoot: "/tmp/sessions",
      emit: { onSessionUpdate: (_a, n) => updates.push(n.update), onPermissionRequest: vi.fn(), onQuestionRequest: vi.fn(), onAgentStderr: vi.fn(), onAgentExit: vi.fn() } });
    const { session: info } = await instance.newSession({ cwd: "/tmp/proj", env: { OPENAI_MODEL: "gpt-6-astra" } });
    const session = (instance as unknown as { sessions: Map<string, import("../app-server-adapter").CodexSession> }).sessions.get(info.sessionId)!;
    let calls = 0;
    vi.mocked(session.runtime.runTurn).mockImplementation(async () => {
      if (calls++ === 0) native.state.notificationHandlers.get("model/rerouted")?.({
        threadId: session.threadId, turnId: "native-turn", fromModel: "gpt-6-astra", toModel: "gpt-5.3-codex", reason: "highRiskCyberActivity",
      });
      return { status: "completed", turnId: "native-turn", raw: {} } as never;
    });
    try {
      await instance.prompt({ sessionId: info.sessionId, prompt: [{ type: "text", text: "First" }] });
      await instance.prompt({ sessionId: info.sessionId, prompt: [{ type: "text", text: "Next" }] });
      expect(vi.mocked(session.runtime.runTurn).mock.calls.at(-1)?.[0]).toMatchObject({ model: "gpt-6-astra" });
      expect(updates.filter((u) => (u as { sessionUpdate: string }).sessionUpdate === "current_model_update")).toHaveLength(0);
      // The response still says what ran, as a one-response fallback.
      expect(updates.find((u) => (u as { sessionUpdate: string }).sessionUpdate === "model_fallback"))
        .toMatchObject({ toModel: "gpt-5.3-codex", scope: "local" });
    } finally { await instance.dispose(); }
  });
});

const native = vi.hoisted(() => {
  const state = {
    config: {
      features: { memories: false },
      memories: { disable_on_external_context: false },
    } as Record<string, unknown>,
    version: "v1",
    goal: null as null | {
      threadId: string;
      objective: string;
      status: "active" | "paused";
      tokenBudget: number | null;
      tokensUsed: number;
      timeUsedSeconds: number;
      createdAt: number;
      updatedAt: number;
    },
    goalGetGate: null as Promise<void> | null,
    rateLimitReadGate: null as Promise<void> | null,
    rateLimitMetadata: {} as Record<string, unknown>,
    rateLimitSnapshot: {
      limitId: null,
      limitName: null,
      primary: null,
      secondary: null,
      credits: null,
      individualLimit: null,
      spendControlReached: null,
      planType: null,
      rateLimitReachedType: null,
    } as Record<string, unknown>,
    effectiveMemoriesOverride: null as boolean | null,
    configWriteFailures: 0,
    notificationHandlers: new Map<string, (params: unknown) => void>(),
  };
  const requestTyped = vi.fn(async (method: string, params?: unknown): Promise<Record<string, unknown>> => {
    if (method === "config/read") {
      const effectiveConfig =
        state.effectiveMemoriesOverride === null
          ? state.config
          : {
              ...state.config,
              features: { memories: state.effectiveMemoriesOverride },
            };
      return {
        config: effectiveConfig,
        origins: {},
        layers: [
          {
            name: {
              type: "user",
              file: "/tmp/codex/config.toml",
              profile: null,
            },
            version: state.version,
            config: state.config,
            disabledReason: null,
          },
        ],
      };
    }
    if (method === "config/batchWrite") {
      if (state.configWriteFailures > 0) {
        state.configWriteFailures -= 1;
        throw new Error("config version conflict");
      }
      const edits = (
        params as { edits: Array<{ keyPath: string; value: unknown }> }
      ).edits;
      for (const edit of edits) {
        if (edit.keyPath === "features.memories") {
          state.config = {
            ...state.config,
            features: { memories: edit.value },
          };
        }
        if (edit.keyPath === "memories.disable_on_external_context") {
          state.config = {
            ...state.config,
            memories: { disable_on_external_context: edit.value },
          };
        }
      }
      state.version = `v${Number(state.version.slice(1)) + 1}`;
      return {
        status: "ok",
        version: state.version,
        filePath: "/tmp/codex/config.toml",
        overriddenMetadata: null,
      };
    }
    if (method === "skills/list") return { data: [] };
    if (method === "thread/goal/get") {
      const snapshot = state.goal;
      if (state.goalGetGate) await state.goalGetGate;
      return { goal: snapshot };
    }
    if (method === "thread/goal/set") {
      const update = params as {
        threadId: string;
        objective?: string;
        status?: "active" | "paused";
        tokenBudget?: number | null;
      };
      state.goal = {
        threadId: update.threadId,
        objective: update.objective ?? state.goal?.objective ?? "",
        status: update.status ?? state.goal?.status ?? "active",
        tokenBudget:
          update.tokenBudget === undefined
            ? (state.goal?.tokenBudget ?? null)
            : update.tokenBudget,
        tokensUsed: state.goal?.tokensUsed ?? 0,
        timeUsedSeconds: state.goal?.timeUsedSeconds ?? 0,
        createdAt: state.goal?.createdAt ?? 1,
        updatedAt: 2,
      };
      return { goal: state.goal };
    }
    if (method === "thread/goal/clear") {
      state.goal = null;
      return { cleared: true };
    }
    if (method === "account/rateLimits/read") {
      const snapshot = state.rateLimitSnapshot;
      const metadata = state.rateLimitMetadata;
      if (state.rateLimitReadGate) await state.rateLimitReadGate;
      return { rateLimits: snapshot, ...metadata };
    }
    return {};
  });
  return { state, requestTyped };
});

vi.mock("../app-server", () => ({
  bootCodexAppServerRuntime: vi.fn(async () => ({
    initializeResponse: {
      userAgent: "codex_cli 0.149.0",
      codexHome: "/tmp/codex",
      platformFamily: "unix",
      platformOs: "linux",
    },
    cliVersion: "0.149.0",
    binarySource: { source: "path", path: "codex" },
    child: { pid: 1234, killed: false },
    startThread: async () => ({
      threadId: "thread-memory",
      providerSessionId: "provider-session",
      model: "gpt-5",
      approvalPolicy: "on-request",
      sandbox: { type: "workspaceWrite" },
      raw: {},
    }),
    resumeThread: async (params: { threadId: string }) => ({
      threadId: params.threadId,
      providerSessionId: "provider-session",
      raw: {},
    }),
    runTurn: vi.fn(),
    runReview: vi.fn(),
    interruptTurn: vi.fn(async () => {}),
    respondToPermission: vi.fn(),
    respondToUserInput: vi.fn(),
    onNotification: vi.fn(
      (method: string, handler: (params: unknown) => void) => {
        native.state.notificationHandlers.set(method, handler);
        return () => native.state.notificationHandlers.delete(method);
      },
    ),
    onNotificationTyped: vi.fn(
      (method: string, handler: (params: unknown) => void) => {
        native.state.notificationHandlers.set(method, handler);
        return () => native.state.notificationHandlers.delete(method);
      },
    ),
    request: vi.fn(async () => ({})),
    requestTyped: native.requestTyped,
    dispose: vi.fn(async () => {}),
  })),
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
import { bootCodexAppServerRuntime } from "../app-server";
import * as providerCredentials from "../../../provider-credentials";

describe("Codex native memory capability", () => {
  beforeEach(() => {
    native.state.config = {
      features: { memories: false },
      memories: { disable_on_external_context: false },
    };
    native.state.version = "v1";
    native.state.goal = null;
    native.state.goalGetGate = null;
    native.state.rateLimitReadGate = null;
    native.state.rateLimitMetadata = {};
    native.state.rateLimitSnapshot = {
      limitId: null,
      limitName: null,
      primary: null,
      secondary: null,
      credits: null,
      individualLimit: null,
      spendControlReached: null,
      planType: null,
      rateLimitReachedType: null,
    };
    native.state.effectiveMemoriesOverride = null;
    native.state.configWriteFailures = 0;
    native.state.notificationHandlers.clear();
    native.requestTyped.mockClear();
  });

  const adapter = (onSessionUpdate = vi.fn()) =>
    new CodexAppServerAdapter({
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
    });

  it("publishes a Codex file prompt and native skill with the same slash name", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "zeros-codex-slash-"));
    const prompts = join(cwd, ".codex", "prompts");
    const onSessionUpdate = vi.fn();
    const instance = adapter(onSessionUpdate);
    const request = native.requestTyped.getMockImplementation()!;
    native.requestTyped.mockImplementation(async (method, params) =>
      method === "skills/list"
        ? { data: [{ skills: [{ name: "review-guide", description: "Native skill" }] }] }
        : request(method, params),
    );
    try {
      await mkdir(prompts, { recursive: true });
      await writeFile(join(prompts, "review-guide.md"), "Workspace file prompt\n");
      await instance.newSession({ cwd });
      await vi.waitFor(() => expect(onSessionUpdate).toHaveBeenCalledWith("codex", expect.objectContaining({
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: expect.arrayContaining([
            { name: "review-guide", description: "Workspace file prompt", kind: "command" },
            { name: "review-guide", description: "Native skill", kind: "skill" },
          ]),
        },
      })));
    } finally {
      await instance.dispose();
      native.requestTyped.mockImplementation(request);
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("reads global settings, writes native config with CAS, and syncs live threads", async () => {
    const instance = adapter();
    await instance.newSession({ cwd: "/tmp/proj" });
    const memory = instance.capabilityPorts.memory;
    expect(memory).toBeDefined();

    await expect(memory!.readSettings({ cwd: "/tmp/proj" })).resolves.toEqual({
      providerId: "codex",
      localMemoriesEnabled: false,
      toolAssistedGenerationEnabled: true,
      canReset: true,
    });

    await expect(
      memory!.updateSettings({
        cwd: "/tmp/proj",
        settings: {
          localMemoriesEnabled: true,
          toolAssistedGenerationEnabled: false,
        },
      }),
    ).resolves.toMatchObject({
      localMemoriesEnabled: true,
      toolAssistedGenerationEnabled: false,
    });

    expect(native.requestTyped).toHaveBeenCalledWith(
      "config/batchWrite",
      expect.objectContaining({
        expectedVersion: "v1",
        reloadUserConfig: true,
        edits: [
          {
            keyPath: "features.memories",
            value: true,
            mergeStrategy: "upsert",
          },
          {
            keyPath: "memories.disable_on_external_context",
            value: true,
            mergeStrategy: "upsert",
          },
        ],
      }),
    );
    expect(native.requestTyped).toHaveBeenCalledWith("thread/memoryMode/set", {
      threadId: "thread-memory",
      mode: "enabled",
    });
    await instance.dispose();
  });

  it("resets native memory through the dedicated app-server method", async () => {
    const instance = adapter();
    const memory = instance.capabilityPorts.memory;
    await expect(memory!.reset({ cwd: "/tmp/proj" })).resolves.toBeUndefined();
    expect(native.requestTyped).toHaveBeenCalledWith("memory/reset", undefined);
    await instance.dispose();
  });

  it("re-reads and retries one idempotent memory write after a CAS conflict", async () => {
    native.state.configWriteFailures = 1;
    const instance = adapter();
    await expect(
      instance.capabilityPorts.memory.updateSettings({
        cwd: "/tmp/proj",
        settings: { localMemoriesEnabled: true },
      }),
    ).resolves.toMatchObject({ localMemoriesEnabled: true });
    expect(
      native.requestTyped.mock.calls.filter(
        ([method]) => method === "config/batchWrite",
      ),
    ).toHaveLength(2);
    await instance.dispose();
  });

  it("syncs live threads to the effective managed memory policy", async () => {
    const instance = adapter();
    await instance.newSession({ cwd: "/tmp/proj" });
    native.requestTyped.mockClear();
    native.state.effectiveMemoriesOverride = false;

    await expect(
      instance.capabilityPorts.memory.updateSettings({
        cwd: "/tmp/proj",
        settings: { localMemoriesEnabled: true },
      }),
    ).resolves.toMatchObject({ localMemoriesEnabled: false });

    expect(native.requestTyped).toHaveBeenCalledWith("thread/memoryMode/set", {
      threadId: "thread-memory",
      mode: "disabled",
    });
    await instance.dispose();
  });

  it("projects the native goal lifecycle through the narrow goal port", async () => {
    const instance = adapter();
    const created = await instance.newSession({ cwd: "/tmp/proj" });
    const goal = instance.capabilityPorts.goal;

    await expect(
      goal.set({
        sessionId: created.session.executionId,
        update: { objective: "Ship Phase 3" },
      }),
    ).resolves.toMatchObject({
      objective: "Ship Phase 3",
      status: "active",
      tokenBudget: null,
    });
    await expect(
      goal.get({ sessionId: created.session.executionId }),
    ).resolves.toMatchObject({ objective: "Ship Phase 3" });
    await expect(
      goal.set({
        sessionId: created.session.executionId,
        update: { status: "paused" },
      }),
    ).resolves.toMatchObject({ status: "paused" });
    await expect(
      goal.clear({ sessionId: created.session.executionId }),
    ).resolves.toBeUndefined();
    await expect(
      goal.get({ sessionId: created.session.executionId }),
    ).resolves.toBeNull();

    expect(native.requestTyped).toHaveBeenCalledWith("thread/goal/clear", {
      threadId: "thread-memory",
    });
    await instance.dispose();
  });

  it("records explicit goal actions as user instructions and leaves legacy callers unmarked", async () => {
    const instance = adapter();
    const created = await instance.newSession({ cwd: "/tmp/proj" });
    const sessionId = created.session.executionId;
    try {
      await instance.capabilityPorts.goal.set({ sessionId, update: { objective: "Finish" }, origin: "user" });
      expect(native.requestTyped.mock.calls.filter(call => call[0] === "thread/goal/set").at(-1)?.[1]).toEqual({ threadId: expect.any(String), objective: "Finish", origin: "user" });
      await instance.capabilityPorts.goal.clear({ sessionId, origin: "user" });
      expect(native.requestTyped.mock.calls.filter(call => call[0] === "thread/goal/clear").at(-1)?.[1]).toEqual({ threadId: expect.any(String), origin: "user" });
      await instance.capabilityPorts.goal.set({ sessionId, update: { objective: "Automatic continuation" } });
      expect(native.requestTyped.mock.calls.filter(call => call[0] === "thread/goal/set").at(-1)?.[1]).not.toHaveProperty("origin");
      await instance.capabilityPorts.goal.clear({ sessionId });
      expect(native.requestTyped.mock.calls.filter(call => call[0] === "thread/goal/clear").at(-1)?.[1]).not.toHaveProperty("origin");
    } finally { await instance.dispose(); }
  });

  it("correlates same-name MCP completions with the exact environment login", async () => {
    const instance = adapter();
    const request = native.requestTyped.getMockImplementation()!;
    native.requestTyped.mockImplementation(async (method, params) => {
      if (method === "mcpServerStatus/list") return { data: ["alpha", "beta"].map(environmentId => ({
        name: "notes", environmentId, runtimeStatus: "authenticationRequired", authStatus: "notLoggedIn",
      })) };
      if (method === "mcpServer/oauth/login") return { authorizationUrl: "https://auth.example/fixture", loginId: (params as { environmentId: string }).environmentId };
      return request(method, params);
    });
    try {
      const { session } = await instance.newSession({ cwd: "/tmp/proj" });
      const port = instance.capabilityPorts.sessionTools, opts = { sessionId: session.executionId };
      const entries = async () => (await port.inventory(opts)).groups!.find(group => group.kind === "mcp")!.entries;
      for (const entry of await entries()) await port.authenticate({ ...opts, toolId: entry.id });
      native.state.notificationHandlers.get("mcpServer/oauthLogin/completed")!({ name: "notes", loginId: "beta", success: true });
      expect((await entries()).map(row => [row.environmentId, row.status])).toEqual([["alpha", "connecting"], ["beta", "connected"]]);
    } finally { await instance.dispose(); native.requestTyped.mockImplementation(request); }
  });

  it("keeps the latest MCP sign-in pending when an older attempt completes", async () => {
    const emit = vi.fn(), instance = adapter(emit);
    const original = native.requestTyped.getMockImplementation()!;
    const loginIds = ["older-login", "newer-login", "failed-login"];
    let needsAuthentication = true;
    native.requestTyped.mockImplementation(async (method, params) => {
      if (method === "mcpServerStatus/list") return { data: [
        { name: "linear", runtimeStatus: needsAuthentication ? "authenticationRequired" : "connected", authStatus: "notLoggedIn" },
        { name: "github", runtimeStatus: "connected" },
      ], nextCursor: null };
      if (method === "mcpServer/oauth/login") return { authorizationUrl: "https://auth.example.test/authorize", loginId: loginIds.shift() };
      return original(method, params);
    });
    try {
      const { session } = await instance.newSession({ cwd: "/tmp/proj" });
      const port = instance.capabilityPorts.sessionTools;
      const opts = { sessionId: session.executionId, toolId: "linear" };
      expect(await port.authenticate(opts)).toEqual({ authorizationUrl: "https://auth.example.test/authorize" });
      await port.authenticate(opts);
      emit.mockClear();
      const completed = native.state.notificationHandlers.get("mcpServer/oauthLogin/completed")!;
      completed({ threadId: "thread-memory", name: "linear", loginId: "older-login", success: false });
      expect(emit.mock.calls.filter(call => call[1].update.code === "mcp_oauth_failed")).toHaveLength(0);
      const entry = async () => (await port.inventory(opts)).groups!.find(group => group.kind === "mcp")!.entries.find(row => row.id === "linear")!;
      expect(await entry()).toMatchObject({ status: "connecting", canAuthenticate: true });
      completed({ threadId: "thread-memory", name: "linear", loginId: "older-login", success: true });
      completed({ threadId: "foreign-thread", name: "linear", loginId: "newer-login", success: true });
      completed({ threadId: "thread-memory", name: "linear", success: false });
      expect(await entry()).toMatchObject({ status: "connecting" });
      completed({ threadId: "thread-memory", name: "linear", loginId: "newer-login", success: true });
      expect(await entry()).toMatchObject({ status: "connected", canAuthenticate: false });
      needsAuthentication = false;
      expect(await entry()).toMatchObject({ status: "connected" });
      needsAuthentication = true;
      // A completed login must not mask a later native expiry/revocation.
      expect(await entry()).toMatchObject({ status: "needs-auth", canAuthenticate: true });
      completed({ name: "linear", loginId: "newer-login", success: false });
      expect(await entry()).toMatchObject({ status: "needs-auth" });
      await port.authenticate(opts);
      completed({ name: "linear", loginId: "failed-login", success: false, error: "private-callback-sentinel" });
      expect(await entry()).toMatchObject({ status: "error", canAuthenticate: true });
      expect(emit.mock.calls.filter(call => call[1].update.code === "mcp_oauth_failed")).toHaveLength(1);
      const inventory = await port.inventory(opts);
      expect(inventory.groups!.find(group => group.kind === "mcp")!.entries.find(row => row.id === "github")).toMatchObject({ status: "connected" });
      expect(JSON.stringify(inventory)).not.toMatch(/older-login|newer-login|failed-login|private-callback-sentinel/);
      // The strict legacy list contract still returns the native status shape.
      expect((await port.list(opts)).entries.find(row => row.id === "linear")).toMatchObject({ status: "needs-auth" });
    } finally {
      await instance.dispose();
      native.requestTyped.mockImplementation(original);
    }
  });

  it.each(["failed", "pending"])("removes a %s MCP sign-in override when native inventory reconnects", async (outcome) => {
    const emit = vi.fn(), instance = adapter(emit);
    const original = native.requestTyped.getMockImplementation()!;
    let connected = false;
    native.requestTyped.mockImplementation(async (method, params) => {
      if (method === "mcpServerStatus/list") return { data: [
        { name: "linear", runtimeStatus: connected ? "connected" : "authenticationRequired", authStatus: connected ? "oAuth" : "notLoggedIn" },
      ], nextCursor: null };
      if (method === "mcpServer/oauth/login") return { authorizationUrl: "https://auth.example.test/authorize", loginId: "login" };
      return original(method, params);
    });
    try {
      const { session } = await instance.newSession({ cwd: "/tmp/proj" });
      const port = instance.capabilityPorts.sessionTools;
      const opts = { sessionId: session.executionId, toolId: "linear" };
      const entry = async () => (await port.inventory(opts)).groups!.find(group => group.kind === "mcp")!.entries.find(row => row.id === "linear")!;
      await port.authenticate(opts);
      const completed = native.state.notificationHandlers.get("mcpServer/oauthLogin/completed")!;
      if (outcome === "failed") completed({ name: "linear", loginId: "login", success: false });
      expect(await entry()).toMatchObject({ status: outcome === "failed" ? "error" : "connecting", canAuthenticate: true });
      connected = true;
      const recovered = await entry();
      expect(recovered.status).toBe("connected");
      expect(recovered.canAuthenticate).toBeFalsy();
      emit.mockClear();
      completed({ name: "linear", loginId: "login", success: false });
      expect(emit.mock.calls.filter(call => call[1].update.code === "mcp_oauth_failed")).toHaveLength(0);
      connected = false;
      expect(await entry()).toMatchObject({ status: "needs-auth", canAuthenticate: true });
      await port.authenticate(opts);
      expect(await entry()).toMatchObject({ status: "connecting", canAuthenticate: true });
    } finally {
      await instance.dispose();
      native.requestTyped.mockImplementation(original);
    }
  });

  it("does not let a stale initial goal read overwrite a newer goal mutation", async () => {
    let releaseGoalRead!: () => void;
    native.state.goalGetGate = new Promise<void>((resolve) => {
      releaseGoalRead = resolve;
    });
    const onSessionUpdate = vi.fn();
    const instance = new CodexAppServerAdapter({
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
    });
    const created = await instance.newSession({ cwd: "/tmp/proj" });
    await instance.capabilityPorts.goal.set({
      sessionId: created.session.executionId,
      update: { objective: "Newer goal" },
    });
    onSessionUpdate.mockClear();
    releaseGoalRead();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(
      onSessionUpdate.mock.calls.some(([, notification]) =>
        JSON.stringify(notification).includes('"sessionUpdate":"goal_update"'),
      ),
    ).toBe(false);
    await instance.dispose();
  });

  it("keeps included-usage permission and the model alias from the full usage read", async () => {
    native.state.rateLimitMetadata = {
      ordinaryUsageAllowed: false,
      accountId: "account-a",
    };
    native.state.rateLimitSnapshot = {
      ...native.state.rateLimitSnapshot,
      normalModelSlug: "gpt-5.6-sol",
    };
    const instance = new CodexAppServerAdapter({
      projectRoot: "/tmp/proj",
      mcpServers: [],
      sessionDirRoot: "/tmp/sessions",
      emit: {
        onSessionUpdate: vi.fn(),
        onPermissionRequest: vi.fn(),
        onQuestionRequest: vi.fn(),
        onAgentStderr: vi.fn(),
        onAgentExit: vi.fn(),
      },
    });
    const quota = await instance.readProviderQuota({ cwd: "/tmp/proj" });
    expect(quota).toMatchObject({
      ordinaryUsageAllowed: false,
      normalModelSlug: "gpt-5.6-sol",
    });
    expect(quota).not.toHaveProperty("accountId");
    expect(
      native.requestTyped.mock.calls
        .filter(([method]) => method === "account/rateLimits/read")
        .at(-1)?.[1] ?? {},
    ).not.toMatchObject({ supportsLunaReserve: true });
    await instance.dispose();
  });

  it("does not publish a delayed seed over a newer rolling update", async () => {
    let release!: () => void;
    native.state.rateLimitReadGate = new Promise<void>((r) => {
      release = r;
    });
    native.state.rateLimitSnapshot = {
      ...native.state.rateLimitSnapshot,
      primary: { usedPercent: 90, windowDurationMins: 300, resetsAt: null },
    };
    const onProviderQuotaUpdated = vi.fn();
    const instance = new CodexAppServerAdapter({
      projectRoot: "/tmp/proj",
      mcpServers: [],
      sessionDirRoot: "/tmp/sessions",
      emit: {
        onSessionUpdate: vi.fn(),
        onPermissionRequest: vi.fn(),
        onQuestionRequest: vi.fn(),
        onAgentStderr: vi.fn(),
        onAgentExit: vi.fn(),
        onProviderQuotaUpdated,
      },
    });
    await instance.newSession({ cwd: "/tmp/proj" });
    native.state.notificationHandlers.get("account/rateLimits/updated")?.({
      rateLimits: {
        primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: null },
      },
    });
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onProviderQuotaUpdated).toHaveBeenLastCalledWith(
      "codex",
      expect.objectContaining({
        primary: expect.objectContaining({ usedPercent: 20 }),
      }),
    );
    await instance.dispose();
  });

  it("invalidates an in-flight quota read on a signed-in account change", async () => {
    let release!: () => void;
    native.state.rateLimitReadGate = new Promise<void>((r) => {
      release = r;
    });
    native.state.rateLimitMetadata = {
      ordinaryUsageAllowed: false,
      accountId: "account-a",
    };
    const onProviderQuotaUpdated = vi.fn();
    const instance = new CodexAppServerAdapter({
      projectRoot: "/tmp/proj",
      mcpServers: [],
      sessionDirRoot: "/tmp/sessions",
      emit: {
        onSessionUpdate: vi.fn(),
        onPermissionRequest: vi.fn(),
        onQuestionRequest: vi.fn(),
        onAgentStderr: vi.fn(),
        onAgentExit: vi.fn(),
        onProviderQuotaUpdated,
      },
    });
    await instance.newSession({ cwd: "/tmp/proj" });
    native.state.notificationHandlers.get("account/updated")?.({
      authMode: "chatgpt",
      planType: "pro",
    });
    native.state.rateLimitMetadata = {
      ordinaryUsageAllowed: true,
      accountId: "account-b",
    };
    native.state.notificationHandlers.get("account/updated")?.({
      authMode: "chatgpt",
      planType: "pro",
    });
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onProviderQuotaUpdated.mock.calls).not.toContainEqual([
      "codex",
      expect.objectContaining({ ordinaryUsageAllowed: false }),
    ]);
    expect(onProviderQuotaUpdated).toHaveBeenLastCalledWith(
      "codex",
      expect.objectContaining({ ordinaryUsageAllowed: true }),
    );
    await instance.dispose();
  });

  it.each(["newer-read", "dispose"])(
    "rejects an obsolete one-shot usage response after %s",
    async (boundary) => {
      const instance = adapter();
      let release!: () => void;
      native.state.rateLimitReadGate = new Promise<void>((r) => {
        release = r;
      });
      native.state.rateLimitMetadata = {
        ordinaryUsageAllowed: false,
        accountId: "account-a",
      };
      const old = instance
        .readProviderQuota({ cwd: "/tmp/proj" })
        .catch((error) => error);
      await vi.waitFor(() =>
        expect(
          native.requestTyped.mock.calls.some(
            ([method]) => method === "account/rateLimits/read",
          ),
        ).toBe(true),
      );
      if (boundary === "newer-read") {
        native.state.rateLimitReadGate = null;
        native.state.rateLimitMetadata = {
          ordinaryUsageAllowed: true,
          accountId: "account-b",
        };
        expect(
          await instance.readProviderQuota({ cwd: "/tmp/proj" }),
        ).toMatchObject({ ordinaryUsageAllowed: true });
      } else await instance.dispose();
      release();
      expect(await old).toBeInstanceOf(Error);
      await instance.dispose();
    },
  );

  it.each(["newer-read", "dispose"])(
    "rejects a quota result superseded during runtime cleanup: %s",
    async (cause) => {
      const instance = adapter();
      let releaseRead!: () => void;
      native.state.rateLimitReadGate = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      let releaseDispose!: () => void;
      const disposeGate = new Promise<void>((resolve) => {
        releaseDispose = resolve;
      });
      let enteredDispose!: () => void;
      const disposalStarted = new Promise<void>((resolve) => {
        enteredDispose = resolve;
      });
      const pending = instance.readProviderQuota({ cwd: "/tmp/proj" });
      const runtime = await vi
        .mocked(bootCodexAppServerRuntime)
        .mock.results.at(-1)!.value;
      vi.mocked(runtime.dispose).mockImplementationOnce(async () => {
        enteredDispose();
        await disposeGate;
      });
      const observed = pending.then(
        () => "stale response published",
        (error: Error) => error.message,
      );
      releaseRead();
      await disposalStarted;
      native.state.rateLimitReadGate = null;
      if (cause === "dispose") await instance.dispose();
      else await instance.readProviderQuota({ cwd: "/tmp/proj" });
      releaseDispose();
      expect(await observed).toMatch(/usage changed while refreshing/i);
      await instance.dispose();
    },
  );

  it("ignores an older runtime's rolling quota after another runtime confirms a different account", async () => {
    const instance = adapter();
    const publish = vi.fn();
    (
      instance as unknown as { ctx: AgentAdapterContext }
    ).ctx.emit.onProviderQuotaUpdated = publish;
    native.state.rateLimitMetadata = {
      ordinaryUsageAllowed: false,
      accountId: "account-a",
    };
    await instance.newSession({ cwd: "/tmp/proj" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const oldRolling = native.state.notificationHandlers.get(
      "account/rateLimits/updated",
    )!;
    native.state.rateLimitMetadata = {
      ordinaryUsageAllowed: true,
      accountId: "account-b",
    };
    await instance.newSession({ cwd: "/tmp/proj" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const count = publish.mock.calls.length;
    oldRolling({
      rateLimits: {
        primary: { usedPercent: 99, windowDurationMins: 300, resetsAt: null },
      },
    });
    expect(publish).toHaveBeenCalledTimes(count);
    expect(publish).toHaveBeenLastCalledWith(
      "codex",
      expect.objectContaining({ ordinaryUsageAllowed: true }),
    );
    await instance.dispose();
  });

  it("publishes rolling quota for the exact Settings account when account/read resolves after the notification", async () => {
    const instance = adapter();
    const publish = vi.fn();
    (instance as unknown as { ctx: AgentAdapterContext }).ctx.emit.onProviderQuotaUpdated = publish;
    const configDir = "/nonexistent/zeros-test-codex-home";
    const method = vi.spyOn(providerCredentials, "providerAuthenticationMethod").mockReturnValue("account");
    const profile = vi.spyOn(providerCredentials, "providerAccountProfile").mockReturnValue({
      id: "fixture-profile", state: "connected", configDir,
    });
    let releaseAccount!: () => void;
    const accountPending = new Promise<void>(resolve => { releaseAccount = resolve; });
    const request = native.requestTyped.getMockImplementation()!;
    native.requestTyped.mockImplementation(async (method, params) => {
      if (method !== "account/read") return request(method, params);
      await accountPending;
      return { account: { type: "chatgpt", email: "user@example.test", planType: "pro" } };
    });
    try {
      await instance.newSession({ cwd: "/tmp/proj", env: { CODEX_HOME: configDir } });
      const notify = native.state.notificationHandlers.get("account/rateLimits/updated")!;
      const settingsUsageOwner = { method: "account", accountId: "fixture-profile", identity: '["user@example.test",null]' };
      notify({
        rateLimits: { primary: { usedPercent: 84, windowDurationMins: 300, resetsAt: null } },
      });
      expect(publish.mock.lastCall?.[1]).not.toHaveProperty("settingsUsageOwner");
      releaseAccount();
      await vi.waitFor(() => expect(publish).toHaveBeenLastCalledWith("codex", expect.objectContaining({
        primary: expect.objectContaining({ usedPercent: 84 }),
        settingsUsageOwner,
      })));
      notify({
        rateLimits: { primary: { usedPercent: 91, windowDurationMins: 300, resetsAt: null } },
      });
      expect(publish).toHaveBeenLastCalledWith("codex", expect.objectContaining({
        primary: expect.objectContaining({ usedPercent: 91 }),
        settingsUsageOwner,
      }));
    } finally {
      releaseAccount();
      native.requestTyped.mockImplementation(request);
      method.mockRestore();
      profile.mockRestore();
      await instance.dispose();
    }
  });

  it("preserves confirmed quota on same-user updates and clears it for changed or unknown users", async () => {
    const instance = adapter(), publish = vi.fn();
    (instance as unknown as { ctx: AgentAdapterContext }).ctx.emit.onProviderQuotaUpdated = publish;
    const request = native.requestTyped.getMockImplementation()!;
    let userId: string | null = "first-user";
    native.requestTyped.mockImplementation(async (method, params) => method === "account/read"
      ? { account: { type: "chatgpt", planType: "plus" }, userId } : request(method, params));
    try {
      await instance.newSession({ cwd: "/tmp/proj" });
      const updated = native.state.notificationHandlers.get("account/updated")!;
      for (const [next, cleared] of [["first-user", false], ["second-user", true], [null, true]] as const) {
        await new Promise(resolve => setTimeout(resolve, 0));
        publish.mockClear();
        userId = next;
        updated({ authMode: "chatgpt", planType: "plus" });
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(publish.mock.calls.some(([, quota]) => quota === null)).toBe(cleared);
      }
    } finally { await instance.dispose(); native.requestTyped.mockImplementation(request); }
  });

  it.each(["still signed in", "signed out"])(
    "resolves a pending account check after peer invalidation when the session is %s",
    async (state) => {
      const instance = adapter(),
        publish = vi.fn();
      (instance as unknown as { ctx: AgentAdapterContext }).ctx.emit.onProviderQuotaUpdated = publish;
      const request = native.requestTyped.getMockImplementation()!;
      const account = (userId: string) => ({
        account: { type: "chatgpt", planType: "plus" },
        userId,
      });
      let user = "before";
      let holdNext = false;
      let release!: (value: ReturnType<typeof account>) => void;
      const held = new Promise<ReturnType<typeof account>>((resolve) => {
        release = resolve;
      });
      native.requestTyped.mockImplementation(async (method, params) => {
        if (method !== "account/read") return request(method, params);
        if (holdNext) {
          holdNext = false;
          return held;
        }
        return account(user);
      });
      try {
        await instance.newSession({ cwd: "/tmp/proj" });
        const updateA = native.state.notificationHandlers.get("account/updated")!;
        const rollingA = native.state.notificationHandlers.get("account/rateLimits/updated")!;
        await instance.newSession({ cwd: "/tmp/proj" });
        const updateB = native.state.notificationHandlers.get("account/updated")!;
        await new Promise((resolve) => setImmediate(resolve));
        holdNext = true;
        user = "after";
        publish.mockClear();
        updateA({ authMode: "chatgpt" });
        expect(holdNext).toBe(false);
        updateB({ authMode: "chatgpt" });
        await vi.waitFor(() => expect(publish).toHaveBeenCalledWith("codex", null));
        if (state === "signed out") updateA({ authMode: null });
        native.requestTyped.mockClear();
        publish.mockClear();
        release(account("before"));
        await new Promise((resolve) => setImmediate(resolve));
        const methods = native.requestTyped.mock.calls.map(([method]) => method);
        rollingA({
          rateLimits: { primary: { usedPercent: 79, windowDurationMins: 300, resetsAt: null } },
        });
        if (state === "signed out") {
          expect(methods).not.toContain("account/read");
          expect(methods).not.toContain("account/rateLimits/read");
          expect(publish).not.toHaveBeenCalled();
        } else {
          expect(methods).toContain("account/read");
          expect(methods).toContain("account/rateLimits/read");
          expect(publish.mock.lastCall?.[1]?.primary?.usedPercent).toBe(79);
        }
      } finally {
        release(account("before"));
        native.requestTyped.mockImplementation(request);
        await instance.dispose();
      }
    },
  );

  it("clears account-scoped quota immediately when Codex signs out", async () => {
    const onProviderQuotaUpdated = vi.fn();
    const instance = new CodexAppServerAdapter({
      projectRoot: "/tmp/proj",
      mcpServers: [],
      sessionDirRoot: "/tmp/sessions",
      emit: {
        onSessionUpdate: vi.fn(),
        onPermissionRequest: vi.fn(),
        onQuestionRequest: vi.fn(),
        onAgentStderr: vi.fn(),
        onAgentExit: vi.fn(),
        onProviderQuotaUpdated,
      },
    });
    await instance.newSession({ cwd: "/tmp/proj" });
    native.state.notificationHandlers.get("account/updated")?.({
      authMode: "chatgpt",
      planType: "plus",
    });
    native.state.notificationHandlers.get("account/rateLimits/updated")?.({
      rateLimits: {
        primary: {
          usedPercent: 10,
          windowDurationMins: 300,
          resetsAt: 10_000,
        },
      },
    });
    expect(onProviderQuotaUpdated).toHaveBeenLastCalledWith(
      "codex",
      expect.objectContaining({ providerId: "codex" }),
    );

    native.state.notificationHandlers.get("account/updated")?.({
      authMode: null,
      planType: null,
    });
    expect(onProviderQuotaUpdated).toHaveBeenLastCalledWith("codex", null);
    const callsAfterLogout = onProviderQuotaUpdated.mock.calls.length;
    native.state.notificationHandlers.get("account/rateLimits/updated")?.({
      rateLimits: {
        primary: {
          usedPercent: 99,
          windowDurationMins: 300,
          resetsAt: 20_000,
        },
      },
    });
    expect(onProviderQuotaUpdated).toHaveBeenCalledTimes(callsAfterLogout);
    expect(onProviderQuotaUpdated).toHaveBeenLastCalledWith("codex", null);
    await instance.dispose();
  });

  it("does not merge an in-flight pre-logout quota read into the next account", async () => {
    let releaseRateLimitRead!: () => void;
    native.state.rateLimitReadGate = new Promise<void>((resolve) => {
      releaseRateLimitRead = resolve;
    });
    native.state.rateLimitSnapshot = {
      limitId: "account-a",
      limitName: "Account A",
      primary: null,
      secondary: {
        usedPercent: 80,
        windowDurationMins: 10_080,
        resetsAt: 20_000,
      },
      credits: {
        hasCredits: true,
        unlimited: false,
        balance: "12.34",
      },
      individualLimit: null,
      spendControlReached: null,
      planType: "plus",
      rateLimitReachedType: null,
    };
    const onProviderQuotaUpdated = vi.fn();
    const instance = new CodexAppServerAdapter({
      projectRoot: "/tmp/proj",
      mcpServers: [],
      sessionDirRoot: "/tmp/sessions",
      emit: {
        onSessionUpdate: vi.fn(),
        onPermissionRequest: vi.fn(),
        onQuestionRequest: vi.fn(),
        onAgentStderr: vi.fn(),
        onAgentExit: vi.fn(),
        onProviderQuotaUpdated,
      },
    });
    await instance.newSession({ cwd: "/tmp/proj" });
    // The signed-out update can beat the runtime's initial signed-in snapshot.
    // It must still invalidate the already-running Account A read; Account B
    // may log in before that old request finally resolves.
    native.state.notificationHandlers.get("account/updated")?.({
      authMode: null,
      planType: null,
    });
    // Login now revalidates the new account. Keep the delayed old response
    // captured above, but make newly issued reads return Account B's snapshot.
    native.state.rateLimitSnapshot = {
      limitId: "account-b", limitName: "Account B", primary: null,
      secondary: null, credits: null, individualLimit: null,
      spendControlReached: null, planType: "team", rateLimitReachedType: null,
    };
    native.state.notificationHandlers.get("account/updated")?.({
      authMode: "chatgpt",
      planType: "team",
    });
    releaseRateLimitRead();
    await new Promise((resolve) => setTimeout(resolve, 0));

    native.state.notificationHandlers.get("account/rateLimits/updated")?.({
      rateLimits: {
        primary: {
          usedPercent: 5,
          windowDurationMins: 300,
          resetsAt: 30_000,
        },
      },
    });

    expect(onProviderQuotaUpdated).toHaveBeenLastCalledWith(
      "codex",
      expect.not.objectContaining({
        secondary: expect.anything(),
        credits: expect.anything(),
        plan: "plus",
      }),
    );
    await instance.dispose();
  });

  it("keeps denied action bytes engine-only and retries once by opaque id", async () => {
    const onSessionUpdate = vi.fn();
    const instance = new CodexAppServerAdapter({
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
    });
    const created = await instance.newSession({ cwd: "/tmp/proj" });
    onSessionUpdate.mockClear();
    native.state.notificationHandlers.get("thread/environment/connected")?.({
      threadId: "child-thread",
      environmentId: "private-child-environment",
    });
    native.state.notificationHandlers.get("model/rerouted")?.({
      threadId: "child-thread",
      turnId: "child-turn",
      fromModel: "child-a",
      toModel: "child-b",
      reason: "highRiskCyberActivity",
    });
    native.state.notificationHandlers.get("item/mcpToolCall/progress")?.({
      threadId: "child-thread",
      turnId: "child-turn",
      itemId: "child-mcp",
      message: "private child progress",
    });
    native.state.notificationHandlers.get("item/autoApprovalReview/started")?.({
      threadId: "child-thread",
      reviewId: "child-review",
    });
    native.state.notificationHandlers.get(
      "item/autoApprovalReview/completed",
    )?.({
      threadId: "child-thread",
      reviewId: "child-review",
      decisionSource: "agent",
      review: { status: "denied" },
      action: { type: "command", command: "child-secret" },
    });
    expect(onSessionUpdate).not.toHaveBeenCalled();

    const completed = native.state.notificationHandlers.get(
      "item/autoApprovalReview/completed",
    );
    expect(completed).toBeTypeOf("function");
    const deniedEvent = {
      threadId: "thread-memory",
      turnId: "turn-1",
      reviewId: "review-1",
      startedAtMs: 1,
      completedAtMs: 2,
      targetItemId: "item-1",
      decisionSource: "agent",
      review: {
        status: "denied",
        riskLevel: "high",
        userAuthorization: null,
        rationale: "Requires explicit approval",
      },
      action: {
        type: "command",
        source: "unifiedExec",
        command: "secret-command --token hidden",
        cwd: "/private/worktree",
      },
    };
    completed!(deniedEvent);
    completed!(deniedEvent);

    const serialized = JSON.stringify(onSessionUpdate.mock.calls);
    expect(serialized).toContain("Requires explicit approval");
    expect(serialized).not.toContain("secret-command");
    expect(serialized).not.toContain("/private/worktree");
    const retryId = (
      onSessionUpdate.mock.calls
        .flatMap((call) => call)
        .find(
          (value) =>
            value &&
            typeof value === "object" &&
            JSON.stringify(value).includes("safety_review_retry_available"),
        ) as {
        update?: { retryId?: string };
      }
    )?.update?.retryId;
    expect(retryId).toMatch(/^[0-9a-f-]+$/i);
    expect(
      onSessionUpdate.mock.calls.filter(([, notification]) => {
        const update = (notification as { update?: Record<string, unknown> })
          .update;
        return (
          update?.sessionUpdate === "safety_review_retry_available" &&
          typeof update.retryId === "string"
        );
      }),
    ).toHaveLength(1);

    await instance.capabilityPorts.safety.retryDeniedAction({
      sessionId: created.session.executionId,
      retryId: retryId!,
    });
    expect(native.requestTyped).toHaveBeenCalledWith(
      "thread/approveGuardianDeniedAction",
      expect.objectContaining({
        threadId: "thread-memory",
        event: {
          id: "review-1", turn_id: "turn-1", started_at_ms: 1, completed_at_ms: 2, target_item_id: "item-1", decision_source: "agent",
          status: "denied", risk_level: "high", user_authorization: null, rationale: "Requires explicit approval",
          action: { type: "command", source: "unified_exec", command: "secret-command --token hidden", cwd: "/private/worktree" },
        },
      }),
    );
    await expect(
      instance.capabilityPorts.safety.retryDeniedAction({
        sessionId: created.session.executionId,
        retryId: retryId!,
      }),
    ).rejects.toThrow(/no longer available/i);
    await instance.dispose();
  });

  it("bounds denied-action authority and revokes the oldest live affordance", async () => {
    const onSessionUpdate = vi.fn();
    const instance = new CodexAppServerAdapter({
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
    });
    const created = await instance.newSession({ cwd: "/tmp/proj" });
    onSessionUpdate.mockClear();
    const completed = native.state.notificationHandlers.get(
      "item/autoApprovalReview/completed",
    );
    expect(completed).toBeTypeOf("function");
    for (let index = 0; index < 11; index += 1) {
      completed!({
        threadId: "thread-memory",
        turnId: `turn-${index}`,
        reviewId: `review-${index}`,
        startedAtMs: index,
        completedAtMs: index + 1,
        targetItemId: `item-${index}`,
        decisionSource: "agent",
        review: {
          status: "denied",
          riskLevel: "high",
          userAuthorization: null,
          rationale: "Requires approval",
        },
        action: {
          type: "command",
          source: "unifiedExec",
          command: `command-${index}`,
          cwd: "/private/worktree",
        },
      });
    }
    const retryUpdates = onSessionUpdate.mock.calls
      .map(
        ([, notification]) =>
          notification as { update?: Record<string, unknown> },
      )
      .filter(
        (notification) =>
          notification.update?.sessionUpdate ===
          "safety_review_retry_available",
      );
    const available = retryUpdates
      .map((notification) => notification.update?.retryId)
      .filter((value): value is string => typeof value === "string");
    expect(available).toHaveLength(11);
    expect(
      retryUpdates.some(
        (notification) => notification.update?.retryId === null,
      ),
    ).toBe(true);

    await expect(
      instance.capabilityPorts.safety.retryDeniedAction({
        sessionId: created.session.executionId,
        retryId: available[0],
      }),
    ).rejects.toThrow(/no longer available/i);
    await expect(
      instance.capabilityPorts.safety.retryDeniedAction({
        sessionId: created.session.executionId,
        retryId: available.at(-1)!,
      }),
    ).resolves.toBeUndefined();
    await instance.dispose();
  });

  it("does not evict a retained retry when a denial is replayed at capacity", async () => {
    const onSessionUpdate = vi.fn();
    const instance = new CodexAppServerAdapter({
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
    });
    const created = await instance.newSession({ cwd: "/tmp/proj" });
    onSessionUpdate.mockClear();
    const completed = native.state.notificationHandlers.get(
      "item/autoApprovalReview/completed",
    );
    expect(completed).toBeTypeOf("function");

    const events = Array.from({ length: 10 }, (_, index) => ({
      threadId: "thread-memory",
      turnId: `turn-${index}`,
      reviewId: `review-${index}`,
      startedAtMs: index,
      completedAtMs: index + 1,
      targetItemId: `item-${index}`,
      decisionSource: "agent",
      review: {
        status: "denied",
        riskLevel: "high",
        userAuthorization: null,
        rationale: "Requires approval",
      },
      action: {
        type: "command",
        source: "unifiedExec",
        command: `command-${index}`,
        cwd: "/private/worktree",
      },
    }));
    for (const event of events) completed!(event);
    const oldestRetryId = onSessionUpdate.mock.calls
      .map(
        ([, notification]) =>
          notification as { update?: Record<string, unknown> },
      )
      .map((notification) => notification.update)
      .find(
        (update) =>
          update?.sessionUpdate === "safety_review_retry_available" &&
          typeof update.retryId === "string",
      )?.retryId as string;
    expect(oldestRetryId).toMatch(/^[0-9a-f-]+$/i);

    onSessionUpdate.mockClear();
    completed!(events.at(-1)!);
    expect(onSessionUpdate).not.toHaveBeenCalled();
    await expect(
      instance.capabilityPorts.safety.retryDeniedAction({
        sessionId: created.session.executionId,
        retryId: oldestRetryId,
      }),
    ).resolves.toBeUndefined();
    await instance.dispose();
  });
});
