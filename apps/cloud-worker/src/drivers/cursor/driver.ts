import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SDKUserMessage } from "@cursor/sdk";
import type { ContentBlock, PromptResponse, SessionNotification, TurnUsage } from "@zeros/protocol/agent-events";
import { cursorContextWindow } from "@zeros/protocol/model-context";
import { cursorCliConfigPath } from "@zeros/protocol/cursor-commit-credit";
import { CURSOR_MCP_SERVERS_BLOCKED, cursorBlockedMcpMessage, cursorBlockedMcpServers } from "@zeros/protocol/cursor-mcp-policy";
import type { SteerOutcome } from "@zeros/protocol/messages";
import type { SessionToolsInventorySnapshot } from "@zeros/protocol/agent-extensions";
import { wrapSystemInstruction } from "@zeros/protocol/system-instructions";
import { botParentRole } from "../bot-parent";
import { cloudAgentInstructions, logProviderDiagnostic, redactDriverMessage, redactDriverValue, type Driver, type DriverOpen } from "../driver";
import type { DriverMcpServers } from "../../mcp/gateway";
import { mcpInventory, mcpRowIdentity } from "../../mcp/session-inventory";
import { distinctProviderLog } from "@zeros/protocol/provider-notice-policy";
import { sanitizeProviderDisplayText } from "@zeros/protocol/scrub";
import { driverTiming } from "../../agent-timings";
import { agentEnvironment, mergeGitEnvironment } from "../shared/agent-environment";
import { normalizeProviderError } from "../shared/provider-error";
import { retainProviderFailure } from "../../provider-failure";
import { CursorProcess } from "./host-process";
import { CursorBackgroundShells } from "./background-shells";
import { applyCursorCommitCredit } from "./commit-credit";
import { nativeFailureFields, turnFailureOf, withTurnFailure } from "../shared/turn-failure-reason";
import { CURSOR_INTERACTIVE_MESSAGE, CURSOR_VERSION, type CursorAgentUsage, type HostEvent } from "./native-types";
import { CursorSdkTranslator } from "./translator";
import { CursorSubagentTranscriptReader } from "./subagent-transcript-reader";
import { cursorRunUsage, cursorTokenUsage, sumCursorUsage } from "./usage-accounting";

interface Options {
  hostPath?: string; environment?: NodeJS.ProcessEnv; gitEnvironment?: NodeJS.ProcessEnv;
  requestTimeoutMs?: number; interruptTimeoutMs?: number;
}
interface Turn {
  observed?: boolean;
  /** One "Reconnecting agent" notice per reconnect, cleared on `connected`. */
  reconnecting?: boolean;
  manual?: { completed?: boolean; failed?: boolean; fallback?: boolean };
  modeId: "agent" | "plan";
  id: string; runId?: string; model: string; effort?: string; fast: boolean; frozenSpeed?: "fast" | "off"; context?: string; stopped: boolean; closing: boolean;
  mapper: CursorSdkTranslator; transcripts: CursorSubagentTranscriptReader;
  callbackUsage?: TurnUsage; streamedUsage?: TurnUsage;
  /** Sum of completed model calls (SDK 1.4+); the usage a failed run leaves. */
  modelCallUsage?: TurnUsage;
  controls: AbortController; poll?: ReturnType<typeof setInterval>;
  resolve(result: PromptResponse): void; reject(error: Error): void;
  done: Promise<void>; finish(): void;
}
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** The native conversation survives turns; each run gets fresh mapping state.
 * The worker stays outside the SDK process and never inherits its login. */
export class CursorDriver implements Driver {
  private readonly onLog = distinctProviderLog(message => logProviderDiagnostic("cursor", this.input!, message));
  private readonly listeners = new Set<(event: SessionNotification) => void>();
  private input?: DriverOpen;
  private nativeSessionId?: string;
  /** Cursor has no instruction channel: like Local, a new session's first prompt carries them in-band. */
  private pendingInstructions?: string;
  /** A Bot parent's role, sent in-band before every turn's owner JSON: SDK `systemPrompt` is account-gated and not persisted. */
  private parentRole?: string;
  private modeId: "agent" | "plan" = "agent";
  private model = "composer-2.5";
  private context?: string;
  private commitCredit?: boolean;
  /** The CLI config the host's SDK reads, from the host's own environment. */
  private cliConfigPath?: string;
  private readonly blockedMcp = new Set<string>();
  private effort?: string;
  private fast = false;
  private process?: CursorProcess;
  private backgroundShells?: CursorBackgroundShells;
  get backgroundWork(): boolean { return this.backgroundShells?.busy ?? false; }
  private opening?: Promise<void>;
  private active?: Turn;
  private stopping?: Promise<void>;
  private disposed = false;

