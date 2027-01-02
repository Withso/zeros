import { cp, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CloudV2ControlFrameSchema } from "@zeros/protocol/cloud-v2-relay";
import type { QuestionRequest } from "@zeros/protocol/agent-events";
import type { BridgeMessage } from "@zeros/protocol/messages";
import { answerMcpElicitation, buildMcpElicitationQuestion } from "@zeros/protocol/mcp-elicitation";
import { CloudWorker } from "../worker";
import type { Agents } from "../agents";
import { HistoryMirror } from "../sessions/history-mirror";
import { SessionStore } from "../sessions/session-store";
import { CLOUD_INPUT_TIMEOUT_MS } from "../drivers/shared/native-input";
import { CLIENT_A, CLIENT_B, FakeDriver, FakeRelay, browserFrame, config, WORKSPACE_KEY } from "./worker-fixtures";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); vi.restoreAllMocks(); vi.useRealTimers(); });
const until = (read: () => unknown) => expect.poll(read, { timeout: 2000, interval: 5 });

const resultConfig = { ...config, agentInteractions: 1, interactionResults: 1 };
const resultOpen = { t: "open", clientId: CLIENT_A, interactionResults: true };
it("negotiates interaction results on configuration and on each socket separately", () => {
  expect(CloudV2ControlFrameSchema.safeParse(resultConfig).success).toBe(true);
  expect(CloudV2ControlFrameSchema.safeParse(resultOpen).success).toBe(true);
});

async function fixture(enabled = true, results = false) {
  const directory = await mkdtemp(join(tmpdir(), "zeros-input-")), relay = new FakeRelay(), driver = new FakeDriver();
  let nextDriver = driver;
  const worker = new CloudWorker({ directory, transport: relay, prepareCheckout: async () => {}, drivers: { codex: () => nextDriver } });
  cleanups.push(async () => { await worker.dispose(); await rm(directory, { recursive: true, force: true }); });
  worker.start();
  // Exercise settlement even on the released parser, which only accepts the original frames.
  await relay.receive(results && CloudV2ControlFrameSchema.safeParse(resultConfig).success ? resultConfig : { ...config, ...(enabled ? { agentInteractions: 1 } : {}) });
  await relay.receive(results && CloudV2ControlFrameSchema.safeParse(resultOpen).success ? resultOpen : { t: "open", clientId: CLIENT_A });
  const opening = browserFrame("AGENT_NEW_SESSION", { agentId: "codex", chatId: "chat", cwd: config.workspace.checkoutPath });
  await relay.request(CLIENT_A, opening);
  const created = relay.response(opening.id) as Extract<BridgeMessage, { type: "AGENT_SESSION_CREATED" }>;
  const executionId = created.session.sessionId;
  await relay.request(CLIENT_A, browserFrame("AGENT_PROMPT", { agentId: "codex", chatId: "chat", sessionId: executionId,
    executionId, userMessageId: "prompt", prompt: [{ type: "text", text: "ask me" }] }));
  await until(() => driver.prompts.length).toBe(1);
  const request: QuestionRequest = { sessionId: executionId, questionId: "question", nativeRequestId: "native-question", toolCallId: "ask-tool",
    source: "native_rpc", blocking: true, questions: [{ id: "route", prompt: "Choose a route", options: [{ id: "A", label: "A" }], allowOther: true }] };
  const history = async () => {
    const folder = join(directory, "sessions"), name = (await readdir(folder)).find(name => name.endsWith(".json"))!;
    return JSON.parse(await readFile(join(folder, name), "utf8"));
  };
  const answer = (fields: Record<string, unknown> = {}) => relay.request(CLIENT_A, browserFrame("AGENT_QUESTION_RESPONSE", {
    chatId: "chat", executionId, questionId: request.questionId, response: { outcome: { outcome: "answered", answers: [{ questionId: "route", selectedOptionIds: ["A"] }] } }, ...fields,
  }));
  return { directory, relay, driver, worker, executionId, created, request, history, answer,
    replaceDriver: () => (nextDriver = new FakeDriver()) };
}

const form = (properties: Record<string, unknown>, fieldHints = true) => buildMcpElicitationQuestion({
  sessionId: "session", questionId: "q", nativeRequestId: "native", toolCallId: "tool", fieldHints,
  request: { mode: "form", requestedSchema: { type: "object", properties } },
});

const delivered = (f: Awaited<ReturnType<typeof fixture>>, client: string) =>
  f.relay.bridge("AGENT_QUESTION_REQUEST").filter(r => r.clientId === "*" || r.clientId === client)
    .flatMap(r => r.frame.type === "AGENT_QUESTION_REQUEST" ? [r.frame.request] : []);

it.each([false, true])("delivers and replays the original form on released devices and hints on opted-in devices (time %s)", async time => {
  const f = await fixture();
  await f.relay.receive({ t: "open", clientId: CLIENT_B, mcpFormFields: true });
  const fields = {
    date: { type: "string", format: "date" }, at: { type: "string", format: "date-time" },
    email: { type: "string", format: "email", minLength: 4, maxLength: 80 },
    count: { type: "integer", minimum: 0, maximum: 10 }, cost: { type: "number", minimum: -1.5, maximum: 2 },
    ...(time ? { clock: { type: "string", format: "time" } } : {}),
  };
  const request = form(fields), original = form(fields, false);
  const pending = f.driver.opened!.onQuestion!(request);
  for (const id of [CLIENT_A, CLIENT_B]) await until(() => delivered(f, id).length).toBeGreaterThan(0);
  const check = () => {
    const released = delivered(f, CLIENT_A).at(-1)!;
    expect(released.questions).toEqual(original.questions);
    expect(released.mcpForm).toEqual(original.mcpForm);
    expect(delivered(f, CLIENT_B).at(-1)?.questions).toMatchObject(Object.values(fields).map(field => ({ mcpField: field })));
  };
  check();
  for (const id of [CLIENT_A, CLIENT_B]) {
    const before = delivered(f, id).length;
    await f.relay.request(id, browserFrame("AGENT_LOAD_SESSION", { chatId: "chat", agentId: "codex", sessionId: f.executionId,
      executionId: f.executionId, cwd: config.workspace.checkoutPath }));
    expect(delivered(f, id)).toHaveLength(before + 1);
  }
  check();
  const inputs = (await f.history()).rows.map((row: { payload: string }) => JSON.parse(row.payload).rawInput?.questions).filter(Boolean);
  expect(inputs).toEqual([original.questions.map(q => ({ ...q, question: q.prompt }))]);
  await f.answer({ questionId: request.questionId, response: { outcome: { outcome: "declined" } } });
  await pending;
  f.driver.complete();
});

