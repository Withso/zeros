import { botParentRole, BOT_TOOLS, PROJECT_TOOLS, requireBotGrant } from "../bot-parent";
import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { claudePlanUsage } from "../plan-usage";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { Options, Query, Settings, SDKUserMessage, PermissionResult, PermissionUpdate, UserDialogRequest, UserDialogResult, ElicitationRequest, ElicitationResult } from "@anthropic-ai/claude-agent-sdk";
import { chatApprovalName, claudeRuleName } from "@zeros/protocol/agent-approvals";
import { buildClaudeQuestionRequest, buildAskUserQuestionOutput, claudeAvailableCommands, claudeAvailableSubagents, claudeQuestionHookOutput, formatAnswerForClaude, claudePermissionMode, claudeRequiresExplicitApproval, type QuestionResponse, type ContentBlock, type PromptResponse, type SessionNotification } from "@zeros/protocol/agent-events";
import { claudeBypassHookOutput } from "@zeros/protocol/agent-questions";
import type { BackgroundTaskOutput, SteerOutcome } from "@zeros/protocol/messages";
import type { SessionToolInventoryEntry, SessionToolsInventorySnapshot } from "@zeros/protocol/agent-extensions";
import { providerBindingForResume } from "@zeros/protocol/identities";
import { CLAUDE_MID_RUN_CONTEXT_REFRESH_MS, mapClaudeContextUsage } from "@zeros/protocol/context-usage";
import { cloudAgentInstructions, logProviderDiagnostic, redactDriverMessage, redactDriverValue, type Driver, type DriverOpen } from "../driver";
import { sanitizeProviderDisplayText } from "@zeros/protocol/scrub";
import { claudeAutoUncheckedGate } from "@zeros/protocol/claude-auto-mode";
import { CLAUDE_MOVABLE_TOOLS, ClaudeSendNow } from "@zeros/protocol/claude-send-now";
import { driverTiming } from "../../agent-timings";
import { persistCompileCache } from "../../compile-cache";
import { agentEnvironment, mergeGitEnvironment } from "../shared/agent-environment";
import { InputQueue, createDeferred, type Deferred } from "./input-queue";
import { isClaudeBackgroundAcknowledgement, isUnownedClaudeResult } from "./result-ownership";
import { ClaudeStreamTranslator, isScheduledWakeupTaskId } from "./translator";
import { isClaudeParentProgress } from "./event-feedback";
import { hasClaudeModelContent } from "./first-content";
import { normalizeProviderError } from "../shared/provider-error";
import { retainProviderFailure } from "../../provider-failure";
import { unsupportedInputNotice } from "../shared/unsupported-input";
import { CLOUD_INPUT_TIMEOUT_MS, cleanInteraction, nativeInputResponse } from "../shared/native-input";
import { answerMcpElicitation, buildMcpElicitationQuestion, mcpElicitationAuditInput } from "@zeros/protocol/mcp-elicitation";
import { mcpInventory, mcpRowIdentity } from "../../mcp/session-inventory";
import { WorkspaceError } from "../../workspace/scope";

export const CLAUDE_VERSION = "0.3.356";
interface NativeQuery extends AsyncIterable<unknown> {
  /** The SDK takes the option, but its types leave it out. */
  interrupt(options?: { cancelQueued: true }): Promise<unknown>; setModel(model: string): Promise<void>; close(): void;
  applyFlagSettings: Query["applyFlagSettings"];
  setPermissionMode?: Query["setPermissionMode"];
  getContextUsage?: (options: { detail: "summary" }) => Promise<unknown>;
  supportedCommands?: () => Promise<unknown[]>;
  supportedAgents?: () => Promise<unknown[]>;
  mcpServerStatus?: Query["mcpServerStatus"];
  stopTask?: Query["stopTask"];
  backgroundTasks?: Query["backgroundTasks"];
}
/** The SDK's 1.3 MB entry and its dependencies load once, on first use. */
let sdkQuery: Promise<NonNullable<ClaudeOptions["query"]>> | undefined;
function loadClaudeQuery(): Promise<NonNullable<ClaudeOptions["query"]>> {
  sdkQuery ??= import("@anthropic-ai/claude-agent-sdk").then(sdk => {
    // Keep its compiled code for the next boot on this disk.
    setImmediate(persistCompileCache);
    return sdk.query as NonNullable<ClaudeOptions["query"]>;
  }, error => { sdkQuery = undefined; throw error; });
  return sdkQuery;
}

interface ClaudeOptions {
  query?: (args: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => NativeQuery;
  /** Loads the SDK's query on the first turn; tests hold it open. */
  loadQuery?: () => Promise<NonNullable<ClaudeOptions["query"]>>;
  executable?: string;
  environment?: NodeJS.ProcessEnv;
  gitEnvironment?: NodeJS.ProcessEnv;
  interruptTimeoutMs?: number;
  /** Check, before resuming, that Claude holds the native session on disk, in the config
   * directory of the very environment the child is spawned with (childEnvironment). Off, a
   * resume proceeds as before; the worker turns it on. */
  checkNativeSessions?: boolean;
}
interface Process {
  reviewModel?: string;
  query: NativeQuery; input: InputQueue<SDKUserMessage>;
  modeId: "plan" | "bypass"; planExitApproved?: boolean;
  /** For a query that began in Plan: the person chose Full access, by the picker or by approving the plan. Claude itself can't enter it
   * there, so until the next query a hook says yes while the mode is Full access. `refused`: its settings forbid it, for example. */
  fullAccess?: "holds" | "refused";
  abort: AbortController; questions: Map<string, { response: Promise<QuestionResponse>; tool: boolean }>;
  contextRead?: { revision: number; expired: boolean; timer?: ReturnType<typeof setTimeout> };
  skills?: Set<string>; commandRevision?: number;
  /** The auto-compact window this query's flag layer holds; absent = none. */
  autoCompactWindow?: number;
  contextReadAt?: number;
  /** Lets this query read a Send now message during a command. */
  sendNow: ClaudeSendNow;
}
interface Turn extends Deferred<PromptResponse> { uuids: Set<string>; model?: string; observed?: boolean; botFailed?: boolean }
interface Receipt extends Deferred<SteerOutcome> { timer?: ReturnType<typeof setTimeout> }
/** Local's edit family: the SDK suggests only a mode change for these, so the
 * workspace choice saves one explicit allow rule per edit tool. Bash and other
 * tools never get a synthesized tool-wide rule. */
const EDIT_TOOLS = ["Write", "Edit", "MultiEdit", "NotebookEdit"] as const;

/** The rule "Allow for this workspace" saves, written to the checkout's
 * `.claude/settings.local.json` in this VM only. */
function claudeWorkspaceRules(name: string, suggestions: PermissionUpdate[] | undefined): { name: string; rules: PermissionUpdate[] } | undefined {
  const scoped = (suggestions ?? []).filter(update => update.type === "addRules").filter(update => update.behavior === "allow")
    .map(update => ({ ...update, destination: "localSettings" as const }));
  if (scoped.length) return { name: claudeRuleName("workspace", scoped), rules: scoped };
  if (!(EDIT_TOOLS as readonly string[]).includes(name)) return undefined;
  return { name: "Allow all edits in this workspace",
    rules: [{ type: "addRules", rules: EDIT_TOOLS.map(toolName => ({ toolName })), behavior: "allow", destination: "localSettings" }] };
}
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** One persistent SDK query owns a conversation, including native background
 * work between prompts. Only an owned root result completes the current send. */
export class ClaudeDriver implements Driver {
  private readonly listeners = new Set<(event: SessionNotification) => void>();
  private readonly steers = new Map<string, Receipt>();
  private readonly results = new Set<string>();
  private input?: DriverOpen;
  private nativeSessionId?: string;
  private resumed = false;
  private model?: string;
  private modeId: "plan" | "bypass" = "bypass";
  private effort?: string;
  private fast = false;
  private outputStyle?: string;
  private autoCompactWindow?: number;
  private pendingRestart = false;
  private configRevision = 0;
  private modeRevision = 0;
  private mapper?: ClaudeStreamTranslator;
  private process?: Process;
  private active?: Turn;
  private stopping?: Promise<void>;
  private disposed = false;
  /** Counts every Stop, including one before any query exists. */
  private interruptions = 0;
  private running = false;
  private contextUsageRevision = 0;
  private contextUsageModelControl?: { process: Process };
  /** A turnless /compact: its result settles it, as Local's compactContext. */
  private compaction?: { uuid: string; done: Deferred<void> };

