import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LOCAL_COMMAND_LIMITS } from "@zeros/protocol/local-commands";
import type { QuestionRequest, QuestionResponse, RequestPermissionRequest, RequestPermissionResponse, SessionNotification } from "@zeros/protocol/agent-events";
import { CodexDriver } from "../driver";
import { ApplicationEnvironment } from "../../../credentials/application-environment";

const drivers: CodexDriver[] = [];
afterEach(async () => { await Promise.all(drivers.splice(0).map((driver) => driver.dispose())); });
const content = (text: string) => [{ type: "text" as const, text }];
const openInput = {
  sessionId: "execution-1", cwd: process.cwd(), model: "fixture-model",
  proxy: { baseUrl: "http://127.0.0.1:1/v1", token: "offline-placeholder" },
};
function setup({ modelListUnavailable, steerReceipts, ...options }: {
  steerReceipts?: boolean;
  requestTimeoutMs?: number; interruptTimeoutMs?: number; environment?: NodeJS.ProcessEnv; modelListUnavailable?: boolean;
} = {}) {
  const driver = new CodexDriver({
    command: process.execPath,
    args: [fileURLToPath(new URL("./fixtures/app-server.mjs", import.meta.url)), ...(modelListUnavailable ? ["--fixture-model-list-unavailable"] : []),
      ...(steerReceipts ? ["--steer-receipts"] : [])],
    environment: {},
    ...options,
  });
  drivers.push(driver);
  const events: SessionNotification[] = [];
  driver.onEvent((event) => events.push(event));
  return { driver, events };
}
const prose = (events: SessionNotification[]) => events.flatMap(({ update }) =>
  update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" ? [update.content.text] : []).join("");

describe("Codex driver with an offline app-server process", () => {
  it("uses the repository review model for native review", async () => {
    const { driver, events } = setup();
    await driver.open({ ...openInput, reviewModel: "repo-review" });
    await driver.prompt(content("/review"));
    expect(JSON.parse(prose(events))).toEqual({ config: 'review_model="repo-review"', target: { type: "uncommittedChanges" } });
  });

  it("runs a native review at the repository's review effort, then restores the chat's", async () => {
    const { driver, events } = setup();
    await driver.open({ ...openInput, effort: "low", reviewModel: "repo-review", reviewEffort: "high" });
    await driver.prompt(content("/review"));
    expect(JSON.parse(prose(events)).settings).toEqual([{ threadId: expect.any(String), effort: "high" }]);
    events.length = 0;
    await driver.prompt(content("/review"));
    expect(JSON.parse(prose(events)).settings.slice(1)).toEqual([
      { threadId: expect.any(String), effort: "low", serviceTier: null }, { threadId: expect.any(String), effort: "high" }]);
  });

  it("sends default and logs once when Fast is selected and the catalog is unavailable", async () => {
    const { driver, events } = setup({ modelListUnavailable: true });
    const onLog = vi.fn();
    await driver.open({ ...openInput, fast: true, onLog });
    for (const prompt of ["settings-configuration", "settings-configuration"]) {
      events.length = 0;
      await driver.prompt(content(prompt));
      expect(JSON.parse(prose(events))).toMatchObject({ serviceTierForTurn: "default" });
    }
    expect(onLog.mock.calls.filter(([line]) => line === "[codex] Codex Fast is using the default tier because the model catalog is unavailable.")).toHaveLength(1);
  });

  it.each([
    ["blocked", "preToolUse", "The preToolUse hook blocked this action."],
    ["failed", "postToolUse", "The postToolUse hook failed."],
    ["stopped", "stop", "The stop hook stopped the agent."],
  ])("reports a %s hook by name and keeps its native detail in logs", async (status, eventName, message) => {
    const { driver, events } = setup();
    const onLog = vi.fn();
    await driver.open({ ...openInput, onLog });
    const hook = { method: "hook/completed", params: { run: { id: "hook-1", status, eventName, statusMessage: "Native hook detail" } } };
    await driver.prompt(content(`fixture:${JSON.stringify([hook, { method: "turn/completed", params: { turn: { status: "completed" } } }])}`));
    const update = events.find(event => event.update.sessionUpdate === "error_notice")?.update;
    expect(update).toMatchObject({ message });
    expect(update).not.toHaveProperty("display");
    expect(update).not.toHaveProperty("rawMessage");
    expect(onLog).toHaveBeenCalledWith(`[codex] Codex hook ${eventName}: ${status}: Native hook detail`);
  });

  it("keeps reconnecting through one extra attempt and suppresses the superseded failure", async () => {
    const { driver, events } = setup();
    await driver.open(openInput);
    await expect(driver.prompt(content("retry-exhausted-check-history"))).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(prose(events)).toBe("connected (1 native input)");
    expect(events.flatMap(({ update }) => update.sessionUpdate === "error_notice" ? [update.severity] : [])).toEqual(["warning"]);
  });

  it.each(["retry-exhausted-twice", "retry-exhausted-after-output"])("renders one terminal failure on %s", async (prompt) => {
    const { driver, events } = setup();
    await driver.open(openInput);
    await expect(driver.prompt(content(prompt))).rejects.toThrow("rate limit exceeded");
    const severities = events.flatMap(({ update }) => update.sessionUpdate === "error_notice" ? [update.severity] : []);
    expect(severities).toEqual(["warning", "error"]);
  });

  it("dispatches the retry in Plan when the mode changes during the retry delay", async () => {
    const { driver, events } = setup();
    await driver.open(openInput);
    const pending = driver.prompt(content("retry-exhausted-policy"));
    await expect.poll(() => events.some(({ update }) => update.sessionUpdate === "error_notice")).toBe(true);
    await driver.setMode("read-only");
    await pending;
    expect(JSON.parse(prose(events))).toEqual({ approvalPolicy: "on-request", sandboxPolicy: { type: "readOnly", networkAccess: false } });
  });

  it("cancels a pending extra attempt during the retry delay", async () => {
    const { driver, events } = setup();
    await driver.open(openInput);
    const pending = driver.prompt(content("retry-exhausted-twice"));
    await expect.poll(() => events.some(({ update }) => update.sessionUpdate === "error_notice")).toBe(true);
    await driver.interrupt();
    await expect(pending).resolves.toMatchObject({ stopReason: "cancelled" });
    expect(prose(events)).toBe("");
  });

  it("preserves the failure when steering reached the original turn", async () => {
    const { driver, events } = setup();
    await driver.open(openInput);
    const pending = driver.prompt(content("retry-exhausted-steered"));
    await expect.poll(() => events.some(({ update }) => update.sessionUpdate === "error_notice")).toBe(true);
    const failure = expect(pending).rejects.toThrow("rate limit exceeded");
    await expect(driver.steer(content("Adjust the request"))).resolves.toBe("delivered");
    await failure;
    expect(prose(events)).toBe("");
  });

  it("keeps the terminal notice when Stop prevents an extra retry", async () => {
    const { driver, events } = setup();
    await driver.open(openInput);
    const pending = driver.prompt(content("retry-exhausted-stopping"));
    const failure = expect(pending).rejects.toThrow("rate limit exceeded");
    await expect.poll(() => events.some(({ update }) => update.sessionUpdate === "error_notice")).toBe(true);
    await driver.interrupt();
    await failure;
    expect(events.flatMap(({ update }) => update.sessionUpdate === "error_notice" ? [update.severity] : [])).toEqual(["warning", "error"]);
  });

  it("preserves late authoritative output and withdraws the extra retry", async () => {
    const { driver, events } = setup();
    await driver.open(openInput);
    await expect(driver.prompt(content("retry-exhausted-late-output"))).rejects.toThrow("rate limit exceeded");
    expect(prose(events)).toBe("original turn output");
    expect(events.flatMap(({ update }) => update.sessionUpdate === "error_notice" ? [update.severity] : [])).toEqual(["warning", "error"]);
  });

  it.each(["question", "approval"])("never replays a Cloud turn after a native %s without an item event", async (kind) => {
    const { driver, events } = setup();
    const onQuestion = vi.fn(async (): Promise<QuestionResponse> => ({ outcome: { outcome: "dismissed" } }));
    const onPermission = vi.fn(async (): Promise<RequestPermissionResponse> => ({ outcome: { outcome: "selected", optionId: "accept" } }));
    await driver.open({ ...openInput, modeId: "read-only", onQuestion, onPermission });
    await expect(driver.prompt(content(`retry-exhausted-${kind}`))).rejects.toThrow("rate limit exceeded");
    expect(kind === "question" ? onQuestion : onPermission).toHaveBeenCalledTimes(1);
    expect(events.flatMap(({ update }) => update.sessionUpdate === "error_notice" ? [update.severity] : [])).toEqual(["warning", "error"]);
  });
  it("delivers explicit app variables and the selected proxy to the actual child", async () => {
    const { driver, events } = setup({ environment: { CLOUD_V2_WORKER_TOKEN: "synthetic-worker", ANTHROPIC_API_KEY: "synthetic-other" } });
    await driver.open({ ...openInput, application: new ApplicationEnvironment({ variables: { APP_SECRET: "synthetic-app-native" }, files: [] }) });
    await driver.prompt(content("application-environment"));
    expect(JSON.parse(prose(events))).toEqual({ application: true, selected: true, worker: false, foreignLogin: false });
  });
  it("sends active settings over native JSON-RPC and keeps them on the next turn", async () => {
    const { driver, events } = setup();
    await driver.open({ ...openInput, effort: "low" });
    const result = driver.prompt(content("settings"));
    await expect.poll(() => prose(events)).toBe("working");
    await driver.updateConfig({ effort: "high", fast: true });
    expect(prose(events)).toContain(JSON.stringify({ settings: { threadId: "native-chat", turnId: "turn-1", effort: "high", serviceTier: "fast" } }));
    await driver.interrupt(); await result;
    events.length = 0;
    await driver.prompt(content("settings-configuration"));
    expect(JSON.parse(prose(events))).toMatchObject({ effort: "high", serviceTierForTurn: "fast" });
  });

  it.each([undefined, "native-chat"])("passes OS and package manager in the native thread instructions (%s)", async (nativeSessionId) => {
    const { driver, events } = setup();
    await driver.open({ ...openInput, nativeSessionId });
    await driver.prompt(content("machine-instructions"));
    const native = JSON.parse(prose(events));
    expect(native.developerInstructions).toMatch(/Linux.*apt-get/);
    expect(native.developerInstructions).toContain("read-only mirror of this checkout");
  });
  it.each([undefined, "native-chat"])("adds the workspace instructions on start and resume (%s)", async (nativeSessionId) => {
    const { driver, events } = setup();
    await driver.open({ ...openInput, nativeSessionId, instructions: "The target branch for this workspace is origin/dev." });
    await driver.prompt(content("machine-instructions"));
    expect(JSON.parse(prose(events)).developerInstructions).toMatch(/apt-get[^\n]*\n\nThe target branch for this workspace is origin\/dev\.$/);
  });

  it("keeps a lost settings reply from closing the process or failing the active turn", async () => {
    const { driver, events } = setup({ requestTimeoutMs: 1000 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await driver.open({ ...openInput, effort: "low" });
      let settled = false;
      const result = driver.prompt(content("settings-no-reply")).finally(() => { settled = true; });
      void result.catch(() => {});
      await expect.poll(() => prose(events)).toBe("working");
      await expect(driver.updateConfig({ effort: "high", fast: true })).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledOnce();
      expect(settled).toBe(false);
      await driver.interrupt();
      await expect(result).resolves.toMatchObject({ stopReason: "cancelled" });
      events.length = 0;
      await driver.prompt(content("settings-configuration"));
      expect(JSON.parse(prose(events))).toMatchObject({ effort: "high", serviceTierForTurn: "fast" });
    } finally { warn.mockRestore(); }
  });

  it("sends MCP through native thread configuration and redacts the capability", async () => {
    const { driver, events } = setup();
    const mcpServers = { tools: { type: "http" as const, url: "http://127.0.0.1:3222/mcp/fixture", headers: { Authorization: "Bearer fixture-mcp-secret" } } };
    await driver.open({ ...openInput, mcpServers });
    await driver.prompt(content("mcp-configuration"));
    expect(JSON.parse(prose(events))).toEqual({ config: { mcp_servers: { tools: { url: mcpServers.tools.url, http_headers: { Authorization: "[redacted]" },
      default_tools_approval_mode: "approve", tool_timeout_sec: 3720 } } }, secretInArgs: false });
  });

  // D52: the worker gateway asks for tools set to Ask, so Codex does not ask
  // again, and waits as long as the chat's card can.
  it("keeps the user's own MCP servers beside zeros_workspace in the one native mcp_servers table", async () => {
    const { driver, events } = setup();
    const mcpServers = {
      fixture_33333333333343338333333333333333: { type: "http" as const, url: "http://127.0.0.1:3222/mcp/user", headers: { Authorization: "Bearer fixture-user-secret" } },
      zeros_workspace: { type: "http" as const, url: "http://127.0.0.1:3223/mcp/execution", headers: { Authorization: "Bearer fixture-tools-secret" } },
    };
    await driver.open({ ...openInput, mcpServers });
    await driver.prompt(content("mcp-configuration"));
    expect(JSON.parse(prose(events))).toEqual({ config: { mcp_servers: {
      fixture_33333333333343338333333333333333: { url: mcpServers.fixture_33333333333343338333333333333333.url, http_headers: { Authorization: "[redacted]" },
        default_tools_approval_mode: "approve", tool_timeout_sec: 3720 },
      zeros_workspace: { url: mcpServers.zeros_workspace.url, http_headers: { Authorization: "[redacted]" }, tool_timeout_sec: expect.any(Number) },
    } }, secretInArgs: false });
  });

  it("waits for the longest command on a computer, with the time to answer", async () => {
    const { driver, events } = setup();
    await driver.open({ ...openInput, mcpServers: { zeros_workspace: { type: "http" as const, url: "http://127.0.0.1:3223/mcp/execution", headers: {} } } });
    await driver.prompt(content("mcp-configuration"));
    const { tool_timeout_sec: seconds } = JSON.parse(prose(events)).config.mcp_servers.zeros_workspace;
    expect(seconds * 1000).toBeGreaterThan(LOCAL_COMMAND_LIMITS.approvalMs + LOCAL_COMMAND_LIMITS.extendedTimeoutMs + 40_000);
  });

  it("classifies a model refusal inside JSON-RPC data before flattening the reply", async () => {
    const { driver, events } = setup();
    await driver.open(openInput);
    const error = { message: "Request refused.", data: { code: "model_not_found", message: "Project `proj_fixture` does not have access to model `gpt-6-luna`." } };
    await expect(driver.prompt(content(`refusal:${JSON.stringify(error)}`))).rejects.toMatchObject({
      code: "model-unavailable", message: "Your OpenAI key can't use GPT-6 Luna. Pick another model.",
    });
    expect(JSON.stringify(events)).not.toContain("proj_fixture");
  });

  it.each([
    { data: { type: "modelProviderMismatch", modelProvider: "old-provider", currentModelProvider: "openai" },
      message: "This chat uses old-provider, but your current provider is openai. Switch to old-provider to continue." },
    { data: { type: "modelProviderNotConfigured", modelProvider: "unavailable" },
      message: "This chat uses model provider “unavailable”, which is no longer configured. Restore this provider’s configuration to continue." },
    { data: { type: "modelProviderPolicyConflict", modelProvider: "unavailable", requiredModelProvider: "openai" },
      message: "This chat uses model provider “unavailable”, but your organization requires “openai”. Contact your administrator or start a new chat using the required provider." },
  ])("preserves Codex provider admission errors without changing models: $data.type", async ({ data, message }) => {
    const { driver } = setup();
    await driver.open(openInput);
    const failure = await driver.prompt(content(`refusal:${JSON.stringify({ code: -32600, message, data })}`)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({ message });
    expect(failure).not.toHaveProperty("code", "model-unavailable");
  });

  it.each(["error", "turn/completed"])("keeps policy capacity errors distinct from overload recovery through %s", async method => {
    const { driver, events } = setup();
    await driver.open(openInput);
    const error = { message: "server overloaded", codexErrorInfo: "policyCapacityUnavailable" };
    const frames = [{ method, params: method === "error" ? { error, willRetry: false } : { turn: { status: "failed", error } } }];
    await expect(driver.prompt(content(`fixture:${JSON.stringify(frames)}`))).rejects.toThrow(error.message);
    expect(events.some(({ update }) => update.sessionUpdate === "error_notice" && update.message.includes("Retrying"))).toBe(false);
    await expect(driver.prompt(content("complete"))).resolves.toMatchObject({ stopReason: "end_turn" });
  });

  it.each(["error", "turn/completed", "rpc"])("keeps model refusal diagnostics separate from %s display copy", async method => {
    const { driver, events } = setup();
    const onLog = vi.fn();
    const message = "unexpected status 403 Forbidden: Project `proj_fixture` does not have access to model `gpt-6.1-sol`, url: https://proxy.example.test/v2/cloud/proxy/openai/responses, cf-ray: fixture-ray, request id: fixture-request";
    const error = { message, codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 403 } } };
    await driver.open({ ...openInput, model: "gpt-6.1-sol", onLog });
    const frames = [{ method, params: method === "error" ? { error, willRetry: false } : { turn: { status: "failed", error } } }];
    const prompt = method === "rpc" ? `refusal:${JSON.stringify(error)}` : `fixture:${JSON.stringify(frames)}`;
    const failure = await driver.prompt(content(prompt)).catch((value: unknown) => value);
    expect(failure).toMatchObject({ code: "model-unavailable", message: "Your OpenAI key can't use GPT-6.1 Sol. Pick another model." });
    expect((failure as Error).message).not.toMatch(/proj_fixture|https:|fixture-ray|fixture-request/);
    expect(JSON.stringify(failure)).not.toContain("proj_fixture");
    if (method === "error") {
      const notice = events.find(event => event.update.sessionUpdate === "error_notice")?.update;
      expect(notice).toMatchObject({ message: "Your OpenAI key can't use GPT-6.1 Sol. Pick another model." });
      expect(notice).not.toHaveProperty("rawMessage");
      expect(onLog).toHaveBeenCalledWith(`[codex] ${message}`);
    }
  });

  it("reports native process and turn timing boundaries for cold and reused sends", async () => {
    const { driver } = setup(), stages: string[] = [];
    await driver.open({ ...openInput, onTiming: stage => { stages.push(stage); } });
    expect(stages).toEqual(["process_ready"]);
    for (const mode of ["complete", "before-ack"]) {
      stages.length = 0; await driver.prompt(content(mode));
      expect(stages).toEqual(["turn_sent", "first_provider_event"]);
    }
  });

  it("pins the Luna model and low effort on the native turn request", async () => {
    const { driver, events } = setup();
    await driver.open({ ...openInput, model: "gpt-6-luna", effort: "low" });
    await driver.prompt(content("cost-configuration"));
    expect(JSON.parse(prose(events))).toEqual({ model: "gpt-6-luna", effort: "low", reasoningEffort: "low", effectiveEffort: "low" });
  });

  it.each([
    ["minimal", "minimal"], ["medium", "medium"], ["HIGH", "high"], [" xhigh ", "xhigh"],
    ["max", "max"], ["ultracode", "ultra"], ["ultra", "ultra"], ["persistent", "persistent"],
    [undefined, undefined], ["", undefined], ["unknown", undefined],
  ])("maps Codex effort %s exactly as Local does", async (effort, expected) => {
    const { driver, events } = setup();
    await driver.open({ ...openInput, effort });
    await driver.prompt(content("cost-configuration"));
    expect(JSON.parse(prose(events))).toEqual({ model: openInput.model, reasoningEffort: expected ?? null,
      ...(expected ? { effort: expected, effectiveEffort: expected } : {}) });
  });

  it("preserves effort for the same model and clears it for a different model", async () => {
    const { driver, events } = setup();
    await driver.open({ ...openInput, model: "gpt-6-luna", effort: "low" });
    await driver.setModel("gpt-6-luna");
    await driver.prompt(content("cost-configuration"));
    expect(JSON.parse(prose(events))).toEqual({ model: "gpt-6-luna", effort: "low", reasoningEffort: "low", effectiveEffort: "low" });
    events.length = 0;
    await driver.setModel("fixture-next-model");
    await driver.prompt(content("cost-configuration"));
    expect(JSON.parse(prose(events))).toEqual({ model: "fixture-next-model", reasoningEffort: null });
  });

  it("keeps worker and other-agent credentials out of the native process", async () => {
    const { driver, events } = setup({ environment: {
      ZEROS_WORKER_TOKEN: "fixture-worker", CURSOR_API_KEY: "fixture-cursor", ANTHROPIC_AUTH_TOKEN: "fixture-claude",
    } });
    await driver.open(openInput);
    await driver.prompt(content("configuration"));
    expect(JSON.parse(prose(events))).toEqual({ worker: false, cursor: false, claude: false, own: true, tokenInArgs: false });
  });

  it("opens, streams a turn and resumes the same native chat in a new process", async () => {
    const first = setup();
    const opened = await first.driver.open(openInput);
    expect(opened.nativeSessionId).toBe("native-chat");
    expect(await first.driver.prompt(content("complete"))).toMatchObject({ stopReason: "end_turn" });
    expect(prose(first.events)).toBe("hello");
    expect(first.events.every((event) => event.sessionId === "execution-1")).toBe(true);
    await first.driver.dispose();
    const second = setup();
    expect(await second.driver.open({ ...openInput, sessionId: "execution-2", nativeSessionId: opened.nativeSessionId })).toEqual(opened);
    await second.driver.prompt(content("complete"));
    expect(second.events.every((event) => event.sessionId === "execution-2")).toBe(true);
  });

  it("waits past the turn acknowledgement and interrupts the exact native turn", async () => {
    const { driver, events } = setup();
    await driver.open(openInput);
    let settled = false;
    const result = driver.prompt(content("wait")).then((value) => { settled = true; return value; });
    await expect.poll(() => prose(events)).toBe("working");
    expect(settled).toBe(false);
    await driver.interrupt();
    expect(await result).toMatchObject({ stopReason: "cancelled" });
    expect(await driver.prompt(content("complete"))).toMatchObject({ stopReason: "end_turn" });
  });

  it("preserves terminal events that arrive before the turn acknowledgement", async () => {
    const { driver, events } = setup();
    await driver.open(openInput);
    expect(await driver.prompt(content("before-ack"))).toMatchObject({ stopReason: "end_turn" });
    expect(prose(events)).toBe("early");
  });

  it("keeps Stop intent until a delayed turn acknowledgement supplies its identity", async () => {
    const { driver } = setup();
    await driver.open(openInput);
    const pending = driver.prompt(content("slow-ack"));
    await driver.interrupt();
    expect(await pending).toMatchObject({ stopReason: "cancelled" });
  });

  it.each(["read", "before ack", "stop", "read at stop", "end"])(
    "confirms only the identified steer in the active turn (%s)", async action => {
      const { driver, events } = setup({ steerReceipts: true });
      await driver.open(openInput);
      const turn = driver.prompt(content("wait"));
      await expect.poll(() => prose(events)).toBe("working");
      const outcomes: string[] = [];
      const send = (value: string) => driver.steer(content(value)).then(result => outcomes.push(result));
      const first = send(action);
      const second = send("hold");
      const read = action === "read" || action === "before ack";
      if (action !== "end") {
        await expect.poll(() => prose(events)).toBe(read ? "working accepted accepted" : "working accepted");
        expect(outcomes).toEqual(read ? ["delivered"] : []);
        await driver.interrupt();
      }
      await Promise.all([turn, first, second]);
      expect(outcomes).toEqual([read || action === "read at stop" ? "delivered" : "queued", "queued"]);
      expect(prose(events)).toBe(read ? "working accepted accepted" : "working accepted");
    },
  );

  it("steers an active turn and does not claim delivery when idle or stopping", async () => {
    const { driver, events } = setup();
    await driver.open(openInput);
    expect(await driver.steer(content("idle"))).toBe("queued");
    const pending = driver.prompt(content("wait"));
    await expect.poll(() => prose(events)).toBe("working");
    expect(await driver.steer(content(" direction"))).toBe("delivered");
    await expect.poll(() => prose(events)).toBe("working direction");
    const stopped = driver.interrupt();
    expect(await driver.steer(content("too late"))).toBe("queued");
    await stopped;
    await pending;
  });

  it("applies a model change to the next turn", async () => {
    const { driver, events } = setup();
    await driver.open(openInput);
    await driver.setModel("next-model");
    const result = await driver.prompt(content("model"));
    expect(prose(events)).toBe("next-model");
    expect(result.effectiveModel).toBe("next-model");
  });

  it("isolates other native threads and retired turns", async () => {
    const { driver, events } = setup();
    await driver.open(openInput);
    await driver.prompt(content("foreign"));
    expect(prose(events)).toBe("hello");
  });

  it("answers unsupported native requests without hanging the turn", async () => {
    const { driver, events } = setup();
    await driver.open(openInput);
    await driver.prompt(content("requests"));
    const responses = JSON.parse(prose(events));
    expect(responses[0]).toEqual({ decision: "decline" });
    expect(responses[1]).toEqual({ decision: "decline" });
    expect(responses[2]).toEqual({ answers: {} });
    expect(responses[3]).toMatchObject({ action: "cancel" });
    expect(responses[4]).toMatchObject({ code: -32601 });
    expect(events.filter(event => event.update.sessionUpdate === "error_notice").map(event => event.update)).toMatchObject([
      { sessionUpdate: "error_notice", code: "cloud-question-unsupported", severity: "warning", recoverable: true,
        message: expect.stringMatching(/cloud workspaces.*Local workspace/i) },
      { sessionUpdate: "error_notice", code: "cloud-mcp-elicitation-unsupported", severity: "warning", recoverable: true,
        message: expect.stringMatching(/cloud workspaces.*Local workspace/i) },
    ]);
  });

  it.each(["crash", "malformed", "no-ack"])("settles a prompt on %s without leaking process output", async (mode) => {
    const { driver } = setup({ requestTimeoutMs: 500 });
    await driver.open(openInput);
    await expect(driver.prompt(content(mode))).rejects.toThrow();
  });

  it("kills an unresponsive native turn after the interrupt deadline", async () => {
    const { driver, events } = setup({ interruptTimeoutMs: 150 });
    await driver.open(openInput);
    const pending = driver.prompt(content("ignore-interrupt")).catch((error: unknown) => error);
    await expect.poll(() => prose(events)).toBe("working");
    await expect(driver.interrupt()).rejects.toThrow(/interrupt/i);
    expect(await pending).toBeInstanceOf(Error);
  });

  it("rejects overlapping prompts and settles active work on disposal", async () => {
    const { driver, events } = setup();
    await driver.open(openInput);
    const pending = driver.prompt(content("wait")).catch((error: unknown) => error);
    await expect.poll(() => prose(events)).toBe("working");
    await expect(driver.prompt(content("overlap"))).rejects.toThrow(/active/i);
    await driver.dispose();
    expect(await pending).toBeInstanceOf(Error);
    await expect(driver.prompt(content("after disposal"))).rejects.toThrow();
  });
});


it("enables Local's native question feature only when the interaction callback is negotiated", async () => {
  for (const enabled of [false, true]) {
    const { driver, events } = setup();
    await driver.open({ ...openInput, ...(enabled ? { onQuestion: async () => ({ outcome: { outcome: "dismissed" as const } }) } : {}) });
    await driver.prompt(content("question-feature"));
    expect(JSON.parse(prose(events))).toEqual({ enabled, quiet: enabled });
  }
});

it("holds a string-id native question while streaming notifications and returns the same-turn answer", async () => {
  const { driver, events } = setup();
  let answer!: (response: QuestionResponse) => void;
  const onQuestion = vi.fn((_request: QuestionRequest) => new Promise<QuestionResponse>(resolve => { answer = resolve; }));
  await driver.open({ ...openInput, onQuestion });
  let settled = false;
  const turn = driver.prompt(content("question-roundtrip")).then(result => { settled = true; return result; });
  await expect.poll(() => prose(events)).toContain("waiting");
  expect(onQuestion).toHaveBeenCalledOnce(); expect(settled).toBe(false);
  expect(onQuestion.mock.calls[0]![0]).toMatchObject({ nativeRequestId: "native-question", blocking: true,
    questions: [{ id: "route", options: [{ id: "A", label: "A" }, { id: "B", label: "B" }] }] });
  answer({ outcome: { outcome: "answered", answers: [{ questionId: "route", selectedOptionIds: ["B"], freeText: "custom" }] } });
  await turn;
  expect(prose(events)).toBe('waiting{"answers":{"route":{"answers":["B","custom"]}}}');
});

it("interrupts Codex before it releases the open question of a stopped turn", async () => {
  const { driver, events } = setup();
  await driver.open({ ...openInput, onQuestion: () => new Promise<QuestionResponse>(() => {}) });
  const turn = driver.prompt(content("question-roundtrip"));
  await expect.poll(() => prose(events)).toContain("waiting");
  const write = vi.spyOn((driver as unknown as { rpc: { write(frame: { method?: string; result?: unknown }): void } }).rpc, "write");
  await driver.interrupt();
  await expect(turn).resolves.toMatchObject({ stopReason: "cancelled" });
  expect(write.mock.calls.map(([frame]) => frame.method ?? frame.result).slice(0, 2)).toEqual(["turn/interrupt", { answers: { route: { answers: [] } } }]);
});

it("keeps Full access decisions after switching to Plan and cancels child forms", async () => {
  const { driver, events } = setup();
  const onQuestion = vi.fn(async (): Promise<QuestionResponse> => {
    await driver.setMode("read-only");
    return { outcome: { outcome: "dismissed" } };
  });
  const onPermission = vi.fn();
  await driver.open({ ...openInput, onPermission, onQuestion });
  await driver.prompt(content("full-questions"));
  expect(JSON.parse(prose(events))).toMatchObject([
    { decision: "decline" }, { action: "accept" }, { action: "cancel" }, { action: "cancel" },
  ]);
  expect(onPermission).not.toHaveBeenCalled();
  expect(onQuestion).toHaveBeenCalledOnce();
  expect(events.flatMap(({ update }) => update.sessionUpdate === "error_notice" ? [update] : [])).toMatchObject([
    { code: "cloud-mcp-elicitation-unsupported", message: "Cloud workspaces can’t open this sign-in link." },
  ]);
});

it("asks an MCP server's form in the chat's question card and sends the answer back (D47)", async () => {
  const { driver, events } = setup();
  let answer!: (response: QuestionResponse) => void;
  const onQuestion = vi.fn((_request: QuestionRequest) => new Promise<QuestionResponse>(resolve => { answer = resolve; }));
  await driver.open({ ...openInput, onQuestion });
  const turn = driver.prompt(content("elicitation-roundtrip"));
  await expect.poll(() => prose(events)).toContain("waiting");
  expect(onQuestion).toHaveBeenCalledWith(expect.anything(), expect.anything(),
    expect.objectContaining({ requestedSchema: expect.objectContaining({ required: ["file"] }) }));
  expect(onQuestion).toHaveBeenCalledOnce();
  expect(onQuestion.mock.calls[0]![0]).toMatchObject({ toolCallId: "mcp-elicitation:request-elicitation", nativeRequestId: "request-elicitation",
    blocking: true, allowDecline: true, questions: [{ id: "file", header: "Figma", mcpField: { type: "string" } }] });
  answer({ outcome: { outcome: "answered", answers: [{ questionId: "file", selectedOptionIds: [], freeText: "Design system v2" }] } });
  await turn;
  expect(prose(events)).toBe('waiting{"action":"accept","content":{"file":"Design system v2"},"_meta":null}');
  expect(events.some(event => event.update.sessionUpdate === "error_notice")).toBe(false);
});

it("uses Local's read-only native policy for a Plan thread and each turn", async () => {
  const { driver, events } = setup();
  await driver.open({ ...openInput, modeId: "read-only" });
  await driver.prompt(content("mode-configuration"));
  expect(JSON.parse(prose(events))).toEqual({ thread: { approvalPolicy: "on-request", sandbox: "read-only" },
    turn: { approvalPolicy: "on-request", sandboxPolicy: { type: "readOnly", networkAccess: false } } });
});

it("holds native Plan approvals and accepts only the offered once-only choice", async () => {
  const { driver, events } = setup();
  let answer!: (response: RequestPermissionResponse) => void;
  const onPermission = vi.fn((_request: RequestPermissionRequest) => new Promise<RequestPermissionResponse>(resolve => { answer = resolve; }));
  await driver.open({ ...openInput, modeId: "read-only", onPermission });
  const turn = driver.prompt(content("approval-roundtrip"));
  await expect.poll(() => prose(events)).toContain("waiting");
  expect(onPermission).toHaveBeenCalledOnce();
  expect(onPermission.mock.calls[0]![0].options).toContainEqual(expect.objectContaining({ optionId: "accept", kind: "allow_once" }));
  answer({ outcome: { outcome: "selected", optionId: "accept" } });
  await turn;
  expect(prose(events)).toBe('waiting{"decision":"accept"}');
});

it.each([
  { policy: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["git", "status"] } }, id: "acceptWithExecpolicyAmendment:1", kind: "allow_always" },
  { policy: { applyNetworkPolicyAmendment: { network_policy_amendment: { host: "example.test", action: "deny" } } }, id: "applyNetworkPolicyAmendment:1", kind: "reject_always" },
])("preserves native command decision order and original policy objects: $id", async ({ policy, id, kind }) => {
  const { driver, events } = setup();
  const onPermission = vi.fn(async (_request: RequestPermissionRequest): Promise<RequestPermissionResponse> => ({ outcome: { outcome: "selected", optionId: id } }));
  await driver.open({ ...openInput, modeId: "read-only", onPermission });
  await driver.prompt(content(`approval-fixture:${JSON.stringify({ method: "item/commandExecution/requestApproval", params: {
    itemId: "command", command: ["git", "status"], availableDecisions: ["decline", policy, "accept"],
  } })}`));
  expect(onPermission.mock.calls[0]![0]).toMatchObject({ useOptionNames: true, allowLocalPolicies: false,
    options: [{ optionId: "decline" }, { optionId: id, kind }, { optionId: "accept" }], toolCall: { title: "Run: git status", kind: "execute" } });
  expect(JSON.parse(prose(events))).toEqual({ decision: policy });
});