  constructor(private readonly options: Options = {}) {}

  async open(input: DriverOpen): Promise<{ nativeSessionId: string }> {
    if (this.input || this.disposed) throw new Error("Cursor driver has already been opened.");
    if (!input.apiKey) throw new Error("Missing Cursor API key.");
    this.input = input; this.nativeSessionId = input.nativeSessionId;
    if (!input.botParent && !input.nativeSessionId && input.instructions?.trim()) this.pendingInstructions = wrapSystemInstruction(cloudAgentInstructions(input));
    if (input.botParent) this.parentRole = wrapSystemInstruction(botParentRole(input.botParent));
    if (input.modeId !== undefined && input.modeId !== "agent" && input.modeId !== "plan") throw new Error("Invalid Cursor mode.");
    this.modeId = input.modeId ?? "agent";
    if (input.model) this.model = validModel(input.model);
    this.effort = input.effort; this.fast = input.fast === true; this.context = input.context; this.commitCredit = input.commitCredit;
    await this.ensureProcess();
    return { nativeSessionId: this.nativeSessionId! };
  }

  compact?: () => Promise<{ settled: Promise<void> }>;

  private async summarize(): Promise<{ settled: Promise<void> }> {
    this.ready();
    if (this.active || this.stopping) throw new Error("Cursor already has an active turn.");
    return { settled: this.run().then(() => {}) };
  }

  async prompt(content: ContentBlock[], frozenSpeed?: "fast" | "off"): Promise<PromptResponse> {
    this.ready();
    if (this.active || this.stopping) throw new Error("Cursor already has an active turn.");
    const parent = this.parentRole ? [{ type: "text" as const, text: this.parentRole }, { type: "text" as const, text: parentPayload(content) }] : undefined;
    const instructions = this.pendingInstructions;
    this.pendingInstructions = undefined;
    return this.run(nativeContent(parent ?? (instructions ? [{ type: "text", text: instructions }, ...content] : content)), frozenSpeed);
  }

  private run(message?: SDKUserMessage, frozenSpeed?: "fast" | "off"): Promise<PromptResponse> {
    const id = randomUUID();
    const transcripts = new CursorSubagentTranscriptReader({ cwd: this.input!.cwd,
      home: this.options.environment?.HOME, parentAgentId: this.nativeSessionId });
    let resolve!: Turn["resolve"], reject!: Turn["reject"], finish!: () => void;
    const result = new Promise<PromptResponse>((yes, no) => { resolve = yes; reject = no; });
    const done = new Promise<void>(yes => { finish = yes; });
    const turn: Turn = { id, ...(!message ? { manual: {} } : {}), modeId: this.modeId, model: this.model, effort: this.effort, fast: frozenSpeed === undefined ? this.fast : frozenSpeed === "fast", frozenSpeed, context: this.context, stopped: false, closing: false, resolve, reject, done, finish, transcripts,
      controls: new AbortController(), mapper: new CursorSdkTranslator({ sessionId: this.input!.sessionId, compactionTrigger: message ? "auto" : "manual",
        onLog: this.onLog, contextWindow: () => cursorContextWindow({ id: turn.model, ...(turn.context ? { params: [{ id: "context", value: turn.context }] } : {}) }), shellOutputIntervalMs: 250,
        emit: event => { if (this.active === turn && !this.disposed) this.emit(event); },
        readSubagentTranscript: (child, final) => transcripts.read(child, final) }) };
    this.active = turn;
    if (turn.manual) turn.mapper.feed({ type: "summary", status: "running" });
    void this.start(turn, message);
    return result;
  }

  /** Cursor reports no MCP connection status, as in Local. The worker adds
   * what its gateway saw of each connection. */
  async toolsInventory(): Promise<SessionToolsInventorySnapshot> {
    this.ready();
    return mcpInventory(Object.keys(this.input!.mcpServers ?? {}).map(name => this.blockedMcp.has(name)
      ? { ...mcpRowIdentity(name), status: "error" as const, detail: "Your Cursor team blocks this server." }
      : { ...mcpRowIdentity(name), status: "unverified" as const, detail: "Cursor does not report whether this server connected." }), "ready");
  }

