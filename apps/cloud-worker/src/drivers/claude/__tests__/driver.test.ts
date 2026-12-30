import { afterEach, describe, expect, it, vi } from "vitest";
import { access } from "node:fs/promises";
import type { QuestionRequest, QuestionResponse, RequestPermissionRequest, SessionNotification } from "@zeros/protocol/agent-events";
import { ClaudeDriver } from "../driver";
import { ApplicationEnvironment } from "../../../credentials/application-environment";
import { harness, input, nativeId, result, text, tick } from "./fake-query";

const drivers: ClaudeDriver[] = [];
afterEach(async () => { for (const driver of drivers.splice(0)) await driver.dispose(); vi.useRealTimers(); });
function setup() {
  const h = harness();
  const driver = new ClaudeDriver({ query: h.query, executable: "/fixture/claude", environment: { PATH: "/usr/bin", HOME: "/fixture/home", ZEROS_WORKER_TOKEN: "fixture-worker", CURSOR_API_KEY: "fixture-cursor",
    CLAUDE_CODE_OAUTH_TOKEN: "fixture-ambient-oauth", ANTHROPIC_API_KEY: "fixture-ambient-api-key", ANTHROPIC_AUTH_TOKEN: "fixture-ambient-auth",
    ANTHROPIC_BASE_URL: "https://example.invalid", ZEROS_CLOUD_PROXY_TOKEN: "fixture-ambient-proxy" }, gitEnvironment: { GIT_ASKPASS: "/fixture/askpass" } });
  drivers.push(driver); return { driver, ...h };
}

it("uses the saved Claude review model for the review turn and resumes with the chat model", async () => {
  const { driver, queries } = setup();
  await driver.open({ ...input, model: "claude-sonnet-5", reviewModel: "claude-opus-5" });
  for (const [index, prompt, model] of [[0, "/review", "claude-opus-5"], [1, "Continue", "claude-sonnet-5"]] as const) {
    const turn = driver.prompt(text(prompt)), query = queries[index], sent = await query.read();
    expect(query.args.options.model).toBe(model);
    query.push(result(sent.uuid)); await turn;
  }
});

it("runs the review process at the repository's review effort and Fast, and the chat's at its own", async () => {
  const { driver, queries } = setup();
  await driver.open({ ...input, model: "claude-sonnet-5", effort: "low", reviewModel: "claude-opus-5", reviewEffort: "high", reviewFast: true });
  for (const [index, prompt, settings] of [[0, "/review", { effortLevel: "high", fastMode: true }], [1, "Continue", { effortLevel: "low", fastMode: false }]] as const) {
    const turn = driver.prompt(text(prompt)), query = queries[index], sent = await query.read();
    expect(query.args.options.settings).toMatchObject(settings);
    query.push(result(sent.uuid)); await turn;
  }
});

