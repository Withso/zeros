// Permission requests are renderer-visible resolver handles. Once Codex drops
// a resolver (timeout, turn end, cancel, crash, or dispose), the adapter must
// emit a settlement receipt so the renderer can evict that exact queue entry.
// Otherwise a dead head hides every later live approval indefinitely.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LocalRuntimeClocks } from "../../../local-runtime-idle";
import type {
  AgentAdapterContext,
  AgentFilesystemTerritory,
  ContentBlock,
  RequestPermissionResponse,
} from "../../../types";
import type {
  CodexApprovalRequest,
  CodexAppServerBootOptions,
  CodexUserInputRequest,
} from "../app-server";

const rt = vi.hoisted(() => ({
  bootOptions: null as CodexAppServerBootOptions | null,
  notificationHandlers: new Map<string, Set<(params: unknown) => void>>(),
  respondCalls: [] as Array<{ permissionId: string; response: unknown }>,
  userInputCalls: [] as Array<{ questionId: string; response: unknown }>,
  startThreadCalls: [] as Array<Record<string, unknown>>,
  runTurnImpl: null as null | (() => Promise<unknown>),
  /** What went to Codex, in its order. */
  sent: [] as string[],
}));

vi.mock("../app-server", () => ({
  bootCodexAppServerRuntime: vi.fn(async (opts: CodexAppServerBootOptions) => {
    rt.bootOptions = opts;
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
      startThread: async (params: Record<string, unknown>) => {
        rt.startThreadCalls.push(params);
        return {
          threadId: "thread-1",
          model: "gpt-5",
          approvalPolicy: "on-request",
          sandbox: { type: "workspaceWrite" },
          raw: {},
        };
      },
      resumeThread: async (p: { threadId: string }) => ({
        threadId: p.threadId,
        model: "gpt-5",
        raw: {},
      }),
      runTurn: async () => {
        if (!rt.runTurnImpl) {
          return { turnId: "turn-1", status: "completed", raw: {} };
        }
        return rt.runTurnImpl();
      },
      interruptTurn: async (_threadId: string, turnId: string) => { rt.sent.push(`interrupt ${turnId}`); },
      respondToPermission: (permissionId: string, response: unknown) => {
        rt.respondCalls.push({ permissionId, response });
      },
      respondToUserInput: (questionId: string, response: unknown) => {
        rt.userInputCalls.push({ questionId, response });
        rt.sent.push(`release ${questionId}`);
      },
      onNotification: (method: string, handler: (params: unknown) => void) => {
        let handlers = rt.notificationHandlers.get(method);
        if (!handlers) {
          handlers = new Set();
          rt.notificationHandlers.set(method, handlers);
        }
        handlers.add(handler);
        return () => handlers?.delete(handler);
      },
      requestTyped: vi.fn(async (method: string) =>
        method === "config/read"
          ? { config: { mcp_servers: {} } }
          : { marketplaces: [], marketplaceLoadErrors: [] },
      ),
      request: vi.fn(async () => ({})),
      dispose: async () => {},
    };
  }),
}));