  constructor(private readonly options: ClaudeOptions = {}) {}

  get promptRequiresRestart(): boolean { return this.pendingRestart; }

  async open(input: DriverOpen): Promise<{ nativeSessionId: string; provisional?: boolean }> {
    if (this.input || this.disposed) throw new Error("Claude driver has already been opened.");
    if (input.botParent) requireBotGrant(input);
    if (input.proxy || !!input.oauthToken === !!input.apiKey) throw new Error("Provide one Claude OAuth token or API key.");
    if (input.nativeSessionId && !/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(input.nativeSessionId)) throw new Error("Invalid Claude session id.");
    // Claude reads a resumed session only at the first turn; one it does not have would fail that turn.
    const fresh = !!input.nativeSessionId && await this.nativeSessionOnDisk(input.nativeSessionId, input) === false;
    if (this.input || this.disposed) throw new Error("Claude driver has already been opened.");
    this.input = input; this.nativeSessionId = input.nativeSessionId && !fresh ? input.nativeSessionId : randomUUID();
    this.resumed = !!input.nativeSessionId && !fresh; this.model = input.model;
    this.effort = input.effort; this.fast = input.fast === true; this.outputStyle = input.outputStyle;
    this.autoCompactWindow = input.autoCompactWindow;
    if (input.modeId !== undefined && input.modeId !== "plan" && input.modeId !== "bypass") throw new Error("Invalid Claude mode.");
    this.modeId = input.modeId ?? "bypass";
    this.mapper = new ClaudeStreamTranslator({ sessionId: input.sessionId, streamPartials: true,
      onLog: message => logProviderDiagnostic("claude", input, message), emit: event => { if (!this.process?.sendNow.holds(event)) this.emit(event); } });
    return { nativeSessionId: this.nativeSessionId, ...(!this.resumed ? { provisional: true } : {}), ...(fresh ? { resumedFresh: true as const } : {}) };
  }

  /** The environment the Claude child is spawned with. The on-disk check reads its config
   * directory from this same value: application variables can never set HOME or
   * CLAUDE_CONFIG_DIR (reserved names), and a context's own Git identity sets only GIT_*. */
  private childEnvironment(session: DriverOpen): NodeJS.ProcessEnv {
    // Simple mode skips SDK Stop hooks and ignores setup tokens. Keep configuration and scratch
    // inside the private provider home, with automatic context and background traffic disabled.
    if (session.botParent) return { ...agentEnvironment(session.oauthToken ? { agent: "claude", oauthToken: session.oauthToken }
      : { agent: "claude", apiKey: session.apiKey! }, { HOME: session.cwd, PATH: "/usr/bin:/bin", TMPDIR: session.cwd }),
      CLAUDE_CODE_TMPDIR: session.cwd, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" };
    return agentEnvironment(session.oauthToken ? { agent: "claude", oauthToken: session.oauthToken } : { agent: "claude", apiKey: session.apiKey! },
      this.options.environment, session.gitEnvironment ? mergeGitEnvironment(this.options.gitEnvironment, session.gitEnvironment) : this.options.gitEnvironment,
      session.application?.variables, session.zerosEnvironment);
  }

  /** Whether Claude Code holds this session: exactly <config>/projects/<cwd as the SDK
   * encodes it>/<id>.jsonl, the id already checked as a UUID. Present costs one lstat;
   * a link at the file, or anywhere on the way when it is absent, is never followed and
   * answers undefined (resume as before), as does a cwd the SDK would hash. */
  private async nativeSessionOnDisk(id: string, session: DriverOpen): Promise<boolean | undefined> {
    if (!this.options.checkNativeSessions) return undefined;
    let env: NodeJS.ProcessEnv;
    // An environment the child could not start with fails at the first turn, as before.
    try { env = this.childEnvironment(session); } catch { return undefined; }
    const config = env.CLAUDE_CONFIG_DIR || (env.HOME ? join(env.HOME, ".claude") : undefined);
    if (!config || !config.startsWith("/")) return undefined;
    const cwd = session.cwd;
    // The SDK's own project key; above 200 characters it appends a hash we do not reproduce.
    const project = cwd.replace(/[^a-zA-Z0-9]/g, "-");
    if (project.length > 200) return undefined;
    const root = join(config, "projects"), directory = join(root, project);
    try { return (await lstat(join(directory, `${id}.jsonl`))).isFile() ? true : undefined; }
    catch (error) { if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined; }
    for (const path of [config, root, directory]) {
      try { if ((await lstat(path)).isSymbolicLink()) return undefined; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") break; return undefined; }
    }
    return false;
  }

  async prompt(content: ContentBlock[], frozenSpeed?: "fast" | "off"): Promise<PromptResponse> {
    // The SDK loads on the first turn, not at worker start. A Stop or dispose
    // while it loads cancels this turn before it starts, as it would a running
    // one. Checks follow the await, so a concurrent prompt meets the active turn.
    let start = this.options.query;
    if (!start) {
      const interruptions = this.interruptions;
      start = await (this.options.loadQuery ?? loadClaudeQuery)();
      if (this.disposed || this.interruptions !== interruptions) return { stopReason: "cancelled" };
    }
    this.ready();
    if (this.active || this.stopping || this.compaction) throw new Error("Claude already has an active turn.");
    const message = nativeContent(content);
    const configured = this.input?.reviewModel;
    const reviewModel = content.length === 1 && content[0]?.type === "text" && content[0].text.trim() === "/review" && configured?.startsWith("claude-")
      ? configured : undefined;
    if (frozenSpeed && (frozenSpeed === "fast") !== (reviewModel && this.input?.reviewFast ? true : this.fast))
      throw new WorkspaceError("agent-unavailable", "This Claude session cannot use the selected Fast setting. Try again with another setting.");
    const process = this.ensureQuery(start, reviewModel), uuid = randomUUID();
    const turn: Turn = { ...createDeferred<PromptResponse>(), uuids: new Set([uuid]), model: reviewModel ?? this.model };
    this.active = turn; this.mapper!.beginTurn();
    driverTiming(this.input, "turn_sent");
    process.input.push({ type: "user", uuid, session_id: this.nativeSessionId!, message: { role: "user", content: message }, parent_tool_use_id: null });
    return turn.promise;
  }

  /** Claude has no compact control: the CLI intercepts a literal "/compact"
   * input. No turn exists, so no user message is recorded; the compaction
   * narrates itself through status and compact_boundary. */
  async compact(): Promise<{ settled: Promise<void> }> {
    let start = this.options.query;
    if (!start) {
      const interruptions = this.interruptions;
      start = await (this.options.loadQuery ?? loadClaudeQuery)();
      if (this.disposed || this.interruptions !== interruptions) throw new Error("Claude stopped before compacting.");
    }
    this.ready();
    if (this.active || this.stopping || this.compaction) throw new Error("Claude is busy. Compact when it finishes.");
    const process = this.ensureQuery(start), uuid = randomUUID();
    const compaction = { uuid, done: createDeferred<void>() };
    this.compaction = compaction;
    this.mapper!.expectManualCompaction();
    process.input.push({ type: "user", uuid, session_id: this.nativeSessionId!, message: { role: "user", content: "/compact" }, parent_tool_use_id: null });
    return { settled: compaction.done.promise };
  }

  /** The live query's MCP servers, as Local reads them. Without one, Claude
   * starts them with the next message. */
  async toolsInventory(): Promise<SessionToolsInventorySnapshot> {
    this.ready();
    const process = this.process;
    if (!process?.query.mcpServerStatus) return mcpInventory([], "partial", "Claude reports its MCP servers after the next message starts.");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const servers = await Promise.race([process.query.mcpServerStatus(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Tool status timed out.")), 5_000);
      })]);
      if (this.process !== process || this.disposed) throw new Error("Claude session changed.");
      return mcpInventory(servers.filter(server => server.status !== "disabled").map((server): SessionToolInventoryEntry => ({
        ...mcpRowIdentity(server.name),
        // Upstream error text can carry private configuration; never show it.
        ...(server.status === "connected" ? { status: "connected", ...(Array.isArray(server.tools) ? { toolCount: Math.min(server.tools.length, 100_000) } : {}) }
          : server.status === "pending" ? { status: "connecting" }
          : server.status === "needs-auth" ? { status: "needs-auth", detail: "This server needs sign-in." }
          : { status: "error", detail: "Claude could not connect to this server." }),
      })), "ready");
    } catch { throw new Error("Could not read this chat's tool connections. Refresh to retry."); }
    finally { clearTimeout(timer); }
  }