it("passes explicit app variables to the native query while retaining only the selected login and redacting echoes", async () => {
  const { driver, queries } = setup(), events: SessionNotification[] = [], canary = 'synthetic-app-"query"';
  driver.onEvent(event => events.push(event));
  await driver.open({ ...input, application: new ApplicationEnvironment({ variables: { APP_SECRET: canary }, files: [] }) });
  const turn = driver.prompt(text("hello")), query = queries[0], sent = await query.read();
  expect(query.args.options.env?.APP_SECRET === canary).toBe(true);
  expect(query.args.options.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe(input.oauthToken);
  expect(query.args.options.env).not.toHaveProperty("ANTHROPIC_API_KEY");
  expect(query.args.options.env).not.toHaveProperty("ZEROS_WORKER_TOKEN");
  query.push({ type: "assistant", message: { content: [{ type: "text", text: canary }] }, session_id: nativeId });
  query.push(result(sent.uuid)); await turn;
  expect(JSON.stringify(events).includes(canary) || JSON.stringify(events).includes(JSON.stringify(canary).slice(1, -1))).toBe(false);
});

it("delivers worker MCP to the native query and redacts its capability from events", async () => {
  const { driver, queries } = setup(), events: SessionNotification[] = [];
  driver.onEvent(event => events.push(event));
  const mcpServers = { tools: { type: "http" as const, url: "http://127.0.0.1:3222/mcp/fixture", headers: { Authorization: "Bearer fixture-mcp-secret" } } };
  await driver.open({ ...input, mcpServers });
  const turn = driver.prompt(text("hello")), query = queries[0], sent = await query.read();
  expect(query.args.options.mcpServers).toEqual(mcpServers);
  query.push({ type: "assistant", message: { content: [{ type: "text", text: "fixture-mcp-secret" }] }, session_id: nativeId });
  query.push(result(sent.uuid)); await turn;
  expect(JSON.stringify(events)).not.toContain("fixture-mcp-secret");
});

it("distinguishes lightweight open from first-turn process readiness and reuse", async () => {
  const { driver, queries } = setup(), stages: string[] = [];
  await driver.open({ ...input, onTiming: stage => { stages.push(stage); } });
  expect(stages).toEqual([]); expect(queries).toHaveLength(0);
  const first = driver.prompt(text("private-prompt")), query = queries[0], sent = await query.read();
  expect(stages).toEqual(["turn_sent"]);
  query.push({ type: "system", subtype: "init", session_id: nativeId });
  query.push(result(sent.uuid)); await first;
  expect(stages).toEqual(["turn_sent", "process_ready", "first_provider_event"]);
  stages.length = 0;
  const next = driver.prompt(text("private-prompt")), second = await query.read();
  query.push(result(second.uuid)); await next;
  expect(queries).toHaveLength(1);
  expect(stages).toEqual(["turn_sent", "first_provider_event"]);
});

it("passes the pinned Haiku model and low effort to the native query", async () => {
  const { driver, queries } = setup();
  await driver.open({ ...input, model: "claude-haiku-5-5", effort: "low" });
  const turn = driver.prompt(text("ok")), query = queries[0], sent = await query.read();
  query.push(result(sent.uuid)); await turn;
  expect(query.args.options).toMatchObject({ model: "claude-haiku-5-5", settings: { effortLevel: "low" } });
  expect(query.args.options).not.toHaveProperty("effort");
});

it.each([
  { effort: "medium", settings: { effortLevel: "medium", ultracode: false } },
  { effort: " high ", settings: { effortLevel: "high", ultracode: false } },
  { effort: "xhigh", settings: { effortLevel: "xhigh", ultracode: false } },
  { effort: "ultracode", settings: { effortLevel: "xhigh", ultracode: true } },
  { effort: "max", settings: { ultracode: false }, topLevel: "max" },
  ...[undefined, "", "unknown", "LOW", "minimal", "ultra"].map(effort => ({ effort, settings: { ultracode: false } })),
])("maps Claude effort $effort exactly as Local does", async ({ effort, settings, ...expected }) => {
  const { driver, queries } = setup();
  await driver.open({ ...input, effort });
  const turn = driver.prompt(text("ok")), query = queries[0], sent = await query.read();
  query.push(result(sent.uuid)); await turn;
  expect(query.args.options.settings).toEqual({ ...settings, fastMode: false });
  if ("topLevel" in expected) expect(query.args.options.effort).toBe(expected.topLevel);
  else expect(query.args.options).not.toHaveProperty("effort");
});

it.each(["low", "max", "ultracode"])("clears %s on a model change for the live query and later resume", async effort => {
  const { driver, queries } = setup();
  await driver.open({ ...input, effort });
  const first = driver.prompt(text("one")), query = queries[0], sent = await query.read();
  query.push(result(sent.uuid)); await first;
  await driver.setModel(input.model);
  expect(query.flagSettings).toEqual([]);
  await driver.setModel("claude-haiku-5-5");
  expect(query.flagSettings).toEqual([{ effortLevel: null, ultracode: false }]);
  const next = driver.prompt(text("two")), second = await query.read();
  query.push(result(second.uuid)); await next;
  expect(queries).toHaveLength(1);
  query.end(); await tick();
  const resumed = driver.prompt(text("three")), replacement = queries[1], third = await replacement.read();
  replacement.push(result(third.uuid)); await resumed;
  expect(replacement.args.options).toMatchObject({ model: "claude-haiku-5-5", resume: nativeId, settings: { ultracode: false } });
  expect(replacement.args.options).not.toHaveProperty("effort");
  expect(replacement.args.options.settings).not.toHaveProperty("effortLevel");
});

it("clears effort when the model changes before the first query", async () => {
  const { driver, queries } = setup();
  await driver.open({ ...input, effort: "low" });
  await driver.setModel("claude-haiku-5-5");
  const turn = driver.prompt(text("ok")), query = queries[0], sent = await query.read();
  query.push(result(sent.uuid)); await turn;
  expect(query.args.options).not.toHaveProperty("effort");
  expect(query.args.options.settings).not.toHaveProperty("effortLevel");
});

it("keeps one persistent query across prompts and changes the model through native control", async () => {
  const { driver, queries } = setup(); await driver.open(input);
  const first = driver.prompt(text("one")), query = queries[0], sent = await query.read();
  query.push(result(sent.uuid)); await expect(first).resolves.toMatchObject({ stopReason: "end_turn", effectiveModel: input.model });
  expect(query.closed).toBe(false);
  await driver.setModel("claude-opus-4-8"); expect(query.models).toEqual(["claude-opus-4-8"]);
  const next = driver.prompt(text("two")); const second = await query.read(); query.push(result(second.uuid));
  await expect(next).resolves.toMatchObject({ effectiveModel: "claude-opus-4-8" }); expect(queries).toHaveLength(1);
  expect(query.args.options).toMatchObject({ resume: nativeId, permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true, includePartialMessages: true, systemPrompt: { type: "preset", preset: "claude_code" } });
  expect(query.args.options).not.toHaveProperty("sessionId"); expect(query.args.options).not.toHaveProperty("canUseTool");
});

it("reserves a new UUID and only resumes after that native process has started", async () => {
  const { driver, queries } = setup(); const opened = await driver.open({ ...input, nativeSessionId: undefined });
  const first = driver.prompt(text("first")); const query = queries[0]; await query.read();
  expect(query.args.options.sessionId).toBe(opened.nativeSessionId); expect(query.args.options).not.toHaveProperty("resume");
  const systemPrompt = { type: "preset", preset: "claude_code",
    append: "This Zeros Cloud workspace runs Linux. Use apt-get for system packages. If the person syncs this workspace to their Mac, " +
      "that folder is a read-only mirror of this checkout: edit files here, never in the synced folder." };
  expect(query.args.options.systemPrompt).toEqual(systemPrompt);
  query.push({ type: "system", subtype: "init", session_id: opened.nativeSessionId });
  query.push(result(undefined, { session_id: opened.nativeSessionId })); await first;
  query.end(); await tick(); const next = driver.prompt(text("resume"));
  const resumed = queries[1]; await resumed.read(); expect(resumed.args.options.resume).toBe(opened.nativeSessionId);
  resumed.push(result(undefined, { session_id: opened.nativeSessionId })); await next;
  expect(resumed.args.options.systemPrompt).toEqual(systemPrompt);
});

it("appends the workspace instructions after the machine line", async () => {
  const { driver, queries } = setup(); await driver.open({ ...input, instructions: "The target branch for this workspace is origin/dev." });
  const turn = driver.prompt(text("ok")), query = queries[0], sent = await query.read();
  query.push(result(sent.uuid)); await turn;
  expect(query.args.options.systemPrompt).toMatchObject({ type: "preset", append: expect.stringMatching(/^This Zeros Cloud workspace runs Linux\.[^\n]*\n\nThe target branch for this workspace is origin\/dev\.$/) });
});

it("resolves the pinned SDK's platform executable without a PATH fallback", async () => {
  const h = harness(), driver = new ClaudeDriver({ query: h.query, environment: {} }); drivers.push(driver);
  await driver.open(input); const prompt = driver.prompt(text("hello")), query = h.queries[0], sent = await query.read();
  const executable = query.args.options.pathToClaudeCodeExecutable!;
  expect(executable).toMatch(/claude-agent-sdk-linux-(x64|arm64).*\/claude$/); await access(executable);
  query.push(result(sent.uuid)); await prompt;
});

it("sends inline settings over stdin only to the pinned runtime", async () => {
  const pinned = harness(), configured = setup(), pinnedDriver = new ClaudeDriver({ query: pinned.query, environment: {} }); drivers.push(pinnedDriver);
  for (const [driver, queries, delivery] of [[pinnedDriver, pinned.queries, "initialize"], [configured.driver, configured.queries, "argv"]] as const) {
    await driver.open(input); const prompt = driver.prompt(text("hello")), query = queries[0], sent = await query.read();
    expect(query.args.options.settingsDelivery).toBe(delivery);
    query.push(result(sent.uuid)); await prompt;
  }
});

it("accounts cumulative usage by turn and ignores a replayed result during the next turn", async () => {
  const { driver, queries } = setup(); await driver.open(input); const first = driver.prompt(text("one")), query = queries[0], one = await query.read();
  const usage = (cost: number, tokens: number) => ({ total_cost_usd: cost, modelUsage: { "claude-sonnet-4-6": { inputTokens: tokens, outputTokens: tokens / 2, costUSD: cost } } });
  const previous = result(one.uuid, { uuid: "first-result", ...usage(0.1, 100) }); query.push(previous);
  await expect(first).resolves.toMatchObject({ usage: { inputTokens: 100, outputTokens: 50, totalCostUsd: 0.1 } });
  let finished = false; const next = driver.prompt(text("two")).then(value => { finished = true; return value; }), two = await query.read();
  query.push(previous); await tick(); expect(finished).toBe(false);
  query.push(result(two.uuid, { uuid: "second-result", ...usage(0.15, 140) }));
  const response = await next; expect(response.usage).toMatchObject({ inputTokens: 40, outputTokens: 20 }); expect(response.usage?.totalCostUsd).toBeCloseTo(0.05);
});

const logins = [
  { login: { oauthToken: "offline-oauth-placeholder" }, name: "CLAUDE_CODE_OAUTH_TOKEN" },
  { login: { apiKey: "offline-api-key-placeholder" }, name: "ANTHROPIC_API_KEY" },
];

it.each(logins)("allows only $name and cancels unsupported native questions immediately", async ({ login, name }) => {
  const { driver, queries } = setup(), events: SessionNotification[] = [];
  driver.onEvent(event => events.push(event));
  await driver.open({ ...input, oauthToken: undefined, ...login }); const prompt = driver.prompt(text("hello"));
  const query = queries[0], sent = await query.read(), options = query.args.options;
  expect(Object.keys(options.env!).sort()).toEqual([name, "GIT_ASKPASS", "HOME", "PATH"].sort());
  expect(options.env![name] === (login.oauthToken ?? login.apiKey)).toBe(true);
  expect(await options.onUserDialog!({ dialogKind: "unknown", payload: {} } as never, {} as never)).toEqual({ behavior: "cancelled" });
  expect(await options.onElicitation!({} as never, {} as never)).toEqual({ action: "cancel" });
  expect(events.filter(event => event.update.sessionUpdate === "error_notice").map(event => event.update)).toMatchObject([
    { sessionUpdate: "error_notice", code: "cloud-question-unsupported", severity: "warning", recoverable: true,
      message: expect.stringMatching(/cloud workspaces.*Local workspace/i) },
    { sessionUpdate: "error_notice", code: "cloud-mcp-elicitation-unsupported", severity: "warning", recoverable: true,
      message: expect.stringMatching(/cloud workspaces.*Local workspace/i) },
  ]);
  query.push(result(sent.uuid)); await prompt;
  await driver.dispose();
  await options.onUserDialog!({ dialogKind: "unknown", payload: {} } as never, {} as never);
  expect(events.filter(event => event.update.sessionUpdate === "error_notice")).toHaveLength(2);
});

it("does not finish the active prompt on a child, autonomous, or old correlated result", async () => {
  const { driver, queries } = setup(); const events: SessionNotification[] = []; driver.onEvent(event => events.push(event));
  await driver.open(input); let finished = false; const prompt = driver.prompt(text("hello")).then(value => { finished = true; return value; });
  const query = queries[0], sent = await query.read();
  for (const extra of [{ parent_tool_use_id: "child" }, { agent_id: "child" }, { origin: { kind: "task_notification" } }, { user_message_uuid: "older-turn" }, { num_turns: 0, result_index: 1, queued_turn_count: 1 }]) {
    query.push(result(undefined, extra)); await tick(); expect(finished).toBe(false);
  }
  query.push(result(sent.uuid, { origin: { kind: "task_notification" } })); await prompt;
  expect(finished).toBe(true); expect(events.length).toBeGreaterThan(0);
});

it("waits for authoritative steering receipts, including after the foreground result", async () => {
  const { driver, queries } = setup(); await driver.open(input); const prompt = driver.prompt(text("hello"));
  const query = queries[0], sent = await query.read(); let settled = false;
  const steer = driver.steer(text("follow up")).then(value => { settled = true; return value; }); const follow = await query.read();
  query.push({ type: "user", uuid: follow.uuid, message: follow.message }); await tick(); expect(settled).toBe(false);
  query.push({ type: "command_lifecycle", state: "started", command_uuid: follow.uuid, parent_tool_use_id: "child" }); await tick(); expect(settled).toBe(false);
  query.push(result(sent.uuid, { queued_turn_count: 1 })); await prompt; expect(settled).toBe(false);
  query.push({ type: "command_lifecycle", state: "started", command_uuid: follow.uuid }); await expect(steer).resolves.toBe("delivered");
});

it("bounds missing steering receipts after a result with no queued work", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { driver, queries } = setup(); await driver.open(input); const prompt = driver.prompt(text("hello"));
  const query = queries[0], sent = await query.read(); const steer = driver.steer(text("follow up")); await query.read();
  query.push(result(sent.uuid)); await prompt; await vi.advanceTimersByTimeAsync(5_000);
  await expect(steer).resolves.toBe("interrupted");
});

