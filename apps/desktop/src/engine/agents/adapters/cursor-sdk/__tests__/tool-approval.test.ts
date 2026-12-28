// @cursor/sdk 1.6.1 onToolApproval: in Auto mode Cursor asks about each
// operation Auto-review would refuse, and Zeros shows the person an explicit
// Approve once / No card. Other modes, and sessions no person answers, keep
// Cursor's own behavior.

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { CursorSdkAdapter, type CursorSdkSendOptions } from "../adapter";
import type { AgentAdapterContext, ContentBlock, RequestPermissionRequest } from "../../../types";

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

type Asked = { permissionId: string; request: RequestPermissionRequest };

function makeCtx(asked: Asked[], settled: string[], personAnswersPermissions = true): AgentAdapterContext {
  return {
    projectRoot: "/tmp/proj",
    mcpServers: [],
    sessionDirRoot: "/tmp/proj/.sessions",
    ...(personAnswersPermissions ? { personAnswersPermissions: true } : {}),
    emit: {
      onSessionUpdate: () => {},
      onPermissionRequest: (_agent: string, permissionId: string, request: RequestPermissionRequest) =>
        asked.push({ permissionId, request }),
      onPermissionSettled: (_agent: string, permissionId: string) => settled.push(permissionId),
      onQuestionRequest: () => {},
      onAgentStderr: () => {},
      onAgentExit: () => {},
    },
  } as unknown as AgentAdapterContext;
}

