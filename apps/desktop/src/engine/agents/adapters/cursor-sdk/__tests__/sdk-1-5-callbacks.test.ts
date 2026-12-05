import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { CursorSdkAdapter, type CursorSdkSendOptions } from "../adapter";
import type { AgentAdapterContext, ContentBlock, SessionNotification } from "../../../types";

const { createSpy, resumeSpy, sendSpy, modelsListSpy } = vi.hoisted(() => ({
  createSpy: vi.fn(),
  resumeSpy: vi.fn(),
  sendSpy: vi.fn(),
  modelsListSpy: vi.fn(),
}));

vi.mock("@cursor/sdk", () => ({
  Agent: { create: createSpy, resume: resumeSpy, list: vi.fn() },
  Cursor: { models: { list: modelsListSpy } },
  JsonlLocalAgentStore: class {
    runs = { get: async () => null };
    constructor(readonly rootDir: string) {}
  },
  getDefaultSdkStateRoot: (workspaceRef: string) => `/state-root${workspaceRef}`,
}));

const fakeAgent = { agentId: "agent-xyz", send: sendSpy, close: () => {} };
const TEXT: ContentBlock[] = [{ type: "text", text: "hi" } as ContentBlock];

function makeCtx(emitted: SessionNotification[], servers: Array<{ name: string; url: string }> = []): AgentAdapterContext {
  return {
    projectRoot: "/tmp/proj",
    mcpServers: servers.map((server) => ({ ...server, transport: "http" as const })),
    sessionDirRoot: "/tmp/proj/.sessions",
    emit: {
      onSessionUpdate: (_agent: string, event: SessionNotification) => emitted.push(event),
      onPermissionRequest: () => {},
      onQuestionRequest: () => {},
      onAgentStderr: () => {},
      onAgentExit: () => {},
    },
  } as unknown as AgentAdapterContext;
}

/** A run that stays open until cancel() or finish(). */
function openRun(overrides: Record<string, unknown> = {}) {
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => (finish = resolve));
  let cancelled = false;
  return {
    finish,
    run: {
      id: "run-1",
      // eslint-disable-next-line require-yield
      stream: async function* () { await gate; },
      wait: async () => cancelled
        ? { status: "cancelled", usage: { inputTokens: 900, outputTokens: 12 } }
        : { status: "finished", result: "Done" },
      cancel: async () => { cancelled = true; finish(); },
      ...overrides,
    },
  };
}

beforeAll(() => { process.env.CURSOR_RIPGREP_PATH = "/usr/bin/rg"; });
beforeEach(() => {
  delete process.env.CURSOR_API_KEY;
  createSpy.mockReset().mockResolvedValue(fakeAgent);
  resumeSpy.mockReset().mockResolvedValue(fakeAgent);
  sendSpy.mockReset();
  modelsListSpy.mockReset().mockResolvedValue([]);
});

async function session(adapter: CursorSdkAdapter) {
  const { session } = await adapter.newSession({ cwd: "/tmp/proj", env: { CURSOR_API_KEY: "key_test" } });
  return session.sessionId;
}

