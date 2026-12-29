import { randomUUID } from "node:crypto";
import { z } from "zod";
import { withoutSetupPromptNote } from "@zeros/protocol/workspace-read-tools";
import type {
  AgentSessionConfigOption,
  AvailableCommand,
  ContentBlock,
  ErrorNoticeUpdate,
  InitializeResponse,
  PermissionOption,
  PromptResponse,
  RequestPermissionResponse,
  SessionModeState,
  SessionUpdate,
} from "@zeros/protocol/agent-events";
import {
  AgentFailureError,
  type AgentAdapter,
  type AgentAdapterContext,
  type McpServerRegistration,
} from "../../types";
import { acpRequestFailure } from "./failure";
import { mcpServerEnvironment } from "../../mcp-process-env";
import {
  JSON_RPC_NO_RESPONSE,
  JsonRpcRequestError,
  JsonRpcStdioClient,
} from "../shared/jsonrpc";
import { type StdioAgentProcess } from "../shared/stdio-process";
import type { AcpBackgroundCommands, AcpExtensionContext, AcpProviderDescriptor, AcpSessionGuard } from "./descriptor";
import { gatewaySchemaDialectUrl, MCP_GATEWAY_SERVER_NAME, type McpSchemaDialect } from "../../gateway/capability";
import {
  configOptions,
  record,
  toolFields,
  translateUpdate,
  turnUsage,
} from "./translate";

const CLIENT_INFO = { name: "zeros", title: "Zeros", version: "1" };
const PROMPT_INACTIVITY_MS = 10 * 60_000;
const STOP_GRACE_MS = 5_000;
const MAX_REPLAY_BYTES = 16 * 1024 * 1024;

const permissionOptions = z
  .array(
    z.object({
      optionId: z.string().min(1),
      name: z.string(),
      kind: z.enum([
        "allow_once",
        "allow_always",
        "reject_once",
        "reject_always",
      ]),
    }),
  )
  .min(1);
const stopReason = z.enum([
  "end_turn",
  "max_tokens",
  "max_turn_requests",
  "refusal",
  "cancelled",
]);
const modeState = z.object({
  currentModeId: z.string(),
  availableModes: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      description: z.string().optional(),
    }),
  ),
});

/** The `mcpServers` an ACP agent receives: stdio always, HTTP and SSE only
 *  when the runtime declares them. A server behind a Zeros gateway route
 *  falls back to its own registration when the runtime cannot take HTTP, so
 *  the agent keeps it (without Zeros' rules) and the log says why. */
export function acpMcpServers(
  servers: McpServerRegistration[],
  env: Record<string, string>,
  caps: Record<string, unknown>,
  dialect: McpSchemaDialect | undefined,
  agentName = "This agent",
): Record<string, unknown>[] {
  return servers.flatMap((server): Record<string, unknown>[] => {
    if (server.transport !== "stdio" && caps[server.transport] !== true && server.direct) {
      const direct = server.direct;
      if (direct.transport === "stdio" || caps[direct.transport] === true) {
        console.warn(`[agents] ${agentName} does not accept ${server.transport.toUpperCase()} MCP servers; "${server.name}" connects directly, without Zeros tool rules.`);
        return acpMcpServers([direct], env, caps, dialect, agentName);
      }
    }
    const refs =
      server.transport === "stdio" ? server.envFromEnv : server.headersFromEnv;
    const resolved = Object.fromEntries(
      Object.entries(refs ?? {}).flatMap(([key, ref]) =>
        env[ref] !== undefined ? [[key, env[ref]]] : [],
      ),
    );
    const pairs = (v: Record<string, string>) =>
      Object.entries(v).map(([name, value]) => ({ name, value }));
    if (server.transport === "stdio") {
      return [
        {
          name: server.name,
          command: server.command,
          args: server.args ?? [],
          env: pairs(mcpServerEnvironment(env, { ...server.env, ...resolved })),
        },
      ];
    }
    if (caps[server.transport] !== true) return [];
    return [
      {
        type: server.transport,
        name: server.name,
        url: dialect && (server.name === MCP_GATEWAY_SERVER_NAME || server.zerosRoute)
          ? gatewaySchemaDialectUrl(server.url, dialect) : server.url,
        headers: pairs({ ...server.headers, ...resolved }),
      },
    ];
  });
}

interface NativeRequest {
  response: Promise<unknown>;
  settled: boolean;
  failed: boolean;
}

interface Gate {
  options: PermissionOption[];
  resolve(response: RequestPermissionResponse): void;
}

