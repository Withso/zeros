import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({
  listeners: new Map<string, Set<(params: unknown) => void>>(),
  boot: undefined as { onApprovalRequest(request: object): void } | undefined,
  startThread: vi.fn(), resumeThread: vi.fn(), runTurn: vi.fn(), request: vi.fn(), respond: vi.fn(),
}));

vi.mock("../app-server", () => ({
  bootCodexAppServerRuntime: vi.fn(async (options: typeof native.boot) => {
    native.boot = options;
    return {
      initializeResponse: { userAgent: "codex_cli 0.180.0", codexHome: "/tmp", platformFamily: "unix", platformOs: "linux" },
      cliVersion: "0.180.0", binarySource: { source: "path", path: "codex" },
      child: { pid: 1234, killed: false },
      startThread: native.startThread, resumeThread: native.resumeThread, runTurn: native.runTurn,
      interruptTurn: vi.fn(async () => {}), respondToPermission: native.respond,
      request: native.request, requestTyped: native.request,
      onNotification: (method: string, handler: (params: unknown) => void) => {
        const listeners = native.listeners.get(method) ?? new Set();
        listeners.add(handler); native.listeners.set(method, listeners);
        return () => listeners.delete(handler);
      },
      dispose: vi.fn(async () => {}),
    };
  }),
}));
vi.mock("../../session-paths", () => ({
  ensureSessionDir: vi.fn(async () => ({ root: "/tmp/s", env: "/tmp/s/env", log: "/tmp/s/log", telemetry: "/tmp/s/tel" })),
  writeSessionMeta: vi.fn(async () => {}), removeSessionDir: vi.fn(async () => {}),
}));

import { remoteToolUpdate } from "../../../../host/agent-updates";
import { CodexAppServerAdapter } from "../app-server-adapter";

const THREAD = "thread-reviewer", CHILD = "thread-child";
const adapters: CodexAppServerAdapter[] = [];
const notify = (method: string, params: unknown) => native.listeners.get(method)?.forEach(handler => handler(params));
/** Who a running turn was told decides, in order. */
const live = () => native.request.mock.calls.filter(([method]) => method === "turn/settings/update").map(([, params]) => params);
const env = (mode: string, model = "gpt-6.1-sol") => ({ OPENAI_MODEL: model, ZEROS_PERMISSION_MODE: mode });
let requirements: object | null, refuses: boolean;

beforeEach(() => {
  native.listeners.clear(); native.respond.mockReset(); native.runTurn.mockReset();
  requirements = null; refuses = false;
  native.startThread.mockReset().mockResolvedValue({ threadId: THREAD, model: "gpt-6.1-sol", raw: {} });
  native.resumeThread.mockReset().mockResolvedValue({ threadId: THREAD, model: "gpt-6.1-sol", raw: {} });
  native.request.mockReset().mockImplementation(async (method: string) => {
    if (method === "configRequirements/read") return { requirements };
    if (method === "config/read") return { config: {} };
    if (method === "model/list" || method === "skills/list") return { data: [] };
    if (method === "turn/settings/update" && refuses) throw Object.assign(new Error("unknown method"), { code: -32600 });
    return {};
  });
});
afterEach(async () => { await Promise.all(adapters.splice(0).map(adapter => adapter.dispose())); });

