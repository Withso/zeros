import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodexSession } from "../app-server-adapter";

const realCodexHome = process.env.CODEX_HOME;
beforeAll(() => {
  process.env.CODEX_HOME = "/nonexistent/zeros-test-codex-home";
});
afterAll(() => {
  if (realCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = realCodexHome;
});

const native = vi.hoisted(() => ({
  account: null as null | Record<string, unknown>,
  modelProvider: "openai",
}));

vi.mock("../app-server", () => ({
  bootCodexAppServerRuntime: vi.fn(async () => ({
    initializeResponse: { userAgent: "codex_cli 0.149.0", codexHome: "/tmp/codex", platformFamily: "unix", platformOs: "linux" },
    cliVersion: "0.149.0",
    binarySource: { source: "path", path: "codex" },
    child: { pid: 1234, killed: false },
    startThread: async () => ({
      threadId: "thread-cost",
      providerSessionId: "provider-session",
      model: "gpt-6.2-sol",
      approvalPolicy: "on-request",
      sandbox: { type: "workspaceWrite" },
      raw: { modelProvider: native.modelProvider },
    }),
    resumeThread: vi.fn(),
    runTurn: vi.fn(),
    runReview: vi.fn(),
    interruptTurn: vi.fn(async () => {}),
    respondToPermission: vi.fn(),
    respondToUserInput: vi.fn(),
    onNotification: vi.fn(() => () => {}),
    onNotificationTyped: vi.fn(() => () => {}),
    request: vi.fn(async () => ({})),
    requestTyped: vi.fn(async (method: string) => {
      if (method === "account/read") return { account: native.account, userId: null, requiresOpenaiAuth: true };
      if (method === "config/read") return { config: {}, origins: {}, layers: [] };
      if (method === "skills/list") return { data: [] };
      return {};
    }),
    dispose: vi.fn(async () => {}),
  })),
}));

vi.mock("../../session-paths", () => ({
  ensureSessionDir: vi.fn(async () => ({ root: "/tmp/s", env: "/tmp/s/env", log: "/tmp/s/log", telemetry: "/tmp/s/tel" })),
  writeSessionMeta: vi.fn(async () => {}),
  removeSessionDir: vi.fn(async () => {}),
}));

import { CodexAppServerAdapter } from "../app-server-adapter";

const tokens = {
  totalTokens: 1_200_000,
  inputTokens: 1_000_000,
  cachedInputTokens: 400_000,
  cacheWriteInputTokens: 100_000,
  outputTokens: 200_000,
  reasoningOutputTokens: 50_000,
};

async function settledTurn(env: Record<string, string> = {}) {
  const updates: Array<{ sessionUpdate: string; usage?: unknown }> = [];
  const instance = new CodexAppServerAdapter({
    projectRoot: "/tmp/proj", mcpServers: [], sessionDirRoot: "/tmp/sessions",
    emit: { onSessionUpdate: (_agent, n) => updates.push(n.update as never), onPermissionRequest: vi.fn(),
      onQuestionRequest: vi.fn(), onAgentStderr: vi.fn(), onAgentExit: vi.fn() },
  });
  try {
    const { session: info } = await instance.newSession({ cwd: "/tmp/proj", env: { OPENAI_MODEL: "gpt-6.2-sol", ...env } });
    const session = (instance as unknown as { sessions: Map<string, CodexSession> }).sessions.get(info.sessionId)!;
    await vi.waitFor(() => expect(vi.mocked(session.runtime.requestTyped).mock.calls.some(([m]) => m === "account/read")).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 0));
    vi.mocked(session.runtime.runTurn).mockImplementation(async () => {
      session.translator.handle("thread/tokenUsage/updated", {
        threadId: session.threadId, turnId: "native-turn", tokenUsage: { total: tokens, last: tokens, modelContextWindow: null },
      });
      return { status: "completed", turnId: "native-turn", raw: {} } as never;
    });
    const result = await instance.prompt({ sessionId: info.sessionId, turnId: "turn-1", prompt: [{ type: "text", text: "Go" }] });
    const update = updates.find((u) => u.sessionUpdate === "turn_usage_update");
    return { response: (result as { response?: { usage?: Record<string, unknown> } }).response?.usage, update: update?.usage };
  } finally {
    await instance.dispose();
  }
}

describe("Codex estimated turn cost", () => {
  beforeEach(() => {
    native.account = null;
    native.modelProvider = "openai";
  });

  it("prices an API-key turn from its tokens and marks it estimated", async () => {
    native.account = { type: "apiKey" };
    const { response, update } = await settledTurn();
    // 500K ordinary × $2 + 400K cached × $0.10 + 100K written × $2.50 + 200K output × $10.
    const expected = { costKind: "estimated", totalCostUsd: 3.29, inputTokens: 1_000_000, accountingVersion: 1 };
    expect(response).toMatchObject(expected);
    expect(update).toMatchObject(expected);
  });

  it.each([
    ["a ChatGPT-plan sign-in", { type: "chatgpt", email: null, planType: "plus", workspaceName: null }, "openai", {}],
    ["another model provider", { type: "apiKey" }, "amazon-bedrock", {}],
    ["an unpriced model", { type: "apiKey" }, "openai", { OPENAI_MODEL: "gpt-9-unknown" }],
  ])("keeps tokens without a price for %s", async (_label, account, provider, env) => {
    native.account = account;
    native.modelProvider = provider;
    const { response, update } = await settledTurn(env);
    expect(response).toMatchObject({ inputTokens: 1_000_000, outputTokens: 200_000 });
    expect(response).not.toHaveProperty("totalCostUsd");
    expect(response).not.toHaveProperty("costKind");
    expect(update).not.toHaveProperty("totalCostUsd");
  });
});