it("accepts a released device's cancel-only choice for an optional time field and replays its receipt", async () => {
  const f = await fixture();
  const fields = { clock: { type: "string", format: "time" } };
  const request = form(fields), fallback = form(fields, false).questions[0];
  const pending = f.driver.opened!.onQuestion!(request);
  await until(() => delivered(f, CLIENT_A).length).toBe(1);
  const cancel = () => f.answer({ questionId: request.questionId, response: { outcome: { outcome: "answered",
    answers: [{ questionId: fallback.id, selectedOptionIds: ["cancel"] }] } } });
  await cancel();
  expect(f.relay.bridge("AGENT_QUESTION_SETTLED")).toHaveLength(1);
  expect(answerMcpElicitation({ mode: "form", requestedSchema: { type: "object", properties: fields } }, await pending, true).response.action).toBe("cancel");
  await cancel();
  expect(f.relay.bridge("AGENT_QUESTION_SETTLED")).toHaveLength(2);
  f.driver.complete();
});

it("accepts a time answer only from the device shown the editable form", async () => {
  const f = await fixture();
  await f.relay.receive({ t: "open", clientId: CLIENT_B, mcpFormFields: true });
  const request = form({ clock: { type: "string", format: "time" } });
  const pending = f.driver.opened!.onQuestion!(request);
  await until(() => delivered(f, CLIENT_B).length).toBe(1);
  const response = { outcome: { outcome: "answered", answers: [{ questionId: "clock", selectedOptionIds: [], freeText: "12:30:00Z" }] } };
  await f.answer({ questionId: request.questionId, response });
  expect(f.relay.bridge("AGENT_QUESTION_SETTLED")).toHaveLength(0);
  await f.relay.request(CLIENT_B, browserFrame("AGENT_QUESTION_RESPONSE", { chatId: "chat", executionId: f.executionId,
    questionId: request.questionId, response }));
  expect(await pending).toEqual(response);
  f.driver.complete();
});

it.each([
  { invalid: "10:15:60Z", limits: {} },
  { invalid: "10:15:59.123Z", limits: { maxLength: 9 } },
  { invalid: "10:15:59.123Z", limits: { maxLength: 9 }, hintsOnly: true },
  { invalid: "11:15:59Z", limits: { pattern: "^10:" } },
])("leaves $invalid pending until the device corrects the clock field (hints only $hintsOnly)", async ({ invalid, limits, hintsOnly }) => {
  const f = await fixture();
  await f.relay.receive({ t: "open", clientId: CLIENT_B, mcpFormFields: true });
  const properties = { clock: { type: "string", format: "time", ...limits } };
  const request = form(properties);
  const native = { mode: "form", requestedSchema: { type: "object", properties } };
  const pending = f.driver.opened!.onQuestion!(request, undefined, hintsOnly ? undefined : native);
  await until(() => delivered(f, CLIENT_B).length).toBe(1);
  const send = (freeText: string) => f.relay.request(CLIENT_B, browserFrame("AGENT_QUESTION_RESPONSE", {
    chatId: "chat", executionId: f.executionId, questionId: request.questionId,
    response: { outcome: { outcome: "answered", answers: [{ questionId: "clock", selectedOptionIds: [], freeText }] } },
  }));
  await send(invalid);
  expect(f.relay.bridge("AGENT_QUESTION_SETTLED")).toHaveLength(0);
  const history = await f.history();
  expect(history.pendingInteractions).toMatchObject([{ id: request.questionId }]);
  expect(JSON.stringify([history, f.relay.frames])).not.toContain("^10:");
  await send("10:15:59Z");
  expect(f.relay.bridge("AGENT_QUESTION_SETTLED")).toHaveLength(1);
  expect(answerMcpElicitation(native, await pending, true).response)
    .toMatchObject({ action: "accept", content: { clock: "10:15:59Z" } });
  f.driver.complete();
});

it("does not forward arbitrary schema content or unsafe limits, and validates time before delivery", () => {
  const at = { type: "string", format: "time" };
  expect(form({ at }).questions[0].mcpField).toEqual({ label: "At", ...at });
  const answer = (freeText: string) => answerMcpElicitation({ mode: "form", requestedSchema: { type: "object", properties: { at } } },
    { outcome: { outcome: "answered", answers: [{ questionId: "at", selectedOptionIds: [], freeText }] } }, true).response;
  expect(answer("10:15:30Z")).toEqual({ _meta: null, action: "accept", content: { at: "10:15:30Z" } });
  expect(answer("25:99:00Z").action).toBe("cancel");
  expect(answer("10:15:59.9+04:30").action).toBe("accept");
  for (const invalid of ["10:15:60Z", "10:15:60.1+04:30", "23:59:60Z"]) expect(answer(invalid).action).toBe("cancel");
  expect(form({ n: { type: "number", minimum: -1e90, maximum: 1e90 } }).questions[0].mcpField).toEqual({ label: "N", type: "number" });
  expect(form({ n: { type: "number", minimum: 2, maximum: 1 } }).mcpForm).toBeUndefined();
  expect(form({ n: { type: "integer", maximum: Infinity } }).mcpForm).toBeUndefined();
  expect(form({ n: { type: "string", minLength: -1 } }).mcpForm).toBeUndefined();
  expect(form({ n: { type: "string", format: ["date"] } }).mcpForm).toBeUndefined();
  expect(form({ n: { type: "string", format: "unknown" } }).mcpForm).toBeUndefined();
  expect(form({ n: { type: "string", maxLength: 99999999, pattern: "^[a-z]+$" } }).questions[0].mcpField).toEqual({ label: "N", type: "string" });
});

