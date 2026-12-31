
import { z } from "zod";
import type { BridgeMessage } from "./messages";
import { isTerminalCommandRequest } from "./terminal-command";

/** Runtime discriminator allowlist for the BridgeMessage union. */
export const KNOWN_MESSAGE_TYPES = [
  "CONNECTED",
  "CONNECTION_REJECTED",
  "OWNER_SIGNED_OUT",
  "HEARTBEAT",
  "ENGINE_READY",
  "DB_CHANGED",
  "WORKSPACE_RESOURCES",
  "GITHUB_TOKEN_SET",
  "GITHUB_TOKEN_CHANGED",
  "GITHUB_CREDENTIAL_CHANGED",
  "ENGINE_ERROR",
  "AGENT_LIST_AGENTS",
  "AGENT_NEW_SESSION",
  "AGENT_OPEN_BOUNDARY_PORT",
  "AGENT_INIT_AGENT",
  "AGENT_AUTHENTICATE",
  "AGENT_PROMPT",
  "AGENT_CANCEL",
  "AGENT_STOP_BACKGROUND_TASK",
  "AGENT_BACKGROUND_TASK_OUTPUT",
  "AGENT_STEER",
  "AGENT_STEERED",
  "AGENT_CLOSE_SESSION",
  "AGENT_PERMISSION_RESPONSE",
  "AGENT_QUESTION_RESPONSE",
  "AGENT_SET_MODE",
  "AGENT_SET_MODEL",
  "AGENT_COMPACT",
  "LOCAL_CHAT_QUEUE_STATE",
  "AGENT_UPDATE_CONFIG",
  "AGENT_MEMORY_SETTINGS_READ",
  "AGENT_MEMORY_SETTINGS_UPDATE",
  "AGENT_MEMORY_RESET",
  "AGENT_CONFIGURATION_PROVENANCE_READ",
  "AGENT_PROVIDER_QUOTA_READ",
  "AGENT_GOAL_SET",
  "AGENT_GOAL_CLEAR",
  "AGENT_RETRY_SAFETY_REVIEW",
  "AGENT_LIST_SESSIONS",
  "AGENT_LOAD_SESSION",
  "AGENT_FORK_CONVERSATION",
  "AGENT_VALIDATE_KEY",
  "AGENT_GENERATE_TITLE",
  "AGENT_AGENTS_LIST",
  "AGENT_KEY_VALIDATED",
  "AGENT_TITLE_GENERATED",
  "AGENT_SESSION_CREATED",
  "AGENT_SESSION_CLOSED",
  "AGENT_AGENT_INITIALIZED",
  "AGENT_AUTH_COMPLETED",
  "AGENT_SESSION_UPDATE",
  "AGENT_INSTALL_PROGRESS",
  "AGENT_BOUNDARY_STATUS_CHANGED",
  "AGENT_BOUNDARY_PORTS_CHANGED",
  "AGENT_BOUNDARY_PORT_OPENED",
  "AGENT_PERMISSION_REQUEST",
  "AGENT_PERMISSION_SETTLED",
  "AGENT_QUESTION_REQUEST",
  "AGENT_QUESTION_SETTLED",
  "AGENT_MODE_CHANGED",
  "AGENT_MEMORY_SETTINGS",
  "AGENT_MEMORY_RESET_COMPLETE",
  "AGENT_CONFIGURATION_PROVENANCE",
  "AGENT_PROVIDER_QUOTA",
  "AGENT_PROVIDER_QUOTA_UPDATED",
  "DESIGN_AGENT_DRAFT",
  "AGENT_GOAL_CHANGED",
  "AGENT_SAFETY_REVIEW_RETRIED",
  "AGENT_SESSIONS_LIST",
  "AGENT_SESSION_LOADED",
  "AGENT_CONVERSATION_FORKED",
  "AGENT_PROMPT_COMPLETE",
  "AGENT_PROMPT_FAILED",
  "AGENT_AGENT_STDERR",
  "AGENT_AGENT_EXITED",
  "AGENT_ERROR",
  "WORKSPACE_REQUEST",
  "WORKSPACE_RESPONSE",
  "WORKSPACE_ERROR",
  "PTY_CREATE",
  "PTY_CREATED",
  "PTY_WRITE",
  "PTY_RESIZE",
  "PTY_KILL",
  "PTY_DATA",
  "PTY_EXIT",
  "PTY_LIST",
  "PTY_LIST_RESULT",
  "PTY_TERMINALS_CHANGED",
  "RESOLVE_AGENT_BINARY",
  "AGENT_BINARY_RESOLVED",
] as const;