export class AcpSession {
  readonly rpc: JsonRpcStdioClient;
  nativeId?: string;
  private nativeOptions: AgentSessionConfigOption[] = [];
  get options(): AgentSessionConfigOption[] {
    return [
      ...this.nativeOptions.filter((o) => o.id !== "zeros.permissionPosture"),
      {
        type: "select",
        id: "zeros.permissionPosture",
        name: "Permissions",
        category: "permission",
        currentValue: this.settings.posture,
        options: [
          { value: "ask", name: "Ask first" },
          { value: "bypass", name: "Full access" },
        ],
      },
    ];
  }
  get configRevision() {
    return this.settings.revision;
  }
  modes?: SessionModeState;
  initialize: InitializeResponse = { protocolVersion: 1 };
  readonly children = new Map<string, string>();
  readonly workingChildren = new Set<string>();
  private readonly earlyChildren = new Map<string, Record<string, unknown>[]>();
  private readonly finishedChildren = new Set<string>();
  private readonly childTurns = new Map<string, string>();
  private readonly toolTurns = new Map<string, string>();
  private readonly toolParents = new Map<string, string | null>();
  private readonly rpcGates = new Set<string>();
  private readonly askedTools = new Set<string>();
  private configFlight: Promise<void> = Promise.resolve();
  private readonly nativeTools = new Map<
    string,
    { name?: string; kind?: string }
  >();
  private readonly seenTools = new Set<string>();
  private readonly gates = new Map<string, Gate>();
  private capabilities: Record<string, unknown> = {};
  private runtimeVersion?: string;
  /** The MCP servers this session gave the agent, by name (AcpExtensionContext). */
  private mcpServerNames: readonly string[] = [];
  private availableCommands: readonly AvailableCommand[] = [];
  private emptyPromptNotice?: ErrorNoticeUpdate;
  private early: string[] = [];
  private earlyBytes = 0;
  private active?: Parameters<AgentAdapter["prompt"]>[0];
  // Antigravity settles the running native request when a steer arrives and
  // continues the same generation under the follow-up. The Zeros turn ends
  // with the newest request that was still pending at that point.
  private requests: NativeRequest[] = [];
  private lastTurn?: string;
  private awake = false;
  private watchdog?: NodeJS.Timeout;
  private cancelTimer?: NodeJS.Timeout;
  private closing?: Promise<void>;
  private configPending = false;
  private replaying = false;
  backgroundCommands?: AcpBackgroundCommands;
  get busy() {
    return !!this.active || this.gates.size > 0 || this.configPending;
  }

  constructor(
    readonly executionId: string,
    private readonly ctx: AgentAdapterContext,
    private readonly descriptor: AcpProviderDescriptor,
    readonly process: StdioAgentProcess,
    private readonly onActivity: () => void,
    private readonly onExit: () => void,
    private readonly settings: { revision: number; posture: string },
    private readonly guard?: AcpSessionGuard,
  ) {
    this.rpc = new JsonRpcStdioClient(process.child, { logTag: descriptor.id });
    process.child.stderr?.resume();
    this.rpc.onNotification("session/update", (raw) =>
      this.receive(record(raw)),
    );
    this.rpc.onRequest("session/request_permission", (raw, request) =>
      this.permissionOnce(record(raw), request.id),
    );
    for (const [method, handler] of Object.entries(
      descriptor.notifications ?? {},
    )) {
      this.rpc.onNotification(method, (raw) => {
        const sid = record(raw).rootSessionId ?? record(raw).sessionId;
        if (this.closing || sid !== this.nativeId || !this.nativeId) return;
        this.touch();
        handler(raw, this.extensionContext());
      });
    }
    let lostTransport = false;
    process.child.stdout?.once("end", () => {
      if (this.closing) return;
      lostTransport = true;
      this.settleGates();
      void this.close().catch(() => {});
    });
    void process.exited.then(async ({ code, signal }) => {
      await this.backgroundCommands?.close().catch(() => {});
      this.clearTimers();
      this.settleGates();
      if (!this.closing || lostTransport)
        ctx.emit.onAgentExit(descriptor.id, code, signal, executionId);
      this.onExit();
    });
  }