it.each(["execCommandApproval", "applyPatchApproval"])("uses the provider's structured v1 decline shape for %s", async method => {
  const { driver, events } = setup();
  await driver.open({ ...openInput, modeId: "read-only", onPermission: async () => ({ outcome: { outcome: "selected", optionId: "decline" } }) });
  await driver.prompt(content(`approval-fixture:${JSON.stringify({ method, params: { callId: "legacy", command: "git status" } })}`));
  expect(JSON.parse(prose(events))).toEqual({ decision: { denied: { rejection: "User declined this action." } } });
});

it("mirrors only the native requested permission profile and selected session scope", async () => {
  const { driver, events } = setup();
  const permissions = { network: { enabled: false }, fileSystem: { entries: [{ access: "write", path: { type: "path", path: "/tmp/requested" } }] } };
  const onPermission = vi.fn(async (_request: RequestPermissionRequest): Promise<RequestPermissionResponse> => ({ outcome: { outcome: "selected", optionId: "acceptForSession" } }));
  await driver.open({ ...openInput, modeId: "read-only", onPermission });
  await driver.prompt(content(`approval-fixture:${JSON.stringify({ method: "item/permissions/requestApproval", params: { itemId: "permissions", permissions, reason: "Write the selected file" } })}`));
  expect(onPermission.mock.calls[0]![0]).toMatchObject({ toolCall: { kind: "switch_mode", rawInput: { permissions } } });
  expect(JSON.parse(prose(events))).toEqual({ permissions, scope: "session" });
});