const knownTypes = new Set<string>(KNOWN_MESSAGE_TYPES);

type _MissingFromKnown = Exclude<
  BridgeMessage["type"],
  (typeof KNOWN_MESSAGE_TYPES)[number]
>;
type _ExtraInKnown = Exclude<
  (typeof KNOWN_MESSAGE_TYPES)[number],
  BridgeMessage["type"]
>;
const _assertNoMissing: _MissingFromKnown extends never
  ? true
  : [
      "BridgeMessage type missing from KNOWN_MESSAGE_TYPES:",
      _MissingFromKnown,
    ] = true;
const _assertNoExtra: _ExtraInKnown extends never
  ? true
  : [
      "KNOWN_MESSAGE_TYPES entry not in the BridgeMessage union:",
      _ExtraInKnown,
    ] = true;
void _assertNoMissing;
void _assertNoExtra;

/** Preserve payload fields beyond the envelope so they reach the dispatcher intact. */
const BridgeEnvelope = z
  .object({
    id: z.string(),
    source: z.enum(["browser", "engine"]),
    timestamp: z.number(),
    type: z.string(),
  })
  .catchall(z.unknown());

const isStr = (v: unknown): v is string => typeof v === "string";
const isNonEmptyStr = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0;
const isUint = (v: unknown): boolean =>
  typeof v === "number" && Number.isInteger(v) && v >= 0;
const executionRoute = (env: Record<string, unknown>): unknown =>
  env.executionId ?? env.sessionId;

/** Shared byte ceiling for Local bridge and Cloud relay frames. */
export const MAX_BRIDGE_FRAME_BYTES = 16 * 1024 * 1024;
// Bound client-supplied environment allocations before runtime spawn handling.
const MAX_AGENT_ENV_ENTRIES = 512;
const MAX_AGENT_ENV_NAME_CODE_UNITS = 256;
const MAX_AGENT_ENV_VALUE_CODE_UNITS = 512 * 1024;
const MAX_AGENT_ENV_TOTAL_CODE_UNITS = 2 * 1024 * 1024;
const MAX_CONNECTED_AUTH_TOKEN_CODE_UNITS = 64 * 1024;
const MAX_CONNECTED_CAPABILITIES = 256;
const MAX_CONNECTED_CAPABILITY_CODE_UNITS = 256;
const MAX_GITHUB_TOKEN_CODE_UNITS = 64 * 1024;
const MAX_INTERACTION_ID_CODE_UNITS = 4 * 1024;
const MAX_QUESTION_ANSWERS = 256;
const MAX_SELECTED_OPTIONS_PER_ANSWER = 256;
export const MAX_QUESTION_FREE_TEXT_CODE_UNITS = 1024 * 1024;
const PORTABLE_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const AGENT_ID_REQUIRED_CLIENT_TYPES = new Set([
  "AGENT_NEW_SESSION",
  "AGENT_OPEN_BOUNDARY_PORT",
  "AGENT_INIT_AGENT",
  "AGENT_AUTHENTICATE",
  "AGENT_VALIDATE_KEY",
  "AGENT_GENERATE_TITLE",
  "AGENT_PROMPT",
  "AGENT_CANCEL",
  "AGENT_STOP_BACKGROUND_TASK",
  "AGENT_BACKGROUND_TASK_OUTPUT",
  "AGENT_STEER",
  "AGENT_CLOSE_SESSION",
  "AGENT_SET_MODE",
  "AGENT_SET_MODEL",
  "AGENT_COMPACT",
  "AGENT_UPDATE_CONFIG",
  "AGENT_MEMORY_SETTINGS_READ",
  "AGENT_MEMORY_SETTINGS_UPDATE",
  "AGENT_MEMORY_RESET",
  "AGENT_CONFIGURATION_PROVENANCE_READ",
  "AGENT_PROVIDER_QUOTA_READ",
  "AGENT_GOAL_SET",
  "AGENT_GOAL_CLEAR",
  "AGENT_RETRY_SAFETY_REVIEW",
  "AGENT_LIST_SESSIONS",
  "AGENT_FORK_CONVERSATION",
  "AGENT_LOAD_SESSION",
]);

