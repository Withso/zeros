import { emptyFs } from "@cursor/sdk";
import { requireBotGrant } from "../bot-parent";
import { cursorSdkMode, cursorAutoReview } from "@zeros/protocol/agent-events";
import type { HostErrorDetail, HostEvent, NativeAgent, NativeRun, NativeSDK, OpenParams, PromptParams } from "./native-types";
import { CURSOR_INTERACTIVE_MESSAGE, CURSOR_VERSION } from "./native-types";
import { CursorModelCatalog, type CursorModelRecord } from "./model-selection";

interface Turn { id: string; manual: boolean; run?: NativeRun; cancelled: boolean; accepting: boolean; steers: number; cancel?: Promise<void>; done: Promise<void>; finish(): void }
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
function isQuestion(value: unknown, depth = 0): boolean {
  const row = record(value);
  return [row.type, row.name].some(name => typeof name === "string" && /^(?:askQuestion|askQuestionToolCall)$/.test(name)) ||
    (depth < 4 && [row.toolCall, row.taskUpdate, row.message].some(child => child && isQuestion(child, depth + 1)));
}
const interactiveError = () => new Error(CURSOR_INTERACTIVE_MESSAGE);
const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : undefined;

// When a call omits apiKey, @cursor/sdk 1.5.6 falls back to GROK_BUILD_API_KEY (ahead of CURSOR_API_KEY), then
// CURSOR_API_KEY_FILE, CURSOR_SERVICE_ACCOUNT_KEY and the CURSOR_AGENT_SOCKET pod identity. Only the login this host
// was given may authenticate Cursor. The worker's environment allowlist already excludes these names; the host
// enforces that again for itself.
const AMBIENT_CURSOR_CREDENTIAL = /^(?:GROK_BUILD_.*|CURSOR_API_KEY_FILE|CURSOR_SERVICE_ACCOUNT_KEY|CURSOR_AGENT_SOCKET)$/i;
export function dropAmbientCursorCredentials(env: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(env)) if (AMBIENT_CURSOR_CREDENTIAL.test(name)) delete env[name];
}

/** The SDK's typed error fields (rate limit, blocked MCP servers), bounded. */
export function hostErrorDetail(error: unknown): HostErrorDetail | undefined {
  const row = record(error), detail: HostErrorDetail = {};
  if (typeof row.name === "string" && row.name && row.name !== "Error") detail.name = row.name.slice(0, 100);
  if (typeof row.status === "number") detail.status = row.status;
  if (typeof row.code === "string" && row.code) detail.code = row.code.slice(0, 100);
  if (typeof row.isRetryable === "boolean") detail.isRetryable = row.isRetryable;
  if (count(row.retryAfterMs) !== undefined) detail.retryAfterMs = count(row.retryAfterMs);
  const window = record(row.rateLimit), rateLimit = Object.fromEntries(["limit", "remaining", "reset"]
    .filter(key => count(window[key]) !== undefined).map(key => [key, count(window[key])!]));
  if (Object.keys(rateLimit).length) detail.rateLimit = rateLimit;
  if (detail.name === "InlineMcpServersBlockedError" && Array.isArray(row.servers))
    detail.servers = row.servers.slice(0, 64).map(record).filter(server => typeof server.name === "string").map(server => ({
      name: String(server.name).slice(0, 200),
      ...(typeof server.reason === "string" ? { reason: server.reason.slice(0, 200) } : {}),
      ...(typeof server.message === "string" ? { message: server.message.slice(0, 1000) } : {}) }));
  return Object.keys(detail).length ? detail : undefined;
}

/** Runs only in a child whose environment contains this agent's login. SDK
 * callbacks and stream mirrors share one execution id, including during send. */
export class CursorHost {
  private agent?: NativeAgent;
  private turn?: Turn;
  private opening = false;
  private disposed = false;
  private billing?: Promise<unknown>;
  private models?: CursorModelCatalog;
  constructor(private readonly sdk: NativeSDK, private readonly publish: (event: HostEvent) => Promise<void>, private readonly apiKey: string,
    private readonly listModels: (options: { apiKey: string }) => Promise<CursorModelRecord[]>) {}