it("keeps the winning reply on retry and in saved history, without changing released frames", async () => {
  const f = await fixture(true, true);
  await f.relay.receive({ t: "open", clientId: CLIENT_B });
  const pending = f.driver.opened!.onQuestion!(f.request);
  await until(() => f.relay.bridge("AGENT_QUESTION_REQUEST").length).toBe(2);
  await f.answer({ id: "first" });
  await pending;
  await f.answer({ id: "retry" });
  const result = { reason: "answered", replyId: "first" };
  await until(() => f.relay.bridge("AGENT_QUESTION_SETTLED").length).toBe(4);
  const receipts = f.relay.bridge("AGENT_QUESTION_SETTLED");
  expect(receipts.filter(r => r.clientId === CLIENT_A)).toMatchObject([{ frame: { result } }, { frame: { result } }]);
  expect(receipts.filter(r => r.clientId === CLIENT_B)).toHaveLength(2);
  for (const r of receipts.filter(r => r.clientId === CLIENT_B)) expect(r.frame).toStrictEqual({
    type: "AGENT_QUESTION_SETTLED", id: expect.any(String), source: "engine", timestamp: expect.any(Number),
    agentId: "codex", chatId: "chat", questionId: "question", outcome: { outcome: "answered", answers: [{ questionId: "route", selectedOptionIds: ["A"] }] },
  });
  const saved = await f.history();
  f.driver.complete();
  await until(() => f.relay.bridge("AGENT_PROMPT_COMPLETE").length).toBe(1);
  const row = saved.rows.find((r: { kind: string }) => r.kind === "tool");
  expect(JSON.parse(row.payload)).not.toHaveProperty("result");
  const store = await SessionStore.open(join(f.directory, "sessions"), saved.workspaceKey);
  expect(store.interactionResult("chat", row.msgId)).toEqual({ result });
});

it.each([
  ["acceptForSession", "allow_always", { state: "allowed", scope: "session" }],
  ["allow_project", "allow_always_project", { state: "allowed", scope: "project" }],
  ["decline", "reject_once", { state: "denied" }],
  ["cancel", "reject_always", { state: "denied" }],
] as const)("keeps a permission (%s) separate from tool progress on replay", async (optionId, kind, permission) => {
  const f = await fixture(true, true);
  await f.relay.receive({ t: "open", clientId: CLIENT_B });
  const pending = f.driver.opened!.onPermission!({ sessionId: f.executionId, nativeRequestId: "command",
    toolCall: { toolCallId: "step", title: "Run", kind: "execute" }, options: [{ optionId, name: "Choose", kind }] });
  await until(() => f.relay.bridge("AGENT_PERMISSION_REQUEST").length).toBeGreaterThan(0);
  const ask = f.relay.bridge("AGENT_PERMISSION_REQUEST")[0].frame as Extract<BridgeMessage, { type: "AGENT_PERMISSION_REQUEST" }>;
  const mirrored = () => f.relay.frames.flatMap(frame => frame.t === "history" ? frame.messages?.rows ?? [] : [])
    .filter(row => row.kind === "tool").at(-1);
  await until(mirrored).toMatchObject({ permission: { state: "waiting" } });
  await f.relay.request(CLIENT_A, browserFrame("AGENT_PERMISSION_RESPONSE", {
    chatId: "chat", executionId: f.executionId, permissionId: ask.permissionId, response: { outcome: { outcome: "selected", optionId } },
  }));
  await pending;
  const result = { reason: "answered", replyId: expect.any(String) };
  const settlements = f.relay.bridge("AGENT_PERMISSION_SETTLED");
  expect(settlements.find(r => r.clientId === CLIENT_A)?.frame).toMatchObject({ result, permission });
  expect(settlements.find(r => r.clientId === CLIENT_B)?.frame).toStrictEqual({
    type: "AGENT_PERMISSION_SETTLED", id: expect.any(String), source: "engine", timestamp: expect.any(Number),
    chatId: "chat", agentId: "codex", permissionId: ask.permissionId, sessionId: f.executionId, executionId: f.executionId,
  });
  f.driver.emit({ sessionUpdate: "tool_call_update", toolCallId: "step", status: "failed", rawOutput: "later output" });
  f.driver.complete(); // End the turn to flush its streaming tail.
  await until(() => mirrored()?.payload.includes("later output")).toBe(true);
  expect(mirrored()).toMatchObject({ result, permission });
  const saved = await f.history();
  const store = await SessionStore.open(join(f.directory, "sessions"), saved.workspaceKey);
  expect(store.interactionResult("chat", mirrored()!.msgId)).toEqual({ result, permission });
  expect(store.window("chat").messages.find(row => row.kind === "tool")).not.toHaveProperty("permission");
});