it("Stop discards unpulled input, settles uncertain receipts, and fences late native output", async () => {
  const { driver, queries } = setup(); const events: SessionNotification[] = []; driver.onEvent(event => events.push(event)); await driver.open(input);
  const prompt = driver.prompt(text("hello")), query = queries[0]; await query.read();
  const pulled = driver.steer(text("pulled")); await query.read(); const buffered = driver.steer(text("buffered"));
  await driver.interrupt(); await expect(prompt).resolves.toMatchObject({ stopReason: "cancelled" });
  await expect(pulled).resolves.toBe("interrupted"); await expect(buffered).resolves.toBe("queued"); expect(query.closed).toBe(true);
  const before = events.length;
  query.push({ type: "assistant", message: { id: "late", role: "assistant", content: [{ type: "text", text: "late" }] } }); await tick(); expect(events).toHaveLength(before);
  const next = driver.prompt(text("new explicit send")), resumed = queries[1]; const sent = await resumed.read();
  expect(resumed.args.options.resume).toBe(nativeId); resumed.push(result(sent.uuid)); await next;
});

it("fails a lost stream and rejects a different native session without replaying input", async () => {
  const { driver, queries } = setup(); await driver.open(input); const prompt = driver.prompt(text("hello")); const failed = expect(prompt).rejects.toThrow(/ended|closed/i);
  await queries[0].read(); queries[0].end(); await failed; expect(queries).toHaveLength(1);
  const next = driver.prompt(text("again")); const mismatch = expect(next).rejects.toThrow(/session/i); await queries[1].read();
  queries[1].push({ type: "system", subtype: "init", session_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }); await mismatch;
});

it.each(logins)("ends a 401 turn cleanly and redacts $name from events and errors", async ({ login }) => {
  const { driver, queries } = setup(); const events: SessionNotification[] = []; driver.onEvent(event => events.push(event));
  await driver.open({ ...input, oauthToken: undefined, ...login });
  const failure = driver.prompt(text("hello")).catch((error: unknown) => error), query = queries[0], sent = await query.read();
  const secret = login.oauthToken ?? login.apiKey;
  query.push(result(sent.uuid, { subtype: "error_during_execution", is_error: true, errors: [`401 unauthorized ${secret}`] }));
  const error = await failure;
  expect(error instanceof Error && /401|authentication/i.test(error.message)).toBe(true);
  expect(error instanceof Error && error.message.includes(secret)).toBe(false);
  expect(error).toMatchObject({ rawMessage: expect.stringContaining("401 unauthorized") });
  expect((error as { rawMessage: string }).rawMessage).not.toContain(secret);
  expect(JSON.stringify(events).includes(secret)).toBe(false); expect(queries).toHaveLength(1);
});