  async open(params: OpenParams): Promise<{ nativeSessionId: string; version: string; canSummarize?: true }> {
    if (this.agent || this.opening || this.disposed) throw new Error("Cursor host has already been opened.");
    this.opening = true;
    const models = new CursorModelCatalog(await this.listModels({ apiKey: this.apiKey }));
    if (this.disposed) throw new Error("Cursor host closed during model discovery.");
    const model = models.selection(params.model, params.effort, params.fast === true, params.context), record = models.nativeRecord(model);
    const native = record ? { localModelCatalog: [record] } : undefined;
    if (params.botParent) requireBotGrant(params);
    const options = params.botParent ? {
      // No `systemPrompt`: Cursor enables it per account and otherwise rejects the first send (SDK 1.5.6). The
      // driver carries the parent role in-band on every turn; these options alone bound what the agent can do.
      cwd: params.cwd, model, apiKey: this.apiKey, mode: "plan" as const, mcpServers: params.mcpServers, tools: ["mcp"],
      local: { cwd: params.cwd, settingSources: [], fs: emptyFs(), enableAgentRetries: false },
    } : { cwd: params.cwd, model, apiKey: this.apiKey, mode: cursorSdkMode(params.modeId ?? "agent"),
      ...(params.mcpServers ? { mcpServers: params.mcpServers } : {}),
      disallowedTools: ["askQuestion"], local: { cwd: params.cwd, autoReview: cursorAutoReview(params.modeId ?? "agent"), sandboxOptions: { enabled: false },
        enableAgentRetries: false, settingSources: ["project", "user"] as Array<"project" | "user">, subagentInherit: {} } };
    const agent = params.nativeSessionId ? await this.sdk.resume(params.nativeSessionId, options, native) : await this.sdk.create(options, native);
    if (this.disposed || !agent.agentId || (params.nativeSessionId && agent.agentId !== params.nativeSessionId)) {
      agent.close(); throw new Error("Cursor returned a different or closed native session.");
    }
    this.agent = agent; this.models = models; return { nativeSessionId: agent.agentId, version: CURSOR_VERSION,
      ...(typeof agent.summarize === "function" && !params.botParent ? { canSummarize: true } : {}) };
  }

  async prompt(params: PromptParams | { turnId: string; summarize: true }): Promise<{ runId: string }> {
    if (!this.agent || this.disposed || this.turn) throw new Error("Cursor is not ready for another prompt.");
    let finish!: () => void;
    const turn: Turn = { id: params.turnId, manual: "summarize" in params, cancelled: false, accepting: true, steers: 0, done: new Promise(resolve => { finish = resolve; }), finish: () => finish() };
    this.turn = turn;
    const emit = async (kind: "delta" | "step", value: unknown) => {
      if (this.turn !== turn || this.disposed || turn.cancelled || !turn.accepting) return;
      if (isQuestion(value)) {
        this.turn = undefined; turn.finish();
        if (turn.run) void this.cancel(turn).catch(() => {});
        await this.publish({ t: "event", turnId: turn.id, kind: "error", value: interactiveError().message });
        throw interactiveError();
      }
      await this.publish({ t: "event", turnId: turn.id, kind, value });
    };
    try {
      if ("summarize" in params) {
        if (!this.agent.summarize) throw new Error("Cursor cannot compact this session.");
        turn.run = await this.agent.summarize();
      } else {
        const model = this.models!.selection(params.model, params.effort, params.fast === true, params.context, params.frozenSpeed), record = this.models!.nativeRecord(model);
        // The SDK retries a dropped connection inside send and the run. The
        // worker shows it and holds its request timeout until `connected`.
        const onConnectionStateChange = (state: { state: string }) => {
          if (this.turn !== turn || this.disposed) return;
          void this.publish({ t: "event", turnId: turn.id, kind: "connection", value: { state: state.state === "reconnecting" ? "reconnecting" : "connected" } }).catch(() => {});
        };
        turn.run = await this.agent.send(params.content, { mode: cursorSdkMode(params.modeId ?? "agent"), model, local: { force: true, onConnectionStateChange },
          idempotencyKey: `zeros-${turn.id}`, onDelta: ({ update }) => emit("delta", update), onStep: ({ step }) => emit("step", step) },
        record ? { localModelCatalog: [record] } : undefined);
      }
      if (this.disposed || this.turn !== turn) { await this.cancel(turn); throw new Error("Cursor turn was closed during send."); }
      await this.publish({ t: "event", turnId: turn.id, kind: "started", value: { agentId: this.agent.agentId, runId: turn.run.id } });
      if (turn.cancelled) await this.cancel(turn);
      void this.consume(turn);
      return { runId: turn.run.id };
    } catch (error) {
      if (this.turn === turn) this.turn = undefined;
      turn.finish(); throw error;
    }
  }