it("saves a pending question before publication, replays it on reconnect and settles only its exact owner", async () => {
  const f = await fixture();
  expect(f.driver.opened?.onQuestion).toBeTypeOf("function");
  let resolved = false;
  const pending = f.driver.opened!.onQuestion!(f.request).then(value => { resolved = true; return value; });
  await until(() => f.relay.bridge("AGENT_QUESTION_REQUEST").length).toBe(1);
  expect((await f.history()).pendingInteractions).toMatchObject([{ kind: "question", id: "question" }]);
  expect(f.relay.frames.filter(frame => frame.t === "idle").at(-1)).toEqual({ t: "idle", idle: true });
  await f.answer({ executionId: "foreign" }); await f.answer({ chatId: "other" }); await f.answer({ questionId: "stale", nativeRequestId: f.request.nativeRequestId });
  expect(resolved).toBe(false);
  await f.relay.receive({ t: "close", clientId: CLIENT_A }); await f.relay.receive({ t: "open", clientId: CLIENT_B });
  await f.relay.request(CLIENT_B, browserFrame("AGENT_LOAD_SESSION", { chatId: "chat", agentId: "codex", sessionId: f.executionId, executionId: f.executionId, cwd: config.workspace.checkoutPath }));
  expect(f.relay.bridge("AGENT_QUESTION_REQUEST").at(-1)).toMatchObject({ clientId: CLIENT_B, frame: { request: { questionId: "question", executionId: f.executionId } } });
  await f.relay.receive({ t: "open", clientId: CLIENT_A });
  const response = { outcome: { outcome: "answered", answers: [{ questionId: "route", selectedOptionIds: ["A"], freeText: "only on weekdays" }] } };
  await f.answer({ response });
  expect(await pending).toEqual(response);
  expect((await f.history()).pendingInteractions).toEqual([]);
  expect((await f.history()).rows.map((row: { payload: string }) => JSON.parse(row.payload))).toContainEqual(expect.objectContaining({
    toolCallId: "ask-tool", rawOutput: { zerosQuestion: expect.objectContaining({ outcome: "answered", summary: "A, only on weekdays" }) },
  }));
  await f.answer({ response }); expect(f.relay.bridge("AGENT_QUESTION_SETTLED")).toHaveLength(2);
  f.driver.complete();
});

it.each(["declined", "accept"])("keeps what a connected tool is called with only while the question is open (%s)", async answer => {
  const f = await fixture();
  const request = buildMcpElicitationQuestion({
    sessionId: "session", questionId: "q", nativeRequestId: "native", toolCallId: "tool",
    request: { mode: "form", message: "Allow Issues to create an issue?", requestedSchema: { type: "object", properties: {} },
      _meta: { codex_approval_kind: "mcp_tool_call", connector_name: "Issues", tool_params: { title: "Dates", note: "only while open" },
        tool_params_display: [{ name: "title", display_name: "Title", value: "Dates" }] } },
  });
  const pending = f.driver.opened!.onQuestion!(request);
  await until(() => delivered(f, CLIENT_A).length).toBe(1);
  // Whoever opens the chat now still sees them.
  await f.relay.receive({ t: "open", clientId: CLIENT_B });
  await f.relay.request(CLIENT_B, browserFrame("AGENT_LOAD_SESSION", { chatId: "chat", agentId: "codex", sessionId: f.executionId, executionId: f.executionId, cwd: config.workspace.checkoutPath }));
  for (const shown of [delivered(f, CLIENT_A)[0], delivered(f, CLIENT_B).at(-1)])
    expect(shown?.questions[0]?.approvalArguments).toEqual([{ name: "Title", value: "Dates" }, { name: "note", value: "only while open" }]);
  // As after a restart: a copy, because opening the store settles what is still asked.
  const copies = async () => {
    const folder = await mkdtemp(join(tmpdir(), "zeros-input-")), mirrored = new FakeRelay(); mirrored.connected = true;
    cleanups.push(() => rm(folder, { recursive: true, force: true }));
    await cp(join(f.directory, "sessions"), folder, { recursive: true });
    const mirror = new HistoryMirror(await SessionStore.open(folder, (await f.history()).workspaceKey), mirrored);
    try { mirror.connect(); await mirror.flush(); } finally { await mirror.dispose(); }
    const rows = [mirrored, f.relay].map(relay => relay.frames.flatMap(frame => frame.t === "history" ? frame.messages?.rows ?? [] : [])
      .filter(row => row.kind === "tool").at(-1));
    return { rows, text: JSON.stringify([await f.history(), mirrored.frames, f.relay.frames.filter(frame => frame.t === "history"), f.relay.bridge("AGENT_SESSION_UPDATE")]) };
  };
  const check = async () => {
    const { rows, text } = await copies();
    for (const row of rows) expect(JSON.stringify(row)).toContain("Title: Dates\\\\n… 1 more");
    expect(text).not.toMatch(/only while open|approvalArguments/);
  };
  await check();
  await f.answer({ questionId: "q", response: { outcome: answer === "declined" ? { outcome: "declined" }
    : { outcome: "answered", answers: [{ questionId: request.questions[0].id, selectedOptionIds: [answer] }] } } });
  await pending;
  await check();
  f.driver.complete();
});

it("bounds a blocking input to 15 minutes and interrupts the turn with a durable dismissal", async () => {
  const timers = vi.spyOn(globalThis, "setTimeout"), f = await fixture(true, true);
  expect(f.driver.opened?.onQuestion).toBeTypeOf("function");
  const pending = f.driver.opened!.onQuestion!(f.request);
  await until(() => f.relay.bridge("AGENT_QUESTION_REQUEST").length).toBe(1);
  const expiry = timers.mock.calls.find(([, ms]) => typeof ms === "number" && ms <= CLOUD_INPUT_TIMEOUT_MS && ms > CLOUD_INPUT_TIMEOUT_MS - 1000)?.[0] as (() => void) | undefined;
  const busyReports = f.relay.frames.filter(frame => frame.t === "idle" && !frame.idle).length;
  expect(expiry).toBeTypeOf("function"); expiry!();
  await expect(pending).resolves.toMatchObject({ outcome: { outcome: "dismissed" } });
  await until(() => f.driver.interrupts).toBe(1);
  expect(f.relay.bridge("AGENT_QUESTION_SETTLED")[0]?.frame).toMatchObject({ result: { reason: "expired" } });
  await until(async () => (await f.history()).inbox[0].state).toBe("cancelled");
  expect((await f.history()).rows.map((row: { payload: string }) => JSON.parse(row.payload))).toContainEqual(expect.objectContaining({
    toolCallId: "ask-tool", rawOutput: { zerosQuestion: { outcome: "skipped", stopped: true, summary: "dismissed after 15 minutes without an answer" } },
  }));
  expect(f.relay.frames.filter(frame => frame.t === "idle" && !frame.idle)).toHaveLength(busyReports);
});