it("reports background failure and recovery after a completed prompt, and marks lost background work", async () => {
  const { driver, queries } = setup(), events: SessionNotification[] = []; driver.onEvent(event => events.push(event)); await driver.open(input);
  const prompt = driver.prompt(text("hello")), query = queries[0], sent = await query.read(); query.push(result(sent.uuid)); await prompt;
  query.push(result(undefined, { subtype: "error_during_execution", is_error: true, errors: ["401 authentication expired"], origin: { kind: "task_notification" } })); await tick();
  expect(events.some(event => event.update.sessionUpdate === "error_notice" && event.update.code === "claude-background-failed")).toBe(true);
  query.push(result(undefined, { origin: { kind: "task_notification" } })); await tick();
  expect(events.some(event => event.update.sessionUpdate === "error_notice" && event.update.code === "claude-background-recovered")).toBe(true);
  query.push({ type: "system", subtype: "task_started", task_id: "unfinished", description: "Background task", is_backgrounded: true }); await tick(); query.end(); await tick();
  expect(events.some(event => event.update.sessionUpdate === "error_notice" && event.update.code === "claude-background-transport-closed")).toBe(true);
});


it.each([
  { name: "an unchecked Auto mode action", denials: [{ tool_name: "Bash", tool_use_id: "unchecked", tool_input: { command: "rm -rf build" }, auto_mode_unchecked: "no_verdict" }], closed: false },
  { name: "a checked denial", denials: [{ tool_name: "Bash", tool_use_id: "checked", tool_input: { command: "rm -rf build" } }], closed: true },
])("treats the process exit after a reply with $name accordingly", async ({ denials, closed }) => {
  const { driver, queries } = setup(), events: SessionNotification[] = []; driver.onEvent(event => events.push(event)); await driver.open(input);
  const prompt = driver.prompt(text("clean the build")).catch((error: unknown) => error), query = queries[0], sent = await query.read();
  query.push(result(sent.uuid, { is_error: true, result: "Build cleaned up.", permission_denials: denials }));
  const settled = await prompt;
  if (closed) expect(settled).toBeInstanceOf(Error);
  else expect(settled).toMatchObject({ stopReason: "end_turn" });
  query.fail(new Error("Claude Code returned an error result: Build cleaned up.")); await tick();
  expect(events.some(event => event.update.sessionUpdate === "error_notice" && event.update.code === "claude-background-transport-closed")).toBe(closed);
  expect(events.filter(event => event.update.sessionUpdate === "error_notice" && event.update.code === "claude-auto-unchecked")).toHaveLength(closed ? 0 : 1);
});

it("waits for a cloud answer and returns native question labels through the dialog", async () => {
  const { driver, queries } = setup();
  let answer!: (response: QuestionResponse) => void;
  const onQuestion = vi.fn((_request: QuestionRequest) => new Promise<QuestionResponse>(resolve => { answer = resolve; }));
  await driver.open({ ...input, onQuestion });
  const turn = driver.prompt(text("hello")), query = queries[0], sent = await query.read();
  const payload = { questions: [{ question: "Which route?", header: "Route", options: [{ label: "A", description: "First" }, { label: "B" }] }] };
  let settled = false;
  const dialog = query.args.options.onUserDialog!({ dialogKind: "ask_user_question", toolUseID: "native-question", payload } as never,
    { signal: new AbortController().signal } as never).then(value => { settled = true; return value; });
  await tick();
  expect(onQuestion).toHaveBeenCalledOnce(); expect(settled).toBe(false);
  expect(onQuestion.mock.calls[0]![0]).toMatchObject({ nativeRequestId: "native-question", blocking: true,
    questions: [{ id: "q0", options: [{ id: "o0", label: "A" }, { id: "o1", label: "B" }], allowOther: true }] });
  answer({ outcome: { outcome: "answered", answers: [{ questionId: "q0", selectedOptionIds: ["o1"], freeText: "because" }] } });
  expect(await dialog).toEqual({ behavior: "completed", result: { questions: payload.questions, answers: { "Which route?": "B, because" } } });
  query.push(result(sent.uuid)); await turn;
});

it("asks an MCP server's form in the chat's question card and sends the answer back (D47)", async () => {
  const { driver, queries } = setup(), events: SessionNotification[] = [];
  driver.onEvent(event => events.push(event));
  let answer!: (response: QuestionResponse) => void;
  const onQuestion = vi.fn((_request: QuestionRequest) => new Promise<QuestionResponse>(resolve => { answer = resolve; }));
  await driver.open({ ...input, onQuestion });
  const turn = driver.prompt(text("hello")), query = queries[0], sent = await query.read();
  const form = { serverName: "Figma", message: "Figma needs a file to open", mode: "form", elicitationId: "figma-1",
    requestedSchema: { type: "object", properties: { file: { type: "string", title: "File" } }, required: ["file"] } };
  const pending = query.args.options.onElicitation!(form as never, { signal: new AbortController().signal } as never);
  await tick();
  expect(onQuestion).toHaveBeenCalledWith(expect.anything(), expect.anything(),
    expect.objectContaining({ requestedSchema: expect.objectContaining({ required: ["file"] }) }));
  expect(onQuestion).toHaveBeenCalledOnce();
  const request = onQuestion.mock.calls[0]![0];
  expect(request).toMatchObject({ toolCallId: "mcp-elicitation:figma-1", nativeRequestId: "figma-1", blocking: true, allowDecline: true,
    questions: [{ id: "file", header: "Figma", mcpField: { type: "string" } }] });
  // The question's row in the transcript is the same tool call the card answers.
  expect(events.some(event => event.update.sessionUpdate === "tool_call" && event.update.toolCallId === "mcp-elicitation:figma-1")).toBe(true);
  answer({ outcome: { outcome: "answered", answers: [{ questionId: "file", selectedOptionIds: [], freeText: "Design system v2" }] } });
  expect(await pending).toEqual({ action: "accept", content: { file: "Design system v2" } });
  // Decline goes back as decline; a sign-in link stays unsupported in the cloud.
  const declined = query.args.options.onElicitation!({ ...form, elicitationId: "figma-2" } as never, { signal: new AbortController().signal } as never);
  await tick(); answer({ outcome: { outcome: "declined" } });
  expect(await declined).toMatchObject({ action: "decline" });
  expect(await query.args.options.onElicitation!({ serverName: "Figma", mode: "url", url: "https://figma.com/oauth", elicitationId: "u" } as never,
    { signal: new AbortController().signal } as never)).toEqual({ action: "cancel" });
  expect(onQuestion).toHaveBeenCalledTimes(2);
  query.push(result(sent.uuid)); await turn;
});