  async steer(content: ContentBlock[], options?: { sendNow?: boolean }): Promise<SteerOutcome> {
    const process = this.process, turn = this.active;
    if (!process || !turn || this.stopping || this.disposed || this.steers.size >= 128) return "queued";
    const message = nativeContent(content), uuid = randomUUID(), receipt = createDeferred<SteerOutcome>();
    this.steers.set(uuid, receipt); turn.uuids.add(uuid);
    process.input.push({ type: "user", uuid, session_id: this.nativeSessionId!, message: { role: "user", content: message }, parent_tool_use_id: null });
    if (options?.sendNow) process.sendNow.sent(uuid);
    return receipt.promise;
  }

  async setModel(model: string): Promise<void> {
    this.ready();
    if (!model.trim() || model.length > 200 || /\s/.test(model)) throw new Error("Invalid Claude model.");
    const process = this.process, changed = this.model !== model, revision = ++this.configRevision;
    try {
      if (process) await this.setQueryModel(process, model);
      if (revision !== this.configRevision) return;
      if (this.disposed || (process && process !== this.process)) throw new Error("Claude session changed during model selection.");
      // Omission shallow-merges in the SDK. Null resets even a creation-time
      // max effort to the new model's default; false revokes ultracode.
      if (changed) await process?.query.applyFlagSettings({ effortLevel: null, ultracode: false });
    } catch (error) { throw this.error(error); }
    if (this.disposed || (process && process !== this.process)) throw new Error("Claude session changed during model selection.");
    if (revision !== this.configRevision) return;
    this.model = model;
    if (changed) this.effort = undefined;
  }

  // Our Bot grant stays in Plan. Native Plan tells Claude not to call even the reply tool.
  private nativeMode(mode: "plan" | "bypass") {
    return this.input?.botParent ? "dontAsk" : claudePermissionMode(mode);
  }

  async setMode(modeId: string): Promise<void> {
    this.ready();
    if (this.input?.botParent && modeId !== "plan") throw new Error("Invalid parent mode.");
    if (modeId !== "plan" && modeId !== "bypass") throw new Error("Invalid Claude mode.");
    const process = this.process, revision = ++this.modeRevision;
    if (process && modeId === "plan") process.fullAccess = undefined;
    if (this.active && process) {
      if (!process.query.setPermissionMode) throw new Error("Claude cannot change mode during this turn.");
      if (modeId === "bypass" && process.modeId === "plan") await this.leavePlan(process, () => revision === this.modeRevision);
      else await process.query.setPermissionMode(this.nativeMode(modeId));
      if (this.process !== process || this.disposed) throw new Error("Claude session changed during mode selection.");
    }
    if (revision !== this.modeRevision) return;
    this.modeId = modeId;
    if (process && modeId === "plan") { process.planExitApproved = false; process.fullAccess = undefined; }
    if (process && modeId !== process.modeId) this.pendingRestart = true;
    this.emit({ sessionId: this.input!.sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: modeId } });
  }

  /** Full access for the rest of a turn that began in Plan. Claude has to leave Plan too: otherwise it goes on planning, whatever it may do. */
  private async leavePlan(process: Process, current: () => boolean): Promise<void> {
    // The plan was approved just now: Claude leaves by itself.
    if (process.fullAccess === "holds") return;
    if (await this.entersBypass(process) || !current()) return;
    process.planExitApproved = true;
    try { await process.query.setPermissionMode!("default"); }
    catch { process.planExitApproved = false; throw modeRefused(); }
    if (current()) process.fullAccess = "holds";
  }