function isAgentEnv(value: unknown): value is Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > MAX_AGENT_ENV_ENTRIES) return false;
  let total = 0;
  for (const [name, entry] of entries) {
    if (
      !PORTABLE_ENV_NAME.test(name) ||
      name.length > MAX_AGENT_ENV_NAME_CODE_UNITS ||
      typeof entry !== "string" ||
      entry.includes("\0") ||
      entry.length > MAX_AGENT_ENV_VALUE_CODE_UNITS
    ) {
      return false;
    }
    total += name.length + entry.length;
    if (total > MAX_AGENT_ENV_TOTAL_CODE_UNITS) return false;
  }
  return true;
}

function isOptionalAgentEnv(value: unknown): boolean {
  return value === undefined || isAgentEnv(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMemorySettingsUpdate(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.length === 0) return false;
  if (
    keys.some(
      (key) =>
        key !== "localMemoriesEnabled" &&
        key !== "toolAssistedGenerationEnabled",
    )
  ) {
    return false;
  }
  return keys.every((key) => typeof value[key] === "boolean");
}

const AGENT_GOAL_STATUSES = new Set([
  "active",
  "paused",
  "blocked",
  "usageLimited",
  "budgetLimited",
  "complete",
]);

function isGoalUpdate(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.length === 0) return false;
  if (
    keys.some(
      (key) => key !== "objective" && key !== "status" && key !== "tokenBudget",
    )
  ) {
    return false;
  }
  if (
    value.objective !== undefined &&
    (!isStr(value.objective) ||
      value.objective.trim().length === 0 ||
      value.objective.length > 4_000 ||
      value.objective.includes("\0"))
  ) {
    return false;
  }
  if (
    value.status !== undefined &&
    (!isStr(value.status) || !AGENT_GOAL_STATUSES.has(value.status))
  ) {
    return false;
  }
  return (
    value.tokenBudget === undefined ||
    value.tokenBudget === null ||
    (Number.isSafeInteger(value.tokenBudget) && Number(value.tokenBudget) > 0)
  );
}

function isBoundedInteractionId(value: unknown): value is string {
  return (
    isNonEmptyStr(value) &&
    value.length <= MAX_INTERACTION_ID_CODE_UNITS &&
    !value.includes("\0")
  );
}

function isPermissionResponse(value: unknown): boolean {
  if (!isPlainRecord(value) || !isPlainRecord(value.outcome)) return false;
  if (value.outcome.outcome === "cancelled") return true;
  return (
    value.outcome.outcome === "selected" &&
    isBoundedInteractionId(value.outcome.optionId)
  );
}

function isQuestionResponse(value: unknown): boolean {
  if (!isPlainRecord(value) || !isPlainRecord(value.outcome)) return false;
  const outcome = value.outcome;
  if (outcome.outcome === "declined" || outcome.outcome === "dismissed") {
    return true;
  }
  if (
    outcome.outcome !== "answered" ||
    !Array.isArray(outcome.answers) ||
    outcome.answers.length > MAX_QUESTION_ANSWERS
  ) {
    return false;
  }
  return outcome.answers.every((answer) => {
    if (
      !isPlainRecord(answer) ||
      !isBoundedInteractionId(answer.questionId) ||
      !Array.isArray(answer.selectedOptionIds) ||
      answer.selectedOptionIds.length > MAX_SELECTED_OPTIONS_PER_ANSWER ||
      !answer.selectedOptionIds.every(isBoundedInteractionId)
    ) {
      return false;
    }
    return (
      answer.freeText === undefined ||
      (isStr(answer.freeText) &&
        answer.freeText.length <= MAX_QUESTION_FREE_TEXT_CODE_UNITS &&
        !answer.freeText.includes("\0"))
    );
  });
}