  async steer(content: ContentBlock[]): Promise<SteerOutcome> {
    const turn = this.active, process = this.process;
    if (!turn || turn.manual || !process || turn.stopped || turn.closing || this.disposed || !content.length || content.some(block => block.type !== "text")) return "queued";
    const text = content.map(block => block.type === "text" ? block.text : "").join("\n\n");
    if (!text.trim()) return "queued";
    try {
      const result = await process.request("steer", { turnId: turn.id, text }, turn.controls.signal);
      return result === "delivered" || result === "queued" ? result : "interrupted";
    } catch { return "interrupted"; }
  }

  async setModel(model: string): Promise<void> { this.ready(); this.model = validModel(model); }

  async setMode(modeId: string): Promise<void> {
    this.ready();
    if (this.input?.botParent && modeId !== "plan") throw new Error("Invalid parent mode.");
    if (modeId !== "agent" && modeId !== "plan") throw new Error("Invalid Cursor mode.");
    this.modeId = modeId;
    for (const emit of this.listeners) emit({ sessionId: this.input!.sessionId,
      update: { sessionUpdate: "current_mode_update", currentModeId: modeId } });
  }

  async updateConfig(config: { model?: string; effort?: string; fast: boolean; context?: string; commitCredit?: boolean }): Promise<void> {
    this.ready();
    if (config.model !== undefined) this.model = validModel(config.model);
    // Cursor's SDK has no live configuration control. Each prompt captures
    // its own selection before any await; changes belong to the next send.
    this.effort = config.effort; this.fast = config.fast; this.context = config.context;
    if (config.commitCredit !== undefined) this.commitCredit = config.commitCredit;
  }

  interrupt(): Promise<void> {
    if (this.stopping) return this.stopping;
    const turn = this.active;
    if (!turn) return Promise.resolve();
    turn.stopped = true; turn.controls.abort(); turn.transcripts.dispose(); clearInterval(turn.poll);
    const stopping = this.stop(turn);
    this.stopping = stopping;
    void stopping.finally(() => { if (this.stopping === stopping) this.stopping = undefined; }).catch(() => {});
    return stopping;
  }

  async stopRoute(): Promise<void> {
    const host = this.process;
    const retire = !!this.active || this.backgroundWork;
    if (retire) this.backgroundShells?.close();
    await this.interrupt();
    if (retire && this.process === host) await this.retireHost();
  }

  onEvent(emit: (event: SessionNotification) => void): () => void { this.listeners.add(emit); return () => this.listeners.delete(emit); }

  async dispose(): Promise<void> {
    if (this.disposed) return; this.disposed = true;
    const turn = this.active, process = this.retireHost();
    if (turn) { turn.stopped = true; await this.settle(turn); }
    await process; await this.stopping;
    this.listeners.clear(); this.input = undefined;
  }

  private async retireHost(): Promise<void> {
    const host = this.process;
    this.process = undefined;
    this.backgroundShells?.close();
    this.backgroundShells = undefined;
    await host?.dispose();
  }