vi.mock("../../../session-paths", () => ({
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
import { applyUpdate, type AgentMessage } from "@zeros/protocol/agent-messages";

const TEXT: ContentBlock[] = [{ type: "text", text: "go" } as never];

function makeAdapter(localRuntimeClocks?: LocalRuntimeClocks) {
  const emit = {
    onSessionUpdate: vi.fn(),
    onPermissionRequest: vi.fn(),
    onPermissionSettled: vi.fn(),
    onQuestionRequest: vi.fn(),
    onQuestionSettled: vi.fn(),
    onAgentStderr: vi.fn(),
    onAgentExit: vi.fn(),
  };
  const ctx: AgentAdapterContext = {
    localRuntimeClocks,
    projectRoot: "/tmp/proj",
    mcpServers: [],
    sessionDirRoot: "/tmp/sessions",
    emit,
  };
  return { adapter: new CodexAppServerAdapter(ctx), emit };
}

function raiseApproval(
  permissionId: string,
  method: CodexApprovalRequest["method"] = "item/commandExecution/requestApproval",
  params: Record<string, unknown> = {
    itemId: `item-${permissionId}`,
    command: "git status",
  },
): void {
  const request: CodexApprovalRequest = {
    permissionId,
    method,
    params,
  };
  rt.bootOptions?.onApprovalRequest?.(request);
}

function raiseQuestion(questionId: string): void {
  const request: CodexUserInputRequest = {
    questionId,
    rpcRequestId: `rpc-${questionId}`,
    method: "item/tool/requestUserInput",
    expiresAt: Date.now() + 30_000,
    params: {
      itemId: `item-${questionId}`,
      questions: [
        {
          id: "choice",
          question: "Pick one",
          options: [{ label: "A", description: "Option A" }],
        },
      ],
    },
  };
  rt.bootOptions?.onUserInputRequest?.(request);
}

function cancelled(): RequestPermissionResponse {
  return { outcome: { outcome: "cancelled" } } as RequestPermissionResponse;
}

describe("codex permission settlement receipts", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    rt.bootOptions = null;
    rt.notificationHandlers.clear();
    rt.respondCalls = [];
    rt.userInputCalls = [];
    rt.startThreadCalls = [];
    rt.runTurnImpl = null;
    rt.sent = [];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["stop", "timeout", "dispose"])(
    "declines unsupported native verification as commentary without a parked card (%s)",
    async (ending) => {
      const { adapter, emit } = makeAdapter();
      const { session } = await adapter.newSession({ cwd: "/tmp/proj" });
      const native: CodexUserInputRequest = {
        questionId: "verify-1",
        rpcRequestId: "rpc-verify-1",
        method: "mcpServer/elicitation/request",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          serverName: "fixture",
          mode: "openai/userVerification",
          title: "Private title",
          description: "Private description",
          challenge: "private-challenge",
        },
      };
      rt.bootOptions?.onUserInputRequest?.(native);
      expect(rt.userInputCalls).toEqual([
        {
          questionId: "verify-1",
          response: { action: "cancel", content: null, _meta: null },
        },
      ]);
      expect(emit.onQuestionRequest).not.toHaveBeenCalled();
      expect(emit.onPermissionRequest).not.toHaveBeenCalled();
      const updates = emit.onSessionUpdate.mock.calls.map(
        ([, n]) => n.update,
      );
      expect(updates).toContainEqual(
        expect.objectContaining({
          sessionUpdate: "agent_message_chunk",
          phase: "commentary",
          content: {
            type: "text",
            text: "Codex requested identity verification, which this version of Zeros cannot complete.",
          },
        }),
      );
      expect(JSON.stringify(updates)).not.toMatch(
        /private-challenge|Private title|Private description|MCP input requested/,
      );
      if (ending === "stop")
        await adapter.cancel({ sessionId: session.sessionId });
      else if (ending === "dispose") await adapter.dispose();
      else rt.bootOptions?.onUserInputSettled?.("verify-1");
      // A late UI answer must not turn cancellation into a successful proof.
      adapter.respondToQuestion({
        questionId: "verify-1",
        response: { outcome: { outcome: "answered", answers: [] } },
      });
      expect(rt.userInputCalls).toHaveLength(1);
      await adapter.dispose();
    },
  );

  it("keeps verification feedback in its child group and suppresses duplicate or stopped feedback", async () => {
    const { adapter, emit } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj" });
    for (const handler of rt.notificationHandlers.get("item/completed") ??
      []) {
      handler({
        threadId: "thread-1",
        item: {
          type: "collabAgentToolCall",
          id: "spawn",
          tool: "spawnAgent",
          status: "completed",
          receiverThreadIds: ["child"],
        },
      });
    }
    const request: CodexUserInputRequest = {
      questionId: "verify-child",
      rpcRequestId: "rpc-verify-child",
      method: "mcpServer/elicitation/request",
      params: {
        threadId: "child",
        mode: "openai/userVerification",
        challenge: "private",
      },
    };
    rt.bootOptions?.onUserInputRequest?.(request);
    rt.bootOptions?.onUserInputRequest?.(request);
    const messages = emit.onSessionUpdate.mock.calls.reduce(
      (current, [, event]) => applyUpdate(current, event),
      [] as AgentMessage[],
    );
    const spawn = messages.find(
      (m) => m.kind === "tool" && m.nativeToolCallId === "spawn",
    );
    expect(messages.filter((m) => m.kind === "text")).toEqual([
      expect.objectContaining({
        parentToolId: spawn?.kind === "tool" ? spawn.toolCallId : "missing",
        text: expect.stringContaining("identity verification"),
      }),
    ]);
    const count = emit.onSessionUpdate.mock.calls.length;
    await adapter.cancel({ sessionId: session.sessionId });
    const afterStop = emit.onSessionUpdate.mock.calls.length;
    rt.bootOptions?.onUserInputRequest?.({
      ...request,
      questionId: "late-verify",
    });
    expect(emit.onSessionUpdate).toHaveBeenCalledTimes(afterStop);
    expect(afterStop).toBeGreaterThanOrEqual(count);
    expect(rt.userInputCalls.at(-1)?.response).toMatchObject({
      action: "cancel",
    });
    await adapter.dispose();
  });

  it("forwards a runtime timeout settlement so the renderer can advance its queue", async () => {
    const { adapter, emit } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj" });
    raiseApproval("permission-stale");

    expect(rt.bootOptions?.onApprovalSettled).toBeTypeOf("function");
    rt.bootOptions?.onApprovalSettled?.("permission-stale");

    expect(emit.onPermissionSettled).toHaveBeenCalledWith(
      "codex",
      "permission-stale",
      session.sessionId,
    );
  });

  it.each(["ask", "auto-edit", "full-access"])("answers by the running %s policy across a mode switch", async mode => {
    const { adapter, emit } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj", env: { ZEROS_PERMISSION_MODE: mode } });
    const full = mode === "full-access";
    rt.runTurnImpl = async () => {
      await adapter.setMode({ sessionId: session.sessionId, modeId: full ? "ask" : "full-access" });
      raiseApproval("cmd");
      const ask = (questionId: string, params: Record<string, unknown>) => rt.bootOptions!.onUserInputRequest!({
        method: "mcpServer/elicitation/request", questionId, rpcRequestId: questionId, expiresAt: Date.now() + 5000,
        params: { serverName: "Deploys", mode: "form", message: "Deploy?", requestedSchema: { type: "object", properties: {} }, ...params },
      });
      ask("tool", { _meta: { codex_approval_kind: "mcp_tool_call" } });
      ask("empty", {});
      ask("install", { _meta: { codex_approval_kind: "tool_suggestion" } });
      ask("choice", { requestedSchema: { type: "object", properties: { environment: { type: "string" } } } });
      ask("link", { mode: "url", url: "https://example.com/login", elicitationId: "signin" });
      expect(emit.onPermissionRequest).toHaveBeenCalledTimes(full ? 0 : 1);
      expect(emit.onQuestionRequest.mock.calls.map(call => call[1])).toEqual(full ? ["choice", "link"] : ["tool", "empty", "install", "choice", "link"]);
      if (full) {
        expect(rt.respondCalls).toEqual([{ permissionId: "cmd", response: { decision: "decline" } }]);
        expect(rt.userInputCalls).toMatchObject([
          { questionId: "tool", response: { action: "accept", _meta: null } },
          { questionId: "empty", response: { action: "accept", content: {} } },
          { questionId: "install", response: { action: "cancel" } },
        ]);
      }
      return { turnId: "turn-1", status: "completed", raw: {} };
    };
    await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT });
  });

  it.each(["declined", "accept"])("records a connected tool's question without the values that only its card shows (%s)", async answer => {
    const { adapter, emit } = makeAdapter();
    await adapter.newSession({ cwd: "/tmp/proj" });
    rt.bootOptions!.onUserInputRequest!({ method: "mcpServer/elicitation/request", questionId: "tool", rpcRequestId: "tool",
      params: { serverName: "codex_apps", mode: "form", message: "Create issue?", requestedSchema: { type: "object", properties: {} },
        _meta: { codex_approval_kind: "mcp_tool_call", tool_params: { title: "Dates", note: "only while open" }, tool_params_display: [{ name: "title", value: "Dates" }] } } });
    const question = emit.onQuestionRequest.mock.calls[0]![2].questions[0];
    expect(question.approvalArguments).toContainEqual({ name: "note", value: "only while open" });
    await adapter.respondToQuestion!({ questionId: "tool", response: { outcome: answer === "declined" ? { outcome: "declined" }
      : { outcome: "answered", answers: [{ questionId: question.id, selectedOptionIds: [answer] }] } } });
    const recorded = JSON.stringify(emit.onSessionUpdate.mock.calls);
    expect(recorded).toContain(answer === "declined" ? '"outcome":"declined"' : "title: Dates");
    expect(recorded).not.toContain("only while open");
  });

  it("settles a late Full access child's tool and command after the parent ends without cards", async () => {
    const { adapter, emit } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj", env: { ZEROS_PERMISSION_MODE: "full-access" } });
    await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT });
    await adapter.setMode({ sessionId: session.sessionId, modeId: "ask" });
    const child = { threadId: "child", turnId: "late" };
    raiseApproval("cmd", "item/commandExecution/requestApproval", { ...child, itemId: "cmd", command: "fixture" });
    rt.bootOptions!.onUserInputRequest!({ method: "mcpServer/elicitation/request", questionId: "tool", rpcRequestId: "tool",
      params: { ...child, mode: "form", message: "Use tool?", requestedSchema: { type: "object", properties: {} },
        _meta: { codex_approval_kind: "mcp_tool_call" } } });
    expect(emit.onPermissionRequest).not.toHaveBeenCalled();
    expect(emit.onQuestionRequest).not.toHaveBeenCalled();
    expect(rt.respondCalls).toEqual([{ permissionId: "cmd", response: { decision: "decline" } }]);
    expect(rt.userInputCalls).toMatchObject([{ questionId: "tool", response: { action: "accept" } }]);
  });

  it("boots in the permission mode selected before session bind", async () => {
    const { adapter } = makeAdapter();
    const { session } = await adapter.newSession({
      cwd: "/tmp/proj",
      env: { ZEROS_PERMISSION_MODE: "auto" },
    });

    expect(session.modes?.currentModeId).toBe("auto-edit");
    expect(rt.startThreadCalls[0]).toMatchObject({
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
    });
  });

  it("resumes a thread under the mode its load names, not the one it was created under", async () => {
    // A remote host resumes a chat's thread after a restart under Ask, whatever posture the thread ran in before.
    const before = makeAdapter();
    const { session } = await before.adapter.newSession({ cwd: "/tmp/proj", env: { ZEROS_PERMISSION_MODE: "full-access" } });
    expect(session.modes?.currentModeId).toBe("full-access");
    expect(rt.startThreadCalls[0]).toMatchObject({ approvalPolicy: { granular: { mcp_elicitations: true } } });
    await before.adapter.dispose();

    const { adapter, emit } = makeAdapter();
    const loaded = await adapter.loadSession({
      cwd: "/tmp/proj", env: { ZEROS_PERMISSION_MODE: "ask" },
      providerBinding: { version: 1, providerId: "codex", kind: "native", resumeId: "thread-1" },
    });
    expect(loaded.modes?.currentModeId).toBe("ask");
    raiseApproval("permission-resumed");
    expect(emit.onPermissionRequest).toHaveBeenCalledTimes(1);
    expect(emit.onPermissionRequest.mock.calls[0]?.[2]).not.toHaveProperty("autoResolution");
    expect(rt.respondCalls).toEqual([]);
    await adapter.dispose();
  });

  it("Approve for me prompts for a permission profile that Codex asks about", async () => {
    const { adapter, emit } = makeAdapter();
    await adapter.newSession({
      cwd: "/tmp/proj",
      env: { ZEROS_PERMISSION_MODE: "auto" },
    });
    const permissions = {
      network: { enabled: true },
      fileSystem: { read: ["/tmp/read"], write: ["/tmp/write"] },
    };

    raiseApproval("permission-profile", "item/permissions/requestApproval", {
      permissions,
    });

    expect(rt.respondCalls).toEqual([]);
    expect(emit.onPermissionRequest).toHaveBeenCalledTimes(1);
    expect(emit.onPermissionRequest.mock.calls[0]?.[2]).not.toHaveProperty(
      "autoResolution",
    );
    expect(emit.onPermissionRequest.mock.calls[0]?.[2]).toMatchObject({
      toolCall: expect.objectContaining({ kind: expect.any(String) }),
    });
  });

  it("shows Design-path approvals instead of silently declining them", async () => {
    const { adapter, emit } = makeAdapter();
    const designDirectory = "/tmp/proj/Zeros Design";
    const territory: AgentFilesystemTerritory = {
      agentRole: "code",
      workspaceRoot: "/tmp/proj",
      designDirectory,
      protectedDesignDirectories: [designDirectory],
      designRecognitionPaths: [],
      writeCapabilities: {
        workspace: "write",
        deniedPaths: [designDirectory],
      },
    };
    await adapter.newSession({ cwd: "/tmp/proj", territory });

    raiseApproval("permission-design", "item/fileChange/requestApproval", {
      itemId: "item-design",
      grantRoot: designDirectory,
    });

    expect(rt.respondCalls).toEqual([]);
    expect(emit.onPermissionRequest).toHaveBeenCalledTimes(1);
    expect(emit.onPermissionRequest.mock.calls[0]?.[1]).toBe(
      "permission-design",
    );
  });

  it("settles every parked approval when the Codex runtime exits", async () => {
    const { adapter, emit } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj" });
    raiseApproval("permission-1");
    raiseApproval("permission-2");

    rt.bootOptions?.onExit?.(1, null);

    expect(emit.onPermissionSettled.mock.calls).toEqual([
      ["codex", "permission-1", session.sessionId],
      ["codex", "permission-2", session.sessionId],
    ]);
  });

  it("cancels and receipts parked approvals before session disposal", async () => {
    const { adapter, emit } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj" });
    raiseApproval("permission-1");
    raiseApproval("permission-2");

    await adapter.disposeSession(session.sessionId);

    expect(rt.respondCalls).toEqual([
      { permissionId: "permission-1", response: { decision: "cancel" } },
      { permissionId: "permission-2", response: { decision: "cancel" } },
    ]);
    expect(emit.onPermissionSettled.mock.calls).toEqual([
      ["codex", "permission-1", session.sessionId],
      ["codex", "permission-2", session.sessionId],
    ]);
  });

  it("cancels and receipts parked questions before session disposal", async () => {
    const { adapter, emit } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj" });
    raiseQuestion("question-dispose");

    await adapter.disposeSession(session.sessionId);

    expect(rt.userInputCalls).toEqual([
      {
        questionId: "question-dispose",
        response: { answers: { choice: { answers: [] } } },
      },
    ]);
    expect(emit.onQuestionSettled).toHaveBeenCalledWith(
      "codex",
      "question-dispose",
      session.sessionId,
      { outcome: "dismissed" },
    );
  });

  it("cancels and receipts parked approvals when the user stops the turn", async () => {
    const { adapter, emit } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj" });
    raiseApproval("permission-1");

    await adapter.cancel({ sessionId: session.sessionId });

    expect(rt.respondCalls).toEqual([
      { permissionId: "permission-1", response: { decision: "cancel" } },
    ]);
    expect(emit.onPermissionSettled).toHaveBeenCalledWith(
      "codex",
      "permission-1",
      session.sessionId,
    );
  });

  it("cancels and receipts parked questions when the user stops the turn", async () => {
    const { adapter, emit } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj" });
    raiseQuestion("question-stop");

    await adapter.cancel({ sessionId: session.sessionId });

    expect(rt.userInputCalls).toEqual([
      {
        questionId: "question-stop",
        response: { answers: { choice: { answers: [] } } },
      },
    ]);
    expect(emit.onQuestionSettled).toHaveBeenCalledWith(
      "codex",
      "question-stop",
      session.sessionId,
      { outcome: "dismissed", stopped: true },
    );
  });

  it("interrupts the turn before it releases the question that the turn waits for", async () => {
    const { adapter, emit } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj" });
    for (const handler of rt.notificationHandlers.get("turn/started") ?? []) handler({ threadId: "thread-1", turn: { id: "turn-1" } });
    raiseQuestion("question-stop");

    await adapter.cancel({ sessionId: session.sessionId });

    expect(rt.sent).toEqual(["interrupt turn-1", "release question-stop"]);
    const messages = emit.onSessionUpdate.mock.calls.reduce((current, [, event]) => applyUpdate(current, event), [] as AgentMessage[]);
    expect(messages.find((message) => message.kind === "tool" && message.toolKind === "question"))
      .toMatchObject({ rawOutput: { zerosQuestion: { outcome: "skipped", stopped: true } } });
  });

  it("releases stopped questions and approvals while Local still awaits every interrupt", async () => {
    const clocks = new LocalRuntimeClocks();
    const { adapter, emit } = makeAdapter(clocks);
    const { session: { sessionId } } = await adapter.newSession({ cwd: "/tmp/proj" });
    const session = adapter["sessions"].get(sessionId)!;
    const releases: Array<() => void> = [];
    vi.spyOn(session.runtime, "interruptTurn").mockImplementation((_threadId, turnId) => {
      rt.sent.push(`interrupt ${turnId}`);
      return new Promise<void>(resolve => releases.push(resolve));
    });
    for (const handler of rt.notificationHandlers.get("turn/started") ?? []) {
      handler({ threadId: session.threadId, turn: { id: "parent" } });
      handler({ threadId: "child", turn: { id: "task" } });
    }
    raiseApproval("permission-stop");
    raiseQuestion("question-stop");
    const stopping = adapter.cancel({ sessionId });
    expect(rt.sent).toEqual(["interrupt parent", "interrupt task", "release question-stop"]);
    expect(rt.respondCalls).toEqual([{ permissionId: "permission-stop", response: { decision: "cancel" } }]);
    expect(emit.onQuestionSettled).toHaveBeenCalledWith("codex", "question-stop", sessionId,
      { outcome: "dismissed", stopped: true });
    const changed = vi.spyOn(clocks, "changed");
    releases[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(session.interruptFlights).toBe(1);
    releases[1]!();
    await stopping;
    expect(session.interruptFlights).toBe(0);
    expect(changed).toHaveBeenLastCalledWith(sessionId);
  });

  it("receipts normal responses too, exactly once", async () => {
    const { adapter, emit } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj" });
    raiseApproval("permission-1");

    adapter.respondToPermission({
      permissionId: "permission-1",
      response: cancelled(),
    });

    expect(emit.onPermissionSettled).toHaveBeenCalledTimes(1);
    expect(emit.onPermissionSettled).toHaveBeenCalledWith(
      "codex",
      "permission-1",
      session.sessionId,
    );
  });

  it("drops any resolver abandoned at turn completion before a later gate arrives", async () => {
    const { adapter, emit } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj" });
    rt.runTurnImpl = async () => {
      raiseApproval("permission-stale");
      return { turnId: "turn-1", status: "completed", raw: {} };
    };

    const completed = await adapter.prompt({
      sessionId: session.sessionId,
      prompt: TEXT,
    });

    expect(rt.respondCalls).toEqual([
      { permissionId: "permission-stale", response: { decision: "cancel" } },
    ]);
    expect(emit.onPermissionSettled).toHaveBeenCalledWith(
      "codex",
      "permission-stale",
      session.sessionId,
    );
    expect(completed.response.effectiveModel).toBe("gpt-5");
  });

  it("drops any parked question abandoned at turn completion", async () => {
    const { adapter, emit } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj" });
    rt.runTurnImpl = async () => {
      raiseQuestion("question-stale");
      return { turnId: "turn-1", status: "completed", raw: {} };
    };

    await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT });

    expect(rt.userInputCalls).toEqual([
      {
        questionId: "question-stale",
        response: { answers: { choice: { answers: [] } } },
      },
    ]);
    expect(emit.onQuestionSettled).toHaveBeenCalledWith(
      "codex",
      "question-stale",
      session.sessionId,
      { outcome: "dismissed" },
    );
  });

  it("retains async questions after completion and receipts an answer across later turns exactly once", async () => {
    const { adapter, emit } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj" });
    rt.runTurnImpl = async () => {
      for (const handler of rt.notificationHandlers.get("item/completed") ?? []) {
        handler({ threadId: "thread-1", item: { type: "agentMessage", id: "async-question", delivery: "async", text: "Pick a format", questions: [{ title: "Which format?", options: ["JSON", "CSV"] }] } });
      }
      return { turnId: "turn-1", status: "completed", raw: {} };
    };
    await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT });
    expect(emit.onQuestionRequest).toHaveBeenCalledTimes(1);
    const request = emit.onQuestionRequest.mock.calls[0][2];
    expect(request).toMatchObject({ blocking: false });
    expect(emit.onQuestionSettled).not.toHaveBeenCalled();
    rt.runTurnImpl = null;
    await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT });
    const response = { outcome: { outcome: "answered" as const, answers: [{ questionId: "q0", selectedOptionIds: ["option-1"] }] } };
    expect(adapter.respondToQuestion({ questionId: request.questionId, response })).toBe(true);
    expect(adapter.respondToQuestion({ questionId: request.questionId, response })).toBe(false);
    expect(rt.userInputCalls).toEqual([]);
    expect(emit.onQuestionSettled).toHaveBeenCalledTimes(1);
    expect(emit.onSessionUpdate.mock.calls.some(([, event]) => event.update.sessionUpdate === "tool_call_update" && event.update.toolCallId === request.toolCallId && event.update.rawOutput?.zerosQuestion?.outcome === "answered")).toBe(true);
  });

  it("dismisses an optional question on explicit cancellation", async () => {
    const { adapter, emit } = makeAdapter();
    const { session } = await adapter.newSession({ cwd: "/tmp/proj" });
    for (const handler of rt.notificationHandlers.get("item/completed") ?? []) {
      handler({ threadId: "thread-1", item: { type: "agentMessage", id: "async-question", delivery: "async", text: "Pick a format", questions: [{ title: "Which format?" }] } });
    }
    const request = emit.onQuestionRequest.mock.calls[0][2];
    await adapter.cancel({ sessionId: session.sessionId });
    expect(emit.onQuestionSettled).toHaveBeenCalledWith("codex", request.questionId, session.sessionId, { outcome: "dismissed", stopped: true });
    expect(rt.userInputCalls).toEqual([]);
  });

  it("keeps a child question and its settlement under the spawning tool", async () => {
    const { adapter, emit } = makeAdapter();
    await adapter.newSession({ cwd: "/tmp/proj" });
    for (const handler of rt.notificationHandlers.get("item/completed") ?? []) {
      handler({ threadId: "thread-1", item: { type: "collabAgentToolCall", id: "spawn", tool: "spawnAgent", status: "completed", receiverThreadIds: ["child"] } });
    }
    rt.bootOptions?.onUserInputRequest?.({ questionId: "child-question", rpcRequestId: "child-rpc", method: "item/tool/requestUserInput", params: {
      threadId: "child", itemId: "child-item", questions: [{ id: "choice", question: "Child format?", options: [] }],
    } });
    adapter.respondToQuestion({ questionId: "child-question", response: { outcome: { outcome: "dismissed" } } });
    const messages = emit.onSessionUpdate.mock.calls.reduce((current, [, event]) => applyUpdate(current, event), [] as AgentMessage[]);
    const spawn = messages.find((message) => message.kind === "tool" && message.nativeToolCallId === "spawn");
    expect(spawn?.kind).toBe("tool");
    expect(messages.find((message) => message.kind === "tool" && message.toolKind === "question")).toMatchObject({
      parentToolId: spawn?.kind === "tool" ? spawn.toolCallId : "missing",
      rawOutput: { zerosQuestion: { outcome: "skipped" } },
    });
    const question = messages.find((message) => message.kind === "tool" && message.toolKind === "question");
    // The renderer must receive the exact row id: another thread may reuse
    // the same native item id and must never receive this optimistic stamp.
    expect(emit.onQuestionRequest.mock.calls[0][2].toolCallId).toBe(question?.kind === "tool" ? question.toolCallId : "missing");
  });
});