  async open(
    cwd: string,
    env: Record<string, string>,
    servers: McpServerRegistration[],
    resumeId?: string,
    authMethod?: string,
    fork?: boolean,
    hasLocalTranscript = true,
  ) {
    const response = record(
      await this.rpc.request("initialize", {
        protocolVersion: 1,
        clientInfo: CLIENT_INFO,
        clientCapabilities: this.descriptor.clientMetadata
          ? { _meta: this.descriptor.clientMetadata }
          : {},
      }),
    );
    if (response.protocolVersion !== 1)
      throw new Error("Unsupported ACP protocol version");
    const version = record(response.agentInfo).version;
    if (typeof version === "string") this.runtimeVersion = version;
    this.capabilities = record(response.agentCapabilities);
    const media = record(this.capabilities.promptCapabilities);
    this.initialize = {
      protocolVersion: 1,
      agentInfo: { name: this.descriptor.name },
      agentCapabilities: {
        followUpPolicy: this.descriptor.followUp,
        steering: this.descriptor.followUp === "steer",
        loadSession: this.capabilities.loadSession === true,
        promptCapabilities: {
          image: media.image === true,
          audio: media.audio === true,
          embeddedContext: media.embeddedContext === true,
        },
      },
    };
    if (authMethod) {
      try {
        await this.rpc.request("authenticate", { methodId: authMethod });
      } catch {
        throw new AgentFailureError({
          kind: "auth-required",
          stage: "newSession",
          message: "Sign in to " + this.descriptor.name + " to start a chat.",
        });
      }
    }
    await this.checkGuard();
    const sessionCaps = record(this.capabilities.sessionCapabilities);
    const mcpServers = acpMcpServers(
      servers,
      env,
      record(this.capabilities.mcpCapabilities),
      this.descriptor.mcpSchemaDialect,
      this.descriptor.name,
    );
    this.mcpServerNames = mcpServers.flatMap((server) => typeof server.name === "string" ? [server.name] : []);
    const params = {
      cwd,
      mcpServers,
    };
    if (fork && (!resumeId || !sessionCaps.fork))
      throw new Error("This ACP runtime does not support session fork.");
    const restoreMethods = [];
    if (resumeId && sessionCaps.resume) restoreMethods.push("session/resume");
    if (resumeId && this.capabilities.loadSession) restoreMethods.push("session/load");
    if (!hasLocalTranscript) restoreMethods.reverse();
    const candidates = fork ? ["session/fork"] : [...restoreMethods, "session/new"];
    let method = "";
    let info: Record<string, unknown> = {};
    for (method of candidates) {
      this.replaying = method === "session/load" && hasLocalTranscript;
      try {
        info = record(
          await this.rpc.request(
            method,
            method === "session/new"
              ? params
              : { ...params, sessionId: resumeId },
          ),
        );
        break;
      } catch (error) {
        if (!(error instanceof JsonRpcRequestError)) throw error;
        if (error.code === -32000) {
          throw new AgentFailureError({
            kind: "auth-required",
            stage: resumeId ? "loadSession" : "newSession",
            message: "Sign in to " + this.descriptor.name + " to start a chat.",
          });
        }
        // OpenCode calls a session that it doesn't have an invalid parameter. Any other one is a real failure.
        const gone = error.code === -32601 || error.code === -32002 ||
          (error.code === -32602 && error.message.endsWith(`session not found: ${resumeId}`));
        if ((method === "session/resume" || method === "session/load") && gone) {
          this.early = [];
          this.earlyBytes = 0;
          continue;
        }
        throw error;
      }
    }
    if (this.earlyBytes > MAX_REPLAY_BYTES) {
      throw new Error("The agent's session replay exceeded the 16 MiB limit. The chat can retry the load.");
    }
    this.nativeId =
      typeof info.sessionId === "string"
        ? info.sessionId
        : method !== "session/new"
          ? resumeId
          : undefined;
    if (!this.nativeId || (fork && this.nativeId === resumeId))
      throw new Error("ACP session did not return a new session ID");
    this.nativeOptions = configOptions(info.configOptions);
    this.settings.revision++;
    const modes = modeState.safeParse(info.modes);
    this.modes = modes.success ? modes.data : undefined;
    for (const params of this.early) this.receive(JSON.parse(params));
    this.early = [];
    this.earlyBytes = 0;
    this.replaying = false;
    const pid = this.process.child.pid;
    if (!this.ctx.onHost && pid && !this.closing) {
      this.backgroundCommands = this.descriptor.backgroundCommands?.({ pid, env, changed: update => {
        // A final shell snapshot can arrive while the session is closing.
        this.ctx.emit.onSessionUpdate(this.descriptor.id, { sessionId: this.executionId, executionId: this.executionId, update });
        if (!this.closing) this.onActivity();
      } });
    }
    return !!resumeId && method === "session/new";
  }