/** Reject malformed payloads for selected types at ingress instead of relying on individual handlers. */
function assertInboundPayload(env: Record<string, unknown>): void {
  const bad = (field: string): never => {
    throw new Error(`Invalid ${String(env.type)} payload: ${field}`);
  };
  if (
    AGENT_ID_REQUIRED_CLIENT_TYPES.has(String(env.type)) &&
    !isNonEmptyStr(env.agentId)
  ) {
    bad("agentId");
  }
  // Legacy sessionId and executionId name the same route, never separate identities.
  if (
    String(env.type).startsWith("AGENT_") &&
    env.executionId !== undefined &&
    env.sessionId !== undefined &&
    env.executionId !== env.sessionId
  ) {
    bad("executionId/sessionId mismatch");
  }
  switch (env.type) {
    case "AGENT_INSTALL_PROGRESS":
      if (env.source !== "engine" || !isNonEmptyStr(env.agentId)) bad("agentId");
      if (env.progress !== null && env.progress !== "downloading" && env.progress !== "installing" &&
          !(typeof env.progress === "number" && Number.isInteger(env.progress) && env.progress >= 0 && env.progress <= 100))
        bad("progress");
      break;
    case "CONNECTED":
      if (
        !Array.isArray(env.capabilities) ||
        env.capabilities.length > MAX_CONNECTED_CAPABILITIES ||
        env.capabilities.some(
          (capability) =>
            !isNonEmptyStr(capability) ||
            capability.length > MAX_CONNECTED_CAPABILITY_CODE_UNITS ||
            capability.includes("\0"),
        )
      )
        bad("capabilities");
      if (
        env.protocolVersion !== undefined &&
        (!Number.isSafeInteger(env.protocolVersion) ||
          Number(env.protocolVersion) < 0)
      )
        bad("protocolVersion");
      if (
        env.authToken !== undefined &&
        (!isStr(env.authToken) ||
          env.authToken.length > MAX_CONNECTED_AUTH_TOKEN_CODE_UNITS ||
          /[\0\r\n]/.test(env.authToken))
      )
        bad("authToken");
      break;
    case "GITHUB_TOKEN_SET":
      if (
        env.token !== null &&
        (!isStr(env.token) ||
          env.token.length > MAX_GITHUB_TOKEN_CODE_UNITS ||
          /[\0\r\n]/.test(env.token))
      )
        bad("token");
      break;
    case "AGENT_LIST_AGENTS":
      if (env.force !== undefined && typeof env.force !== "boolean")
        bad("force");
      break;
    case "AGENT_NEW_SESSION":
      if (!isNonEmptyStr(env.agentId)) bad("agentId");
      if (
        env.agentRole !== undefined &&
        env.agentRole !== "code" &&
        env.agentRole !== "design"
      )
        bad("agentRole");
      if (env.agentRole === "design") {
        if (!isNonEmptyStr(env.workspaceId)) bad("workspaceId");
        if (
          !isNonEmptyStr(env.designDocumentId) ||
          env.designDocumentId.length > 256
        )
          bad("designDocumentId");
      } else if (env.designDocumentId !== undefined) {
        bad("designDocumentId");
      }
      if (!isNonEmptyStr(env.cwd) && !isNonEmptyStr(env.workspaceId))
        bad("cwd/workspaceId");
      if (env.chatId !== undefined && !isNonEmptyStr(env.chatId)) bad("chatId");
      if (env.cwd !== undefined && !isNonEmptyStr(env.cwd)) bad("cwd");
      if (env.workspaceId !== undefined && !isNonEmptyStr(env.workspaceId))
        bad("workspaceId");
      if (!isOptionalAgentEnv(env.env)) bad("env");
      if (env.cliBinary !== undefined && !isNonEmptyStr(env.cliBinary))
        bad("cliBinary");
      break;
    case "AGENT_PROMPT":
    case "AGENT_STEER":
      if (!isNonEmptyStr(executionRoute(env))) bad("executionId");
      if (!Array.isArray(env.prompt)) bad("prompt");
      if (
        env.type === "AGENT_PROMPT" &&
        env.startedAt !== undefined &&
        (!isUint(env.startedAt) || !Number.isSafeInteger(env.startedAt))
      )
        bad("startedAt");
      // The active-turn record takes a correlation ID, not caller-supplied structured data.
      if (env.promptId !== undefined && !isStr(env.promptId)) bad("promptId");
      break;
    case "AGENT_OPEN_BOUNDARY_PORT":
      if (!isNonEmptyStr(env.agentId)) bad("agentId");
      if (!isNonEmptyStr(executionRoute(env))) bad("executionId");
      if (!isNonEmptyStr(env.portId) || !/^[A-Za-z0-9_-]{32}$/.test(env.portId))
        bad("portId");
      break;
    case "AGENT_INIT_AGENT":
      if (!isNonEmptyStr(env.agentId)) bad("agentId");
      if (env.chatId !== undefined && (!isNonEmptyStr(env.chatId) || env.chatId.length > 512)) bad("chatId");
      break;
    case "AGENT_AUTHENTICATE":
      if (!isNonEmptyStr(env.agentId)) bad("agentId");
      if (!isNonEmptyStr(env.methodId)) bad("methodId");
      break;
    case "AGENT_CANCEL":
    case "AGENT_COMPACT":
      if (!isNonEmptyStr(executionRoute(env))) bad("executionId");
      break;
    case "AGENT_CLOSE_SESSION":
      if (!isNonEmptyStr(executionRoute(env)) && !isNonEmptyStr(env.chatId))
        bad("executionId/chatId");
      if (env.chatId !== undefined && !isNonEmptyStr(env.chatId)) bad("chatId");
      if (env.userStop !== undefined && env.userStop !== true) bad("userStop");
      break;
    case "AGENT_LOAD_SESSION":
      if (!isNonEmptyStr(env.agentId)) bad("agentId");
      if (
        !isNonEmptyStr(executionRoute(env)) &&
        !isNonEmptyStr(env.chatId) &&
        (typeof env.providerBinding !== "object" ||
          env.providerBinding === null)
      )
        bad("executionId/chatId/providerBinding");
      if (env.chatId !== undefined && !isNonEmptyStr(env.chatId)) bad("chatId");
      if (env.cwd !== undefined && !isNonEmptyStr(env.cwd)) bad("cwd");
      if (env.workspaceId !== undefined && !isNonEmptyStr(env.workspaceId))
        bad("workspaceId");
      if (!isOptionalAgentEnv(env.env)) bad("env");
      if (env.cliBinary !== undefined && !isNonEmptyStr(env.cliBinary))
        bad("cliBinary");
      break;
    case "AGENT_FORK_CONVERSATION":
      if (!isNonEmptyStr(env.agentId)) bad("agentId");
      if (!isNonEmptyStr(env.sourceChatId)) bad("sourceChatId");
      if (
        !isNonEmptyStr(env.destinationChatId) ||
        env.destinationChatId === env.sourceChatId
      )
        bad("destinationChatId");
      if (env.workspaceId !== undefined && !isNonEmptyStr(env.workspaceId))
        bad("workspaceId");
      if (
        env.providerBinding !== undefined ||
        env.sessionId !== undefined ||
        env.executionId !== undefined ||
        env.lastTurnId !== undefined ||
        env.cwd !== undefined
      )
        bad("providerBinding/sessionId/executionId/lastTurnId/cwd");
      if (env.cliBinary !== undefined && !isNonEmptyStr(env.cliBinary))
        bad("cliBinary");
      if (!isOptionalAgentEnv(env.env)) bad("env");
      break;
    case "AGENT_STOP_BACKGROUND_TASK":
    case "AGENT_BACKGROUND_TASK_OUTPUT":
      if (!isNonEmptyStr(executionRoute(env))) bad("executionId");
      if (!isNonEmptyStr(env.taskId)) bad("taskId");
      break;
    case "AGENT_SET_MODE":
      if (!isNonEmptyStr(executionRoute(env))) bad("executionId");
      if (!isStr(env.modeId)) bad("modeId");
      break;
    case "AGENT_SET_MODEL":
      if (!isNonEmptyStr(executionRoute(env))) bad("executionId");
      if (!isNonEmptyStr(env.model)) bad("model");
      break;
    case "LOCAL_CHAT_QUEUE_STATE":
      if (!isNonEmptyStr(env.chatId) || env.chatId.length > 512) bad("chatId");
      if (typeof env.pending !== "boolean") bad("pending");
      break;
    case "AGENT_UPDATE_CONFIG":
      if (env.option !== undefined && !z.object({
        configId: z.string().min(1).max(256), revision: z.number().int().nonnegative().optional(), value: z.union([z.string().max(8192), z.boolean()]),
      }).strict().safeParse(env.option).success) bad("option");
      // Validate the subprocess environment's shape here; the runtime still controls which values it can use.
      if (!isNonEmptyStr(executionRoute(env))) bad("executionId");
      if (!isAgentEnv(env.env)) bad("env");
      break;
    case "AGENT_MEMORY_SETTINGS_READ":
    case "AGENT_MEMORY_RESET":
    case "AGENT_PROVIDER_QUOTA_READ":
      break;
    case "AGENT_CONFIGURATION_PROVENANCE_READ":
      if (env.cwd !== undefined && !isNonEmptyStr(env.cwd)) bad("cwd");
      break;
    case "AGENT_MEMORY_SETTINGS_UPDATE":
      if (!isMemorySettingsUpdate(env.settings)) bad("settings");
      break;
    case "AGENT_GOAL_SET":
      if (!isNonEmptyStr(executionRoute(env))) bad("executionId");
      if (!isGoalUpdate(env.update)) bad("update");
      if (env.origin !== undefined && env.origin !== "user") bad("origin");
      break;
    case "AGENT_GOAL_CLEAR":
      if (!isNonEmptyStr(executionRoute(env))) bad("executionId");
      if (env.origin !== undefined && env.origin !== "user") bad("origin");
      break;
    case "AGENT_RETRY_SAFETY_REVIEW":
      if (!isNonEmptyStr(executionRoute(env))) bad("executionId");
      if (!isBoundedInteractionId(env.retryId)) bad("retryId");
      break;
    case "AGENT_PERMISSION_RESPONSE":
      if (!isBoundedInteractionId(env.permissionId)) bad("permissionId");
      if (!isPermissionResponse(env.response)) bad("response");
      break;
    case "AGENT_QUESTION_RESPONSE":
      if (!isBoundedInteractionId(env.questionId)) bad("questionId");
      if (
        env.nativeRequestId !== undefined &&
        !isBoundedInteractionId(env.nativeRequestId)
      )
        bad("nativeRequestId");
      if (!isQuestionResponse(env.response)) bad("response");
      break;
    case "AGENT_LIST_SESSIONS":
      if (!isNonEmptyStr(env.agentId)) bad("agentId");
      if (env.cwd !== undefined && !isStr(env.cwd)) bad("cwd");
      if (env.cursor !== undefined && env.cursor !== null && !isStr(env.cursor))
        bad("cursor");
      break;
    case "WORKSPACE_REQUEST":
      if (!isNonEmptyStr(env.op)) bad("op");
      if (
        env.params !== undefined &&
        (typeof env.params !== "object" || env.params === null)
      )
        bad("params");
      break;
    case "PTY_CREATE":
      if (!isNonEmptyStr(env.sessionId)) bad("sessionId");
      if (env.cols !== undefined && !isUint(env.cols)) bad("cols");
      if (env.rows !== undefined && !isUint(env.rows)) bad("rows");
      if (env.loginProvider !== undefined &&
          (env.ephemeral !== true || !["claude", "codex"].includes(env.loginProvider as string))) bad("loginProvider");
      if (env.restore !== undefined && (env.restore !== true || env.ephemeral !== undefined || env.loginProvider !== undefined)) bad("restore");
      if (env.outputStream !== undefined && (!isNonEmptyStr(env.outputStream) || env.outputStream.length > 64)) bad("outputStream");
      if (env.outputOffset !== undefined && (!isUint(env.outputOffset) || !Number.isSafeInteger(env.outputOffset))) bad("outputOffset");
      if ((env.outputStream === undefined) !== (env.outputOffset === undefined)) bad("outputOffset");
      if (env.scrollbackBytes !== undefined && (!isUint(env.scrollbackBytes) || !Number.isSafeInteger(env.scrollbackBytes))) bad("scrollbackBytes");
      if (env.command !== undefined && (!isTerminalCommandRequest(env.command) || env.ephemeral !== undefined || env.loginProvider !== undefined)) bad("command");
      break;
    case "PTY_WRITE":
      if (!isNonEmptyStr(env.sessionId)) bad("sessionId");
      if (!isStr(env.data)) bad("data");
      if (env.inputSource !== undefined && env.inputSource !== "user" && env.inputSource !== "auto") bad("inputSource");
      if (env.clear !== undefined && env.clear !== true) bad("clear");
      break;
    case "PTY_RESIZE":
      if (!isNonEmptyStr(env.sessionId)) bad("sessionId");
      if (!isUint(env.cols)) bad("cols");
      if (!isUint(env.rows)) bad("rows");
      break;
    case "PTY_KILL":
      if (!isNonEmptyStr(env.sessionId)) bad("sessionId");
      if (env.stop !== undefined && env.stop !== true) bad("stop");
      break;
    case "PTY_LIST":
      if (env.workspaceId !== undefined && !isStr(env.workspaceId))
        bad("workspaceId");
      break;
    case "RESOLVE_AGENT_BINARY":
      if (!isNonEmptyStr(env.agentId)) bad("agentId");
      if (env.configuredOnly !== undefined && typeof env.configuredOnly !== "boolean")
        bad("configuredOnly");
      break;
    case "AGENT_VALIDATE_KEY":
      if (!isNonEmptyStr(env.agentId)) bad("agentId");
      if (!isNonEmptyStr(env.apiKey)) bad("apiKey");
      break;
    case "AGENT_GENERATE_TITLE":
      if (!isNonEmptyStr(env.agentId)) bad("agentId");
      if (!isNonEmptyStr(env.model)) bad("model");
      if (!isNonEmptyStr(env.systemPrompt)) bad("systemPrompt");
      if (!isNonEmptyStr(env.prompt)) bad("prompt");
      if (!isOptionalAgentEnv(env.env)) bad("env");
      break;
  }
}

/** Throws on a malformed envelope, unknown type, or invalid payload for a type checked at ingress. */
export function parseBridgeMessage(raw: unknown): BridgeMessage {
  const env = BridgeEnvelope.parse(raw);
  if (!knownTypes.has(env.type)) {
    throw new Error(`Unknown bridge message type: ${env.type}`);
  }
  assertInboundPayload(env);
  return env as unknown as BridgeMessage;
}

export function safeParseBridgeMessage(raw: unknown): BridgeMessage | null {
  const r = BridgeEnvelope.safeParse(raw);
  if (!r.success || !knownTypes.has(r.data.type)) return null;
  try {
    assertInboundPayload(r.data);
  } catch {
    return null;
  }
  return r.data as unknown as BridgeMessage;
}

/** Reject peers that label their frames as engine-originated so handlers cannot trust them as engine replies. */
export function safeParseClientBridgeMessage(
  raw: unknown,
): BridgeMessage | null {
  const parsed = safeParseBridgeMessage(raw);
  return parsed?.source === "browser" ? parsed : null;
}