it("interrupts the turn before it lets go of its question when the person stops, and refuses an answer that comes later", async () => {
  const f = await fixture(true, true), order: string[] = [], interrupt = f.driver.interrupt.bind(f.driver);
  f.driver.interrupt = () => { order.push("interrupt"); return interrupt(); };
  const pending = f.driver.opened!.onQuestion!(f.request).then(response => { order.push("question"); return response; });
  await until(() => f.relay.bridge("AGENT_QUESTION_REQUEST").length).toBe(1);
  await f.relay.receive({ t: "open", clientId: CLIENT_B });
  const stop = (id: string) => f.relay.request(CLIENT_A, { ...browserFrame("AGENT_CANCEL", { agentId: "codex", chatId: "chat", sessionId: f.executionId, executionId: f.executionId }), id });
  await Promise.all([stop("stop"), stop("stop")]);
  expect(await pending).toEqual({ outcome: { outcome: "dismissed", stopped: true } });
  expect(order).toEqual(["interrupt", "question"]);
  expect(f.relay.bridge("AGENT_QUESTION_SETTLED").find(r => r.clientId === CLIENT_A)?.frame).toMatchObject({ result: { reason: "stopped" } });
  await until(async () => (await f.history()).inbox[0].state).toBe("cancelled");
  expect(f.relay.bridge("AGENT_QUESTION_SETTLED").map(({ frame }) => frame)).toEqual(
    expect.arrayContaining([expect.objectContaining({ questionId: "question", outcome: { outcome: "dismissed", stopped: true } })]));
  await f.answer();
  expect((await f.history()).rows.map((row: { payload: string }) => JSON.parse(row.payload))).toContainEqual(expect.objectContaining({
    toolCallId: "ask-tool", rawOutput: { zerosQuestion: { outcome: "skipped", stopped: true, summary: "dismissed when the turn stopped" } },
  }));
  expect(f.driver.prompts).toHaveLength(1);
});

it("live-waiting-v1: names the chat while its turn waits for a person, and only when the control plane offers it", async () => {
  const f = await fixture();
  const offered = vi.fn(), waiting = vi.fn();
  Object.assign(f.relay, { setLiveWaiting: offered, setWaiting: waiting });
  await f.relay.receive({ ...config, agentInteractions: 1, liveWaiting: 1 });
  expect(offered).toHaveBeenLastCalledWith(true);
  const pending = f.driver.opened!.onQuestion!(f.request);
  await until(() => waiting.mock.calls.at(-1)?.[0]).toEqual(["chat"]);
  await f.answer(); await pending;
  await until(() => waiting.mock.calls.at(-1)?.[0]).toEqual([]);
  f.driver.complete();
  await f.relay.receive({ ...config, agentInteractions: 1 });
  expect(offered).toHaveBeenLastCalledWith(false);
});

it("keeps independent tools and child work busy while input is pending", async () => {
  const f = await fixture();
  expect(f.driver.opened?.onQuestion).toBeTypeOf("function");
  f.driver.emit({ sessionUpdate: "tool_call", toolCallId: "working", title: "shell", status: "in_progress", kind: "execute" });
  const pending = f.driver.opened!.onQuestion!(f.request);
  await until(() => f.relay.bridge("AGENT_QUESTION_REQUEST").length).toBe(1);
  expect(f.relay.frames.filter(frame => frame.t === "idle").at(-1)).toEqual({ t: "idle", idle: false });
  f.driver.emit({ sessionUpdate: "tool_call_update", toolCallId: "working", status: "completed" });
  await until(() => f.relay.frames.filter(frame => frame.t === "idle").at(-1)).toEqual({ t: "idle", idle: true });
  await f.answer(); await pending; f.driver.complete();
});

it("keeps an agent turn and its surviving background task busy across the sleep window", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const timers = vi.spyOn(globalThis, "setInterval");
  const f = await fixture();
  const heartbeat = timers.mock.calls.find(([, delay]) => delay === 55_000)![0] as () => void;
  const reports = () => f.relay.frames.filter(frame => frame.t === "idle");
  const verifyBusyHeartbeat = async () => {
    const count = reports().length;
    vi.setSystemTime(Date.now() + 25 * 60_000);
    heartbeat();
    await until(() => reports().length).toBe(count + 1);
    expect(reports().at(-1)).toEqual({ t: "idle", idle: false });
  };

  await verifyBusyHeartbeat();
  const startedAt = Date.now();
  f.driver.emit({ sessionUpdate: "background_tasks_update", waiting: true,
    tasks: [{ taskId: "background", name: "Quiet child", startedAt, updatedAt: startedAt }] });
  f.driver.complete();
  await until(() => f.relay.bridge("AGENT_PROMPT_COMPLETE").length).toBe(1);
  await verifyBusyHeartbeat();

  f.driver.emit({ sessionUpdate: "background_tasks_update", tasks: [], waiting: false, activity: null });
  await until(() => reports().at(-1)).toEqual({ t: "idle", idle: true });
});