it("starts a Plan query with its native approval hook and without bypass permission", async () => {
  const { driver, queries } = setup();
  const selected = { ...input, modeId: "plan", onQuestion: vi.fn(async () => ({ outcome: { outcome: "dismissed" as const } })),
    onPermission: vi.fn(async () => ({ outcome: { outcome: "cancelled" as const } })) };
  await driver.open(selected);
  const turn = driver.prompt(text("plan only")), query = queries[0], sent = await query.read();
  expect(query.args.options.permissionMode).toBe("plan");
  expect(query.args.options).not.toHaveProperty("allowDangerouslySkipPermissions");
  expect(query.args.options.canUseTool).toBeTypeOf("function");
  query.push(result(sent.uuid)); await turn;
});

it.each([
  { defaultToNo: true },
  { suppressAlwaysAllowRule: true },
  { matchedAskRule: { source: "projectSettings", toolName: "Bash" } },
])("preserves native explicit-approval requirements through the cloud callback: %j", async flags => {
  const { driver, queries } = setup();
  const onPermission = vi.fn(async () => ({ outcome: { outcome: "cancelled" as const } }));
  await driver.open({ ...input, modeId: "plan", onPermission });
  const turn = driver.prompt(text("plan")), query = queries[0], sent = await query.read();
  try {
    await query.args.options.canUseTool!("Bash", { command: "git status" }, {
      signal: new AbortController().signal, toolUseID: "explicit", ...flags,
    } as never);
    expect(onPermission).toHaveBeenCalledWith(expect.objectContaining({ requiresExplicitApproval: true, allowLocalPolicies: false }), expect.any(AbortSignal));
  } finally { query.push(result(sent.uuid)); await turn; }
});

it("shows a call Auto mode couldn't check as an explicit Approve once gate without permission updates", async () => {
  const { driver, queries } = setup();
  const onPermission = vi.fn(async () => ({ outcome: { outcome: "selected" as const, optionId: "allow_once" } }));
  await driver.open({ ...input, modeId: "plan", onPermission });
  const turn = driver.prompt(text("plan")), query = queries[0], sent = await query.read();
  try {
    const decision = await query.args.options.canUseTool!("Bash", { command: "git status" }, {
      signal: new AbortController().signal, toolUseID: "unchecked", autoModeUnchecked: true,
      suggestions: [{ type: "addRules", behavior: "allow", destination: "session", rules: [{ toolName: "Bash" }] }],
    } as never);
    expect(onPermission).toHaveBeenCalledWith(expect.objectContaining({ requiresExplicitApproval: true, allowLocalPolicies: false,
      approveOnce: true, title: "Auto mode couldn't check this" }), expect.any(AbortSignal));
    expect(decision).toEqual({ behavior: "allow", updatedInput: { command: "git status" } });
  } finally { query.push(result(sent.uuid)); await turn; }
});

it.each([
  { optionId: "allow_once", updatedPermissions: undefined },
  { optionId: "allow_always", updatedPermissions: undefined },
  { optionId: "allow_project", updatedPermissions: [{ type: "addRules", behavior: "allow", destination: "localSettings", rules: [{ toolName: "WebFetch", ruleContent: "domain:example.com" }] }] },
])("offers the Local chat and workspace choices on an ordinary cloud gate: $optionId", async ({ optionId, updatedPermissions }) => {
  const { driver, queries } = setup();
  const onPermission = vi.fn(async () => ({ outcome: { outcome: "selected" as const, optionId } }));
  await driver.open({ ...input, modeId: "plan", onPermission });
  const turn = driver.prompt(text("plan")), query = queries[0], sent = await query.read();
  try {
    const decision = await query.args.options.canUseTool!("WebFetch", { url: "https://example.com" }, {
      signal: new AbortController().signal, toolUseID: "fetch",
      suggestions: [{ type: "addRules", behavior: "allow", destination: "session", rules: [{ toolName: "WebFetch", ruleContent: "domain:example.com" }] },
        { type: "setMode", mode: "acceptEdits", destination: "session" }],
    } as never);
    const request = (onPermission.mock.calls[0] as unknown as [RequestPermissionRequest])[0];
    expect(request.allowLocalPolicies).toBeUndefined();
    expect(request.requiresExplicitApproval).toBeUndefined();
    expect(request.options).toEqual([
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      { optionId: "allow_always", name: "Allow for this chat", kind: "allow_always" },
      { optionId: "allow_project", name: "Allow for this workspace: WebFetch domain:example.com", kind: "allow_always_project" },
      { optionId: "reject_once", name: "Deny", kind: "reject_once" },
    ]);
    expect(decision).toEqual({ behavior: "allow", updatedInput: { url: "https://example.com" }, ...(updatedPermissions ? { updatedPermissions } : {}) });
  } finally { query.push(result(sent.uuid)); await turn; }
});

it("names every command rule offered in Plan without changing the chat choice", async () => {
  const { driver, queries } = setup();
  const onPermission = vi.fn(async () => ({ outcome: { outcome: "selected" as const, optionId: "allow_always" } }));
  await driver.open({ ...input, modeId: "plan", onPermission });
  const turn = driver.prompt(text("plan")), query = queries[0], sent = await query.read();
  try {
    const command = "pnpm vitest run && git status";
    const suggestions = ["pnpm vitest *", "git status"].map(ruleContent => ({
      type: "addRules", behavior: "allow", destination: "session", rules: [{ toolName: "Bash", ruleContent }],
    }));
    const decision = await query.args.options.canUseTool!("Bash", { command }, {
      signal: new AbortController().signal, toolUseID: "tests", suggestions,
    } as never);
    const request = (onPermission.mock.calls[0] as unknown as [RequestPermissionRequest])[0];
    expect(request.options.map(o => o.name)).toEqual(["Allow once", "Allow all commands in this chat",
      "Allow for this workspace: pnpm vitest *, git status", "Deny"]);
    expect(decision).toEqual({ behavior: "allow", updatedInput: { command } });
  } finally { query.push(result(sent.uuid)); await turn; }
});

it.each([
  { tool: "Bash", project: undefined },
  { tool: "Edit", project: "Allow all edits in this workspace" },
])("never synthesizes a broad workspace rule except for edit tools: $tool", async ({ tool, project }) => {
  const { driver, queries } = setup();
  const onPermission = vi.fn(async () => ({ outcome: { outcome: "selected" as const, optionId: "allow_project" } }));
  await driver.open({ ...input, modeId: "plan", onPermission });
  const turn = driver.prompt(text("plan")), query = queries[0], sent = await query.read();
  try {
    const decision = await query.args.options.canUseTool!(tool, {}, { signal: new AbortController().signal, toolUseID: "tool",
      suggestions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }] } as never);
    const request = (onPermission.mock.calls[0] as unknown as [RequestPermissionRequest])[0];
    expect(request.options.find(option => option.kind === "allow_always_project")?.name).toBe(project);
    expect(decision).toEqual(project
      ? { behavior: "allow", updatedInput: {}, updatedPermissions: [{ type: "addRules", behavior: "allow", destination: "localSettings",
        rules: ["Write", "Edit", "MultiEdit", "NotebookEdit"].map(toolName => ({ toolName })) }] }
      : { behavior: "deny", message: "User denied this tool call." });
  } finally { query.push(result(sent.uuid)); await turn; }
});