  /** Whether Claude's own bypass applies now. It refuses that to a query that began in Plan, and only its words tell whether its settings,
   * an organization's among them, forbid it as well. */
  private async entersBypass(process: Process): Promise<boolean> {
    try { await process.query.setPermissionMode!("bypassPermissions"); return true; }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/not launched with/i.test(message)) return false;
      throw modeRefused(/disabled by settings|is on hold/i.test(message));
    }
  }

  async updateConfig(config: { model?: string; effort?: string; fast: boolean; autoCompactWindow?: number }): Promise<void> {
    this.ready();
    if (config.model !== undefined && (!config.model.trim() || config.model.length > 200 || /\s/.test(config.model))) throw new Error("Invalid Claude model.");
    const process = this.process, revision = ++this.configRevision;
    const modelChanged = config.model !== undefined && config.model !== this.model;
    const maxEffortToggled = (this.effort === "max") !== (config.effort === "max");
    // The complete typed snapshot is authoritative even if a live control is
    // rejected or its query ends while the reply is in flight.
    if (config.model !== undefined) this.model = config.model;
    this.effort = config.effort; this.fast = config.fast; this.autoCompactWindow = config.autoCompactWindow;
    if (maxEffortToggled) this.pendingRestart = true;
    if (modelChanged) {
      try { if (process) await this.setQueryModel(process, config.model!); }
      catch { console.warn("[claude] Live model update failed; selection remains set for the next query."); }
    }
    if (!process || this.disposed || this.process !== process || this.configRevision !== revision || maxEffortToggled) return;
    const windowChanged = config.autoCompactWindow !== process.autoCompactWindow;
    try {
      await process.query.applyFlagSettings({
        ...claudeSettings(config.effort, config.fast),
        // The native SDK shallow-merges settings. Omission cannot clear an
        // effort override, while explicit false revokes Fast and ultracode.
        ...(!config.effort?.trim() ? { effortLevel: null } : {}),
        // Only a changed window is sent; null clears it so Claude's own rule applies.
        ...(windowChanged ? { autoCompactWindow: config.autoCompactWindow ?? null } : {}),
      });
      process.autoCompactWindow = config.autoCompactWindow;
    } catch { console.warn("[claude] Live settings update failed; selections remain set for the next query."); }
  }

  async stopBackgroundTask(taskId: string): Promise<void> {
    const process = this.process;
    if (!process || this.disposed) throw new WorkspaceError("VALIDATION_FAILED", "That background task is no longer running.");
    // A wake-up is a cron entry outside the SDK task registry; Stop retires the query that holds it.
    if (isScheduledWakeupTaskId(taskId)) throw new WorkspaceError("CLOUD_V2_UNSUPPORTED", "Stop the chat to cancel a wake-up.");
    if (!process.query.stopTask) throw new WorkspaceError("CLOUD_V2_UNSUPPORTED", "This Claude version cannot stop background tasks.");
    try { await process.query.stopTask(taskId); }
    // Native error text can carry private paths or commands.
    catch { throw new WorkspaceError("VALIDATION_FAILED", "Claude could not stop that background task."); }
  }

  async readBackgroundTaskOutput(taskId: string): Promise<BackgroundTaskOutput> {
    const process = this.process;
    if (!process || this.disposed) throw new WorkspaceError("VALIDATION_FAILED", "This task's output is no longer available.");
    // A runtime Query method the SDK's declarations do not list yet.
    const getTaskOutput = (process.query as unknown as { getTaskOutput?: (taskId: string) => Promise<{ output?: unknown; total_bytes?: unknown; truncated?: unknown }> }).getTaskOutput;
    if (typeof getTaskOutput !== "function") throw new WorkspaceError("CLOUD_V2_UNSUPPORTED", "This Claude version cannot show background task output.");
    let reply: { output?: unknown; total_bytes?: unknown; truncated?: unknown };
    try { reply = await getTaskOutput.call(process.query, taskId); }
    // Native error text can carry private paths or commands.
    catch { throw new WorkspaceError("VALIDATION_FAILED", "Claude could not read that background task's output."); }
    return { taskId, output: typeof reply?.output === "string" ? reply.output : "",
      totalBytes: typeof reply?.total_bytes === "number" && reply.total_bytes >= 0 ? reply.total_bytes : 0, truncated: reply?.truncated === true };
  }

  interrupt(): Promise<void> {
    this.interruptions++;
    if (this.stopping) return this.stopping;
    const process = this.process;
    if (!process) return Promise.resolve();
    const moved = process.sendNow.stopped();
    // The SDK's public interrupt signature cannot guarantee cancellation of
    // all queued input. Retire this query, then resume only on an explicit send.
    this.detach(process);
    this.settle(undefined, { stopReason: "cancelled" });
    const stop = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // Otherwise Claude starts a waiting message before the query closes.
        const interrupted = process.query.interrupt({ cancelQueued: true });
        // An interrupt leaves background work running, and the move may win. Closing gives it another moment.
        for (const taskId of moved) void Promise.resolve(process.query.stopTask?.(taskId)).catch(() => {});
        await Promise.race([interrupted, new Promise<void>(resolve => { timer = setTimeout(resolve, this.options.interruptTimeoutMs ?? 5_000); })]);
      } catch { /* Closing the retired query also stops unsupported controls. */ }
      finally { clearTimeout(timer); process.query.close(); }
    })();
    this.stopping = stop;
    void stop.finally(() => { if (this.stopping === stop) this.stopping = undefined; }).catch(() => {});
    return stop;
  }

  onEvent(emit: (event: SessionNotification) => void): () => void { this.listeners.add(emit); return () => this.listeners.delete(emit); }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const process = this.process;
    if (process) { this.detach(process); process.query.close(); }
    this.settle(undefined, { stopReason: "cancelled" });
    await this.stopping;
    this.listeners.clear(); this.input = undefined;
  }

  private ensureQuery(start: NonNullable<ClaudeOptions["query"]>, reviewModel?: string): Process {
    if (this.process && !this.pendingRestart && this.process.reviewModel === reviewModel) return this.process;
    // Max is a creation-time Options.effort, outside Settings.effortLevel.
    // Like Local, consume its transition only at the next explicit prompt,
    // after the active-turn guard. Retiring this generation fences its reader.
    if (this.process) {
      const previous = this.process;
      this.detach(previous); previous.query.close();
    }
    this.pendingRestart = false;
    const session = this.input!, input = new InputQueue<SDKUserMessage>();
    // Headless Claude exposes questions only with a permission-prompt channel;
    // bypass forbids canUseTool, so only AskUserQuestion receives a hook.
    const fullAccessQuestions = this.modeId === "bypass" && !!session.onQuestion;
    let process: Process | undefined;
    const sendNow = new ClaudeSendNow(() => process && this.process === process ? process.query : undefined, event => this.emit(event));
    const model = reviewModel ?? this.model;
    // A review process runs at the repository's review effort and Fast; the chat's process at its own.
    const effort = reviewModel ? session.reviewEffort ?? this.effort : this.effort;
    const fast = reviewModel && session.reviewFast ? true : this.fast;
    const options: Options = {
      cwd: session.cwd, ...(model ? { model } : {}),
      ...(session.mcpServers ? { mcpServers: session.mcpServers } : {}),
      settings: { ...claudeSettings(effort, fast), ...(session.botParent ? { syncClaudeAiPlugins: false } : {}),
        ...(this.outputStyle ? { outputStyle: this.outputStyle } : {}),
        ...(this.autoCompactWindow !== undefined ? { autoCompactWindow: this.autoCompactWindow } : {}) },
      ...(effort?.trim() === "max" ? { effort: "max" as const } : {}),
      ...(this.resumed ? { resume: this.nativeSessionId } : { sessionId: this.nativeSessionId }),
      env: this.childEnvironment(session),
      permissionMode: this.nativeMode(this.modeId),
      ...(fullAccessQuestions ? { permissionPromptToolName: "stdio" } : {}),
      ...(this.modeId === "bypass" ? { allowDangerouslySkipPermissions: true } : {
        canUseTool: sendNow.whileAsking((name, input, options): Promise<PermissionResult> => process && this.process === process
          ? this.canUseTool(process, name, input, options) : Promise.resolve({ behavior: "deny", message: "This turn ended." })),
        // Plan may apply Auto mode's check. Claude runs an unchecked call the
        // callback allows, so ask only when the chat's creator answers prompts.
        ...(session.onPermission ? { askWhenAutoModeCannotCheck: true } : {}),
      }),
      includePartialMessages: true, persistSession: true, settingSources: ["user", "project", "local"],
      systemPrompt: { type: "preset", preset: "claude_code", append: cloudAgentInstructions(session) },
      onUserDialog: sendNow.whileAsking((request, options) => process && this.process === process && !this.disposed
        ? this.dialog(process, request, options?.signal) : Promise.resolve({ behavior: "cancelled" })),
      onElicitation: sendNow.whileAsking(async (request, options) => {
        if (!process || this.process !== process || this.disposed) return { action: "cancel" };
        if (session.onQuestion && request.mode !== "url") return this.elicit(process, request, options?.signal);
        // A sign-in link opens on the person's device, which a cloud turn can't reach.
        this.emit(unsupportedInputNotice(session.sessionId, "elicitation"));
        return { action: "cancel" };
      }),
      supportedDialogKinds: session.onQuestion ? ["ask_user_question"] : [],
      hooks: {
        // A hook and not canUseTool: Claude goes on applying every deny and ask rule after a hook's yes.
        ...(this.modeId === "plan" && !session.botParent ? { PreToolUse: [{ hooks: [async (hook) =>
          process?.fullAccess === "holds" && this.process === process && this.modeId === "bypass" && hook.hook_event_name === "PreToolUse"
            ? claudeBypassHookOutput(hook.tool_name) : {}] }] } : {}),
        ...(fullAccessQuestions ? { PreToolUse: [{ matcher: "^AskUserQuestion$", timeout: CLOUD_INPUT_TIMEOUT_MS / 1_000 + 5,
          hooks: [sendNow.whileAsking(async (hook, toolUseID, options) => {
            if (hook.hook_event_name !== "PreToolUse" || hook.tool_name !== "AskUserQuestion") return {};
            const payload = record(hook.tool_input), denied = () => claudeQuestionHookOutput(payload);
            if (!process || this.process !== process || this.disposed || process.abort.signal.aborted || options.signal.aborted) return denied();
            const deadline = new AbortController();
            const signal = AbortSignal.any([process.abort.signal, options.signal, deadline.signal]);
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              const pending = this.ask(process, payload, toolUseID ?? hook.tool_use_id, signal);
              // Canonical expiry must Stop the turn before a callback backstop can dismiss it.
              timer = setTimeout(() => deadline.abort(), CLOUD_INPUT_TIMEOUT_MS + 1_000);
              timer.unref?.();
              const response = await nativeInputResponse(() => pending.response, signal, { outcome: { outcome: "dismissed" } } as QuestionResponse);
              return claudeQuestionHookOutput(payload, this.process === process && !this.disposed && !signal.aborted ? response : undefined);
            } catch { return denied(); }
            finally { clearTimeout(timer); }
          })],
        }] } satisfies Partial<NonNullable<Options["hooks"]>> : {}),
        // Claude refuses the prompt when no answer comes in time, after 30 seconds by itself. This one answers at once, so a late
        // answer only means that the machine stood still, and the work waits for it.
        UserPromptSubmit: [{ timeout: 600, hooks: [async (hook) => {
          if (process && this.process === process && !this.disposed &&
              hook.hook_event_name === "UserPromptSubmit" && !hook.agent_id &&
              (hook.source === "loop_wakeup" || hook.source === "schedule_wakeup")) {
            // Status only: the hook neither owns a queued user prompt nor
            // changes the worker's background membership or idle policy.
            this.mapper!.announceWakeup({ source: hook.source, prompt: hook.prompt, promptId: hook.prompt_id });
          }
          return {};
        }] }],
        PostToolUse: [{ matcher: CLAUDE_MOVABLE_TOOLS, timeout: 600, hooks: [async hook => sendNow.note(hook)] }],
        // Claude waits for this before it confirms the compaction. A subagent's own compaction has no row here.
        PostCompact: [{ timeout: 600, hooks: [async (hook) => {
          if (process && this.process === process && !this.disposed && hook.hook_event_name === "PostCompact" && !hook.agent_id) {
            try { this.mapper!.noteCompactionSummary(hook.compact_summary); } catch { /* the compaction itself still stands */ }
          }
          return {};
        }] }],
      },
      pathToClaudeCodeExecutable: this.options.executable ?? pinnedExecutable(),
      // Stdin keeps settings.env off the command line; an injected executable's version is unknown.
      settingsDelivery: this.options.executable ? "argv" : "initialize",
    };
    if (session.botParent) {
      requireBotGrant({ ...session, modeId: this.modeId });
      const allowedTools = (session.botParent === "projectless" ? PROJECT_TOOLS : BOT_TOOLS).map(name => "mcp__zeros_workspace__" + name);
      // StopFailure and Interrupt are separate SDK events. A stale Stop must never reopen a retired turn.
      options.hooks!.Stop = [{ hooks: [async (hook, _id, { signal }) => {
        if (hook.hook_event_name !== "Stop" || hook.stop_hook_active || hook.agent_id || signal.aborted ||
            !process || process !== this.process || process.abort.signal.aborted || this.disposed || this.stopping ||
            !this.active || this.active.botFailed) return {};
        const reason = session.botReplyReminder?.();
        return reason ? { decision: "block", reason } : {};
      }] }];
      options.systemPrompt = botParentRole(session.botParent);
      options.extraArgs = { "disable-slash-commands": null };
      options.tools = [];
      options.settingSources = [];
      options.strictMcpConfig = true;
      options.allowedTools = allowedTools;
      options.canUseTool = async (name, input) => allowedTools.includes(name)
        ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: "Outside the Bot role." };
    }
    process = { reviewModel, query: start({ prompt: input, options }), input, modeId: this.modeId, abort: new AbortController(), questions: new Map(), sendNow,
      ...(this.autoCompactWindow !== undefined ? { autoCompactWindow: this.autoCompactWindow } : {}) };
    this.mapper!.beginProcess(); this.process = process;
    void this.consume(process);
    return process;
  }

  private ask(process: Process, payload: Record<string, unknown>, toolUseID: string | undefined, signal?: AbortSignal) {
    const nativeId = toolUseID ?? randomUUID();
    const previous = process.questions.get(nativeId);
    if (previous) return previous;
    const session = this.input!;
    if (!session.onQuestion) this.emit(unsupportedInputNotice(session.sessionId, "question"));
    const request = buildClaudeQuestionRequest(session.sessionId, randomUUID(), nativeId, payload, Date.now() + CLOUD_INPUT_TIMEOUT_MS);
    request.toolCallId = this.mapper!.emitBlockingQuestionToolCall(nativeId, "AskUserQuestion", payload);
    const combined = signal ? AbortSignal.any([signal, process.abort.signal]) : process.abort.signal;
    const response = nativeInputResponse<QuestionResponse>(() => (this.process === process && !this.disposed && !combined.aborted
      ? session.onQuestion?.(cleanInteraction(request, session), combined) : undefined)
      ?? Promise.resolve({ outcome: { outcome: "dismissed" } }), combined, { outcome: { outcome: "dismissed" } } as QuestionResponse);
    const pending = { response, tool: false };
    process.questions.set(nativeId, pending);
    void response.finally(() => { if (process.questions.get(nativeId) === pending) process.questions.delete(nativeId); });
    return pending;
  }

  /** An MCP server's own form mid-turn (D47) takes the composer's place as
   * the chat's question card, as in Local; its answer goes back to the server. */
  private async elicit(process: Process, native: ElicitationRequest, signal?: AbortSignal): Promise<ElicitationResult> {
    const session = this.input!, questionId = randomUUID();
    const nativeRequestId = native.elicitationId || `${native.serverName || "mcp"}:${questionId}`;
    const request = buildMcpElicitationQuestion({ sessionId: session.sessionId, questionId, nativeRequestId,
      toolCallId: `mcp-elicitation:${nativeRequestId}`, request: native, fieldHints: true, expiresAt: Date.now() + CLOUD_INPUT_TIMEOUT_MS });
    request.toolCallId = this.mapper!.emitBlockingQuestionToolCall(request.toolCallId!, "MCP input requested", mcpElicitationAuditInput(native), request.toolCallId);
    const combined = signal ? AbortSignal.any([signal, process.abort.signal]) : process.abort.signal;
    const dismissed = { outcome: { outcome: "dismissed" } } as QuestionResponse;
    const response = await nativeInputResponse(() => this.process === process && !this.disposed && !combined.aborted
      ? session.onQuestion!(cleanInteraction(request, session), combined, native) : Promise.resolve(dismissed), combined, dismissed);
    const answer = answerMcpElicitation(native, response, true);
    // The cloud can't open a link on the person's device; an accepted link request is cancelled.
    if (answer.openUrl) return { action: "cancel" };
    return { action: answer.response.action, ...(answer.response.content ? { content: answer.response.content as ElicitationResult["content"] } : {}) };
  }

  private async dialog(process: Process, request: UserDialogRequest, signal?: AbortSignal): Promise<UserDialogResult> {
    if (!this.input!.onQuestion) { this.emit(unsupportedInputNotice(this.input!.sessionId, "question")); return { behavior: "cancelled" }; }
    const payload = record(request.payload);
    if (!Array.isArray(payload.questions) || !payload.questions.length) return { behavior: "cancelled" };
    const pending = this.ask(process, payload, request.toolUseID, signal);
    const response = await pending.response;
    // A paired canUseTool callback delivers the answer in its deny message;
    // allowing the headless native tool would start another unanswered dialog.
    if (pending.tool || response.outcome.outcome !== "answered") return { behavior: "cancelled" };
    return { behavior: "completed", result: buildAskUserQuestionOutput(payload, response.outcome.answers) };
  }

  private async canUseTool(process: Process, name: string, payload: Record<string, unknown>, options: Parameters<NonNullable<Options["canUseTool"]>>[2]): Promise<PermissionResult> {
    if (/^AskUserQuestion$/i.test(name)) {
      const pending = this.ask(process, payload, options.toolUseID, options.signal); pending.tool = true;
      const response = await pending.response;
      return { behavior: "deny", message: response.outcome.outcome === "answered"
        ? formatAnswerForClaude(payload, response.outcome.answers) : "The user dismissed this question." };
    }
    const session = this.input!, nativeId = options.toolUseID ?? randomUUID();
    const signal = AbortSignal.any([process.abort.signal, options.signal]);
    const native = claudeRequiresExplicitApproval(options), unchecked = claudeAutoUncheckedGate(options);
    // Like Local: a plan exit and an explicit native gate stay once-only.
    // Otherwise the chat choice is the renderer's chat policy, and the
    // workspace choice saves Claude's scoped rule in this VM's local settings.
    const broad = !native && !unchecked.requiresExplicitApproval && name !== "ExitPlanMode";
    const workspace = broad ? claudeWorkspaceRules(name, options.suggestions) : undefined;
    const request = { sessionId: session.sessionId, nativeRequestId: nativeId, ...(broad ? {} : { allowLocalPolicies: false }),
      ...(native ? { requiresExplicitApproval: true } : {}), ...unchecked,
      toolCall: { toolCallId: this.mapper!.toolCallIdFor(nativeId) ?? nativeId, nativeToolCallId: nativeId, title: name,
        kind: name === "ExitPlanMode" ? "switch_mode" as const : "other" as const, rawInput: payload, status: "pending" as const },
      options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" as const },
        ...(broad ? [{ optionId: "allow_always", name: chatApprovalName(name, payload.command), kind: "allow_always" as const }] : []),
        ...(workspace ? [{ optionId: "allow_project", name: workspace.name, kind: "allow_always_project" as const }] : []),
        { optionId: "reject_once", name: "Deny", kind: "reject_once" as const }] };
    const response = await nativeInputResponse(session.onPermission ? () => session.onPermission!(cleanInteraction(request, session), signal) : undefined,
      signal, { outcome: { outcome: "cancelled" } } as import("@zeros/protocol/agent-events").RequestPermissionResponse);
    const optionId = response.outcome.outcome === "selected" ? response.outcome.optionId : undefined;
    // A stale choice must not grant more than this request offered.
    if (!request.options.some(option => option.optionId === optionId)) return { behavior: "deny", message: "User denied this tool call." };
    if (optionId === "allow_project" && workspace) {
      this.mapper!.noteProjectRuleTool(options.toolUseID);
      return { behavior: "allow", updatedInput: payload, updatedPermissions: workspace.rules };
    }
    if (optionId === "allow_once" || optionId === "allow_always") {
      if (name === "ExitPlanMode") {
        process.planExitApproved = true;
        // The person's yes to the plan is one to Full access, which the picker then shows. A helper's plan isn't this chat's.
        if (!options.agentID && process.modeId === "plan" && process.query.setPermissionMode) {
          const answer = await this.entersBypass(process).then(() => "holds" as const, () => "refused" as const);
          // They may have gone back to Plan meanwhile.
          if (process.planExitApproved) process.fullAccess = answer;
        }
      }
      return { behavior: "allow", updatedInput: payload };
    }
    if (optionId === "reject_once") this.mapper!.noteCommandDenied(options.toolUseID);
    return { behavior: "deny", message: "User denied this tool call." };
  }

  private async consume(process: Process): Promise<void> {
    let failure: Error | undefined;
    let continuationFailure = false;
    try {
      for await (const raw of process.query) {
        if (this.process !== process || this.disposed) break;
        const frame = record(raw), root = !frame.parent_tool_use_id && !frame.agent_id;
        if (root && frame.type === "rate_limit_event" && this.input?.onPlanUsage) {
          const reading = claudePlanUsage(frame.rate_limit_info);
          if (reading) this.input.onPlanUsage(reading);
        }
        if (this.input?.botParent && this.active && root && (frame.type === "assistant" && frame.error ||
            frame.type === "rate_limit_event" && record(frame.rate_limit_info).status === "rejected")) this.active.botFailed = true;
        if (frame.type === "system" && frame.subtype === "init") {
          if (frame.session_id !== this.nativeSessionId) throw new Error("Claude resumed a different native session.");
          driverTiming(this.input, "process_ready");
          if (!process.reviewModel && !this.model && typeof frame.model === "string") this.model = frame.model;
          if (Array.isArray(frame.skills)) process.skills = new Set(frame.skills.filter((name): name is string => typeof name === "string"));
          void this.readCommands(process);
        }
        if (frame.type === "system" && frame.subtype === "commands_changed" && Array.isArray(frame.commands)) {
          process.commandRevision = (process.commandRevision ?? 0) + 1;
          this.publishCommands(process, frame.commands);
        }
        if (root && frame.type === "system" && typeof frame.permissionMode === "string") {
          const inPlan = frame.permissionMode === this.nativeMode("plan");
          const modeId = inPlan || process.fullAccess === "refused" ? "plan" : "bypass";
          if (this.modeId === "plan" && !inPlan && !process.planExitApproved) throw new Error("Claude did not retain the requested Plan mode.");
          if (modeId !== this.modeId) {
            // Claude went back into Plan by itself.
            if (inPlan) process.fullAccess = undefined;
            this.modeId = modeId; this.pendingRestart ||= process.modeId !== modeId;
            this.emit({ sessionId: this.input!.sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: modeId } });
          }
        }
        const isResult = root && frame.type === "result";
        if (isResult && typeof frame.uuid === "string") {
          if (this.results.has(frame.uuid)) continue;
          this.results.add(frame.uuid);
          if (this.results.size > 4_000) this.results.delete(this.results.values().next().value!);
        }
        this.observeSteering(frame, root);
        process.sendNow.observe(frame);
        const ids = [frame.user_message_uuid, ...(Array.isArray(frame.user_message_uuids) ? frame.user_message_uuids : [])].filter((id): id is string => typeof id === "string" && !!id);
        const acknowledgement = isResult && isClaudeBackgroundAcknowledgement(frame);
        const owned = !!this.active && isResult && !acknowledgement && (ids.length ? ids.some(id => this.active!.uuids.has(id)) : !isUnownedClaudeResult(frame));
        const compacted = !!this.compaction && isResult && !acknowledgement && !owned &&
          (ids.length ? ids.includes(this.compaction.uuid) : !this.active && !isUnownedClaudeResult(frame));
        const accepted = this.mapper!.feed(raw, { preserveTurnActivity: frame.type === "result" && !!this.active && !owned });
        if (accepted && root && this.active && !this.active.observed && (!isResult || owned)) {
          this.active.observed = true; driverTiming(this.input, "first_provider_event");
        }
        if (accepted && !this.resumed && (hasClaudeModelContent(raw) ||
            (isResult && !acknowledgement && !this.mapper!.terminalError && this.mapper!.stopReason === "end_turn"))) {
          this.resumed = true;
          this.emit({ sessionId: this.input!.sessionId, update: { sessionUpdate: "provider_binding_update", providerBinding: providerBindingForResume("claude", this.nativeSessionId!) } });
        }
        // Long runs move the gauge between replies too. Child agents do not.
        if (accepted && root && frame.type === "assistant" && !this.stopping) this.emitContextUsage(process, true);
        if (!isResult) continue;
        // Like Local, refresh after every accepted settled root run, including
        // turnless compaction/continuations. A control read never holds a turn.
        if (accepted && !acknowledgement) this.emitContextUsage(process);
        // The compaction row already narrates its own failure.
        if (compacted) { this.finishCompaction(); continue; }
        if (typeof frame.queued_turn_count === "number" && frame.queued_turn_count > 0) {
          for (const receipt of this.steers.values()) { clearTimeout(receipt.timer); receipt.timer = undefined; }
        } else if (!acknowledgement && (!this.active || owned)) this.boundSteering();
        if (!owned) {
          if (!this.active && !acknowledgement) {
            const error = this.mapper!.terminalFailure;
            if (error) {
              const failure = normalizeProviderError("claude", error);
              this.continuation("claude-background-failed", sanitizeProviderDisplayText(failure.message) || "Claude could not finish its background work.", false, failure.category); continuationFailure = true;
            } else if (continuationFailure && this.mapper!.stopReason === "end_turn") {
              this.continuation("claude-background-recovered", "Claude continued successfully.", true); continuationFailure = false;
            }
          }
          continue;
        }
        const usage = this.mapper!.turnUsage, effectiveModel = this.active!.model ?? usage?.perModel?.find(entry => entry.model)?.model;
        const terminalFailure = this.mapper!.terminalFailure;
        process.sendNow.turnEnded();
        this.settle(terminalFailure ? Object.assign(
          retainProviderFailure("claude", terminalFailure, this.redact(terminalFailure.message)),
          { rawMessage: this.redact(terminalFailure.message) },
        ) : undefined, {
          stopReason: this.mapper!.stopReason, ...(usage ? { usage } : {}), ...(effectiveModel ? { effectiveModel } : {}),
          // Claude's API time excludes tool runs, so output over it is a speed.
          ...(typeof frame.duration_api_ms === "number" && Number.isFinite(frame.duration_api_ms) && frame.duration_api_ms > 0
            ? { apiDurationMs: frame.duration_api_ms } : {}),
        });
      }
    } catch (error) {
      // The CLI exits nonzero after a result whose only error is an action Auto
      // mode could not check. That reply already settled; the exit is not news.
      if (this.active || !this.mapper!.lastResultUncheckedOnly || this.mapper!.pendingUserActionFailure) failure = this.error(error);
    }
    finally {
      if (this.process === process) {
        const pending = this.mapper!.pendingUserActionFailure;
        const lostBackground = this.mapper!.hasActiveWork || this.running;
        const unfinished = !!this.active;
        this.detach(process); process.query.close();
        if (!unfinished && !continuationFailure && (lostBackground || failure || pending)) {
          this.continuation("claude-background-transport-closed", "Claude disconnected before its background work finished.");
        }
        this.settle(failure ?? this.error(pending?.message ?? "Claude stream ended before the turn completed."));
      }
    }
  }

  private observeSteering(frame: Record<string, unknown>, root: boolean): void {
    if (!root) return;
    if (frame.type === "command_lifecycle" && typeof frame.command_uuid === "string") {
      if (frame.state === "started" || frame.state === "completed") this.receipt(frame.command_uuid, "delivered");
      else if (frame.state === "refused" || frame.state === "discarded") this.receipt(frame.command_uuid, "queued");
      else if (frame.state === "cancelled") this.receipt(frame.command_uuid, "interrupted");
    }
    if (["assistant", "stream_event", "result"].includes(String(frame.type)) ||
        (frame.type === "system" && frame.subtype === "thinking_tokens" && isClaudeParentProgress(frame))) {
      for (const id of [frame.user_message_uuid, ...(Array.isArray(frame.user_message_uuids) ? frame.user_message_uuids : [])]) {
        if (typeof id === "string") this.receipt(id, "delivered");
      }
    }
  }
  /** Like Local, list the session's own commands, skills and plugins in the
   * composer. A later commands_changed push replaces an in-flight read. */
  private async readCommands(process: Process): Promise<void> {
    if (!process.query.supportedCommands) return;
    const revision = process.commandRevision = (process.commandRevision ?? 0) + 1;
    let commands: unknown[];
    // Best-effort metadata; provider errors can contain account information.
    try { commands = await process.query.supportedCommands(); } catch { return; }
    if (Array.isArray(commands) && process.commandRevision === revision) this.publishCommands(process, commands);
    if (!process.query.supportedAgents) return;
    let agents: unknown[];
    try { agents = await process.query.supportedAgents(); } catch { return; }
    if (!Array.isArray(agents) || this.process !== process || this.disposed) return;
    this.emit({ sessionId: this.input!.sessionId, update: { sessionUpdate: "available_subagents_update",
      availableSubagents: claudeAvailableSubagents(agents) } });
  }
  private publishCommands(process: Process, commands: unknown[]): void {
    if (this.process !== process || this.disposed) return;
    this.emit({ sessionId: this.input!.sessionId, update: { sessionUpdate: "available_commands_update",
      availableCommands: claudeAvailableCommands(commands, process.skills) } });
  }
  private async setQueryModel(process: Process, model: string): Promise<void> {
    const control = { process };
    this.contextUsageModelControl = control;
    this.contextUsageRevision++;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([process.query.setModel(model), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Claude model update timed out.")), 5_000);
        timer.unref?.();
      })]);
    } finally {
      clearTimeout(timer);
      if (this.contextUsageModelControl === control) {
        this.contextUsageModelControl = undefined;
        if (!this.disposed && this.process === process) this.emitContextUsage(process);
      }
    }
  }

  private emitContextUsage(process: Process, midRun = false): void {
    if (this.disposed || this.process !== process || this.contextUsageModelControl?.process === process ||
        !process.query.getContextUsage) return;
    // A mid-run refresh never queues behind or overlaps another read.
    if (midRun && (process.contextRead || Date.now() - (process.contextReadAt ?? 0) < CLAUDE_MID_RUN_CONTEXT_REFRESH_MS)) return;
    const revision = ++this.contextUsageRevision;
    // One SDK control per query at a time. New results invalidate the old
    // reading and coalesce into one follow-up when it settles. A stuck SDK
    // promise cannot accumulate controls or prevent turns/disposal completing.
    if (process.contextRead) return;
    const pending: NonNullable<Process["contextRead"]> = { revision, expired: false };
    process.contextRead = pending; process.contextReadAt = Date.now();
    pending.timer = setTimeout(() => { pending.expired = true; pending.timer = undefined; }, 5_000);
    pending.timer.unref?.();
    void (async () => {
      try {
        const value = await process.query.getContextUsage!({ detail: "summary" });
        if (pending.expired || this.disposed || this.process !== process || this.contextUsageRevision !== revision) return;
        const update = mapClaudeContextUsage(value);
        if (update) this.emit({ sessionId: this.input!.sessionId, update });
      } catch { /* Best-effort; retain the last confirmed context reading. */ }
      finally {
        clearTimeout(pending.timer);
        if (process.contextRead === pending) {
          process.contextRead = undefined;
          if (!this.disposed && this.process === process && this.contextUsageRevision !== revision)
            this.emitContextUsage(process);
        }
      }
    })();
  }
  private boundSteering(): void {
    for (const [id, receipt] of this.steers) if (!receipt.timer) {
      receipt.timer = setTimeout(() => this.receipt(id, "interrupted"), 5_000); receipt.timer.unref?.();
    }
  }
  private receipt(id: string, outcome: SteerOutcome): void {
    const receipt = this.steers.get(id); if (!receipt) return;
    this.process?.sendNow.settled(id, outcome === "delivered");
    this.steers.delete(id); clearTimeout(receipt.timer); receipt.resolve(outcome);
  }
  private detach(process: Process): void {
    process.abort.abort(); process.questions.clear(); process.sendNow.close();
    if (this.process !== process) return;
    clearTimeout(process.contextRead?.timer); process.contextRead = undefined;
    this.process = undefined;
    this.finishCompaction();
    for (const message of process.input.discardPending()) if (message.uuid) this.receipt(message.uuid, "queued");
    process.input.end();
    for (const id of this.steers.keys()) this.receipt(id, "interrupted");
    this.mapper!.endActivity();
    // An unused or unauthenticated init never established resume authority.
    if (!this.resumed) this.nativeSessionId = randomUUID();
  }
  private finishCompaction(): void {
    const compaction = this.compaction; this.compaction = undefined;
    compaction?.done.resolve();
  }
  private settle(error?: Error, result?: PromptResponse): void {
    const turn = this.active; if (!turn) return; this.active = undefined;
    if (error) turn.reject(error); else turn.resolve(result ?? { stopReason: "cancelled" });
  }
  private ready(): void { if (!this.input || this.disposed) throw new Error("Claude driver is not ready."); }
  private emit(event: SessionNotification): void {
    if (event.update.sessionUpdate === "background_tasks_update") this.running = !!event.update.activity && event.update.activity.state !== "idle";
    const clean = redactDriverValue(event, this.input);
    for (const listener of this.listeners) listener(clean);
  }
  private continuation(code: string, message: string, recovered = false, failureKind?: string): void {
    this.emit({ sessionId: this.input!.sessionId, update: { sessionUpdate: "error_notice", noticeId: `claude-background-${randomUUID()}`,
      severity: recovered ? "warning" : "error", recoverable: recovered, code, message, ...(failureKind ? { failureKind } : {}) } });
  }
  private redact(message: string): string {
    return redactDriverMessage(message, this.input);
  }
  private error(error: unknown): Error { return retainProviderFailure("claude", error, this.redact(error instanceof Error ? error.message : typeof error === "string" ? error : "Claude request failed.")); }
}