  private async checkGuard() {
    if (!this.guard) return;
    try {
      await this.guard.check((method, params) => this.rpc.request(method, params));
    } catch (error) {
      if (!(error instanceof JsonRpcRequestError) || error.code !== -32000) throw error;
      throw new AgentFailureError({
        kind: "auth-required",
        stage: "newSession",
        message: "Sign in to " + this.descriptor.name + " to start a chat.",
      });
    }
    this.early = [];
    this.earlyBytes = 0;
  }

  private owns(sid: unknown) {
    return (
      !!this.nativeId &&
      (sid === this.nativeId ||
        (typeof sid === "string" && this.children.has(sid)))
    );
  }

  private extensionContext(
    turnId = this.lastTurn,
    parent?: string,
  ): AcpExtensionContext {
    return {
      sessionId: this.executionId,
      nativeSessionId: this.nativeId!,
      runtimeVersion: this.runtimeVersion,
      mcpServers: this.mcpServerNames,
      emit: (update) => {
        // Antigravity can report a limit as text and then return end_turn.
        // Hold it until we know whether the agent went on to reply.
        if (this.active && !parent && turnId === this.lastTurn &&
            update.sessionUpdate === "error_notice" && update.failureKind === "rate-limited") {
          this.emptyPromptNotice = update;
          return;
        }
        this.emit(update, turnId);
      },
      forwardChildUpdate: (sid, update) => {
        if (!sid || sid === this.nativeId) return;
        if (this.children.has(sid)) {
          this.receive({ sessionId: sid, update });
          return;
        }
        if (!this.earlyChildren.has(sid) && this.earlyChildren.size >= 16)
          return;
        const pending = this.earlyChildren.get(sid) ?? [];
        if (pending.length < 32) pending.push(update);
        this.earlyChildren.set(sid, pending);
      },
      finishChild: (sid) => {
        this.workingChildren.delete(sid);
        if (!this.children.has(sid) && this.finishedChildren.size < 64)
          this.finishedChildren.add(sid);
        this.onActivity();
      },
      bindChild: (sid, nativeToolId) => {
        const tool = parent
          ? JSON.stringify(["child", parent, nativeToolId])
          : nativeToolId;
        if (!sid || sid === this.nativeId || !tool || this.children.has(sid))
          return;
        this.children.set(sid, tool);
        const ownerTurn = this.toolTurns.get(tool) ?? turnId;
        if (ownerTurn) this.childTurns.set(sid, ownerTurn);
        if (!this.finishedChildren.delete(sid)) this.workingChildren.add(sid);
        if (this.seenTools.has(tool))
          this.emit(
            {
              sessionUpdate: "tool_call_update",
              toolCallId: tool,
              kind: "subagent",
              childSessionId: sid,
            },
            ownerTurn,
          );
        const pending = this.earlyChildren.get(sid);
        this.earlyChildren.delete(sid);
        for (const update of pending ?? [])
          this.receive({ sessionId: sid, update });
      },
    };
  }

  private emit(update: SessionUpdate, turnId?: string) {
    if (this.closing) return;
    this.ctx.emit.onSessionUpdate(this.descriptor.id, {
      sessionId: this.executionId,
      executionId: this.executionId,
      turnId,
      update,
    });
  }

  private touch() {
    this.onActivity();
    clearTimeout(this.watchdog);
    if (!this.active || this.gates.size || this.cancelTimer) return;
    this.watchdog = setTimeout(() => {
      this.rpc.close("ACP turn timed out waiting for activity");
      void this.close().catch(() => {});
    }, PROMPT_INACTIVITY_MS);
    this.watchdog.unref();
  }