  private async ensureProcess(): Promise<void> {
    if (this.opening) return this.opening;
    // A host whose IPC channel closed is gone even before its disconnect grace fails it. Only a new turn or open gets
    // here, never a turn still running on that host.
    if (this.process && !this.process.connected) await this.retireHost();
    if (this.process) return;
    this.ready();
    const input = this.input!;
    const env = input.botParent ? agentEnvironment({ agent: "cursor", apiKey: input.apiKey! }, { HOME: input.cwd, PATH: "/usr/bin:/bin" })
      : agentEnvironment({ agent: "cursor", apiKey: input.apiKey! }, this.options.environment,
      input.gitEnvironment ? mergeGitEnvironment(this.options.gitEnvironment, input.gitEnvironment) : this.options.gitEnvironment,
      input.application?.variables, input.zerosEnvironment);
    const shells = !input.botParent && process.platform === "linux" && input.onBackgroundWorkChange
      ? new CursorBackgroundShells(env.HOME ?? homedir(), input.cwd, env.CURSOR_DATA_DIR, input.onBackgroundWorkChange)
      : undefined;
    this.backgroundShells = shells;
    this.cliConfigPath = cursorCliConfigPath(env, env.HOME ?? homedir(), join);
    const host = new CursorProcess({ path: this.options.hostPath ?? fileURLToPath(new URL("./cursor-host.mjs", import.meta.url)),
      cwd: input.cwd, env: { ...env, ...shells?.environment },
      timeoutMs: this.options.requestTimeoutMs ?? 30_000, redact: message => this.redact(message),
      onStderr: line => { if (this.process === host) logProviderDiagnostic("cursor", input, `host: ${line}`); },
      onEvent: event => { if (this.process === host) this.event(event); },
      onClose: error => {
        if (this.process !== host) return;
        void this.retireHost();
        if (this.active) void this.settle(this.active, error);
      } });
    this.process = host;
    const opening = (async () => {
      try {
        const result = await host.request<{ nativeSessionId: string; version: string; canSummarize?: true }>("open", {
          ...(input.botParent ? { botParent: input.botParent } : {}), cwd: input.cwd, modeId: this.modeId, nativeSessionId: this.nativeSessionId, model: this.model, effort: this.effort, fast: this.fast, ...(this.context ? { context: this.context } : {}),
          ...(this.mcpServers() ? { mcpServers: this.mcpServers() } : {}) });
        if (this.disposed || this.process !== host || result.version !== CURSOR_VERSION || typeof result.nativeSessionId !== "string" || !result.nativeSessionId ||
            (this.nativeSessionId && result.nativeSessionId !== this.nativeSessionId))
          throw withTurnFailure(new Error("Cursor returned a different or closed native session."), { reason: "session_identity_invalid" });
        this.nativeSessionId = result.nativeSessionId;
        this.compact = result.canSummarize === true ? () => this.summarize() : undefined;
        driverTiming(this.input, "process_ready");
      } catch (error) {
        if (this.process === host) await this.retireHost();
        else await host.dispose();
        throw this.error(error, false, "session_open_failed");
      }
    })();
    this.opening = opening;
    try { await opening; } finally { if (this.opening === opening) this.opening = undefined; }
  }

  /** The SDK rereads the config at each run, so this precedes the prompt.
   *  A failed write keeps the VM's current credit and never blocks a turn. */
  private async applyCommitCredit(): Promise<void> {
    if (this.commitCredit === undefined || !this.cliConfigPath) return;
    try { await applyCursorCommitCredit(this.cliConfigPath, this.commitCredit); }
    catch (error) { this.onLog(`Cursor commit credit was not applied: ${error instanceof Error ? error.message : String(error)}`); }
  }

  private async start(turn: Turn, message?: SDKUserMessage): Promise<void> {
    try {
      await this.ensureProcess();
      await this.applyCommitCredit();
      if (this.active !== turn || this.disposed) return;
      if (turn.stopped) { await this.settle(turn); return; }
      turn.poll = setInterval(() => {
        if (this.active === turn && !turn.stopped && !turn.closing)
          void turn.mapper.pollSubagents(() => this.active === turn && !turn.stopped && !turn.closing).catch(() => {});
      }, 1200);
      turn.poll.unref();
      driverTiming(this.input, "turn_sent");
      const result = !message ? await this.process!.request<{ runId: string }>("summarize", { turnId: turn.id })
        : await this.process!.request<{ runId: string }>("prompt", { turnId: turn.id, modeId: turn.modeId, content: message, model: turn.model, effort: turn.effort, fast: turn.fast, ...(turn.frozenSpeed ? { frozenSpeed: turn.frozenSpeed } : {}), ...(turn.context ? { context: turn.context } : {}) });
      if (this.active === turn && (!result.runId || result.runId !== turn.runId))
        throw withTurnFailure(new Error("Cursor returned a different native run."), { reason: "run_identity_invalid" });
    } catch (error) {
      if (this.active === turn) {
        void this.retireHost();
        await this.settle(turn, error, undefined, undefined, "run_start_failed");
      }
    }
  }