it.each(["input wait", "completed turn"])("keeps a quiet workflow active with %s", async phase => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const timers = vi.spyOn(globalThis, "setInterval");
  const f = await fixture();
  const heartbeat = timers.mock.calls.find(([, delay]) => delay === 55_000)![0] as () => void;
  const reports = () => f.relay.frames.filter(frame => frame.t === "idle");
  const question = phase === "input wait" ? f.driver.opened!.onQuestion!(f.request) : undefined;
  if (!question) f.driver.complete();
  await until(() => reports().at(-1)).toEqual({ t: "idle", idle: true });

  const startedAt = Date.now();
  const workflow = { taskId: "workflow", name: "Quiet workflow", startedAt, phases: [] };
  f.driver.emit({ sessionUpdate: "workflow_progress_update", workflows: [{ ...workflow, status: "running", updatedAt: startedAt }] });
  await until(() => reports().at(-1)).toEqual({ t: "idle", idle: false });

  const count = reports().length;
  vi.setSystemTime(startedAt + 25 * 60_000);
  heartbeat();
  await until(() => reports().length).toBe(count + 1);
  expect(reports().at(-1)).toEqual({ t: "idle", idle: false });

  f.driver.emit({ sessionUpdate: "workflow_progress_update", workflows: [{ ...workflow, status: "completed", updatedAt: Date.now() }] });
  await until(() => reports().at(-1)).toEqual({ t: "idle", idle: true });
  if (question) { await f.answer(); await question; f.driver.complete(); }
});

it("dismisses on workspace shutdown and never restores a native resolver from disk", async () => {
  const f = await fixture(); expect(f.driver.opened?.onQuestion).toBeTypeOf("function");
  const pending = f.driver.opened!.onQuestion!(f.request);
  await until(() => f.relay.bridge("AGENT_QUESTION_REQUEST").length).toBe(1);
  await f.worker.dispose(); await pending;
  expect(JSON.stringify((await f.history()).rows)).toContain("dismissed when the workspace stopped");
  const restored = await SessionStore.open(join(f.directory, "sessions"), `cloud://${config.workspace.organizationId}/${config.workspace.id}`);
  expect(restored.snapshot("chat")?.pendingInteractions ?? []).toEqual([]);
});

it("advertises only negotiated Plan/full modes and refuses Plan on an older peer", async () => {
  const f = await fixture(false);
  expect(f.created.session.modes).toBeUndefined(); expect(f.driver.opened?.onQuestion).toBeUndefined();
  const mode = browserFrame("AGENT_SET_MODE", { agentId: "codex", sessionId: f.executionId, executionId: f.executionId, chatId: "chat", modeId: "read-only" });
  await f.relay.request(CLIENT_A, mode);
  expect(f.relay.response(mode.id)).toMatchObject({ type: "AGENT_ERROR", code: "CLOUD_V2_UNSUPPORTED" });
  f.driver.complete();
  const supported = await fixture();
  expect(supported.created.session.modes).toMatchObject({ availableModes: [{ id: "read-only" }, { id: "full-access" }] });
  supported.driver.complete();
});


it("keeps a timed-out Plan approval dismissed after late native output and a stale history import", async () => {
  const timers = vi.spyOn(globalThis, "setTimeout"), f = await fixture();
  const pending = f.driver.opened!.onPermission!({ sessionId: f.executionId,
    nativeRequestId: "plan-native", toolCall: { toolCallId: "plan-tool", title: "ExitPlanMode", kind: "switch_mode", status: "pending", rawInput: { plan: "Add the change" } },
    options: [{ optionId: "allow_once", name: "Approve", kind: "allow_once" }, { optionId: "reject_once", name: "Deny", kind: "reject_once" }] });
  await until(() => f.relay.bridge("AGENT_PERMISSION_REQUEST").length).toBe(1);
  const saved = (await f.history()).rows.find((row: { payload: string }) => JSON.parse(row.payload).toolCallId === "plan-tool");
  const timeout = timers.mock.calls.find(([, ms]) => typeof ms === "number" && ms > CLOUD_INPUT_TIMEOUT_MS - 1000 && ms <= CLOUD_INPUT_TIMEOUT_MS)![0] as () => void;
  timeout(); await pending; await until(() => f.driver.interrupts).toBe(1);
  f.driver.emit({ sessionUpdate: "tool_call_update", toolCallId: "plan-tool", status: "completed", rawOutput: "late native output" });
  await f.relay.request(CLIENT_A, browserFrame("WORKSPACE_REQUEST", { op: "messages.import", params: { chatId: "chat", messages: [saved] } }));
  await until(async () => !(await f.history()).pendingInteractions?.length).toBe(true);
  const plan = (await f.history()).rows.map((row: { payload: string }) => JSON.parse(row.payload)).find((row: { toolCallId: string }) => row.toolCallId === "plan-tool");
  expect(plan.status).toBe("failed"); expect(plan.rawOutput.zerosInputDismissal).toBe("dismissed after 15 minutes without an answer");
});

it("does not interrupt a later turn when a nonblocking question expires", async () => {
  const timers = vi.spyOn(globalThis, "setTimeout"), f = await fixture();
  const pending = f.driver.opened!.onQuestion!({ ...f.request, blocking: false });
  await until(() => f.relay.bridge("AGENT_QUESTION_REQUEST").length).toBe(1);
  f.driver.complete(); await until(() => f.relay.bridge("AGENT_PROMPT_COMPLETE").length).toBe(1);
  await f.relay.request(CLIENT_A, browserFrame("AGENT_PROMPT", { agentId: "codex", chatId: "chat", executionId: f.executionId, sessionId: f.executionId,
    userMessageId: "later", prompt: [{ type: "text", text: "continue" }] }));
  await until(() => f.driver.prompts.length).toBe(2);
  const timeout = timers.mock.calls.find(([, ms]) => typeof ms === "number" && ms > CLOUD_INPUT_TIMEOUT_MS - 1000 && ms <= CLOUD_INPUT_TIMEOUT_MS)![0] as () => void;
  timeout(); expect(await pending).toEqual({ outcome: { outcome: "dismissed" } }); expect(f.driver.interrupts).toBe(0); f.driver.complete();
});