  async steer(turnId: string, text: string): Promise<"delivered" | "queued" | "interrupted"> {
    const turn = this.turn;
    if (!turn || turn.manual || turn.id !== turnId || turn.cancelled || !turn.accepting || !turn.run?.steer || this.disposed || turn.steers >= 128) return "queued";
    turn.steers++;
    try {
      const outcome = await Promise.race([turn.run.steer(text), turn.done.then(() => "uncertain")]);
      return outcome === "complete_delivered" ? "delivered" : outcome === "revert_to_followup" ? "queued" : "interrupted";
    } catch { return "interrupted"; }
  }

  async interrupt(turnId: string): Promise<void> {
    const turn = this.turn; if (!turn || turn.id !== turnId) return;
    turn.cancelled = true; if (turn.run) await this.cancel(turn);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return; this.disposed = true;
    const turn = this.turn; this.turn = undefined;
    if (turn) { turn.cancelled = true; turn.finish(); if (turn.run) void this.cancel(turn).catch(() => {}); }
    this.agent?.close(); this.agent = undefined;
  }

  private async consume(turn: Turn): Promise<void> {
    let terminal: HostEvent;
    try {
      for await (const value of turn.run!.stream()) {
        if (this.disposed || this.turn !== turn) return;
        const message = record(value);
        if ((message.agent_id && message.agent_id !== this.agent!.agentId) || (message.run_id && message.run_id !== turn.run!.id)) continue;
        if (isQuestion(message)) {
          // This SDK has no host approval/question UI. An unexpected request
          // must terminate promptly even if a tool ignores disallowedTools.
          void this.cancel(turn).catch(() => {});
          this.turn = undefined; turn.finish();
          // Publish before IteratorClose, whose native return() may itself
          // await the interactive response that this worker cannot provide.
          await this.publish({ t: "event", turnId: turn.id, kind: "error", value: interactiveError().message });
          throw interactiveError();
        }
        // Summary text is private context. Only a matching status belongs on the compaction row.
        if (turn.manual && message.type !== "summary") continue;
        if (!turn.cancelled) await this.publish({ t: "event", turnId: turn.id, kind: "message", value: turn.manual
          ? { type: "summary", status: message.status, fallback: message.fallback === true } : value });
      }
      const native = await turn.run!.wait();
      const result = turn.manual ? { id: native.id, status: native.error ? "error" : native.status } : native;
      turn.accepting = false;
      terminal = { t: "event", turnId: turn.id, kind: "result", value: { result: turn.cancelled ? { ...result, status: "cancelled" } : result, billed: await this.usage() } };
    } catch (error) {
      void this.cancel(turn).catch(() => {});
      terminal = turn.cancelled
        ? { t: "event", turnId: turn.id, kind: "result", value: { result: { id: turn.run!.id, status: "cancelled" } } }
        : { t: "event", turnId: turn.id, kind: "error", value: failureValue(error) };
    } finally { turn.accepting = false; turn.finish(); }
    if (this.turn !== turn || this.disposed) return;
    this.turn = undefined;
    await this.publish(terminal).catch(() => {});
  }

  private cancel(turn: Turn): Promise<void> { return turn.cancel ??= turn.run!.cancel(); }
  private async usage(): Promise<unknown> {
    if (!this.agent) return undefined;
    const agent = this.agent;
    if (!this.billing) {
      const flight = Promise.resolve().then(() => agent.getUsage()).catch(() => undefined);
      this.billing = flight; void flight.finally(() => { if (this.billing === flight) this.billing = undefined; });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([this.billing, new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 1000); })]); }
    finally { clearTimeout(timer); }
  }
}

/** A plain message unless the SDK's error carries classification detail. */
function failureValue(error: unknown): unknown {
  const message = error instanceof Error ? error.message : "Cursor stream failed.";
  const detail = hostErrorDetail(error);
  return detail ? { message, ...detail } : message;
}