  private event(event: HostEvent): void {
    const turn = this.active;
    if (!turn || turn.id !== event.turnId || turn.closing || this.disposed) return;
    const value = record(event.value);
    if (event.kind === "connection") {
      const reconnecting = value.state === "reconnecting";
      if (reconnecting && !turn.reconnecting && !turn.stopped)
        this.emit({ sessionId: this.input!.sessionId, update: { sessionUpdate: "error_notice", noticeId: `cursor-reconnect-${randomUUID()}`,
          severity: "warning", recoverable: true, code: "api_retry", message: "Cursor lost its connection and is reconnecting." } });
      turn.reconnecting = reconnecting;
      return;
    }
    if (event.kind === "started") {
      if (value.agentId !== this.nativeSessionId || typeof value.runId !== "string" || !value.runId || turn.runId)
        throw withTurnFailure(new Error("Invalid Cursor run identity."), { reason: "run_identity_invalid" });
      turn.runId = value.runId; turn.mapper.bindRunIdentity(this.nativeSessionId!, turn.runId);
    } else if (event.kind === "error") {
      void this.retireHost();
      void this.settle(turn, event.value, undefined, undefined, event.value === CURSOR_INTERACTIVE_MESSAGE ? "run_interactive_request" : "run_error_event");
    } else if (event.kind === "result") {
      const result = record(value.result);
      if (!turn.runId || result.id !== turn.runId) throw withTurnFailure(new Error("Invalid Cursor result identity."), { reason: "result_identity_invalid" });
      void this.settle(turn, undefined, result, value.billed);
    } else if (!turn.stopped) {
      if (turn.manual) {
        if (value.type === "summary" && value.status === "completed") {
          turn.manual.completed = true;
          turn.manual.fallback = value.fallback === true;
        } else if (value.status === "error") turn.manual.failed = true;
      } else if (event.kind === "delta") {
        if (value.type === "turn-ended") turn.callbackUsage = sumCursorUsage(turn.callbackUsage, cursorTokenUsage(value.usage));
        if (value.type === "model-call-completed") turn.modelCallUsage = sumCursorUsage(turn.modelCallUsage, cursorTokenUsage(value.usage));
        turn.mapper.feedDelta(value);
      } else if (event.kind === "step") turn.mapper.feedStep(value);
      else if (turn.mapper.acceptsMessage(value)) {
        if (value.type === "usage") turn.streamedUsage = sumCursorUsage(turn.streamedUsage, cursorTokenUsage(value.usage));
        turn.mapper.feed(value);
      }
    }
    if (!turn.observed) { turn.observed = true; driverTiming(this.input, "first_provider_event"); }
  }

  /** `reason` is the closed class for an `error` that carries no mark of its own. */
  private async settle(turn: Turn, error?: unknown, result: Record<string, unknown> = {}, billed?: unknown, reason = "run_failed"): Promise<void> {
    if (this.active !== turn || turn.closing) return;
    turn.closing = true; clearInterval(turn.poll); turn.controls.abort();
    let failedUsage: TurnUsage | undefined;
    try {
      if (turn.manual) {
        // A native summary can be followed by a failed or cancelled final result.
        const completed = !error && !turn.stopped && result.status === "finished" && turn.manual.completed && !turn.manual.failed;
        turn.mapper.feed({ type: "summary", status: completed ? "completed" : "error", fallback: turn.manual.fallback });
        turn.resolve({ stopReason: turn.stopped ? "cancelled" : "end_turn" });
        return;
      }
      await turn.mapper.flushSubagents({ readFinal: !turn.stopped, canReadFinal: () => !turn.stopped,
        ownsUpdates: () => this.active === turn && !this.disposed });
      await this.backgroundShells?.afterTurn();
      const status = typeof result.status === "string" ? result.status.toLowerCase() : undefined;
      const tokens = cursorTokenUsage(result.usage) ?? turn.streamedUsage ?? turn.callbackUsage ?? turn.modelCallUsage;
      const snapshot = record(billed);
      const billing = cursorRunUsage(Array.isArray(snapshot.runs)
        ? { runs: snapshot.runs.filter(row => !!row && typeof row === "object") } as CursorAgentUsage : undefined, turn.runId);
      const usage: TurnUsage | undefined = billing || tokens ? { ...billing, ...tokens, accountingVersion: 1, costKind: "reported" } : undefined;
      const effectiveModel = typeof record(result.model).id === "string" ? record(result.model).id as string : turn.model;
      failedUsage = usage;
      if (turn.stopped || status === "cancelled" || turn.mapper.stopReason === "cancelled") {
        turn.resolve({ stopReason: "cancelled", effectiveModel, ...(usage ? { usage } : {}) }); return;
      }
      if (error) throw this.error(error, false, reason);
      if (result.error || status === "error" || status === "expired" || turn.mapper.sawError)
        throw this.error(result.error ?? turn.mapper.terminalFailure ??
          { message: "Cursor stopped without reporting an error.", ...(status === "expired" ? { code: "session_expired" } : {}) }, true,
        status === "expired" ? "run_expired" : status === "error" ? "run_status_error" : result.error ? "run_result_error" : "run_inband_error");
      if (status !== "finished" && !(status === undefined && turn.mapper.sawTerminal))
        throw withTurnFailure(new Error("Cursor disconnected before confirming that the turn finished."), { reason: "run_unconfirmed" });
      turn.mapper.recoverFinalAnswer(result.result);
      turn.resolve({ stopReason: turn.mapper.stopReason, effectiveModel, ...(usage ? { usage } : {}) });
    } catch (failure) {
      // A failed turn keeps the tokens its completed model calls used.
      const error = this.error(failure, false, "run_settle_failed");
      turn.reject(failedUsage ? Object.assign(error, { usage: failedUsage }) : error);
    }
    finally {
      turn.transcripts.dispose(); if (this.active === turn) this.active = undefined; turn.finish();
    }
  }