async function setup(mode = "auto-edit") {
  const updates: Record<string, unknown>[] = [], onPermissionRequest = vi.fn();
  const adapter = new CodexAppServerAdapter({
    projectRoot: "/tmp/proj", mcpServers: [], sessionDirRoot: "/tmp/sessions",
    emit: { onSessionUpdate: (_agent, { update }) => { updates.push(update as never); }, onPermissionRequest, onQuestionRequest: vi.fn(), onAgentStderr: vi.fn(), onAgentExit: vi.fn() },
  });
  adapters.push(adapter);
  const { session: { sessionId } } = await adapter.newSession({ cwd: "/tmp/proj", env: env(mode) });
  const started = (threadId: string, id: string) => notify("turn/started", { threadId, turn: { id, status: "inProgress" } });
  const ended = (threadId: string, id: string) => notify("turn/completed", { threadId, turn: { id, status: "completed" } });
  async function start(id = "turn-1") {
    let accept!: () => void, settle!: (value: unknown) => void;
    native.runTurn.mockImplementationOnce((_params, options) => {
      accept = () => { options.onTurnStarted(id, "inProgress"); started(THREAD, id); };
      return new Promise(done => { settle = done; });
    });
    const result = adapter.prompt({ sessionId, prompt: [{ type: "text", text: "Work" }] });
    await vi.waitFor(() => expect(accept).toBeTypeOf("function"));
    return { accept, reviewer: native.runTurn.mock.calls.at(-1)![0].approvalsReviewer, async finish(status = "completed") {
      ended(THREAD, id);
      settle({ turnId: id, status, raw: {} });
      return result;
    } };
  }
  const review = (of: object, threadId = THREAD) => notify("item/autoApprovalReview/completed", {
    threadId, turnId: "turn-1", reviewId: "review-1", startedAtMs: 1, completedAtMs: 2, targetItemId: "item-1", decisionSource: "agent",
    review: { status: "denied", riskLevel: "high", userAuthorization: "low", rationale: "Too much", ...of },
    action: { type: "command", source: "unifiedExec", command: "echo hi", cwd: "/tmp/proj" },
  });
  return { adapter, sessionId, updates, onPermissionRequest, start, started, ended, review, setMode: (modeId: string) => adapter.setMode({ sessionId, modeId }) };
}
const COULD_NOT = { riskLevel: null, userAuthorization: null, rationale: "Automatic approval review failed: model not found" };