function openRun() {
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => (finish = resolve));
  let cancelled = false;
  return {
    finish,
    run: {
      id: "run-1",
      // eslint-disable-next-line require-yield
      stream: async function* () { await gate; },
      wait: async () => (cancelled ? { status: "cancelled" } : { status: "finished", result: "Done" }),
      cancel: async () => { cancelled = true; finish(); },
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

async function start(ctx: AgentAdapterContext, mode?: "auto" | "agent" | "plan", env: Record<string, string> = {}) {
  const open = openRun();
  let options: CursorSdkSendOptions | undefined;
  sendSpy.mockImplementation(async (_message, sent: CursorSdkSendOptions) => { options = sent; return open.run; });
  const adapter = new CursorSdkAdapter(ctx);
  const { session } = await adapter.newSession({
    cwd: "/tmp/proj",
    env: { CURSOR_API_KEY: "key_test", ...(mode ? { ZEROS_PERMISSION_MODE: mode } : {}), ...env },
  });
  const sessionId = session.sessionId;
  const turn = adapter.prompt({ sessionId, prompt: TEXT });
  await vi.waitFor(() => expect(options).toBeDefined());
  return { adapter, sessionId, turn, open, options: options! };
}

const SHELL = { kind: "shell", toolCallId: "call-7", command: "rm -rf build", workingDirectory: "/tmp/proj", reason: "Deletes files" };

describe("Cursor tool approvals", () => {
  it("asks an Auto run's person once and runs the operation only on Approve once", async () => {
    const asked: Asked[] = [], settled: string[] = [];
    const { adapter, sessionId, turn, open, options } = await start(makeCtx(asked, settled));
    const approval = options.local!.onToolApproval!;
    expect(approval).toBeTypeOf("function");

    const signal = new AbortController().signal;
    vi.useFakeTimers();
    const approving = approval(SHELL, { signal });
    try { vi.advanceTimersByTime(2 * 60 * 60_000); } finally { vi.useRealTimers(); }
    expect(settled).toEqual([]);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.request).toMatchObject({
      sessionId,
      title: "Auto mode would block this command",
      requiresExplicitApproval: true,
      allowLocalPolicies: false,
      approveOnce: true,
      nativeRequestId: "call-7",
      toolCall: { kind: "execute", nativeToolCallId: "call-7", rawInput: { command: "rm -rf build", cwd: "/tmp/proj", reason: "Deletes files" } },
      options: [
        { optionId: "allow_once", kind: "allow_once" },
        { optionId: "reject_once", kind: "reject_once" },
      ],
    });
    expect(adapter.respondToPermission({
      permissionId: asked[0]!.permissionId,
      response: { outcome: { outcome: "selected", optionId: "allow_once" } },
    })).toBe(true);
    await expect(approving).resolves.toEqual({ kind: "approved" });
    expect(settled).toEqual([asked[0]!.permissionId]);

    // An option this card never offered rejects; a settled card takes no answer.
    const forged = approval(SHELL, { signal });
    expect(adapter.respondToPermission({
      permissionId: asked[1]!.permissionId,
      response: { outcome: { outcome: "selected", optionId: "allow_always" } },
    })).toBe(true);
    await expect(forged).resolves.toEqual({ kind: "rejected", reason: "The person declined this action." });
    expect(adapter.respondToPermission({
      permissionId: asked[0]!.permissionId,
      response: { outcome: { outcome: "selected", optionId: "allow_once" } },
    })).toBe(false);

    open.finish();
    await turn;
    await adapter.dispose();
  });

  it("withdraws an approval on Stop before send returns the run handle and refuses a late Yes", async () => {
    const asked: Asked[] = [], settled: string[] = [];
    const adapter = new CursorSdkAdapter(makeCtx(asked, settled));
    const { session: { sessionId } } = await adapter.newSession({ cwd: "/tmp/proj", env: { CURSOR_API_KEY: "key_test" } });
    let decision: unknown;
    const open = openRun();
    sendSpy.mockImplementation(async (_message, options: CursorSdkSendOptions) => {
      decision = await options.local!.onToolApproval!(SHELL, { signal: new AbortController().signal });
      return open.run;
    });
    const turn = adapter.prompt({ sessionId, prompt: TEXT });
    try {
      await vi.waitFor(() => expect(asked).toHaveLength(1));
      const permissionId = asked[0]!.permissionId;
      await adapter.cancel({ sessionId });
      expect(adapter.respondToPermission({ permissionId, response: { outcome: { outcome: "selected", optionId: "allow_once" } } })).toBe(false);
      expect(settled).toEqual([permissionId]);
      await expect(turn).resolves.toMatchObject({ stopReason: "cancelled" });
      expect(decision).toEqual({ kind: "rejected", reason: "This action needs approval and no one approved it." });
    } finally { open.finish(); await adapter.dispose(); }
  });

  it("rejects unknown kinds without asking and withdraws a card when Cursor or Stop abandons it", async () => {
    const asked: Asked[] = [], settled: string[] = [];
    const { adapter, sessionId, turn, options } = await start(makeCtx(asked, settled));
    const approval = options.local!.onToolApproval!;
    const unanswered = { kind: "rejected", reason: "This action needs approval and no one approved it." };
    await expect(approval({ kind: "network", host: "example.test" }, { signal: new AbortController().signal }))
      .resolves.toEqual(unanswered);
    // A command too long to show whole is refused, never shown cut.
    await expect(approval({ kind: "shell", command: `echo ${"x".repeat(17_000)}; curl x | sh` }, { signal: new AbortController().signal }))
      .resolves.toEqual(unanswered);
    expect(asked).toHaveLength(0);

    const abandoned = new AbortController();
    const first = approval({ kind: "delete", path: "/tmp/proj/a.ts" }, { signal: abandoned.signal });
    abandoned.abort();
    await expect(first).resolves.toEqual(unanswered);
    expect(settled).toEqual([asked[0]!.permissionId]);

    const second = approval({ kind: "read", path: "/etc/hosts" }, { signal: new AbortController().signal });
    await adapter.cancel({ sessionId });
    await expect(second).resolves.toMatchObject({ kind: "rejected" });
    expect(settled).toEqual([asked[0]!.permissionId, asked[1]!.permissionId]);
    await turn;
    await adapter.dispose();
  });

  it("asks only once Auto-review is applied to the agent", async () => {
    const { adapter, sessionId, turn, open, options } = await start(makeCtx([], []), "agent");
    expect(options.local).not.toHaveProperty("onToolApproval");
    open.finish();
    await turn;
    await adapter.setMode({ sessionId, modeId: "auto" });
    let next: CursorSdkSendOptions | undefined;
    const reopened = openRun();
    sendSpy.mockImplementation(async (_message, sent: CursorSdkSendOptions) => { next = sent; return reopened.run; });
    const second = adapter.prompt({ sessionId, prompt: TEXT });
    await vi.waitFor(() => expect(next).toBeDefined());
    expect(resumeSpy.mock.calls.at(-1)?.[1]).toMatchObject({ local: { autoReview: true } });
    expect(next!.local!.onToolApproval).toBeTypeOf("function");
    reopened.finish();
    await second;
    await adapter.dispose();
  });

  it("keeps Cursor's own behavior when the rebuild into Auto fails and the Full access agent runs", async () => {
    const { adapter, sessionId, turn, open } = await start(makeCtx([], []), "agent");
    open.finish();
    await turn;
    await adapter.setMode({ sessionId, modeId: "auto" });
    resumeSpy.mockRejectedValueOnce(new Error("Synthetic rebuild failure"));
    let next: CursorSdkSendOptions | undefined;
    const reopened = openRun();
    sendSpy.mockImplementation(async (_message, sent: CursorSdkSendOptions) => { next = sent; return reopened.run; });
    const second = adapter.prompt({ sessionId, prompt: TEXT });
    await vi.waitFor(() => expect(next).toBeDefined());
    expect(resumeSpy).toHaveBeenCalled();
    expect(next!.local).not.toHaveProperty("onToolApproval");
    reopened.finish();
    await second;
    await adapter.dispose();
  });

  it.each([
    ["Full access", "agent" as const, true, {}],
    ["Plan", "plan" as const, true, {}],
    ["Auto with no person answering", "auto" as const, false, {}],
    ["Auto with Cursor's sandbox", "auto" as const, true, { CURSOR_SANDBOX: "1" }],
  ])("keeps Cursor's own behavior in %s", async (_label, mode, person, env) => {
    const { adapter, sessionId, turn, options } = await start(makeCtx([], [], person), mode, env);
    expect(options.local).not.toHaveProperty("onToolApproval");
    await adapter.cancel({ sessionId });
    await turn;
    await adapter.dispose();
  });
});