it("passes a secret answer to the native resolver without putting it in history or broadcasts", async () => {
  const f = await fixture(), secret = "private answer fixture";
  const pending = f.driver.opened!.onQuestion!({ ...f.request, questions: [{ ...f.request.questions[0], secret: true }] });
  await until(() => f.relay.bridge("AGENT_QUESTION_REQUEST").length).toBe(1);
  await f.answer({ response: { outcome: { outcome: "answered", answers: [{ questionId: "route", selectedOptionIds: [], freeText: secret }] } } });
  expect(await pending).toMatchObject({ outcome: { answers: [{ freeText: secret }] } });
  expect(JSON.stringify((await f.history()).rows)).not.toContain(secret);
  expect(JSON.stringify(f.relay.frames)).not.toContain(secret);
  f.driver.complete();
});

it("returns a failed receipt and lets the same pending answer retry its durable write", async () => {
  const f = await fixture();
  const resolved = vi.fn();
  const pending = f.driver.opened!.onQuestion!(f.request).then(answer => { resolved(answer); return answer; });
  await until(() => f.relay.bridge("AGENT_QUESTION_REQUEST").length).toBe(1);
  const write = vi.spyOn(SessionStore.prototype, "finishInteraction").mockRejectedValueOnce(new Error("fixture write failure"));
  await f.answer();
  expect(resolved).not.toHaveBeenCalled();
  expect(f.relay.bridge("AGENT_QUESTION_SETTLED")).toHaveLength(0);
  expect(f.relay.bridge("AGENT_ERROR")).toHaveLength(1);
  await f.answer();
  expect(await pending).toMatchObject({ outcome: { outcome: "answered" } });
  expect(resolved).toHaveBeenCalledTimes(1);
  expect(f.relay.bridge("WORKSPACE_RESPONSE").some(({ frame }) => "op" in frame && frame.op === "AGENT_QUESTION_RESPONSE")).toBe(true);
  expect(f.driver.interrupts).toBe(0);
  write.mockRestore();
});

it.each([true, false])("rejects foreign and unoffered permission choices, then acknowledges and persists a native mode change, which never approves a plan (marked=%s)", async marked => {
  const f = await fixture(); let resolved = false;
  const pending = f.driver.opened!.onPermission!({ sessionId: f.executionId, nativeRequestId: "plan", ...(marked && { requiresExplicitApproval: true }),
    toolCall: { toolCallId: "plan", title: "ExitPlanMode", kind: "switch_mode", rawInput: { plan: "Change it" } },
    options: [{ optionId: "allow_once", name: "Approve", kind: "allow_once" }] }).then(value => { resolved = true; return value; });
  await until(() => f.relay.bridge("AGENT_PERMISSION_REQUEST").length).toBe(1);
  const request = f.relay.bridge("AGENT_PERMISSION_REQUEST")[0].frame as Extract<BridgeMessage, { type: "AGENT_PERMISSION_REQUEST" }>;
  const response = (executionId: string, optionId: string) => f.relay.request(CLIENT_A, browserFrame("AGENT_PERMISSION_RESPONSE", {
    chatId: "chat", executionId, permissionId: request.permissionId, response: { outcome: { outcome: "selected", optionId } },
  }));
  await response("foreign", "allow_once"); await response(f.executionId, "allow_always");
  expect(resolved).toBe(false);
  const mode = browserFrame("AGENT_SET_MODE", { agentId: "codex", chatId: "chat", sessionId: f.executionId, executionId: f.executionId, modeId: "full-access" });
  await f.relay.request(CLIENT_A, mode);
  expect(f.relay.response(mode.id)).toMatchObject({ type: "AGENT_MODE_CHANGED", modeId: "full-access", executionId: f.executionId });
  expect((await f.history()).chat).toMatchObject({ permissionMode: "danger", lastModeId: "full-access" });
  expect(resolved).toBe(false);
  await response(f.executionId, "allow_once"); expect(await pending).toMatchObject({ outcome: { optionId: "allow_once" } });
  f.driver.complete();
});

it.each([true, false])("changing to full access selects only an offered native once-only choice (offered=%s)", async offered => {
  const f = await fixture(true, true); let resolved = false;
  const pending = f.driver.opened!.onPermission!({ sessionId: f.executionId, nativeRequestId: "native-command",
    toolCall: { toolCallId: "command", title: "Run command", kind: "execute" },
    options: [{ optionId: "acceptForSession", name: "Allow for session", kind: "allow_always" },
      ...(offered ? [{ optionId: "accept", name: "Allow once", kind: "allow_once" as const }] : [])],
  }).then(value => { resolved = true; return value; });
  await until(() => f.relay.bridge("AGENT_PERMISSION_REQUEST").length).toBe(1);
  try {
    await f.relay.request(CLIENT_A, browserFrame("AGENT_SET_MODE", { agentId: "codex", chatId: "chat", sessionId: f.executionId,
      executionId: f.executionId, modeId: "full-access" }));
    expect(resolved).toBe(offered);
    if (offered) expect(f.relay.bridge("AGENT_PERMISSION_SETTLED")[0]?.frame).toMatchObject({ result: { reason: "rule" }, permission: { state: "allowed" } });
    if (offered) expect(await pending).toMatchObject({ outcome: { outcome: "selected", optionId: "accept" } });
  } finally { await f.worker.dispose(); await pending; }
});