  private receive(params: Record<string, unknown>) {
    if (this.closing) return;
    if (!this.nativeId) {
      // A load can replay history before confirming its binding. Publish the
      // complete replay only after admission, or leave the chat free to retry.
      const update = record(params.update);
      const type = update.sessionUpdate;
      if (
        this.replaying &&
        [
          "agent_message_chunk",
          "agent_thought_chunk",
          "user_message_chunk",
          "tool_call",
          "tool_call_update",
        ].includes(String(type))
      )
        return;
      if (type === "user_message_chunk") {
        const content = record(update.content);
        if (content.type === "text" && typeof content.text === "string" && content.text) {
          content.text = withoutSetupPromptNote(content.text);
          if (!content.text) return;
        }
      }
      if (this.earlyBytes <= MAX_REPLAY_BYTES) {
        const entry = JSON.stringify(params);
        this.earlyBytes += Buffer.byteLength(entry) + 1;
        if (this.earlyBytes > MAX_REPLAY_BYTES) this.early = [];
        else this.early.push(entry);
      }
      return;
    }
    if (!this.owns(params.sessionId)) return;
    this.touch();
    const raw = record(params.update);
    const sid = String(params.sessionId);
    const parent =
      this.children.get(sid) ??
      (typeof raw.parentToolId === "string" ? raw.parentToolId : undefined);
    const transcript = [
      "tool_call",
      "tool_call_update",
      "agent_message_chunk",
      "agent_thought_chunk",
      "user_message_chunk",
      "plan",
    ].includes(String(raw.sessionUpdate));
    if (parent && !transcript) return;
    const overlapping =
      this.active &&
      [...this.workingChildren].some(
        (child) => this.childTurns.get(child) !== this.lastTurn,
      );
    const toolTurn =
      typeof raw.toolCallId === "string"
        ? this.toolTurns.get(raw.toolCallId)
        : undefined;
    const ownerTurn =
      this.childTurns.get(sid) ??
      (parent && this.toolTurns.get(parent)) ??
      toolTurn ??
      (overlapping ? undefined : this.lastTurn);
    const nativeId =
      typeof raw.toolCallId === "string" ? raw.toolCallId : undefined;
    const scopedId =
      nativeId && parent
        ? JSON.stringify(["child", parent, nativeId])
        : nativeId;
    if (scopedId) {
      const identity = this.nativeTools.get(scopedId);
      if (!identity && raw.sessionUpdate === "tool_call") {
        this.nativeTools.set(scopedId, {
          name: typeof raw.name === "string" ? raw.name : undefined,
          kind: typeof raw.kind === "string" ? raw.kind : undefined,
        });
      } else if (identity) {
        if (identity.name) raw.name = identity.name;
        if (identity.kind) raw.kind = identity.kind;
      }
      if (raw.status === "completed" || raw.status === "failed")
        this.nativeTools.delete(scopedId);
    }
    if (scopedId && (raw.sessionUpdate === "tool_call" || raw.sessionUpdate === "tool_call_update"))
      this.backgroundCommands?.observe(scopedId, raw);
    if (nativeId && (raw.status === "completed" || raw.status === "failed") && !this.askedTools.delete(nativeId) && raw.status === "completed")
      this.stopUnasked(String(raw.name), raw.rawInput);
    if (
      this.descriptor.onSessionUpdate?.(
        raw,
        this.extensionContext(ownerTurn, parent),
      ) === false
    )
      return;
    // Providers own native IDs within a session. Scope nested rows by their
    // confirmed parent before the transcript reducer deduplicates tool IDs.
    if (scopedId) raw.toolCallId = scopedId;
    if (parent && typeof raw.messageId === "string")
      raw.messageId = JSON.stringify(["child", parent, raw.messageId]);
    const update = translateUpdate(raw, this.seenTools, parent, ownerTurn);
    if (sid === this.nativeId && raw.sessionUpdate === "available_commands_update") {
      this.availableCommands = update?.sessionUpdate === "available_commands_update" ? update.availableCommands : [];
    }
    if (!update) return;
    if (update.sessionUpdate === "session_config_options_update") {
      this.nativeOptions = update.configOptions;
      this.emitConfig();
      return;
    }
    if (update.sessionUpdate === "tool_call" && nativeId) {
      if (ownerTurn) this.toolTurns.set(update.toolCallId, ownerTurn);
      const previous = this.toolParents.get(nativeId);
      this.toolParents.set(
        nativeId,
        previous === undefined || previous === parent ? (parent ?? null) : null,
      );
      if (parent) update.nativeToolCallId = nativeId;
    }
    if (
      update.sessionUpdate === "tool_call" ||
      update.sessionUpdate === "tool_call_update"
    ) {
      for (const [child, tool] of this.children) {
        if (tool === update.toolCallId) {
          update.childSessionId = child;
          update.kind = "subagent";
          break;
        }
      }
    }
    const output = transcript || update.sessionUpdate === "usage_update";
    if (this.emptyPromptNotice && output && (!ownerTurn || ownerTurn === this.lastTurn) &&
        (transcript || this.emptyPromptNotice.failureKind !== "rate-limited")) {
      this.emptyPromptNotice = undefined;
    }
    if (transcript && this.active && ownerTurn === this.lastTurn)
      this.active.onNativeOutput?.(
        update.sessionUpdate.startsWith("tool") ? "tool" : "text",
      );
    if (output && ownerTurn && !this.active && !this.awake) {
      this.awake = true;
      this.emit(
        {
          sessionUpdate: "wakeup_notice",
          source: "provider_activity",
          noticeId: randomUUID(),
          turnId: ownerTurn,
        },
        ownerTurn,
      );
    }
    this.emit(update, ownerTurn);
    if (
      update.sessionUpdate === "agent_message_chunk" &&
      update.content.type === "resource_link"
    ) {
      const link = update.content;
      this.emit(
        {
          sessionUpdate: "tool_call",
          toolCallId: JSON.stringify(["artifact", ownerTurn, link.uri]),
          kind: "read",
          title: link.name,
          parentToolId: parent,
          status: "completed",
          content: [{ type: "content", content: link }],
        },
        ownerTurn,
      );
    }
  }