it.each([
  { tool: "ExitPlanMode", flags: {} },
  { tool: "WebFetch", flags: { defaultToNo: true } },
  { tool: "WebFetch", flags: { autoModeUnchecked: true } },
])("keeps a plan exit and an explicit gate once-only and refuses a broader stale choice: $tool $flags", async ({ tool, flags }) => {
  const { driver, queries } = setup();
  const onPermission = vi.fn(async () => ({ outcome: { outcome: "selected" as const, optionId: "allow_always" } }));
  await driver.open({ ...input, modeId: "plan", onPermission });
  const turn = driver.prompt(text("plan")), query = queries[0], sent = await query.read();
  try {
    const decision = await query.args.options.canUseTool!(tool, {}, { signal: new AbortController().signal, toolUseID: "once", ...flags,
      suggestions: [{ type: "addRules", behavior: "allow", destination: "session", rules: [{ toolName: tool }] }] } as never);
    const request = (onPermission.mock.calls[0] as unknown as [RequestPermissionRequest])[0];
    expect(request.allowLocalPolicies).toBe(false);
    expect(request.options.map(option => option.optionId)).toEqual(["allow_once", "reject_once"]);
    expect(decision).toEqual({ behavior: "deny", message: "User denied this tool call." });
  } finally { query.push(result(sent.uuid)); await turn; }
});

it.each([
  { modeId: "plan", person: true, asks: true },
  { modeId: "plan", person: false, asks: false },
  { modeId: "bypass", person: true, asks: false },
])("asks about unchecked Auto mode calls only through a person's permission channel: %j", async ({ modeId, person, asks }) => {
  const { driver, queries } = setup();
  await driver.open({ ...input, modeId, ...(person ? { onPermission: vi.fn(async () => ({ outcome: { outcome: "cancelled" as const } })) } : {}) });
  const turn = driver.prompt(text("plan")), query = queries[0], sent = await query.read();
  expect(query.args.options.canUseTool).toBeTypeOf(modeId === "plan" ? "function" : "undefined");
  expect(query.args.options.askWhenAutoModeCannotCheck).toBe(asks ? true : undefined);
  query.push(result(sent.uuid)); await turn;
});

it("deduplicates Claude tool/dialog questions and uses only the tool's answer channel", async () => {
  const { driver, queries } = setup();
  let answer!: (response: QuestionResponse) => void;
  const onQuestion = vi.fn((_request: QuestionRequest) => new Promise<QuestionResponse>(resolve => { answer = resolve; }));
  await driver.open({ ...input, modeId: "plan", onQuestion });
  const turn = driver.prompt(text("ask")), query = queries[0], sent = await query.read(), signal = new AbortController().signal;
  const payload = { questions: [{ question: "Route?", options: [{ label: "A" }, { label: "B" }] }] };
  const dialog = query.args.options.onUserDialog!({ dialogKind: "ask_user_question", toolUseID: "native-ask", payload } as never, { signal } as never);
  const tool = query.args.options.canUseTool!("AskUserQuestion", payload, { signal, toolUseID: "native-ask" } as never);
  await tick(); expect(onQuestion).toHaveBeenCalledOnce();
  answer({ outcome: { outcome: "answered", answers: [{ questionId: "q0", selectedOptionIds: ["o1"] }] } });
  expect(await dialog).toEqual({ behavior: "cancelled" });
  expect(await tool).toEqual({ behavior: "deny", message: "The user answered your question(s):\n- Route? → B" });
  query.push(result(sent.uuid)); await turn;
});

it("keeps a denied plan in Plan and rebuilds creation-only permission options on the next explicit send", async () => {
  const { driver, queries } = setup();
  const onPermission = vi.fn(async () => ({ outcome: { outcome: "selected" as const, optionId: "reject_once" } }));
  await driver.open({ ...input, modeId: "plan", onPermission });
  const turn = driver.prompt(text("plan")), query = queries[0], sent = await query.read();
  const approval = await query.args.options.canUseTool!("ExitPlanMode", { plan: "Write a test" }, { signal: new AbortController().signal, toolUseID: "plan" } as never);
  expect(approval).toEqual({ behavior: "deny", message: "User denied this tool call." });
  expect(query.modes).toEqual([]); expect(query.closed).toBe(false);
  query.push(result(sent.uuid)); await turn;
  await driver.setMode("bypass");
  const next = driver.prompt(text("execute")), rebuilt = queries[1], message = await rebuilt.read();
  expect(query.closed).toBe(true); expect(rebuilt.args.options).toMatchObject({ permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true });
  expect(rebuilt.args.options.canUseTool).toBeUndefined(); rebuilt.push(result(message.uuid)); await next;
});

it("fails an explicit Plan turn if the native runtime announces bypass without approval", async () => {
  const { driver, queries } = setup(); await driver.open({ ...input, modeId: "plan" });
  const turn = driver.prompt(text("plan")), query = queries[0]; void turn.catch(() => {}); await query.read();
  query.push({ type: "system", subtype: "init", session_id: nativeId, permissionMode: "bypassPermissions" }); await tick();
  expect(query.closed).toBe(true);
  await expect(turn).rejects.toThrow(/Plan mode/);
});

it("accepts an approved native Plan exit, but requires a new approval after explicitly returning to Plan", async () => {
  const { driver, queries } = setup();
  await driver.open({ ...input, modeId: "plan", onPermission: async () => ({ outcome: { outcome: "selected", optionId: "allow_once" } }) });
  const turn = driver.prompt(text("plan")); void turn.catch(() => {});
  const query = queries[0]; await query.read();
  const approved = await query.args.options.canUseTool!("ExitPlanMode", { plan: "Write a test" }, { signal: new AbortController().signal, toolUseID: "plan" } as never);
  expect(approved).toMatchObject({ behavior: "allow" });
  query.push({ type: "system", subtype: "status", permissionMode: "bypassPermissions" }); await tick();
  expect(query.closed).toBe(false);
  await driver.setMode("plan");
  query.push({ type: "system", subtype: "status", permissionMode: "bypassPermissions" }); await tick();
  expect(query.closed).toBe(true);
  await expect(turn).rejects.toThrow(/Plan mode/);
});