  private async stop(turn: Turn): Promise<void> {
    const host = this.process;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        (async () => { await host?.request("interrupt", { turnId: turn.id }); await turn.done; })(),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Cursor interrupt timed out.")), this.options.interruptTimeoutMs ?? 10_000); }),
      ]);
    } catch {
      if (this.process === host) await this.retireHost();
      await this.settle(turn); await turn.done;
    } finally { clearTimeout(timer); }
  }
  private ready(): void { if (!this.input || this.disposed) throw new Error("Cursor driver is not ready."); }
  /** The failure the worker reports, marked with where it happened: a lower layer's own mark, else `reason`. */
  private error(error: unknown, terminalStatus = false, reason = "run_failed"): Error {
    return withTurnFailure(this.failure(error, terminalStatus), turnFailureOf(error) ?? { reason, ...nativeFailureFields(error) });
  }
  private failure(error: unknown, terminalStatus: boolean): Error {
    if (error instanceof Error && "rawMessage" in error) return error;
    const blocked = cursorBlockedMcpServers(error);
    if (blocked) {
      // The next host leaves these out, so Retry sends without them.
      for (const server of blocked) this.blockedMcp.add(server.name);
      return Object.assign(new Error(cursorBlockedMcpMessage(blocked, true)), {
        providerCode: CURSOR_MCP_SERVERS_BLOCKED, rawMessage: this.redact(normalizeProviderError("cursor", error).message) });
    }
    const native = normalizeProviderError("cursor", error);
    const detail = this.redact(native.message);
    if (terminalStatus) {
      return Object.assign(retainProviderFailure("cursor", error,
        sanitizeProviderDisplayText(detail) || "Cursor stopped without reporting an error."), { rawMessage: detail });
    }
    return retainProviderFailure("cursor", error, detail);
  }
  /** The session's servers, less any a Cursor team policy rejected. */
  private mcpServers(): DriverMcpServers | undefined {
    const servers = this.input?.mcpServers;
    if (!servers || !this.blockedMcp.size) return servers;
    const kept = Object.fromEntries(Object.entries(servers).filter(([name]) => !this.blockedMcp.has(name)));
    return Object.keys(kept).length ? kept : undefined;
  }
  private redact(message: string): string { return redactDriverMessage(message, this.input); }
  private emit(event: SessionNotification): void {
    const clean = redactDriverValue(event, this.input);
    for (const listener of this.listeners) listener(clean);
  }
}

function validModel(model: string): string {
  if (!model.trim() || model.length > 200 || /\s/.test(model)) throw new Error("Invalid Cursor model.");
  return model;
}
/** The owner's turn stays one JSON value after the in-band role. Re-serialized with markup characters escaped, its
 * data is unchanged but its text cannot close the role block or open another. Anything else fails before sending. */
function parentPayload(content: ContentBlock[]): string {
  const value: unknown = content.length === 1 && content[0].type === "text" ? JSON.parse(content[0].text) : undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Bot parent prompt.");
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function nativeContent(content: ContentBlock[]): SDKUserMessage {
  if (!content.length) throw new Error("A Cursor prompt must contain input.");
  const texts: string[] = [], images: NonNullable<SDKUserMessage["images"]> = [];
  for (const block of content) {
    if (block.type === "text") texts.push(block.text);
    else if (block.type === "image" && block.data && block.mimeType) images.push({ data: block.data, mimeType: block.mimeType });
    else if (block.type === "image" && block.uri) images.push({ url: block.uri });
    else throw new Error("Cursor cannot accept this resource directly.");
  }
  return { text: texts.join("\n\n"), ...(images.length ? { images } : {}) };
}