it("recovers a crash snapshot with a dismissal instead of a dangling native resolver", async () => {
  const f = await fixture(), snapshot = await mkdtemp(join(tmpdir(), "zeros-input-crash-"));
  cleanups.push(() => rm(snapshot, { recursive: true, force: true }));
  const pending = f.driver.opened!.onQuestion!(f.request);
  await until(() => f.relay.bridge("AGENT_QUESTION_REQUEST").length).toBe(1);
  await cp(join(f.directory, "sessions"), snapshot, { recursive: true });
  const restored = await SessionStore.open(snapshot, `cloud://${config.workspace.organizationId}/${config.workspace.id}`);
  expect(restored.snapshot("chat")?.pendingInteractions ?? []).toEqual([]);
  expect(JSON.stringify(restored.snapshot("chat")?.rows)).toContain("dismissed when the workspace stopped");
  expect(restored.snapshot("chat")?.inbox[0].state).toBe("interrupted");
  await f.answer(); await pending; f.driver.complete();
});

it("retires pending input before replacing a driver and refuses callbacks from that retired driver", async () => {
  const f = await fixture(true, true), oldCallback = f.driver.opened!.onQuestion!;
  const pending = oldCallback({ ...f.request, blocking: false });
  await until(() => f.relay.bridge("AGENT_QUESTION_REQUEST").length).toBe(1);
  f.driver.complete(); await until(() => f.relay.bridge("AGENT_PROMPT_COMPLETE").length).toBe(1);
  const replacement = f.replaceDriver();
  await f.relay.receive({ ...config, agentInteractions: 1, loginRevision: "2",
    agents: { codex: { ...config.agents.codex!, token: "rotated-fixture-token" } } });
  await f.relay.request(CLIENT_A, browserFrame("AGENT_PROMPT", { agentId: "codex", chatId: "chat", sessionId: f.executionId,
    executionId: f.executionId, userMessageId: "next", prompt: [{ type: "text", text: "next" }] }));
  await until(() => replacement.prompts.length).toBe(1);
  expect(f.driver.disposed).toBe(true); expect(f.driver.prompts).toHaveLength(1);
  expect(await pending).toMatchObject({ outcome: { outcome: "dismissed" } });
  expect(f.relay.bridge("AGENT_QUESTION_SETTLED")[0]?.frame).toMatchObject({ result: { reason: "turn-ended" } });
  const count = f.relay.bridge("AGENT_QUESTION_REQUEST").length;
  expect(await oldCallback({ ...f.request, questionId: "retired", nativeRequestId: "retired" })).toMatchObject({ outcome: { outcome: "dismissed" } });
  expect(f.relay.bridge("AGENT_QUESTION_REQUEST")).toHaveLength(count);
  replacement.complete();
});

it("asks the chat for an MCP tool set to Ask and keeps asking after a switch to full access (D51)", async () => {
  const f = await fixture();
  const agents = (f.worker as unknown as { agents: Agents }).agents;
  const routes = (agents as unknown as { routes: Map<string, { mcpExecutionId?: string }> }).routes;
  const mcpExecutionId = [...routes.values()].find(route => route.mcpExecutionId)!.mcpExecutionId!;
  const ask = (account?: string) => agents.mcpApproval(mcpExecutionId, { serverId: "11111111-1111-4111-8111-111111111111", server: "Linear", tool: "create_issue",
    readOnly: false, arguments: { title: "Bug" }, url: "https://mcp.linear.app/mcp/key-in-path", ...(account ? { account } : {}) }, new AbortController().signal);
  let decided = false;
  const first = ask().then(value => { decided = true; return value; });
  await until(() => f.relay.bridge("AGENT_PERMISSION_REQUEST").length).toBe(1);
  const frame = f.relay.bridge("AGENT_PERMISSION_REQUEST")[0].frame as Extract<BridgeMessage, { type: "AGENT_PERMISSION_REQUEST" }>;
  // Cust-MCP-Chat #1: the title reads as the action; the logo gets the origin only.
  expect(frame.request).toMatchObject({ title: "Linear wants to create an issue", useOptionNames: true, allowLocalPolicies: false,
    executionId: f.executionId, mcpTool: { server: "Linear", tool: "create_issue", readOnly: false, origin: "https://mcp.linear.app" },
    contextItems: ["create_issue", "Can make changes"], toolCall: { title: "create_issue", kind: "other", rawInput: { title: "Bug" } },
    options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] });
  expect(JSON.stringify(frame.request)).not.toContain("key-in-path");
  expect(frame.request.mcpTool).not.toHaveProperty("account");
  const answer = (permissionId: string, optionId: string) => f.relay.request(CLIENT_A, browserFrame("AGENT_PERMISSION_RESPONSE", {
    chatId: "chat", executionId: f.executionId, permissionId, response: { outcome: { outcome: "selected", optionId } } }));
  await f.relay.request(CLIENT_A, browserFrame("AGENT_SET_MODE", { agentId: "codex", chatId: "chat", sessionId: f.executionId,
    executionId: f.executionId, modeId: "full-access" }));
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(decided).toBe(false);
  await answer(frame.permissionId, "allow_once");
  expect(await first).toBe("allow");
  // mcp-tool-account-v1: the card names the account the call runs as, like Local's.
  const second = ask("ada@acme.example");
  await until(() => f.relay.bridge("AGENT_PERMISSION_REQUEST").length).toBe(2);
  const named = f.relay.bridge("AGENT_PERMISSION_REQUEST")[1].frame as typeof frame;
  expect(named.request.mcpTool).toEqual({ server: "Linear", tool: "create_issue", readOnly: false, origin: "https://mcp.linear.app", account: "ada@acme.example" });
  await answer(named.permissionId, "deny");
  expect(await second).toBe("deny");
  expect(await agents.mcpApproval("22222222-2222-4222-8222-222222222222", { serverId: "11111111-1111-4111-8111-111111111111", server: "Linear",
    tool: "create_issue", readOnly: false, arguments: {} }, new AbortController().signal)).toBe("deny");
  f.driver.complete();
});