describe("Full access chosen in a turn that began in Plan", () => {
  /** As Claude answers there: only its own launch can allow it. */
  async function planning(refusal = "Cannot set permission mode to bypassPermissions because the session was not launched with --dangerously-skip-permissions", optionId = "reject_once") {
    const { driver, queries } = setup(), modes: string[] = [];
    driver.onEvent(({ update }) => { if (update.sessionUpdate === "current_mode_update") modes.push(update.currentModeId); });
    await driver.open({ ...input, modeId: "plan", onPermission: async () => ({ outcome: { outcome: "selected", optionId } }) });
    const turn = driver.prompt(text("plan")), query = queries[0], sent = await query.read(), waits: { gate?: Promise<void> } = {};
    void turn.catch(() => {});
    query.setPermissionMode = async mode => {
      if (mode === "bypassPermissions") { await waits.gate; throw new Error(refusal); }
      query.modes.push(mode);
      query.push({ type: "system", subtype: "status", permissionMode: mode });
      await tick();
      return undefined;
    };
    const hook = query.args.options.hooks!.PreToolUse![0]!.hooks[0]!;
    /** Whether a step goes on without a question. */
    const free = async (tool_name: string) => "hookSpecificOutput" in await hook({ hook_event_name: "PreToolUse", tool_name, tool_input: {} } as never, "t", { signal: new AbortController().signal });
    return { driver, query, queries, modes, waits, free, end: async () => { query.push(result(sent.uuid)); await turn; } };
  }

  it("holds for the rest of it, but never for a plan or a question, and ends with Plan", async () => {
    const f = await planning();
    expect(await f.free("Bash")).toBe(false);
    await f.driver.setMode("bypass");
    expect([await f.free("Bash"), await f.free("Write"), await f.free("ExitPlanMode"), await f.free("AskUserQuestion")]).toEqual([true, true, false, false]);
    expect([f.query.modes, f.query.closed, f.modes.at(-1)]).toEqual([["default"], false, "bypass"]);
    // Claude can go back into Plan by itself.
    f.query.push({ type: "system", subtype: "status", permissionMode: "plan" }); await tick();
    expect(await f.free("Bash")).toBe(false);
    await f.driver.setMode("bypass");
    const back = f.driver.setMode("plan");
    expect(await f.free("Bash")).toBe(false);
    await back;
    expect([await f.free("Bash"), f.query.modes.at(-1)]).toEqual([false, "plan"]);
    await f.end();
  });

  it("doesn't take Claude out of Plan for a choice that the person has changed meanwhile", async () => {
    const f = await planning();
    let answer!: () => void; f.waits.gate = new Promise(resolve => { answer = resolve; });
    const first = f.driver.setMode("bypass"); await tick();
    const second = f.driver.setMode("plan"); answer();
    await Promise.all([first, second]);
    expect([f.query.modes, await f.free("Bash"), f.modes.at(-1)]).toEqual([["plan"], false, "plan"]);
    await f.end();
  });

  it.each([
    ["Cannot set permission mode to bypassPermissions because it is disabled by settings or configuration", "Full access is turned off in Claude’s settings."],
    ["Bypass permissions is on hold in this session and can't be turned on from here.", "Full access is turned off in Claude’s settings."],
    ["Query closed", "Couldn’t change the mode. Try again."],
  ])("is refused after: %s", async (refusal, words) => {
    const f = await planning(refusal);
    await expect(f.driver.setMode("bypass")).rejects.toThrow(words);
    expect([f.query.modes, await f.free("Bash"), f.modes]).toEqual([[], false, []]);
    // Claude may still not leave Plan by itself.
    f.query.push({ type: "system", subtype: "status", permissionMode: "default" }); await tick();
    expect(f.query.closed).toBe(true);
  });

  it.each([[undefined, true], ["helper", false]])("comes with the person's yes to a plan of the chat itself (agent %s: %s)", async (agentID, free) => {
    const f = await planning(undefined, "allow_once"), leave = () => f.query.args.options.canUseTool!("ExitPlanMode", { plan: "Write a test" }, { signal: new AbortController().signal, toolUseID: "plan", ...(agentID && { agentID }) } as never);
    expect(await leave()).toMatchObject({ behavior: "allow" });
    expect(await f.free("Bash")).toBe(false);
    f.query.push({ type: "system", subtype: "status", permissionMode: "default" }); await tick();
    expect([await f.free("Bash"), await f.free("ExitPlanMode"), f.query.modes]).toEqual([free, false, []]);
    await f.end();
  });

  it("ends with Plan also when the person goes back to it right after their yes to a plan", async () => {
    const f = await planning(undefined, "allow_once"); let answer!: () => void; f.waits.gate = new Promise(resolve => { answer = resolve; });
    const approved = f.query.args.options.canUseTool!("ExitPlanMode", { plan: "Write a test" }, { signal: new AbortController().signal, toolUseID: "plan" } as never); await tick();
    await f.driver.setMode("plan"); answer(); await approved;
    expect(await f.free("Bash")).toBe(false);
    // The next Full access isn't taken for that plan's, which Claude would be leaving by itself.
    await f.driver.setMode("bypass");
    expect([f.query.modes, await f.free("Bash")]).toEqual([["plan", "default"], true]);
    await f.end();
  });

  it("is Claude's own from the next message on", async () => {
    const f = await planning();
    await f.driver.setMode("bypass"); await f.end();
    const next = f.driver.prompt(text("go on")), rebuilt = f.queries[1], sent = await rebuilt.read();
    expect(rebuilt.args.options).toMatchObject({ permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true });
    expect(rebuilt.args.options.hooks?.PreToolUse).toBeUndefined();
    rebuilt.push(result(sent.uuid)); await next;
  });
});

it("does not publish an older live mode reply over the user's later selection", async () => {
  const { driver, queries } = setup(), events: SessionNotification[] = [];
  driver.onEvent(event => events.push(event)); await driver.open(input);
  const turn = driver.prompt(text("continue")), query = queries[0], sent = await query.read();
  let release!: () => void;
  query.setPermissionMode = mode => mode === "plan" ? new Promise(resolve => { release = () => resolve(undefined); }) : Promise.resolve(undefined);
  const older = driver.setMode("plan"); await tick();
  await driver.setMode("bypass"); release(); await older;
  const modes = events.flatMap(event => event.update.sessionUpdate === "current_mode_update" ? [event.update.currentModeId] : []);
  expect(modes.at(-1)).toBe("bypass");
  query.push(result(sent.uuid)); await turn;
});