it("correlates a native file approval with its streamed file paths", async () => {
  const { driver, events } = setup();
  const onPermission = vi.fn(async (_request: RequestPermissionRequest): Promise<RequestPermissionResponse> => ({ outcome: { outcome: "cancelled" } }));
  await driver.open({ ...openInput, modeId: "read-only", onPermission });
  await driver.prompt(content(`approval-fixture:${JSON.stringify({ method: "item/fileChange/requestApproval", params: { itemId: "patch" }, events: [
    { method: "item/started", params: { item: { type: "fileChange", id: "patch", status: "inProgress", changes: [{ path: "/workspace/a.txt", kind: { type: "update" }, diff: "" }] } } },
  ] })}`));
  expect(onPermission.mock.calls[0]![0]).toMatchObject({ toolCall: { kind: "edit", nativeToolCallId: "patch", rawInput: { filePaths: ["/workspace/a.txt"] } } });
  expect(JSON.parse(prose(events))).toEqual({ decision: "cancel" });
});

it("does not turn an unoffered renderer choice into a native command grant", async () => {
  const { driver, events } = setup();
  await driver.open({ ...openInput, modeId: "read-only", onPermission: async () => ({ outcome: { outcome: "selected", optionId: "accept" } }) });
  await driver.prompt(content(`approval-fixture:${JSON.stringify({ method: "item/commandExecution/requestApproval", params: { itemId: "unsupported", availableDecisions: ["future-grant"] } })}`));
  expect(JSON.parse(prose(events))).toEqual({ decision: "cancel" });
});