  /** A started tool looks the same whether it will ask or not, so this comes only once it has ended: the first one has
   * already acted, and nothing after it does. */
  private stopUnasked(tool: string, input: unknown) {
    // Before the first turn it is only what a resumed chat did earlier.
    if (this.settings.posture !== "ask" || this.cancelTimer || !this.lastTurn) return;
    const message = this.guard?.unasked?.(tool, this.modeId(), input);
    if (!message) return;
    this.emit({ sessionUpdate: "error_notice", noticeId: randomUUID(), severity: "error", message });
    this.cancel();
  }

  private modeId(): string | undefined {
    const mode = this.options.find((o) => o.category === "mode")?.currentValue ?? this.modes?.currentModeId;
    return typeof mode === "string" ? mode : undefined;
  }

  private emitConfig() {
    this.emit({
      sessionUpdate: "session_config_options_update",
      configOptions: this.options,
      configRevision: ++this.settings.revision,
    });
  }

  private permissionOnce(
    params: Record<string, unknown>,
    nativeId: number | string,
  ) {
    const key = JSON.stringify(nativeId);
    if (this.rpcGates.has(key)) return JSON_RPC_NO_RESPONSE;
    this.rpcGates.add(key);
    return Promise.resolve(this.permission(params, String(nativeId))).finally(
      () => this.rpcGates.delete(key),
    );
  }

  private permission(
    params: Record<string, unknown>,
    nativeRequestId: string,
  ): Promise<RequestPermissionResponse> | RequestPermissionResponse {
    const cancelled: RequestPermissionResponse = {
      outcome: { outcome: "cancelled" },
    };
    if (!this.owns(params.sessionId) || this.cancelTimer || this.closing)
      return cancelled;
    const tool = record(params.toolCall);
    const options = permissionOptions.safeParse(params.options);
    if (!options.success || typeof tool.toolCallId !== "string")
      return cancelled;
    this.askedTools.add(tool.toolCallId);
    if (this.guard?.decide(tool, this.mcpServerNames, this.modeId()) === "allow") {
      const allow = options.data.find((o) => o.kind === "allow_once");
      if (allow) return { outcome: { outcome: "selected", optionId: allow.optionId } };
    }
    const id = randomUUID();
    const fields = toolFields(tool);
    const hint = this.descriptor.permissionChild?.(tool);
    const parentToolId = hint
      ? this.children.get(hint)
      : (this.children.get(String(params.sessionId)) ??
        this.toolParents.get(tool.toolCallId) ??
        undefined);
    const toolCallId = parentToolId
      ? JSON.stringify(["child", parentToolId, tool.toolCallId])
      : tool.toolCallId;
    if (this.emptyPromptNotice) {
      const ownerTurn = this.childTurns.get(hint ?? String(params.sessionId)) ?? this.toolTurns.get(toolCallId);
      if (!ownerTurn || ownerTurn === this.lastTurn) this.emptyPromptNotice = undefined;
    }
    const request = {
      sessionId: this.executionId,
      executionId: this.executionId,
      toolCall: {
        ...fields,
        toolCallId,
        title: fields.title ?? "Tool",
        parentToolId,
      },
      options: options.data,
      useOptionNames: true,
      allowLocalPolicies: false,
      nativeRequestId,
    };
    if (this.settings.posture === "bypass" && (!hint || parentToolId)) {
      const allow = options.data.find((o) => o.kind === "allow_once");
      if (allow) {
        this.ctx.emit.onPermissionRequest(this.descriptor.id, id, {
          ...request,
          autoResolution: allow.kind,
        });
        return { outcome: { outcome: "selected", optionId: allow.optionId } };
      }
    }
    return new Promise((resolve) => {
      this.gates.set(id, { options: options.data, resolve });
      this.touch();
      this.ctx.emit.onPermissionRequest(this.descriptor.id, id, request);
    });
  }

