import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cloudScopedId, cloudWorkspaceKey, isCloudWorkspace } from "../../../platform/bridge/cloud-workspace-key";
import * as wire from "../../../platform/bridge/cloud-runtime-wire";
import { buildQuestionStamp } from "@zeros/protocol/agent-messages";
import { readParkedCloudPlan } from "../cloud-plan-review";
import { deliverOptionalAnswer } from "../optional-answer-delivery";
import { externalUrlsForQuestionResponse } from "../question-external-actions";
import { CLOUD_ANSWER_RECEIPTS_FEATURE } from "@zeros/protocol/cloud-v2-prompts";
import { remoteGuardGlobals } from "./remote-guard-harness";

// Run the production callbacks with transport/telemetry replaced. In particular,
// do not manufacture a reply shape that the composer never actually sends.
const source = ts.createSourceFile("provider.tsx", readFileSync(new URL("../sessions-provider.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const callbacks: Record<string, string> = {};
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && ["answerCloudInteraction", "respondToPermission", "respondToQuestion"].includes(node.name.getText(source)) && node.initializer && ts.isCallExpression(node.initializer))
    callbacks[node.name.getText(source)] = node.initializer.arguments[0].getText(source);
  if (ts.isFunctionDeclaration(node) && node.name?.text === "questionFallbackPrompt") callbacks.questionFallbackPrompt = node.getText(source);
  ts.forEachChild(node, visit);
}
visit(source);
/** What the permission card in the chat calls with an answer. */
const chatSource = ts.createSourceFile("chat.tsx", readFileSync(new URL("../agent-chat.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let answerFromCard = "";
(function find(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(chatSource) === "respondToVisiblePermission" && node.initializer && ts.isCallExpression(node.initializer))
    answerFromCard = node.initializer.arguments[0]!.getText(chatSource);
  ts.forEachChild(node, find);
})(chatSource);
const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
const chatId = cloudScopedId(target, "chat"), executionId = cloudScopedId(target, "native-execution");
const noted = { outcome: { outcome: "answered", answers: [{ questionId: "connect", selectedOptionIds: ["pg"], freeText: "only for new tables" }] } };

const database = { toolCallId: "ask", questions: [{ id: "connect", prompt: "Database?", options: [{ id: "pg", label: "Postgres" }], allowOther: true }] };
function harness(cloud = true, receipts = true) {
  const request = { sessionId: cloud ? cloudScopedId(target, "conversation:chat") : "local-session", executionId: cloud ? executionId : undefined,
    nativeRequestId: "native-question", blocking: true, expiresAt: Date.now() + 90_000,
    questions: [{ id: "connect", options: [{ id: "sign-in", externalAction: { kind: "open-url", url: "https://example.test/sign-in" } }] }],
    options: [{ optionId: "approve-plan", kind: "allow_once" }] };
  const slot = { cwd: cloud ? cloudWorkspaceKey(target) : "/local/organization/repo", agentId: "claude", sessionId: request.sessionId,
    status: "streaming", messages: [], pendingPermission: { permissionId: "permission", request }, pendingPermissions: [], pendingQuestions: [{ questionId: "question", request }] };
  const queued: { bubbleId: string }[] = [], steer = vi.fn(async () => true);
  const send = vi.fn(), cancel = vi.fn(async () => {}), prompt = vi.fn(async () => { queued.push({ bubbleId: "answer" }); });
  const requestAnswer = vi.fn(async (reply: { type: string }, _timeout: number) => ({
    type: "WORKSPACE_RESPONSE", op: reply.type, result: { accepted: true },
  }));
  const error = vi.fn();
  const shellOpenUrl = vi.fn(async () => {});
  const trackAgentQuestionAnswered = vi.fn();
  const store = { sessions: { [chatId]: slot }, patchSession: (_id: string, patch: object) => Object.assign(slot, patch), settlePendingPermission: vi.fn(), stampQuestionAnswer: vi.fn() };
  const context: Record<string, unknown> = { ...wire, isCloudWorkspace, CLOUD_ANSWER_RECEIPTS_FEATURE,
    bridge: { send, request: requestAnswer, supportsEngineCapability: (feature: string, cwd: string) =>
      receipts && feature === CLOUD_ANSWER_RECEIPTS_FEATURE && cwd === cloudWorkspaceKey(target) }, getStore: () => store,
    cloudCatalogGeneration: () => 1, cloudAnswersRef: { current: new Set() }, readParkedCloudPlan,
    Date, setTimeout, clearTimeout, ANSWER_ACK_TIMEOUT_MS: 10_000, answerAcksRef: { current: new Map() }, retriedAnswersRef: { current: new Set() },
    promptActivityRef: { current: new Map() }, trackAgentPermissionDecided: vi.fn(), trackAgentQuestionAnswered, externalUrlsForQuestionResponse, shellOpenUrl,
    toast: { error, warning: vi.fn() }, cancel, sendPromptRef: { current: prompt }, deliverOptionalAnswer, drainNextQueued: vi.fn(),
    steerQueuedRef: { current: steer }, sendQueueRef: { current: { get: () => queued } }, buildQuestionStamp };
  Object.assign(context, remoteGuardGlobals(context, (id: string) => error(wire.REMOTE_UNAVAILABLE_MESSAGE, { id })));
  for (const [name, callback] of Object.entries(callbacks)) vm.runInNewContext(ts.transpileModule(`globalThis.${name} = ${callback}`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
  return { store, slot, send, steer, requestAnswer, error, cancel, prompt, trackAgentQuestionAnswered, shellOpenUrl,
    permission: context.respondToPermission as (id: string, answer: unknown, onAccepted?: () => void, permissionId?: string) => void,
    question: context.respondToQuestion as (id: string, answer: unknown, options?: { questionId?: string }) => void };
}
afterEach(() => vi.useRealTimers());
it.each([true, false])("sends an answer to an optional question into the turn without Send now (cloud %s)", async cloud => {
  const f = harness(cloud);
  f.slot.pendingQuestions[0]!.request.blocking = false;
  f.question(chatId, { outcome: { outcome: "answered", answers: [] } });
  await vi.waitFor(() => expect(cloud ? f.requestAnswer : f.steer).toHaveBeenCalled());
  if (cloud) expect(f.steer).not.toHaveBeenCalled();
  else expect(f.steer).toHaveBeenCalledExactlyOnceWith(chatId, "answer", false, undefined, false);
});
it.each([true, false])("leaves the request open that stands first when the answer to the one before comes (cloud %s)", cloud => {
  const f = harness(cloud), yes = { outcome: { outcome: "selected", optionId: "approve-plan" } };
  const drawn = f.slot.pendingPermission;
  const card = (shown: typeof drawn) => vm.runInNewContext(ts.transpileModule(`(${answerFromCard})`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, {
    nativePermissionCardActive: false, nativeConfirmation: null,
    session: { pendingPermission: shown, respondToPermission: (...args: [unknown, undefined, string]) => f.permission(chatId, ...args) },
  }) as (answer: unknown) => void;
  const answer = card(drawn);
  const next = f.slot.pendingPermission = { ...drawn, permissionId: "next" };
  answer(yes);
  expect(f.send).not.toHaveBeenCalled();
  expect(f.requestAnswer).not.toHaveBeenCalled();
  expect(f.slot.pendingPermission).toBe(next);
  expect(f.store.settlePendingPermission).not.toHaveBeenCalled();
  card(next)(yes);
  expect(cloud ? f.requestAnswer.mock.calls[0]![0] : f.send.mock.calls[0]![0]).toMatchObject({ permissionId: "next" });
});
describe("production cloud decision replies", () => {
  it("settles a permission for the owning chat and execution only after a durable receipt", async () => {
    const f = harness();
    const onAccepted = vi.fn();
    f.permission(chatId, { outcome: { outcome: "selected", optionId: "approve-plan" } }, onAccepted);
    expect(f.requestAnswer).toHaveBeenCalledWith(expect.objectContaining({
      type: "AGENT_PERMISSION_RESPONSE", chatId, executionId, permissionId: "permission",
    }), 10_000);
    expect(f.send).not.toHaveBeenCalled();
    expect(f.store.settlePendingPermission).not.toHaveBeenCalled();
    expect(onAccepted).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(onAccepted).toHaveBeenCalledOnce());
    expect(f.store.settlePendingPermission).toHaveBeenCalledWith(chatId, "permission");
  });
  it("refuses remote permission and question answers before any dispatch or settlement", () => {
    const f = harness(false);
    f.slot.cwd = "remote://44444444-4444-4444-8444-444444444444/55555555-5555-4555-8555-555555555555";
    const onAccepted = vi.fn();
    f.permission(chatId, { outcome: { outcome: "selected", optionId: "approve-plan" } }, onAccepted);
    f.question(chatId, signIn);
    expect(f.send).not.toHaveBeenCalled();
    expect(f.requestAnswer).not.toHaveBeenCalled();
    expect(f.store.settlePendingPermission).not.toHaveBeenCalled();
    expect(onAccepted).not.toHaveBeenCalled();
    expect(f.slot.pendingQuestions.map(item => item.questionId)).toEqual(["question"]);
    expect(f.shellOpenUrl).not.toHaveBeenCalled();
    expect(f.prompt).not.toHaveBeenCalled();
    expect(f.error).toHaveBeenCalledTimes(2);
    expect(f.error).toHaveBeenCalledWith(wire.REMOTE_UNAVAILABLE_MESSAGE, { id: chatId });
  });
  it("keeps an undelivered Local approval available to try again", () => {
    const f = harness(false), accepted = vi.fn();
    const answer = { outcome: { outcome: "selected", optionId: "approve-plan" } };
    f.send.mockReturnValueOnce(false).mockReturnValueOnce(true);
    f.permission(chatId, answer, accepted);
    expect(f.store.settlePendingPermission).not.toHaveBeenCalled();
    expect(accepted).not.toHaveBeenCalled();
    f.permission(chatId, answer, accepted);
    expect(accepted).toHaveBeenCalledOnce();
    expect(f.send).toHaveBeenCalledTimes(2);
  });
  it.each([true, false])("answers only the request the answer was given to (cloud %s)", cloud => {
    const f = harness(cloud), accepted = vi.fn(), allow = { outcome: { outcome: "selected", optionId: "approve-plan" } };
    // The one on the card is gone, and another one stands in its place.
    f.permission(chatId, allow, accepted, "the one before");
    f.question(chatId, signIn, { questionId: "the one before" });
    expect([f.send, f.requestAnswer, f.store.settlePendingPermission, accepted, f.shellOpenUrl, f.prompt].map(call => call.mock.calls.length)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(f.slot.pendingQuestions.map(item => item.questionId)).toEqual(["question"]);
    f.permission(chatId, allow, accepted, "permission");
    f.question(chatId, signIn, { questionId: "question" });
    expect((cloud ? f.requestAnswer : f.send).mock.calls.map(([reply]) => (reply as { type: string }).type)).toEqual(["AGENT_PERMISSION_RESPONSE", "AGENT_QUESTION_RESPONSE"]);
  });
  it("keeps Local replies unchanged", () => {
    const f = harness(false), response = { outcome: { outcome: "cancelled" } }; f.permission(chatId, response);
    expect(f.send).toHaveBeenCalledWith({ type: "AGENT_PERMISSION_RESPONSE", permissionId: "permission", response });
  });
  const signIn = { outcome: { outcome: "answered", answers: [{ questionId: "connect", selectedOptionIds: ["sign-in"] }] } };
  it("sends and settles against an older Cloud worker without waiting for a receipt", () => {
    const f = harness(true, false), exitPlanMode = vi.fn();
    f.permission(chatId, { outcome: { outcome: "selected", optionId: "approve-plan" } }, exitPlanMode);
    f.question(chatId, signIn);
    expect(f.requestAnswer).not.toHaveBeenCalled();
    expect(f.send).toHaveBeenNthCalledWith(1, expect.objectContaining({ type: "AGENT_PERMISSION_RESPONSE", chatId, executionId }));
    expect(f.send).toHaveBeenNthCalledWith(2, expect.objectContaining({ type: "AGENT_QUESTION_RESPONSE", chatId, executionId }));
    expect(exitPlanMode).toHaveBeenCalledOnce();
    expect(f.store.settlePendingPermission).toHaveBeenCalledWith(chatId, "permission");
    expect(f.slot.pendingQuestions).toEqual([]);
    expect(f.trackAgentQuestionAnswered).toHaveBeenCalledOnce();
    expect(f.shellOpenUrl).toHaveBeenCalledExactlyOnceWith("https://example.test/sign-in");
  });
  it("opens a Cloud question's selected sign-in page before awaiting the new worker's receipt", async () => {
    const f = harness();
    f.question(chatId, signIn);
    expect(f.shellOpenUrl).toHaveBeenCalledExactlyOnceWith("https://example.test/sign-in");
    expect(f.trackAgentQuestionAnswered).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(f.trackAgentQuestionAnswered).toHaveBeenCalledOnce());
  });
  it.each([noted, { outcome: { outcome: "dismissed" } }])("keeps a Cloud question after a timeout and retries the same $outcome.outcome response", async answer => {
    vi.useFakeTimers();
    const f = harness();
    f.requestAnswer.mockImplementationOnce((_reply, timeout) => new Promise((_, reject) => {
      setTimeout(() => reject(new Error("timed out")), timeout);
    }));
    Object.assign(f.slot.pendingQuestions[0]!.request, database);
    f.question(chatId, answer);
    f.question(chatId, answer);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.requestAnswer).toHaveBeenCalledOnce();
    expect(f.error).toHaveBeenCalledOnce();
    expect(f.slot.pendingQuestions.map(item => item.questionId)).toEqual(["question"]);
    expect(f.trackAgentQuestionAnswered).not.toHaveBeenCalled();

    f.question(chatId, answer);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.requestAnswer).toHaveBeenCalledTimes(2);
    for (const [reply] of f.requestAnswer.mock.calls) expect(reply).toMatchObject({
      type: "AGENT_QUESTION_RESPONSE", chatId, executionId, questionId: "question", nativeRequestId: "native-question", response: answer,
    });
    expect(f.trackAgentQuestionAnswered).toHaveBeenCalledOnce();
    expect(f.cancel).not.toHaveBeenCalled();
    expect(f.prompt).not.toHaveBeenCalled();
  });
  it("ignores a failed Cloud answer receipt after the view switches execution", async () => {
    const f = harness();
    f.requestAnswer.mockResolvedValueOnce({ type: "WORKSPACE_RESPONSE", op: "AGENT_QUESTION_RESPONSE", result: { accepted: false } });
    f.question(chatId, { outcome: { outcome: "dismissed" } });
    f.store.sessions[chatId] = { ...f.slot, sessionId: "new-view-execution" };
    await Promise.resolve();
    expect(f.requestAnswer).toHaveBeenCalledOnce();
    expect(f.error).not.toHaveBeenCalled();
    expect(f.trackAgentQuestionAnswered).not.toHaveBeenCalled();
    expect(f.cancel).not.toHaveBeenCalled();
    expect(f.prompt).not.toHaveBeenCalled();
  });
});

it.each([true, false])("keeps both parts on a refused send, then queues the optional answer once (cloud %s)", cloud => {
  vi.useFakeTimers();
  const f = harness(cloud, false);
  Object.assign(f.slot.pendingQuestions[0]!.request, database, { blocking: false });
  f.send.mockReturnValueOnce(false).mockReturnValueOnce(true);
  f.question(chatId, noted);
  expect(f.error).toHaveBeenCalledOnce();
  expect(f.slot.pendingQuestions).toHaveLength(1);
  expect(f.prompt).not.toHaveBeenCalled();
  f.question(chatId, noted);
  expect(f.send.mock.calls.map(([frame]) => frame.response)).toEqual([noted, noted]);
  expect(f.prompt).toHaveBeenCalledExactlyOnceWith(chatId, "Answering your question(s):\n- Database? → Postgres, only for new tables");
  expect(f.store.stampQuestionAnswer).toHaveBeenCalledWith(chatId, "ask", expect.objectContaining({ summary: "Postgres, only for new tables" }));
});