describe("who decides what Codex asks", () => {
  it.each([["ask", "user"], ["auto-edit", "auto_review"], ["full-access", "user"], ["read-only", "user"]])(
    "in %s it is %s, for a new, a continued and a copied thread and for each turn", async (mode, reviewer) => {
      const f = await setup(mode), turn = await f.start();
      expect(native.startThread.mock.calls[0]![0]).toMatchObject({ approvalsReviewer: reviewer });
      expect(turn.reviewer).toBe(reviewer);
      turn.accept();
      await turn.finish();
      const providerBinding = { version: 1, providerId: "codex", kind: "native", resumeId: THREAD } as const;
      await f.adapter.loadSession({ cwd: "/tmp/proj", env: env(mode), providerBinding });
      expect(native.resumeThread.mock.calls[0]![0]).toMatchObject({ approvalsReviewer: reviewer });
      await f.adapter.forkProviderBinding({ cwd: "/tmp/proj", env: env(mode), providerBinding }).catch(() => undefined);
      expect(native.request.mock.calls.find(([method]) => method === "thread/fork")![1]).toMatchObject({ approvalsReviewer: reviewer });
    });

  it("says yes to nothing by itself: whatever Codex still asks is a card", async () => {
    const f = await setup();
    for (const [method, params] of Object.entries({
      "item/commandExecution/requestApproval": { command: "npm test", availableDecisions: ["accept", "cancel"] },
      "item/fileChange/requestApproval": { reason: null, grantRoot: null }, execCommandApproval: { command: ["ls"] }, applyPatchApproval: { fileChanges: {} },
    })) native.boot!.onApprovalRequest({ permissionId: method, rpcRequestId: 1, method, params: { threadId: THREAD, itemId: "i", ...params } });
    expect(native.respond).not.toHaveBeenCalled();
    expect(f.onPermissionRequest).toHaveBeenCalledTimes(4);
    expect(f.onPermissionRequest.mock.calls.some(([, , request]) => "autoResolution" in request)).toBe(false);
  });

  it.each(["before", "after"])("keeps automatic review off a granular parent and its children when switched %s acknowledgement", async when => {
    const f = await setup("full-access"), turn = await f.start();
    if (when === "after") turn.accept();
    await f.setMode("auto-edit");
    if (when === "before") turn.accept();
    f.started(CHILD, "child-1");
    f.ended(CHILD, "child-1");
    await turn.finish();
    f.started(CHILD, "child-2");
    f.started(THREAD, "mailbox");
    f.ended(THREAD, "mailbox");
    f.ended(CHILD, "child-2");
    expect(live()).toEqual([]);
    const next = await f.start("turn-2");
    expect(native.runTurn.mock.calls.at(-1)![0]).toMatchObject({ approvalPolicy: "on-request", approvalsReviewer: "auto_review" });
    next.accept();
    await next.finish();
  });

  it.each([{ allowedApprovalsReviewers: ["auto_review"] }, { autoReview: { requiredOnModels: ["gpt-6.1-sol"] } }])(
    "uses never throughout Full access when automatic review is mandatory (%j)", async policy => {
      requirements = policy;
      const f = await setup("full-access"), turn = await f.start();
      turn.accept();
      await turn.finish();
      await f.adapter.loadSession({ cwd: "/tmp/proj", env: env("full-access"),
        providerBinding: { version: 1, providerId: "codex", kind: "native", resumeId: THREAD } });
      for (const call of [native.startThread, native.resumeThread, native.runTurn])
        expect(call.mock.calls[0][0]).toMatchObject({ approvalsReviewer: "auto_review", approvalPolicy: "never" });
    });

  it("changes in the running turn at once, both ways, and in the turns of its subagents", async () => {
    const f = await setup(), turn = await f.start();
    turn.accept();
    f.started(CHILD, "child-1");
    await f.setMode("ask");
    expect(live()).toEqual([{ threadId: THREAD, turnId: "turn-1", approvalsReviewer: "user" }, { threadId: CHILD, turnId: "child-1", approvalsReviewer: "user" }]);
    // Codex gives a subagent that begins later what its parent's turn began with.
    f.started("thread-later", "later-1");
    await vi.waitFor(() => expect(live()[2]).toEqual({ threadId: "thread-later", turnId: "later-1", approvalsReviewer: "user" }));
    f.ended(CHILD, "child-1");
    f.ended("thread-later", "later-1");
    await f.setMode("auto-edit");
    expect(live().slice(3)).toEqual([{ threadId: THREAD, turnId: "turn-1", approvalsReviewer: "auto_review" }]);
    await turn.finish();
    expect((await f.start("turn-2")).reviewer).toBe("auto_review");
  });

  it("reaches a turn that Codex had not confirmed yet, and tells it nothing where nothing changes", async () => {
    const f = await setup(), turn = await f.start();
    await f.setMode("full-access");
    await f.setMode("ask");
    expect(live()).toEqual([]);
    turn.accept();
    await vi.waitFor(() => expect(live()).toEqual([{ threadId: THREAD, turnId: "turn-1", approvalsReviewer: "user" }]));
    await f.setMode("full-access");
    await f.setMode("read-only");
    expect(live()).toHaveLength(1);
    await turn.finish();
    const next = await f.start("turn-2");
    next.accept();
    f.started(CHILD, "child-2");
    // The next turn began with the person. A subagent kept from before may not have.
    await vi.waitFor(() => expect(live().slice(1)).toEqual([{ threadId: CHILD, turnId: "child-2", approvalsReviewer: "user" }]));
    f.ended(CHILD, "child-2");
    await next.finish();
  });

  it("keeps the old mode, and says so, when Codex won't let the person decide in the running turn", async () => {
    const f = await setup(), turn = await f.start();
    turn.accept();
    refuses = true;
    await expect(f.setMode("ask")).rejects.toThrow(/Stop it, or try again/);
    expect(f.updates.filter(update => update.sessionUpdate === "current_mode_update").at(-1)).toMatchObject({ currentModeId: "auto-edit" });
    await turn.finish();
    refuses = false;
    await f.setMode("ask");
    const next = await f.start("turn-2");
    expect(next.reviewer).toBe("user");
    next.accept();
    // The other way round the person is asked until the turn ends.
    refuses = true;
    await f.setMode("auto-edit");
    await next.finish();
    expect((await f.start("turn-3")).reviewer).toBe("auto_review");
  });

  it.each([["failed", COULD_NOT], ["was too slow", { ...COULD_NOT, status: "timedOut" }]])(
    "asks the person from then on when a check %s, until the mode or the model changes", async (_case, outcome) => {
      const f = await setup(), turn = await f.start();
      turn.accept();
      f.review(outcome);
      await vi.waitFor(() => expect(live()).toEqual([{ threadId: THREAD, turnId: "turn-1", approvalsReviewer: "user" }]));
      f.review(outcome, CHILD);
      expect(f.updates.filter(update => update.code === "review_unavailable")).toEqual([expect.objectContaining({ message: "Codex couldn't run its own safety check, so it asks you instead." })]);
      await turn.finish();
      const next = await f.start("turn-2");
      expect(next.reviewer).toBe("user");
      next.accept();
      await next.finish();
      await f.adapter.updateConfig({ sessionId: f.sessionId, env: env("auto-edit") });
      await f.setMode("auto-edit");
      expect((await f.start("turn-3").then(async again => { again.accept(); await again.finish(); return again; })).reviewer).toBe("user");
      await f.adapter.updateConfig({ sessionId: f.sessionId, env: env("auto-edit", "gpt-6.2-sol") });
      expect((await f.start("turn-4")).reviewer).toBe("auto_review");
    });

  it("asks the person from then on when a subagent's check fails", async () => {
    const f = await setup(), turn = await f.start();
    turn.accept();
    f.started(CHILD, "child-1");
    f.review(COULD_NOT, CHILD);
    await vi.waitFor(() => expect(live().map(sent => sent.threadId)).toEqual([THREAD, CHILD]));
    f.ended(CHILD, "child-1");
    await turn.finish();
  });

  it("leaves the checker in place after its own no", async () => {
    const f = await setup(), turn = await f.start();
    turn.accept();
    f.review({});
    f.review({ status: "aborted", riskLevel: null });
    await turn.finish();
    expect(live()).toEqual([]);
    expect((await f.start("turn-2")).reviewer).toBe("auto_review");
  });

  it("leaves it to the checker where the organization demands that", async () => {
    requirements = { allowedApprovalsReviewers: ["auto_review"] };
    const f = await setup(), turn = await f.start();
    turn.accept();
    f.review(COULD_NOT);
    await f.setMode("ask");
    expect(live()).toEqual([]);
    expect(f.updates.some(update => update.code === "review_unavailable")).toBe(false);
  });

  it("says that Codex stopped by itself after several refusals, not that the person did", async () => {
    const f = await setup(), refused = await f.start();
    refused.accept();
    f.review({});
    expect(await refused.finish("cancelled")).toMatchObject({ stopReason: "refusal", response: { stopReason: "refusal" } });
    expect(f.updates.filter(update => update.code === "review_refusals")).toHaveLength(1);
    const stopped = await f.start("turn-2");
    stopped.accept();
    expect(await stopped.finish("cancelled")).toMatchObject({ stopReason: "cancelled" });
    expect(f.updates.filter(update => update.code === "review_refusals")).toHaveLength(1);
  });

  it.each([
    [{ status: "approved", riskLevel: "low", rationale: "Only the notes" }, "Allowed: Only the notes"],
    [{ rationale: "It leaves the workspace" }, "Not allowed: It leaves the workspace"],
    [COULD_NOT, "Not checked, so not allowed: Automatic approval review failed: model not found"],
    [{ status: "timedOut", riskLevel: null, rationale: null }, "Not checked, so not allowed"],
  ])("a chat on another computer gets the row with the reason: %j", async (outcome, text) => {
    const f = await setup(), turn = await f.start();
    turn.accept();
    f.review(outcome);
    const row = f.updates.find(update => update.title === "Safety review")!;
    expect(remoteToolUpdate(row as never, { checkout: "/tmp/proj", home: "/home/person" }))
      .toEqual({ sessionUpdate: "tool_call", toolCallId: row.toolCallId, title: "Safety review", kind: "other", status: "completed", content: [{ type: "text", text }] });
    await turn.finish();
  });
});