  respond(id: string, response: RequestPermissionResponse) {
    const gate = this.gates.get(id);
    const decision = response.outcome;
    if (
      !gate ||
      (decision.outcome === "selected" &&
        !gate.options.some((o) => o.optionId === decision.optionId))
    )
      return false;
    this.gates.delete(id);
    gate.resolve(response);
    this.ctx.emit.onPermissionSettled?.(
      this.descriptor.id,
      id,
      this.executionId,
    );
    this.touch();
    return true;
  }

  private settleGates() {
    for (const id of this.gates.keys())
      this.respond(id, { outcome: { outcome: "cancelled" } });
  }

  setConfig(configId: string, value: string | boolean, revision?: number) {
    const flight = this.configFlight.then(async () => {
      if (this.busy || this.closing)
        throw new Error("Wait for the current agent action to finish");
      if (revision !== undefined && revision !== this.configRevision)
        throw new Error("Session options changed. Select the option again.");
      const option = this.options.find((o) => o.id === configId);
      if (
        !option ||
        (option.type === "select"
          ? !option.options.some((o) => o.value === value)
          : typeof value !== "boolean")
      ) {
        throw new Error("Unavailable ACP session option");
      }
      if (configId === "zeros.permissionPosture") {
        this.settings.posture = String(value);
        this.emitConfig();
        return;
      }
      this.configPending = true;
      try {
        const result = record(
          await this.rpc.request("session/set_config_option", {
            sessionId: this.nativeId,
            configId,
            value,
          }),
        );
        if (Array.isArray(result.configOptions))
          this.receive({
            sessionId: this.nativeId,
            update: {
              sessionUpdate: "config_option_update",
              configOptions: result.configOptions,
            },
          });
        if (
          !this.nativeOptions.some(
            (o) => o.id === configId && o.currentValue === value,
          )
        )
          throw new Error("Unconfirmed setting");
      } catch {
        throw new Error(
          "The agent did not apply the selected " + option.name + ".",
        );
      } finally {
        this.configPending = false;
      }
    });
    this.configFlight = flight.catch(() => {});
    return flight;
  }

  async setMode(modeId: string) {
    const mode = this.options.find((o) => o.category === "mode");
    if (mode) return this.setConfig(mode.id, modeId);
    if (this.busy || !this.modes?.availableModes.some((m) => m.id === modeId))
      throw new Error("Unavailable ACP mode");
    await this.rpc.request("session/set_mode", {
      sessionId: this.nativeId,
      modeId,
    });
    this.emit({ sessionUpdate: "current_mode_update", currentModeId: modeId });
  }

  private commandPrompt(prompt: ContentBlock[], prefixLength = 0): ContentBlock[] {
    if (!Number.isInteger(prefixLength) || prefixLength <= 0 || prefixLength >= prompt.length) return prompt;
    const index = prompt.findIndex((block, i) => i >= prefixLength && block.type === "text");
    const command = prompt[index];
    if (command?.type !== "text" || command.annotations?.audience?.length === 1) return prompt;
    const name = /^\s*\/(\S+)/u.exec(command.text)?.[1];
    if (!name || !this.availableCommands.some(entry => entry.name === name)) return prompt;

    // Only the gateway supplies this boundary. Never infer instructions from a
    // tag in user text. Assistant-only context stays outside native slash args.
    const trusted = prompt.slice(0, prefixLength);
    if (!trusted.every(block => block.type === "text")) return prompt;
    const context = trusted.map((block): ContentBlock => ({
      ...block, annotations: { ...block.annotations, audience: ["assistant"] },
    }));
    return [command, ...context, ...prompt.slice(prefixLength, index), ...prompt.slice(index + 1)];
  }

  private send(prompt: ContentBlock[], written?: () => void) {
    return this.rpc.request(
      "session/prompt",
      { sessionId: this.nativeId, prompt },
      { timeoutMs: null, onWritten: written },
    );
  }

