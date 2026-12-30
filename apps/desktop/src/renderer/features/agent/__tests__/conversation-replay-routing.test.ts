import { checkPromptTurn, requestLocalPrompt } from "../local-prompt-recovery";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { afterEach, expect, it, vi } from "vitest";
import { CONVERSATION_REPLAY_CAPABILITY, synthesizeReplayPrompt } from "@zeros/protocol/conversation-replay";
import { sameProviderBinding } from "@zeros/protocol/identities";
import { isCloudWorkspace } from "../../../platform/bridge/cloud-workspace-key";
import { withoutQueueSkillMetadata } from "../composer-editor/segments";
import { sessionOptionsBlockSend } from "../session-config-options";

// Exercise the real dispatch callback at the transport boundary, including the
// capability fallback, rather than duplicating its ownership predicate here.
const ast = ts.createSourceFile("sessions-provider.tsx", readFileSync(new URL("../sessions-provider.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let source = "";
(function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(ast) === "runPrompt") source = node.initializer!.getText(ast);
  ts.forEachChild(node, visit);
})(ast);
const code = ts.transpileModule(`globalThis.runPrompt = ${source}`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

afterEach(() => vi.useRealTimers());

it.each([
  { cwd: "/personal/repo", capable: true, replay: false },
  { cwd: "/organization/repo", capable: true, replay: false },
  { cwd: "/personal/repo", capable: false, replay: true },
  { cwd: "/organization/repo", capable: undefined, replay: true },
  { cwd: "/personal/repo", capable: true, replay: false, local: true },
  { cwd: "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222", capable: true, replay: true },
])("routes retained history for $cwd with engine capability $capable", async ({ cwd, capable, replay, local }) => {
  vi.useFakeTimers();
  const userMessage = { id: "next", kind: "text", role: "user", text: "Next task", createdAt: 2 };
  const current = { cwd, agentId: "codex", sessionId: "execution", pendingPermissions: [], pendingQuestions: [], providerBinding: null, needsConversationReplay: true,
    messages: [{ ...userMessage, id: "previous", text: "Retained instructions", createdAt: 1 }, userMessage] };
  const store = { sessions: { chat: current }, patchSession: vi.fn() };
  const request = vi.fn(async (_message: unknown) => ({ type: "AGENT_PROMPT_COMPLETE", stopReason: "end_turn" }));
  const bridge = { request, ...(local ? { executionIdentity: { kind: "local" } } : {}),
    ...(capable === undefined ? {} : { supportsEngineCapability: vi.fn(() => capable) }) };
  const context: Record<string, unknown> = {
    current, userMessage, bridge, chatId: "chat", promptId: "prompt", pendingAuth: [], requestExecutionId: null,
    bubble: { displayText: "/review draft", segments: [
      { type: "text", text: "/review", editorSkill: { name: "review", path: "/repo/skills/review/SKILL.md" } },
      { type: "text", text: " draft" },
    ] },
    getStore: () => store, useSessionsStore: { subscribe: () => () => {} }, synthesizeReplayPrompt, sameProviderBinding, isCloudWorkspace, CONVERSATION_REPLAY_CAPABILITY,
    withoutQueueSkillMetadata, sessionOptionsBlockSend,
    localBackgroundOverride: true,
    promptAbortRef: { current: new Map() }, promptActivityRef: { current: new Map() },
    promptBackgroundIdleRef: { current: new Map() }, AbortController, DOMException,
    promptRetryCount: 0, ownsPromptTurn: () => true, stoppedByUser: () => false, awaitComposerMode: () => null,
    requestLocalPrompt: async (_bridge: unknown, message: unknown) => request(message),
    performance, setTimeout, clearTimeout, PROMPT_INACTIVITY_TIMEOUT_MS: 1000, PROMPT_ABSOLUTE_TIMEOUT_MS: 2000,
  };
  vm.runInNewContext(code, context);
  const runPrompt = context.runPrompt as (execution: string, prompt: unknown[]) => Promise<unknown>;
  await runPrompt("execution", [{ type: "text", text: "Next task" }]);
  const sent = request.mock.calls[0][0] as { prompt: unknown[]; localBackgroundOverride?: true };
  if (local) expect(sent.localBackgroundOverride).toBe(true);
  else expect(sent).not.toHaveProperty("localBackgroundOverride");
  expect(sent.prompt).toHaveLength(replay ? 2 : 1);
  expect(JSON.stringify(sent.prompt).includes("Retained instructions")).toBe(replay);
  expect(sent.prompt.at(-1)).toEqual({ type: "text", text: "Next task" });
  expect(sent).toMatchObject({ bubble: { segments: [{ type: "text", text: "/review" }, { type: "text", text: " draft" }] } });
  expect(JSON.stringify(sent)).not.toContain("editorSkill");
  expect(JSON.stringify(sent)).not.toContain("/repo/skills/review/SKILL.md");
  expect(vi.getTimerCount()).toBe(0);
});

const minute = 60_000;
function longRun(route: "local" | "cloud" | "remote" = "local", status = "connected") {
  vi.useFakeTimers();
  const cwd = route === "cloud" ? "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222" : "/repo";
  const current = { cwd, agentId: "codex", sessionId: "run", pendingPermissions: [] as object[], pendingQuestions: [] };
  const store = { sessions: { chat: current }, patchSession: vi.fn() };
  const read = vi.fn(async () => ({ chatId: "chat", turnId: "msg", status: "completed", stopReason: "end_turn" }));
  const request = vi.fn(async (msg: { type: string }) => msg.type === "AGENT_PROMPT" ? new Promise<never>(() => {})
    : { type: "WORKSPACE_RESPONSE", result: { turn: await read() } });
  const bridge = { request, status, executionIdentity: { kind: route }, on: () => () => {}, onStatusChange: () => () => {} };
  let update = () => {};
  const activity = new Map<string, () => void>();
  const context = {
    current, userMessage: { id: "msg", createdAt: 1 }, bridge, chatId: "chat", promptId: "prompt", pendingAuth: [], requestExecutionId: null,
    bubble: undefined, withoutQueueSkillMetadata, getStore: () => store, isCloudWorkspace, CONVERSATION_REPLAY_CAPABILITY, sessionOptionsBlockSend,
    useSessionsStore: { subscribe(listener: () => void) { update = listener; return () => { update = () => {}; }; } },
    localBackgroundOverride: false, promptAbortRef: { current: new Map() }, promptActivityRef: { current: activity },
    promptBackgroundIdleRef: { current: new Map() }, AbortController, DOMException, Date, performance, requestLocalPrompt, checkPromptTurn,
    promptRetryCount: 0, ownsPromptTurn: () => true, stoppedByUser: () => false, awaitComposerMode: () => null,
    promptInactivityError: () => new Error("timeout"), setTimeout, clearTimeout,
    PROMPT_INACTIVITY_TIMEOUT_MS: 30 * minute, PROMPT_ABSOLUTE_TIMEOUT_MS: 360 * minute,
  };
  vm.runInNewContext(code, context);
  const run = (context as unknown as { runPrompt(id: string, prompt: unknown[]): Promise<unknown> }).runPrompt;
  const done = vi.fn();
  const result = run("run", []).then(done, done);
  return { done, read, request, result, store,
    cards(count: number) { current.pendingPermissions = Array(count).fill({}); update(); },
    async work(minutes: number) {
      for (let i = 0; i < minutes; i += 20) {
        activity.get("chat")?.();
        await vi.advanceTimersByTimeAsync(Math.min(20, minutes - i) * minute);
      }
    },
  };
}

it("pauses the quiet clock for two hours until the last approval closes", async () => {
  const t = longRun();
  t.cards(2);
  await vi.advanceTimersByTimeAsync(120 * minute);
  t.cards(1);
  await vi.advanceTimersByTimeAsync(30 * minute);
  t.cards(0);
  await vi.advanceTimersByTimeAsync(30 * minute - 1);
  expect(t.done).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await t.result;
  expect(t.done).toHaveBeenCalledWith(new Error("timeout"));
});

it("excludes two hours awaiting approval from six hours, then checks the exact turn hourly", async () => {
  const t = longRun();
  t.read.mockResolvedValueOnce({ chatId: "chat", turnId: "msg", status: "running", stopReason: "" });
  await t.work(359);
  vi.setSystemTime(Date.now() - 8 * 60 * minute);
  t.cards(1);
  await t.work(120);
  expect(t.done).not.toHaveBeenCalled();
  expect(t.read).not.toHaveBeenCalled();
  t.cards(0);
  await t.work(60);
  expect(t.read).toHaveBeenCalledOnce();
  expect(t.done).not.toHaveBeenCalled();
  await t.work(1);
  expect(t.read).toHaveBeenCalledTimes(2);
  await t.result;
  expect(t.done).toHaveBeenCalledWith(expect.objectContaining({ type: "AGENT_PROMPT_COMPLETE", stopReason: "end_turn" }));
  expect(t.store.patchSession).toHaveBeenCalledWith("chat", { transcriptDirty: true });
  expect(t.request.mock.calls.map(([msg]) => msg.type)).toEqual(["AGENT_PROMPT", "WORKSPACE_REQUEST", "WORKSPACE_REQUEST"]);
  expect(t.request.mock.calls[1][0]).toMatchObject({ op: "turns.get", params: { chatId: "chat", turnId: "msg" } });
  expect(vi.getTimerCount()).toBe(0);
});

it("fails at six hours only after an unanswered engine check", async () => {
  const t = longRun();
  t.read.mockRejectedValueOnce(new Error("offline"));
  await t.work(360);
  expect(t.read).toHaveBeenCalledOnce();
  await t.result;
  expect(t.done).toHaveBeenCalledWith(new Error("timeout"));
});

it("checks the older Cloud request on its open connection and leaves its approval clock alone", async () => {
  const t = longRun("cloud");
  t.cards(1);
  await t.work(360);
  expect(t.read).toHaveBeenCalledOnce();
  await t.result;
  expect(t.done).toHaveBeenCalledWith(expect.objectContaining({ type: "AGENT_PROMPT_COMPLETE" }));
});

it.each([["cloud", "disconnected"], ["remote", "connected"]] as const)("never dials a %s machine to check a turn", async (route, status) => {
  const t = longRun(route, status);
  await t.work(360);
  await t.result;
  expect(t.read).not.toHaveBeenCalled();
  expect(t.done).toHaveBeenCalledWith(new Error("timeout"));
});