describe("Cursor SDK 1.5 callbacks", () => {
  it("never re-sends a steer Cursor queued as its own follow-up", async () => {
    const open = openRun({ steer: async () => ({ outcome: "queued" }) });
    sendSpy.mockResolvedValue(open.run);
    const adapter = new CursorSdkAdapter(makeCtx([]));
    const sessionId = await session(adapter);
    const turn = adapter.prompt({ sessionId, prompt: TEXT });
    await vi.waitFor(() => expect(sendSpy).toHaveBeenCalled());
    await expect(adapter.steer({ sessionId, prompt: [{ type: "text", text: "and this" }] })).resolves.toBe("interrupted");
    await adapter.cancel({ sessionId });
    await turn;
    await adapter.dispose();
  });

  it("keeps the usage a stopped run reports after cancel", async () => {
    const open = openRun();
    sendSpy.mockResolvedValue(open.run);
    const adapter = new CursorSdkAdapter(makeCtx([]));
    const sessionId = await session(adapter);
    const turn = adapter.prompt({ sessionId, turnId: "turn-1", prompt: TEXT });
    await vi.waitFor(() => expect(sendSpy).toHaveBeenCalled());
    await adapter.cancel({ sessionId });
    await expect(turn).resolves.toMatchObject({
      stopReason: "cancelled",
      response: { usage: { inputTokens: 900, outputTokens: 12 } },
    });
    await adapter.dispose();
  });

  it("shows the shared Reconnecting agent row while Cursor retries", async () => {
    const open = openRun();
    sendSpy.mockImplementation(async (_message, options: CursorSdkSendOptions) => {
      options.local!.onConnectionStateChange!({ state: "reconnecting", attempt: 2 });
      options.local!.onConnectionStateChange!({ state: "connected" });
      open.finish();
      return open.run;
    });
    const emitted: SessionNotification[] = [];
    const adapter = new CursorSdkAdapter(makeCtx(emitted));
    const sessionId = await session(adapter);
    await adapter.prompt({ sessionId, prompt: TEXT });
    const notices = emitted.filter((event) => event.update.sessionUpdate === "error_notice");
    expect(notices).toHaveLength(1);
    expect(notices[0]!.update).toMatchObject({ code: "api_retry", severity: "warning", recoverable: true });
    expect(JSON.stringify(notices[0]!.update)).not.toMatch(/attempt/i);
    expect((notices[0]!.update as { message: string }).message).not.toMatch(/\d/);
    await adapter.dispose();
  });

  it("offers Authenticate in Tools when Cursor asks for an MCP sign-in", async () => {
    const open = openRun();
    let answer: Promise<unknown> | undefined;
    sendSpy.mockImplementation(async (_message, options: CursorSdkSendOptions) => {
      answer = options.local!.onMcpElicitation!({
        serverName: "linear", toolName: "list_issues", url: "https://linear.example/oauth?state=synthetic",
        host: "linear.example", message: "Sign in",
      });
      return open.run;
    });
    const emitted: SessionNotification[] = [];
    const adapter = new CursorSdkAdapter(makeCtx(emitted, [{ name: "linear", url: "https://linear.example/mcp" }]));
    const sessionId = await session(adapter);
    const turn = adapter.prompt({ sessionId, prompt: TEXT });
    await vi.waitFor(() => expect(answer).toBeDefined());
    const tools = await adapter.capabilityPorts.sessionTools.list({ sessionId });
    expect(tools.entries).toContainEqual(expect.objectContaining({ id: "linear", status: "needs-auth", canAuthenticate: true }));
    expect(emitted.some((event) => (event.update as { code?: string }).code === "mcp_sign_in")).toBe(true);
    await expect(adapter.capabilityPorts.sessionTools.authenticate({ sessionId, toolId: "linear" }))
      .resolves.toEqual({ authorizationUrl: "https://linear.example/oauth?state=synthetic" });
    await expect(answer).resolves.toEqual({ action: "accept" });
    expect((await adapter.capabilityPorts.sessionTools.list({ sessionId })).entries)
      .not.toContainEqual(expect.objectContaining({ status: "needs-auth" }));
    open.finish();
    await turn;
    await adapter.dispose();
  });

  it("declines a non-https sign-in link and cancels open sign-ins on Stop", async () => {
    const open = openRun();
    const answers: Promise<unknown>[] = [];
    sendSpy.mockImplementation(async (_message, options: CursorSdkSendOptions) => {
      answers.push(options.local!.onMcpElicitation!({ serverName: "a", url: "http://insecure.example/x", host: "insecure.example", message: "" }));
      answers.push(options.local!.onMcpElicitation!({ serverName: "b", url: "https://b.example/x", host: "b.example", message: "" }));
      return open.run;
    });
    const adapter = new CursorSdkAdapter(makeCtx([]));
    const sessionId = await session(adapter);
    const turn = adapter.prompt({ sessionId, prompt: TEXT });
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    await expect(answers[0]).resolves.toEqual({ action: "decline" });
    await adapter.cancel({ sessionId });
    await turn;
    await expect(answers[1]).resolves.toEqual({ action: "cancel" });
    await adapter.dispose();
  });

  it("names team-blocked MCP servers and leaves them out of the Retry", async () => {
    const blocked = Object.assign(new Error("Inline mcpServers were rejected by team MCP policy"), {
      name: "InlineMcpServersBlockedError", servers: [{ name: "linear", reason: "server_not_allowed", message: "Not allowed" }],
    });
    const open = openRun();
    open.finish();
    sendSpy.mockRejectedValueOnce(blocked).mockResolvedValueOnce(open.run);
    const adapter = new CursorSdkAdapter(makeCtx([], [
      { name: "linear", url: "https://linear.example/mcp" }, { name: "docs", url: "https://docs.example/mcp" },
    ]));
    const sessionId = await session(adapter);
    const failure = await adapter.prompt({ sessionId, prompt: TEXT }).catch((error: { failure?: unknown }) => error.failure);
    expect(failure).toMatchObject({
      kind: "protocol-error", providerCode: "mcp_servers_blocked",
      message: "Your Cursor team blocks this MCP server: linear (not on your team's allowlist). Retry sends without it; manage servers in Settings → Integrations.",
    });
    expect((await adapter.capabilityPorts.sessionTools.list({ sessionId })).entries).toContainEqual(expect.objectContaining({
      id: "linear", status: "error", detail: "Your Cursor team blocks this server (not on your team's allowlist).",
    }));
    await adapter.prompt({ sessionId, prompt: TEXT });
    expect(resumeSpy).toHaveBeenCalledTimes(1);
    expect(Object.keys(resumeSpy.mock.calls[0]![1].mcpServers)).toEqual(["docs"]);
    await adapter.dispose();
  });
});