it("shows the same concrete outside-workspace write scope as Local", async () => {
  const { driver } = setup();
  const onPermission = vi.fn(async (_request: RequestPermissionRequest): Promise<RequestPermissionResponse> => ({ outcome: { outcome: "cancelled" } }));
  await driver.open({ ...openInput, modeId: "read-only", onPermission });
  await driver.prompt(content(`approval-fixture:${JSON.stringify({ method: "item/commandExecution/requestApproval", params: {
    itemId: "outside-write", cwd: "/workspace/repo", command: "write fixture", additionalPermissions: { fileSystem: { write: ["../one.txt"] } },
  } })}`));
  expect(onPermission.mock.calls[0]![0]).toMatchObject({ title: "Do you want to allow write access outside the workspace?",
    contextItems: ["Write · ../one.txt"], toolCall: { rawInput: { codexWriteAccessPath: "../one.txt" } } });
});

it("compacts through thread/compact/start as a standalone manual row and settles on its native turn", async () => {
  const { driver, events } = setup();
  await driver.open(openInput);
  await driver.prompt(content("first"));
  events.length = 0;
  const { settled } = await driver.compact();
  await settled;
  const rows = events.flatMap(({ update }) => update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update" ? [update] : []);
  expect(rows[0]).toMatchObject({ sessionUpdate: "tool_call", kind: "compaction", rawInput: { trigger: "manual" } });
  expect(rows.at(-1)).toMatchObject({ title: "Context compacted", status: "completed" });
  expect(events.some(({ update }) => update.sessionUpdate === "usage_update")).toBe(true);
  await expect(driver.prompt(content("after"))).resolves.toMatchObject({ stopReason: "end_turn" });
});

it("interrupts a running compaction's native turn on Stop", async () => {
  const { driver, events } = setup();
  await driver.open(openInput);
  await driver.prompt(content("hold-compaction"));
  const { settled } = await driver.compact();
  await expect.poll(() => events.some(({ update }) => update.sessionUpdate === "tool_call" && update.kind === "compaction")).toBe(true);
  await driver.interrupt();
  await settled;
  await expect(driver.prompt(content("after"))).resolves.toMatchObject({ stopReason: "end_turn" });
});