  async prompt(
    opts: Parameters<AgentAdapter["prompt"]>[0],
    signal: AbortSignal,
  ) {
    await this.configFlight;
    if (signal.aborted)
      return {
        response: { stopReason: "cancelled" as const },
        stopReason: "cancelled" as const,
      };
    if (this.active || this.configPending || this.closing)
      throw new Error("An ACP action is already in progress");
    this.settleGates();
    this.active = opts;
    this.lastTurn = opts.turnId ?? randomUUID();
    this.awake = false;
    this.touch();
    try {
      const outgoing = this.commandPrompt(opts.prompt, opts.gatewayPrefixLength);
      if (opts.turnId) {
        this.emptyPromptNotice = this.descriptor.emptyPromptNotice?.({
          runtimeVersion: this.runtimeVersion,
          availableCommands: this.availableCommands,
          prompt: outgoing,
          turnId: opts.turnId,
        });
      }
      const original = this.track(this.send(outgoing, () =>
        opts.onNativePromptStage?.("native_write"),
      ));
      let result = record(await original.response);
      for (let latest; (latest = this.requests.filter(entry => !entry.settled).at(-1));) {
        try {
          result = record(await latest.response);
        } catch {
          // The reply already settled. A follow-up the provider refused must
          // not discard it; the refusal is reported after the loop.
        }
      }
      if (this.requests.some(entry => entry !== original && entry.failed)) {
        this.emit({
          sessionUpdate: "error_notice",
          noticeId: randomUUID(),
          severity: "warning",
          message: "The agent did not apply your follow-up.",
        }, this.lastTurn);
      }
      const response: PromptResponse = {
        stopReason: stopReason.parse(result.stopReason),
        usage: turnUsage(result.usage, this.descriptor.outputTokens),
      };
      if (this.emptyPromptNotice && response.stopReason === "end_turn" && !signal.aborted && !this.cancelTimer) {
        if (this.emptyPromptNotice.failureKind === "rate-limited")
          throw new AgentFailureError({
            agentId: this.descriptor.id, stage: "prompt", kind: "rate-limited", message: this.emptyPromptNotice.message,
          });
        if (result.usage === undefined) this.emit(this.emptyPromptNotice, this.lastTurn);
      }
      return { response, stopReason: response.stopReason };
    } catch (error) {
      if (!(error instanceof JsonRpcRequestError)) throw error;
      if (error.code === -32000)
        throw new AgentFailureError({
          agentId: this.descriptor.id, stage: "prompt", kind: "auth-required",
          message: "Sign in to continue this chat.",
        });
      throw acpRequestFailure(error, this.descriptor.id, "prompt");
    } finally {
      this.emptyPromptNotice = undefined;
      this.active = undefined;
      this.requests = [];
      this.settleGates();
      this.clearTimers();
      this.onActivity();
    }
  }

  async steer(prompt: ContentBlock[], gatewayPrefixLength?: number) {
    if (
      !this.active ||
      this.cancelTimer ||
      this.descriptor.followUp === "queue"
    )
      return "queued" as const;
    const replaced = this.requests.filter(entry => !entry.settled).at(-1);
    const followUp = this.track(this.send(this.commandPrompt(prompt, gatewayPrefixLength)));
    // The provider acknowledges a follow-up by answering it or by successfully
    // ending the request it replaces. Either failing leaves delivery unknown.
    await Promise.race([followUp.response, replaced?.response ?? followUp.response]);
    return "delivered" as const;
  }

  private track(response: Promise<unknown>): NativeRequest {
    const entry: NativeRequest = { response, settled: false, failed: false };
    void response.then(
      () => { entry.settled = true; },
      () => { entry.settled = true; entry.failed = true; },
    );
    this.requests.push(entry);
    return entry;
  }

  cancel() {
    if (!this.nativeId || this.cancelTimer) return;
    this.rpc.notify("session/cancel", { sessionId: this.nativeId });
    if (this.active) {
      this.cancelTimer = setTimeout(() => {
        void this.close().catch(() => {});
      }, STOP_GRACE_MS);
      this.cancelTimer.unref();
    }
    this.settleGates();
  }

  private clearTimers() {
    clearTimeout(this.watchdog);
    clearTimeout(this.cancelTimer);
    this.cancelTimer = undefined;
  }

  close() {
    this.closing ??= Promise.resolve().then(async () => {
      this.settleGates();
      this.clearTimers();
      // Keep the provider alive until its detached shells have been reaped.
      // The exit handler retries if the process table was unavailable.
      await this.backgroundCommands?.close().catch(() => {});
      if (
        this.nativeId &&
        record(this.capabilities.sessionCapabilities).close
      ) {
        await this.rpc
          .request(
            "session/close",
            { sessionId: this.nativeId },
            { timeoutMs: 1000 },
          )
          .catch(() => {});
      }
      this.rpc.close();
      await this.process.stop();
    });
    return this.closing;
  }
}