const modeRefused = (forbidden = false) => new WorkspaceError("invalid-params", forbidden
  ? "Full access is turned off in Claude’s settings." : "Couldn’t change the mode. Try again.");

// Local's effort mapping, without importing the desktop runtime. The SDK's
// ultracode setting grants dynamic workflows; it is distinct from plain xhigh.
function claudeSettings(value: string | undefined, fast: boolean): Partial<Settings> {
  const effort = value?.trim(), ultracode = effort === "ultracode";
  const effortLevel: Settings["effortLevel"] = ultracode ? "xhigh"
    : effort === "low" || effort === "medium" || effort === "high" || effort === "xhigh" ? effort : undefined;
  return { ...(effortLevel ? { effortLevel } : {}), fastMode: fast, ultracode };
}

function pinnedExecutable(): string {
  const require = createRequire(import.meta.url), sdk = require.resolve("@anthropic-ai/claude-agent-sdk"), manifest = join(dirname(sdk), "package.json");
  if ((require(manifest) as { version: string }).version !== CLAUDE_VERSION) throw new Error("Claude SDK package does not match the worker pin.");
  const executable = createRequire(sdk).resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/${process.platform === "win32" ? "claude.exe" : "claude"}`);
  const platform = join(dirname(executable), "package.json");
  if ((require(platform) as { version: string }).version !== CLAUDE_VERSION) throw new Error("Claude CLI package does not match the worker pin.");
  return executable;
}

function nativeContent(content: ContentBlock[]): SDKUserMessage["message"]["content"] {
  if (!content.length) throw new Error("A Claude prompt must contain input.");
  const blocks = content.map(block => {
    switch (block.type) {
      case "text": return { type: "text", text: block.text };
      case "image": return { type: "image", source: { type: "base64", media_type: block.mimeType, data: block.data } };
      case "resource_link": return { type: "text", text: `@${block.uri.replace(/^file:\/\//, "")}` };
      case "resource": if ("text" in block.resource) return { type: "text", text: block.resource.text }; break;
    }
    throw new Error("Claude cannot accept this binary resource directly.");
  });
  return blocks.length === 1 && blocks[0].type === "text" ? blocks[0].text! : blocks as SDKUserMessage["message"]["content"];
}