it("compacts without a turn through the native /compact input and settles on its own result", async () => {
  const { driver, queries } = setup(), events: SessionNotification[] = [];
  driver.onEvent(event => events.push(event));
  await driver.open(input);
  const { settled } = await driver.compact();
  const query = queries[0], sent = await query.read();
  expect(sent.message).toEqual({ role: "user", content: "/compact" });
  await expect(driver.prompt(text("too early"))).rejects.toThrow("active turn");
  let done = false; void settled.then(() => { done = true; });
  query.push({ type: "system", subtype: "status", status: "compacting", session_id: nativeId });
  query.push({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: 1000 }, session_id: nativeId });
  await tick();
  expect(done).toBe(false);
  query.push(result(sent.uuid, { result: "Compacted" }));
  await settled;
  const rows = events.flatMap(({ update }) => update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update" ? [update] : []);
  expect(rows[0]).toMatchObject({ sessionUpdate: "tool_call", kind: "compaction", rawInput: { trigger: "manual" } });
  expect(rows.at(-1)).toMatchObject({ title: "Context compacted", status: "completed" });
  expect(events.some(({ update }) => update.sessionUpdate === "error_notice")).toBe(false);
  // The next turn runs on the same query after the compaction.
  const turn = driver.prompt(text("next")), next = await query.read();
  query.push(result(next.uuid)); await turn;
  expect(queries).toHaveLength(1);
});

it("releases a compaction on Stop", async () => {
  const { driver, queries } = setup();
  await driver.open(input);
  const { settled } = await driver.compact();
  await queries[0].read();
  await driver.interrupt();
  await settled;
  expect(queries[0].closed).toBe(true);
});

it("reports the live query's MCP servers and waits for the next message without one", async () => {
  const { driver, queries } = setup();
  await driver.open(input);
  expect(await driver.toolsInventory()).toMatchObject({ state: "partial", entries: [], groups: [{ kind: "mcp", state: "partial", entries: [] }] });
  const turn = driver.prompt(text("hello")), query = queries[0]!, sent = await query.read();
  const status = vi.fn(async () => [
    { name: "docs", status: "connected" }, { name: "broken", status: "failed", error: "PRIVATE_UPSTREAM_DIAGNOSTIC" },
    { name: "login", status: "needs-auth" }, { name: "slow", status: "pending" }, { name: "off", status: "disabled" },
  ]);
  Object.assign(query, { mcpServerStatus: status });
  const snapshot = await driver.toolsInventory();
  expect(snapshot.groups![0]!.entries).toEqual([
    { id: "docs", name: "docs", status: "connected" },
    { id: "broken", name: "broken", status: "error", detail: "Claude could not connect to this server." },
    { id: "login", name: "login", status: "needs-auth", detail: "This server needs sign-in." },
    { id: "slow", name: "slow", status: "connecting" },
  ]);
  expect(JSON.stringify(snapshot)).not.toContain("PRIVATE_UPSTREAM_DIAGNOSTIC");
  query.push(result(sent.uuid)); await turn;
  status.mockImplementationOnce(() => new Promise(() => {}));
  vi.useFakeTimers();
  const pending = driver.toolsInventory();
  const rejected = expect(pending).rejects.toThrow("Could not read this chat's tool connections. Refresh to retry.");
  await vi.advanceTimersByTimeAsync(5_000);
  await rejected;
});

it.each([true, "projectless"] as const)("confines Bot parent %s to its private MCP tools", async botParent => {
  const { driver, queries } = setup();
  await driver.open({ ...input, modeId: "plan", botParent,
    mcpServers: { zeros_workspace: { type: "http", url: "http://127.0.0.1:1", headers: {} } } });
  const turn = driver.prompt(text("inspect the tests")), query = queries[0]!, sent = await query.read();
  const options = query.args.options;
  expect(options).toMatchObject({ tools: [], strictMcpConfig: true, settingSources: [], permissionMode: "dontAsk",
    systemPrompt: expect.stringContaining("ReplyToOwner") });
  const names = ["ListProjectFiles", "ReadProjectFile", "ReplyToOwner"];
  if (botParent === "projectless") names.unshift("ListProjects");
  expect(options.allowedTools).toEqual(names.map(name => "mcp__zeros_workspace__" + name));
  expect(String(options.systemPrompt).includes("ListProjects")).toBe(botParent === "projectless");
  expect(options.systemPrompt).toMatch(/attachment.*file\.name.*file\.markdown/s);
  expect(await options.canUseTool!("Bash", {}, {} as never)).toMatchObject({ behavior: "deny" });
  expect(options.env).not.toHaveProperty("GIT_ASKPASS");
  expect(options.env).not.toHaveProperty("CLAUDE_CODE_SIMPLE");
  expect(options.env).toMatchObject({ HOME: input.cwd, TMPDIR: input.cwd, CLAUDE_CODE_TMPDIR: input.cwd,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" });
  await expect(driver.setMode("bypass")).rejects.toThrow("Invalid parent mode");
  await driver.setMode("plan");
  expect(query.modes).toEqual(["dontAsk"]);
  query.push(result(sent.uuid)); await turn;
});

it("does not intercept an ordinary Claude session ending", async () => {
  const { driver, queries } = setup();
  await driver.open(input);
  const turn = driver.prompt(text("ok")), query = queries[0]!, sent = await query.read();
  expect(query.args.options.hooks?.Stop).toBeUndefined();
  query.push(result(sent.uuid));
  await turn;
});

it.each(["interrupt", "dispose"] as const)("settles live commands before detaching on %s", async end => {
  const { driver, queries } = setup(), events: SessionNotification[] = [];
  driver.onEvent(event => events.push(event));
  await driver.open(input);
  const turn = driver.prompt(text("test")), query = queries[0];
  await query.read();
  query.push({ type: "assistant", session_id: nativeId, message: { role: "assistant", content: ["failed", "one", "two"].map(id =>
    ({ type: "tool_use", name: "Bash", id, input: { command: id } })) } });
  query.push({ type: "user", session_id: nativeId, message: { role: "user", content: [
    { type: "tool_result", tool_use_id: "failed", is_error: true, content: "Permission denied" },
  ] } });
  await tick();
  await driver[end]();
  await turn;
  const results = events.map(e => e.update).filter(u => u.sessionUpdate === "tool_call_update");
  const failed = { status: "failed", rawOutput: "Permission denied" };
  const stopped = { status: "completed", rawOutput: { _zerosToolCompletion: "stopped" }, content: [] };
  expect(results).toMatchObject([failed, stopped, stopped]);
});

it("keeps an explicit No when Stop arrives before Claude sends the denial result", async () => {
  const { driver, queries } = setup(), events: SessionNotification[] = [];
  driver.onEvent(event => events.push(event));
  await driver.open({ ...input, modeId: "plan", onPermission: async () => ({ outcome: { outcome: "selected", optionId: "reject_once" } }) });
  const turn = driver.prompt(text("test")), query = queries[0];
  await query.read();
  query.push({ type: "assistant", session_id: nativeId, message: { role: "assistant", content: [
    { type: "tool_use", name: "Bash", id: "test", input: { command: "pnpm test" } },
  ] } });
  await tick();
  const decision = await query.args.options.canUseTool!("Bash", { command: "pnpm test" },
    { signal: new AbortController().signal, toolUseID: "test" } as never);
  expect(decision?.behavior).toBe("deny");
  await driver.interrupt();
  await turn;
  expect(events.map(e => e.update).filter(u => u.sessionUpdate === "tool_call_update")).toMatchObject([{ status: "failed" }]);
});
