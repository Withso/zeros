import { fixedGitLogin } from "../../git-login";
import { designSkillPackage } from "../../../design/design-skill";
import { distinctProviderLog } from "@zeros/protocol/provider-notice-policy";
import { redactLogSecrets, sanitizeProviderDisplayText } from "@zeros/protocol/scrub";

import { chatApprovalName, claudeRuleName } from "@zeros/protocol/agent-approvals";
import { claudePermissionMode as toSdkPermissionMode, claudeRequiresExplicitApproval } from "@zeros/protocol/agent-events";
import { claudeAutoUncheckedGate } from "@zeros/protocol/claude-auto-mode";
import { CLAUDE_MOVABLE_TOOLS, ClaudeSendNow } from "@zeros/protocol/claude-send-now";
import { buildClaudeQuestionRequest, buildAskUserQuestionOutput, claudeAvailableCommands, claudeAvailableSubagents, claudeQuestionHookOutput, formatAnswerForClaude } from "@zeros/protocol/agent-events";
import { claudeBypassHookOutput } from "@zeros/protocol/agent-questions";
import { TurnUsageLedger } from "../shared/turn-usage";
import type { BackgroundTaskOutput, SteerOutcome } from "@zeros/protocol/messages";
import { FallbackModelSelection } from "../shared/fallback-model-selection";
import { isCuratedModel } from "../shared/curated-models";
import modelCatalogJson from "../../../../../../../catalogs/models-v1.json";
import { isBedrockCredentialError } from "@zeros/protocol/claude-bedrock";
import { CLAUDE_ROUTE_NAMES, claudeCatalogModel, claudeRoute, claudeSdkModel } from "@zeros/protocol/claude-route";
import { isVertexAccessError, isVertexCredentialError } from "@zeros/protocol/claude-vertex";
import { exactModelFallbackError, requireExplicitModel } from "../shared/exact-model-selection";
import { isZerosControlShellCommand } from "./zeros-control-commands";
import {
  AccountModelDiscovery,
  type AccountModelState,
} from "../shared/account-model-discovery";
import { readClaudeSessionTools, claudeSessionPluginGroup } from "./session-tools";
import type { SessionToolsInventorySnapshot, SessionToolGroup } from "@zeros/protocol/agent-extensions";
import {
  createClaudeConnectorMembershipReader,
  type ClaudeConnectorMembershipReader,
} from "./connector-membership";
// ──────────────────────────────────────────────────────────
// ClaudeSdkAdapter — Claude Code via the official Agent SDK
// ──────────────────────────────────────────────────────────
//
// The "deep native" Claude integration. Instead of spawning a fresh
// `claude -p … --resume` process per turn (the old StreamJsonAdapter path,
// now REMOVED — there is no fallback), this holds ONE persistent `query()`
// per session, fed user messages over a push-based AsyncIterable. The single `claude`
// process stays alive across turns — Anthropic's documented + recommended
// "streaming input" mode.
//
// Why this matters (each fixes a class of bug that bites every CLI-driving
// integration):
//   - Thinking-block 400s on resume (Opus 4.8) — the SDK keeps the whole
//     conversation in-process and round-trips thinking blocks itself, so
//     we never reconstruct them across a `--resume` boundary.
//   - "Tool approvals could be skipped" — `canUseTool` is a SYNCHRONOUS
//     gate the SDK awaits before running a tool; there's no hook-server
//     round-trip to race. No HTTP hook server is used for Claude at all.
//   - "Responses under the wrong chat turn" — one turn runs at a time and
//     we await its `result` before accepting the next prompt.
//   - "First message: No conversation found" — the FIRST turn never passes
//     `resume`; we only resume once the SDK has minted + reported a
//     session id AND confirmed conversation work. Init alone can precede an
//     auth failure without creating a resumable conversation on disk.
//
// The bundled `@anthropic-ai/claude-agent-sdk` ships its own pinned
// `claude-code` CLI, so depending on the SDK IS the binary pin (the
// deterministic, known-good version, independent of the user's global
// `claude`). Auth still comes from the user's keychain / ~/.claude.
//
// SDK message shapes mirror the raw stream-json events, so we reuse
// ClaudeStreamTranslator verbatim for SDKMessage → SessionNotification.
//
// ──────────────────────────────────────────────────────────

import { randomUUID } from "node:crypto";
import { providerBindingForResume } from "@zeros/protocol/identities";
import * as fsp from "node:fs/promises";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { personalRepoRoot } from "../../../settings/personal-repo";
import { readClaudeConnectors, readClaudeDiscovery } from "./extensions";
import { homedir } from "node:os";
import { networkChanged, readSessionNetwork, type SessionNetwork } from "../shared/session-network";

import {
  query,
  type AccountInfo,
  type BUILTIN_TOOL_NAMES,
  type ElicitationRequest,
  type ElicitationResult,
  type EffortLevel,
  type Options,
  type PermissionResult,
  type PermissionUpdate,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
  type Settings,
  type SlashCommand,
  type UserDialogRequest,
  type UserDialogResult,
} from "@anthropic-ai/claude-agent-sdk";
import { isClaudeParentProgress } from "../claude/event-feedback";

import type {
  AdvertisedModel,
} from "@zeros/protocol/agent-events";
import type { AccountDetails } from "@zeros/protocol/messages";
import { CLAUDE_AUTO_COMPACT_WINDOW_ENV_VAR, CLAUDE_MID_RUN_CONTEXT_REFRESH_MS, claudeAutoCompactWindowFromEnv, mapClaudeContextUsage } from "@zeros/protocol/context-usage";
import { buildQuestionStamp } from "@zeros/protocol/agent-messages";
import { BROWSER_TOOL_NAMESPACE } from "@zeros/protocol/browser-tools";
import { LOCAL_ORCHESTRATION_TOOL_SERVER } from "@zeros/protocol/local-orchestration";
import { COMPUTER_TOOL_NAMESPACE } from "@zeros/protocol/computer-use-tools";
import { DEVICE_TOOL_NAMESPACE } from "@zeros/protocol/device-tools";
import { buildCodeAgentDesignTerritoryNotice } from "@zeros/protocol/system-instructions";

import {
  AgentFailureError,
  type AgentAdapter,
  type AgentBrowserUse,
  type AgentCapabilityPorts,
  type AgentAdapterContext,
  type AgentFilesystemTerritory,
  type ContentBlock,
  type InitializeResponse,
  type LoadSessionResponse,
  type ListSessionsResponse,
  type McpServerRegistration,
  type NativePromptStage,
  type NativePromptOutputKind,
  type NewSessionResponse,
  type PromptResponse,
  type ProviderCredentialUpdate,
  type QuestionRequest,
  type QuestionResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type StopReason,
  type TurnUsage,
} from "../../types";
import {
  carryClaudeConversation,
  nativeHistoryRoot,
  withProviderConnection,
} from "../shared/provider-connection";
import { claudeMcpStdio } from "../../mcp-working-directory";
import { configuredMcpServerUrl, materializeMcpServerRegistrations } from "../../mcp-registration";
import {
  isNativeCodeActor,
  nativeMcpPassthroughEnabled,
} from "../shared/mcp-passthrough";
import { advertiseAgentCapabilities } from "../../capabilities";
import { normalizeProviderError, providerErrorFailure } from "../shared/provider-error";
import { FirstTokenLatency } from "../shared/first-token-latency";
import { hasClaudeModelContent } from "./first-content";
import { isClaudeBackgroundAcknowledgement, isUnownedClaudeResult } from "../claude/result-ownership";
import { configurationProvenanceFor } from "../../provider-diagnostics";
import { FULL_ACCESS_STAYS_MS, PERMISSION_RESPONSE_TIMEOUT_MS } from "../shared/constants";
import {
  preserveAmbientConfigRoots,
  stripEngineAuthorityEnv,
} from "../shared/config-isolation";
import {
  answerMcpElicitation,
  buildMcpElicitationQuestion,
  deliveredQuestionOutcome,
  MAX_PENDING_MCP_ELICITATIONS,
  mcpElicitationAuditInput,
} from "../shared/mcp-elicitation";
import { isDevRuntime } from "../../../runtime";
import {
  ensureSessionDir,
  removeSessionDir,
  sessionDir,
  writeSessionMeta,
} from "../../session-paths";
import {
  ClaudeStreamTranslator,
  isScheduledWakeupTaskId,
} from "../claude/translator";
import {
  claudeCliMissingMessage,
  isPinnedClaudeRuntime,
  resolveClaudeCli,
  type ClaudeCliSourceKind,
} from "./binary-resolver";
import { InputQueue, createDeferred, type Deferred } from "./input-queue";
import {
  spawnContainedClaudeProcess,
  terminateContainedClaudeProcess,
  type ContainedClaudeProcess,
} from "./contained-process";
import type { PreparedBoundary } from "../../containment/types";
import { defaultMacClaudeOAuthAuthority } from "../../containment/claude-oauth-authority";
import { CLAUDE_OUTPUT_STYLE_ENV_VAR, DEFAULT_CLAUDE_OUTPUT_STYLE, isClaudeOutputStyle } from "@zeros/protocol/claude-output-style";
import { MCP_GATEWAY_SERVER_NAME } from "../../gateway/capability";
import {
  CLAUDE_CHECKOUT_TOOLS_MATCHER, CLAUDE_HOST_DISALLOWED_TOOLS, CLAUDE_HOST_TURN_RULE, CLAUDE_READ_TOOLS_MATCHER, CLAUDE_WRITE_TOOLS_MATCHER, claudeHostAsksUnsandboxed, claudeHostCheckoutRefusal, claudeHostDenyRules, claudeHostInstructions, claudeHostReadPath, claudeHostSandbox,
  claudeHostSandboxStatus, claudeHostWriteRefusal,
  claudeToolRunsOutsideSandbox, type ClaudeHostSandboxStatus,
} from "./host-sandbox";

/** Which CLI tier we last logged, so the breadcrumb lands once per engine boot
 *  (and again if the tier ever changes mid-run) instead of once per turn. */
let loggedCliSource: ClaudeCliSourceKind | null = null;

const CLAUDE_IDLE_TIMEOUT_ENV_VAR = "ZEROS_CLAUDE_IDLE_TIMEOUT_MINUTES";
const CLAUDE_AUTO_MEMORY_ENV_VAR = "ZEROS_CLAUDE_AUTO_MEMORY";
const CLAUDE_IDLE_COMPACTION_ENV_VAR = "ZEROS_CLAUDE_IDLE_COMPACTION";
const DEFAULT_CLAUDE_IDLE_TIMEOUT_MINUTES = 30;
const ALLOWED_CLAUDE_IDLE_TIMEOUT_MINUTES = new Set([30, 60, 120, 300]);

type ClaudeSettingSources = NonNullable<Options["settingSources"]>;

/** Builtin flag layer that loads CLAUDE.md and AGENTS.md; repo settings cannot
 * enable it. */
const CLAUDE_INSTRUCTION_FILES: NonNullable<Settings["pluginConfigs"]> = {
  "agents-md@builtin": { options: { instructionFiles: "claude-md-and-agents-md" } },
};

/** Ordinary local Code chats load Claude's own configuration as the CLI
 *  would: CLAUDE.md and AGENTS.md, rules, skills, hooks, plugins and MCP
 *  servers declared in local settings. Restricted actors keep only their
 *  admitted configuration. */
function claudeSettingSources(boundary?: PreparedBoundary, host = false): ClaudeSettingSources {
  if (!isNativeCodeActor(boundary)) return [];
  // A remote host loads only its account's own settings: a checkout's hooks,
  // permissions and MCP servers, which a controller can edit, never load.
  return host ? ["user"] : ["user", "project", "local"];
}

/**
 * Claude refuses a prompt or a tool call when its host doesn't answer a hook in time, 30 seconds for a prompt. The hooks with this
 * limit answer at once, so a late answer only means that this computer stood still. The work waits for it then. In seconds.
 */
const LISTENING_HOOK_LIMIT = 600;

/**
 * Says yes for a person who chose Bypass during a turn. A hook and not the permission callback: Claude goes on applying every deny and ask
 * rule after a hook's yes, an organization's among them, and the callback isn't told of a rule that covers one part of a command.
 */
function claudeBypassHook(state: { bypassHolds?: boolean; permissionMode: ClaudeMode }): NonNullable<NonNullable<Options["hooks"]>["PreToolUse"]>[number] {
  return {
    timeout: LISTENING_HOOK_LIMIT,
    hooks: [async (input) =>
      input.hook_event_name === "PreToolUse" && state.bypassHolds && state.permissionMode === "bypass" ? claudeBypassHookOutput(input.tool_name) : {}],
  };
}

const NOTHING_FOR_LATER = "Nothing can be set for later while this chat asks before each step for another device. Tell the user that they can set it on this computer.";

/** Nothing is set for later while the chat asks before each step. What only ends something stays possible. */
function claudeLaterHook(state: { eachStep?: { before: Set<string> } }): NonNullable<NonNullable<Options["hooks"]>["PreToolUse"]>[number] {
  return {
    matcher: "^(CronCreate|ScheduleWakeup|SendMessage)$",
    timeout: LISTENING_HOOK_LIMIT,
    hooks: [async (input) => {
      if (input.hook_event_name !== "PreToolUse" || !state.eachStep) return {};
      // A subagent that ran before may now do what this message wants, so nothing counts as older any more.
      if (input.tool_name === "SendMessage") {
        state.eachStep.before.clear();
        return {};
      }
      if (input.tool_name === "ScheduleWakeup" && (input.tool_input as { stop?: unknown } | undefined)?.stop === true) return {};
      return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: NOTHING_FOR_LATER } };
    }],
  };
}

/**
 * Asks before any command Claude would run outside a host's sandbox, even one
 * an allow rule covers: Claude Code 2.1.341 applies a rule, such as one in the
 * account's settings, to a command's retry outside the sandbox too.
 */
const claudeOutsideSandboxHook: NonNullable<NonNullable<Options["hooks"]>["PreToolUse"]>[number] = {
  matcher: "^(Bash|PowerShell)$",
  hooks: [async (input) =>
    input.hook_event_name === "PreToolUse" && claudeToolRunsOutsideSandbox(input.tool_name, (input.tool_input ?? {}) as Record<string, unknown>)
      ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "Runs outside the sandbox." } }
      : {}],
};

/**
 * Asks where a host has no sandbox for Claude, even what an allow rule covers. A deny rule still denies. For a person with
 * the account's own shell, Claude's own rules decide, as in Local.
 */
function claudeUnsandboxedHook(cwd: string, ownRules: () => boolean, plans: () => string | null): NonNullable<NonNullable<Options["hooks"]>["PreToolUse"]>[number] {
  return {
    hooks: [async (input) =>
      input.hook_event_name === "PreToolUse" && !ownRules() && claudeHostAsksUnsandboxed(input.tool_name, (input.tool_input ?? {}) as Record<string, unknown>, cwd, plans())
        ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "This computer has no sandbox for Claude." } }
        : {}],
  };
}

/**
 * Refuses a file write into the host's own folders outside the checkout. A
 * hook runs before Claude's rules, so an allow rule for the chat or in the
 * account's settings can't let one through.
 */
function claudeHostWriteHook(denied: () => readonly string[], cwd: string): NonNullable<NonNullable<Options["hooks"]>["PreToolUse"]>[number] {
  return {
    matcher: CLAUDE_WRITE_TOOLS_MATCHER,
    hooks: [async (input) => {
      if (input.hook_event_name !== "PreToolUse") return {};
      const reason = claudeHostWriteRefusal(input.tool_name, (input.tool_input ?? {}) as Record<string, unknown>, denied(), cwd);
      return reason ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } } : {};
    }],
  };
}

/** Refuses a tool that would take a host session out of its checkout; it runs for a subagent's calls too. */
const claudeHostCheckoutHook: NonNullable<NonNullable<Options["hooks"]>["PreToolUse"]>[number] = {
  matcher: CLAUDE_CHECKOUT_TOOLS_MATCHER,
  hooks: [async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const reason = claudeHostCheckoutRefusal(input.tool_name, (input.tool_input ?? {}) as Record<string, unknown>);
    return reason ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } } : {};
  }],
};

/**
 * Names a read tool's path where it leads, so Claude's own deny rules, which
 * it checks again on the rewritten input, see the real path; refuses one the
 * host can't follow.
 */
function claudeHostReadHook(cwd: string): NonNullable<NonNullable<Options["hooks"]>["PreToolUse"]>[number] {
  return {
    matcher: CLAUDE_READ_TOOLS_MATCHER,
    hooks: [async (input) => {
      if (input.hook_event_name !== "PreToolUse") return {};
      const read = claudeHostReadPath(input.tool_name, (input.tool_input ?? {}) as Record<string, unknown>, cwd);
      if (!read) return {};
      return "refusal" in read
        ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: read.refusal } }
        : { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: read.input } };
    }],
  };
}

type ClaudeOAuthTokenProvider = (options: {
  readonly forceRefresh: true;
  readonly signal: AbortSignal;
}) => Promise<string | null>;

/** Runtime 0.3.231 supports this host-auth control channel but its generated
 * declaration currently omits the property. Keep the augmentation exact and
 * local so a future SDK declaration can replace it without an ambient patch. */
type ClaudeOptionsWithOAuthRefresh = Options & {
  getOAuthToken?: (options: {
    readonly signal: AbortSignal;
  }) => Promise<string | null>;
};

function hasExplicitClaudeCredential(env: Record<string, string> | undefined) {
  return [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
  ].some((name) => Boolean(env?.[name]?.trim()));
}

type ClaudeMode = "default" | "plan" | "accept-edits" | "auto" | "bypass";

/** File-modification tools. For these, the SDK's only "always allow" suggestion
 *  is `setMode:"acceptEdits"` (no scoped rule), so "Allow for this project"
 *  offers an explicit project-wide edit allow (rules for this whole family,
 *  = accept-edits expressed as scoped allow rules). Bash/exec tools are
 *  deliberately absent — we never synthesize a tool-wide rule for them. Missing
 *  a future edit tool here fails safe (it simply keeps prompting). */
const EDIT_TOOLS: ReadonlySet<string> = new Set([
  "Write",
  "Edit",
  // Retained for older transcripts and their existing edit-family rules.
  "MultiEdit",
  "NotebookEdit",
] satisfies ReadonlyArray<(typeof BUILTIN_TOOL_NAMES)[number] | "MultiEdit">);

/** Normalize whatever mode id the renderer sends to our canonical
 *  ClaudeMode. The composer pill sends the AGENT mode ids
 *  (default/plan/accept-edits/bypass) when the session advertises modes,
 *  but falls back to its LOCAL ids (full/auto-edit/ask/plan-only) when it
 *  doesn't — e.g. a resumed session whose loadSession didn't re-advertise
 *  them. Accepting BOTH means a mode switch (especially "Full Access") is
 *  never silently dropped. Returns null for an unrecognized id. */
function normalizeModeId(modeId: string): ClaudeMode | null {
  switch (modeId) {
    case "default":
    case "ask":
      return "default";
    case "plan":
    case "plan-only":
      return "plan";
    case "accept-edits":
    case "auto-edit":
      return "accept-edits";
    case "auto":
      return "auto";
    case "bypass":
    case "full":
      return "bypass";
    default:
      return null;
  }
}

/** Map a settings.json `permissions.defaultMode` token (the SDK PermissionMode
 *  vocabulary) to our ClaudeMode. `dontAsk` has no UI here → fall back to the
 *  prompting "default". Unknown → null (skip). */
function defaultModeTokenToClaudeMode(token: string): ClaudeMode | null {
  switch (token) {
    case "default":
      return "default";
    case "plan":
      return "plan";
    case "accept-edits":
    case "acceptEdits":
      return "accept-edits";
    case "auto":
      return "auto";
    case "bypass":
    case "danger":
    case "bypassPermissions":
      return "bypass";
    case "tool-approval":
    case "dontAsk":
      return "default";
    default:
      return null;
  }
}

/** A fresh chat's initial permission mode = the user's configured default from
 *  the Claude settings hierarchy (local > project > user), so e.g.
 *  `permissions.defaultMode: "acceptEdits"` in ~/.claude/settings.json is
 *  honoured instead of forcing "default". Best-effort + synchronous (tiny files,
 *  once per session create): any missing/unreadable/invalid file is skipped.
 *  A persisted per-chat mode still overrides this — the renderer reconciles the
 *  chat's saved mode right after the session binds (see sessions-provider). */
function resolveDefaultPermissionMode(cwd: string): ClaudeMode {
  // An in-repository `.claude` file from an untrusted clone must not be able to
  // start a fresh chat in a PRIVILEGED mode — `bypass` skips canUseTool entirely
  // (no prompt for Bash/edits = RCE-by-repo), and accept-edits/auto silently
  // accept changes. Those may come ONLY from the user's own ~/.claude. Harmless
  // modes (plan/default) from a project file are still honored.
  const PRIVILEGED: ReadonlySet<ClaudeMode> = new Set([
    "bypass",
    "accept-edits",
    "auto",
  ]);
  const candidates: Array<{ file: string; userScope: boolean }> = [
    {
      file: path.join(cwd, ".claude", "settings.local.json"),
      userScope: false,
    },
    { file: path.join(cwd, ".claude", "settings.json"), userScope: false },
    { file: path.join(homedir(), ".claude", "settings.json"), userScope: true },
  ];
  for (const { file, userScope } of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as {
        permissions?: { defaultMode?: unknown };
      };
      const token = parsed?.permissions?.defaultMode;
      if (typeof token === "string") {
        const mapped = defaultModeTokenToClaudeMode(token);
        if (mapped) {
          if (!userScope && PRIVILEGED.has(mapped)) {
            console.warn(
              `[claude-sdk] ignoring in-repo permissions.defaultMode="${token}" ` +
                `(${file}) — privileged modes are honored only from ~/.claude.`,
            );
            continue;
          }
          return mapped;
        }
      }
    } catch {
      /* missing / unreadable / non-JSON — fall through to the next, then default */
    }
  }
  return "default";
}

/** Native channels deduplicate by toolUseID and settle together. */
interface PendingQuestion {
  questionId: string;
  toolUseID?: string;
  /** The AskUserQuestion tool input / dialog payload — kept for the output echo. */
  input: Record<string, unknown>;
  request: QuestionRequest;
  toolResolve?: (r: PermissionResult) => void;
  dialogResolve?: (r: UserDialogResult) => void;
  hookResponse?: Promise<QuestionResponse>;
  hookResolve?: (r: QuestionResponse) => void;
  timer: ReturnType<typeof setTimeout>;
  detach: Array<() => void>;
}

interface PendingElicitation {
  questionId: string;
  native: ElicitationRequest;
  request: QuestionRequest;
  resolve: (result: ElicitationResult) => void;
  timer: ReturnType<typeof setTimeout>;
  detach: () => void;
}


interface WorkflowApprovalPhase {
  title: string;
  agents: number | null;
}

/** Read only the small literal `meta.phases` declaration accepted by Claude
 * workflows. Deliberately no eval/Function: workflow scripts are agent-authored
 * code and permission presentation must never execute them. */
function parseWorkflowApprovalPhases(script: unknown): WorkflowApprovalPhase[] {
  if (typeof script !== "string" || script.length === 0) return [];
  const phasesKey = /\bphases\s*:/.exec(script);
  if (!phasesKey) return [];
  const arrayStart = script.indexOf("[", phasesKey.index + phasesKey[0].length);
  if (arrayStart < 0) return [];
  const arrayEnd = matchingDelimiter(script, arrayStart, "[", "]");
  if (arrayEnd < 0) return [];
  const body = script.slice(arrayStart + 1, arrayEnd);
  const objects: string[] = [];
  // String-aware at the OBJECT boundary too, not just inside it: a brace in a
  // phase's own copy (`detail: "8 agents {parallel}"`) would otherwise open a
  // bogus object and leave matchingDelimiter resyncing from inside a literal,
  // silently dropping or garbling the remaining phase pills.
  for (let cursor = 0; cursor < body.length; cursor += 1) {
    const char = body[cursor];
    if (char === '"' || char === "'" || char === "`") {
      const literalEnd = endOfStringLiteral(body, cursor);
      if (literalEnd < 0) break;
      cursor = literalEnd;
      continue;
    }
    if (char !== "{") continue;
    const end = matchingDelimiter(body, cursor, "{", "}");
    if (end < 0) break;
    objects.push(body.slice(cursor, end + 1));
    cursor = end;
  }
  return objects
    .slice(0, 100)
    .map((object) => {
      const title =
        readLiteralStringProperty(object, "title") ??
        readLiteralStringProperty(object, "name");
      if (!title) return null;
      const numeric =
        readNumericProperty(object, "agents") ??
        readNumericProperty(object, "agentCount") ??
        readNumericProperty(object, "count") ??
        readAgentCountFromDetail(readLiteralStringProperty(object, "detail"));
      return { title, agents: numeric };
    })
    .filter((phase): phase is WorkflowApprovalPhase => phase !== null);
}

/** Index of the quote that CLOSES the literal opening at `start`, or -1 when it
 * is unterminated. */
function endOfStringLiteral(source: string, start: number): number {
  const quote = source[start];
  let escaped = false;
  for (let i = start + 1; i < source.length; i += 1) {
    const char = source[i];
    if (escaped) escaped = false;
    else if (char === "\\") escaped = true;
    else if (char === quote) return i;
  }
  return -1;
}

function matchingDelimiter(
  source: string,
  start: number,
  open: string,
  close: string,
): number {
  let depth = 0;
  let quote: string | null = null;
  let escaped = false;
  for (let i = start; i < source.length; i += 1) {
    const char = source[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      continue;
    }
    if (char === open) depth += 1;
    else if (char === close && --depth === 0) return i;
  }
  return -1;
}

function readLiteralStringProperty(
  source: string,
  property: string,
): string | null {
  const match = new RegExp(
    `(?:\\b${property}\\b|["']${property}["'])\\s*:\\s*(["'\\x60])`,
  ).exec(source);
  if (!match) return null;
  const quote = match[1];
  const start = match.index + match[0].length;
  let escaped = false;
  let value = "";
  for (let i = start; i < source.length; i += 1) {
    const char = source[i];
    if (escaped) {
      value += char;
      escaped = false;
    } else if (char === "\\") {
      escaped = true;
    } else if (char === quote) {
      return value.trim() || null;
    } else {
      value += char;
    }
  }
  return null;
}

function readNumericProperty(source: string, property: string): number | null {
  const match = new RegExp(
    `(?:\\b${property}\\b|["']${property}["'])\\s*:\\s*(\\d+)\\b`,
  ).exec(source);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
}

function readAgentCountFromDetail(detail: string | null): number | null {
  if (!detail) return null;
  const match = /\b(\d+)\s+(?:agents?|helpers?|tasks?)\b/i.exec(detail);
  return match ? Number(match[1]) : null;
}

/** Claude's official browser integration is the Claude Code `--chrome` flag.
 * The Agent SDK exposes CLI flags through `extraArgs`; no Zeros MCP server or
 * callback tools are injected. */
export function claudeNativeBrowserExtraArgs(
  enabled: boolean,
): Record<string, string | null> {
  // `--no-chrome` is deliberately explicit. Omitting both flags would allow a
  // user-level `/chrome` → "Enabled by default" preference to defeat Zeros'
  // provider switch, so Browser use could remain active after being turned off.
  return enabled ? { chrome: null } : { "no-chrome": null };
}

const CLAUDE_CHROME_TOOL_PREFIX = "mcp__claude-in-chrome__";

function isClaudeChromeTool(
  toolName: string,
  nativeChromeEnabled: boolean,
  server?: { name: string; source: string },
): boolean {
  if (!nativeChromeEnabled || !toolName.startsWith(CLAUDE_CHROME_TOOL_PREFIX)) return false;
  // Native Chrome is CLI-owned dynamic configuration, not an SDK-host server.
  // Only the enabled query without a registered namesake can own it. Older
  // wrappers omit provenance; retain that narrow query-owned fallback.
  return server === undefined ||
    (server?.name === "claude-in-chrome" && server.source === "dynamic");
}

const ZEROS_CONTROL_NAMESPACES: readonly string[] = [
  BROWSER_TOOL_NAMESPACE,
  COMPUTER_TOOL_NAMESPACE,
  DEVICE_TOOL_NAMESPACE,
  // Zeros Local CLI: the engine decides allow/deny for every call.
  LOCAL_ORCHESTRATION_TOOL_SERVER,
];

/** The engine's own control tools (in-app browser, computer use, simulators).
 * Their hosts ask the user before a risky website, the first action in each
 * app or on each simulator, and every simulator boot, so a per-call tool card
 * would only repeat it. Trust needs the engine registration
 * and its host-config provenance; a project or plugin namesake keeps the
 * normal permission card. */
function isZerosControlTool(
  toolName: string,
  registered: ReadonlySet<string>,
  server?: { name: string; source: string },
): boolean {
  return (
    server?.source === "dynamic" &&
    registered.has(server.name) &&
    toolName.startsWith(`mcp__${server.name}__`)
  );
}

function claudeChromeSessionPermission(input: {
  suggestions?: PermissionUpdate[];
  matchedAskRule?: unknown;
}): { host: string; updates: PermissionUpdate[] } | null {
  // A permissions.ask rule is an explicit request for a human decision on
  // every matching action. Never let a provider suggestion weaken that rule.
  if (input.matchedAskRule) return null;
  const suggestions = input.suggestions ?? [];
  const candidates = suggestions.filter(
    (
      suggestion,
    ): suggestion is Extract<PermissionUpdate, { type: "addRules" }> =>
      suggestion.type === "addRules" &&
      suggestion.behavior === "allow" &&
      suggestion.destination === "session" &&
      suggestion.rules.length > 0 &&
      suggestion.rules.every(
        (rule) =>
          rule.toolName === "ClaudeInChromeDomain" &&
          typeof rule.ruleContent === "string" &&
          safeChromePermissionHost(rule.ruleContent) !== null,
      ),
  );
  // The provider's native domain decision is one exact amendment. A mixed
  // batch could silently apply a broader mode/directory/rule change beside the
  // host grant, so do not offer it unless every suggestion is that candidate.
  if (candidates.length !== 1 || suggestions.length !== 1) return null;
  const hosts = new Set(
    candidates[0].rules.map((rule) =>
      safeChromePermissionHost(rule.ruleContent!),
    ),
  );
  if (hosts.size !== 1) return null;
  return { host: [...hosts][0]!, updates: candidates };
}

function safeChromePermissionHost(value: string): string | null {
  const host = value.trim().toLowerCase();
  if (!host || host.length > 253 || /[\s/@?#]/.test(host)) return null;
  try {
    const parsed = new URL(`https://${host}`);
    return parsed.host.toLowerCase() === host ? host : null;
  } catch {
    return null;
  }
}

interface SdkSession {
  exactModelFailure?: Error;
  /** Follows a Local connection change (updateCredentials). */
  modelState: AccountModelState;
  /** Zeros-side ephemeral routing id (returned to the renderer; never durable). */
  readonly zerosSessionId: string;
  cwd: string;
  env?: Record<string, string>;
  /** Optional path-to-executable override (Settings → Advanced). Usually
   *  unset → the SDK's bundled, pinned CLI is used (the whole point). */
  cliBinary?: string;
  /** Per-session MCP registry the gateway resolved for this cwd (user + repo +
   *  workspace layers, RCE-gated). Undefined → fall back to the global
   *  ctx.mcpServers in buildOptions. */
  mcpServers?: McpServerRegistration[];
  /** Immutable code-actor write boundary. The active query is rebuilt instead
   * of mutating this authority in place. */
  territory?: AgentFilesystemTerritory;
  /** Uniform outer execution boundary. Every hook/MCP/plugin child inherits
   * its selected native or kernel process domain, so provider-specific feature
   * suppression depends on the exact prepared backend rather than presence. */
  executionBoundary?: PreparedBoundary;
  /** Engine-owned orientation delivered through Claude's native system prompt
   * channel. Kept with session state so every lazy query recreation and resume
   * receives the same non-user instruction. */
  designSkill?: boolean;
  systemInstruction?: string;
  /** On a remote host: whether Claude's own sandbox runs this session's commands. Unknown counts as unavailable. */
  hostSandbox?: ClaudeHostSandboxStatus;
  browserUse: boolean;
  permissionMode: ClaudeMode;
  /** Live model override set via setModel(). Wins over env.ANTHROPIC_MODEL
   *  (the creation-time choice) in buildOptions, and is applied to an alive
   *  query via query.setModel(). Undefined = use the env/default model. */
  model?: string;
  modelSelection: FallbackModelSelection;
  pendingModelReapply: { model: string } | null;
  reviewModelActive?: boolean;
  /** The repository's review effort or Fast is live on the query for a /review turn. */
  reviewFlagsActive?: boolean;
  pendingModelControlStop: (() => void) | null;
  /** The SDK's own session id, captured from `system/init`. Used for
   *  `resume`; null until the first turn has started. Persisted to the
   *  session dir so a reopen / engine-restart can resume the real id. */
  claudeSessionId: string | null;
  /** Pre-identity-model session-directory locator, retained only when loading
   * an existing legacy binding. Never set to a newly-minted execution id. */
  legacySessionId: string | null;
  /** The live persistent query (null until the first prompt, or after an idle
   *  release / dispose / fatal error — recreated lazily with `resume`). */
  query: Query | null;
  /** Monotonic refresh revision; the query object supplies the process
   * generation. Neither resets at ordinary per-turn system/init boundaries. */
  contextUsageRevision: number;
  contextUsageModelControl?: { query: NonNullable<SdkSession["query"]> };
  /** Reads in flight and the last read start for one query generation. A
   * mid-run read starts only when none is pending; a settled-run read waits
   * for a pending mid-run read (at most 5s), so reads never overlap. */
  contextUsageReads?: {
    query: NonNullable<SdkSession["query"]>;
    pending: number;
    startedAt: number;
    midRun?: { followUp: boolean; timer?: ReturnType<typeof setTimeout> };
  };
  /** Push channel feeding the query's prompt iterable. */
  input: InputQueue<SDKUserMessage>;
  /** Long-lived consumer loop draining the query's output. */
  consumer: Promise<void> | null;
  /** Observable process groups for territory-bound query generations. The SDK
   * may recreate a query on idle/restart; all generations remain here until
   * their complete group has been proven dead. */
  readonly containedProcesses: Set<ContainedClaudeProcess>;
  /** Per-session translator (SDKMessage → SessionNotification). Resets its
   *  per-turn state on each `result`, so it's safe to reuse across turns. */
  translator: ClaudeStreamTranslator;
  /** Time-to-first-token for this session's turns. The persistent query hides
   *  a lot behind one `result`: a cold turn pays CLI spawn, MCP/hook wiring
   *  and a full prompt-cache WRITE before the model says anything, and none of
   *  that was distinguishable from generation in the log. */
  firstToken: FirstTokenLatency;
  /** Existing stream-seen guard used by idle detachment. This deliberately
   * includes empty stream frames; diagnostics must not change that guard. */
  sawFirstTurnOutput: boolean;
  /** Diagnostic cold/warm qualifier, independent of idle lifecycle state. */
  sawFirstContent: boolean;
  /** The in-flight turn's deferred, settled when the consumer sees `result`
   *  (or the query errors). Null when idle. */
  turn: Deferred<{ stopReason: StopReason; usage?: TurnUsage; apiDurationMs?: number }> | null;
  /** Passive exact foreground observation. Query+turn+UUID fence late native
   * writes/receipts; enqueue and startup never stand in for transport receipt. */
  nativePromptObservation?: {
    query: Query;
    turn: Deferred<{ stopReason: StopReason; usage?: TurnUsage; apiDurationMs?: number }>;
    uuid: string;
    callback?: (stage: NativePromptStage) => void;
    outputCallback?: (kind: NativePromptOutputKind, receivedAtMs?: number) => void;
    seen: Set<NativePromptStage>;
    seenOutput: Set<NativePromptOutputKind>;
    assistantIds: Set<string>;
    stream: { id: string; blocks: Map<number, "text" | "tool"> } | null;
  };
  usageLedger: TurnUsageLedger;
  usageOwnerTurnId?: string;
  pendingUsageTurnId?: string;
  usageTurnIds: Map<string, string>;
  /** UUIDs placed on the user messages covered by `turn` (the original send
   * and any mid-turn steers). Claude 0.3.265+ echoes these on reply/result
   * frames, which distinguishes our queued send from an autonomous result. */
  readonly turnMessageUuids: Set<string>;
  readonly pendingSteers: Map<string, Deferred<SteerOutcome> & {
    completionTimer?: ReturnType<typeof setTimeout>;
  }>;
  queryCapabilities: Set<string>;
  cancelOperation: Promise<void> | null;
  /** Resolves only after prompt() has run its turn teardown. Control requests
   * that require a truly idle persistent query wait on this seam rather than
   * relying on promise-reaction ordering around the result deferred. */
  turnIdle: Deferred<void> | null;
  /** Serializes the idle interrupt used to cancel a one-shot wake-up with the
   * next prompt, so the control request can never hit an unrelated turn. */
  scheduledWakeupStop: Promise<void> | null;
  /** Lets the live query read a Send now message during a command. */
  sendNow: ClaudeSendNow | null;
  /** Timer that detaches only the live query after a bounded idle period. */
  idleTeardownTimer: ReturnType<typeof setTimeout> | null;
  /** Start of the current uninterrupted eligible-idle interval. */
  idleSince: number | null;
  lastNetwork?: SessionNetwork;
  /** prompt() calls admitted but not fully unwound, including boundary waits. */
  pendingPromptCalls: number;
  /** Locally queued turnless runs (currently /compact) awaiting a result. */
  turnlessRunsPending: number;
  /** UUIDs for those turnless inputs. Kept beside the count so result
   * correlation can ignore an earlier autonomous result while old producers
   * with no correlation fields retain the count-based fallback. */
  readonly turnlessMessageUuids: Set<string>;
  /** Provider-originated work running without a local prompt() deferred. */
  providerRunActive: boolean;
  /** It asks before each step for now. `before`: what ran on its own when that began. */
  eachStep?: { before: Set<string> };
  /** Permission resolvers from canUseTool, keyed by permissionId. */
  readonly pendingPermissions: Map<
    string,
    ((r: RequestPermissionResponse) => void) & { requiresExplicitApproval?: boolean }
  >;
  /** Blocking user-input questions (AskUserQuestion), keyed by questionId. A
   *  question may be raised by canUseTool (B, the demonstrable path) and/or
   *  onUserDialog (A, speculative); both channel-resolvers park here and settle
   *  together. */
  readonly pendingQuestions: Map<string, PendingQuestion>;
  /** Native MCP elicitation callbacks parked on the same question UI. */
  readonly pendingElicitations: Map<string, PendingElicitation>;
  /** toolUseID → questionId, so the two channels dedupe onto ONE question. */
  readonly questionByToolUse: Map<string, string>;
  /** Cancels the whole query (dispose / hard abort). */
  abort: AbortController;
  /** Set by cancel() so the settled turn maps to `cancelled`, and by
   *  teardown so an in-flight turn ends silently. Reset per turn. */
  cancelRequested: boolean;
  /** Monotonic count of cancels on this session. prompt() captures it in its
   *  SYNCHRONOUS prologue and uses it to decide whether the flag above is a
   *  stale leftover (clear it) or a Stop for the turn it was just handed (keep
   *  it). The per-turn reset alone couldn't tell those apart, so a Stop landing
   *  while prompt() waited on the previous turn's teardown seam was erased and
   *  the new turn streamed to completion. */
  cancelSeq: number;
  disposed: boolean;
  /** Set when a creation-only option (browser flag, CLAUDE_MAX_TURNS, or the
   *  "max" effort tier) changes — the live SDK query can't express those,
   *  so the NEXT prompt() recreates the query (with resume) to pick up the
   *  staged env. Deferred to prompt() rather than torn down eagerly so it never
   *  races a concurrent prompt() nor interrupts an in-flight turn. */
  pendingRestart: boolean;
  /** A Local connection change moved this conversation's config root while a
   *  process was still writing it. The copy runs before the next query. */
  pendingHistoryCarry?: { from: string; to: string };
  /** Whether the LIVE query was built with `allowDangerouslySkipPermissions`
   *  (i.e. created in "bypass"). That flag is a CREATION-only Option required
   *  for `bypassPermissions` to take effect, so a query built without it can't
   *  truly bypass even after a live setPermissionMode("bypassPermissions").
   *  Crossing the bypass boundary in either direction requires a new query. */
  queryAllowsBypass: boolean;
  /** The person chose Bypass in the middle of a turn and stayed in it. Claude
   *  itself can't enter it there, so until the next query a hook says yes. */
  bypassHolds?: boolean;
  /** Claude refused that Bypass while it was planning. It plans on until Bypass holds. */
  plansOn?: boolean;
  /** When the person approved a plan. The window then sets the mode from before Plan, as part of that yes. */
  planApprovedAt?: number;
  /** Skill names reported by the most recent `system/init` (or a mid-session
   *  `reloadSkills()` refresh). The SDK returns skills + commands in ONE merged
   *  `supportedCommands()` list with no per-entry flag, but carries the skill
   *  NAME subset separately on the init message (`init.skills: string[]`), so
   *  we intersect by name to tag each emitted command as kind:"skill" vs
   *  "command". Bundled skills can be read on the control channel before init. */
  skillNames: Set<string>;
  commandRevision: number;
  commandsReadyQuery: Query | null;
  commandDiscovery: { query: Query; promise: Promise<void> } | null;
  skillRefresh: { query: Query; promise: Promise<Set<string> | null> } | null;
  queryAccountConnectorsEnabled: boolean;
  queryConnectorMembership: ClaudeConnectorMembershipReader | undefined;
}

const SDK_SESSION_FILE = "claude-sdk.json";

/** Another server's fault says nothing about Anthropic's own service. Claude's
 * settings file can choose that server unseen, but its words name what to check. */
function anthropicServes(message: string, env?: Record<string, string>): boolean {
  if (/\bif it persists, check (?!https:\/\/status\.(?:claude|anthropic)\.com\b)/i.test(message)) return false;
  const base = (env?.ANTHROPIC_BASE_URL ?? process.env.ANTHROPIC_BASE_URL)?.trim();
  return !base || /^https:\/\/api\.anthropic\.com\/?$/i.test(base);
}

function normalizeClaudeError(error: unknown, env?: Record<string, string>) {
  const native = normalizeProviderError("claude", error);
  const route = claudeRoute(env);
  const { limitResetsAt } = (error ?? {}) as { limitResetsAt?: number };
  const normalized = { ...native, limitResetsAt, ...(!route && anthropicServes(native.message, env) ? {} : { outage: undefined }) };
  if (!route) return normalized;
  const detail = `${error instanceof Error ? error.name : ""} ${normalized.code ?? ""} ${normalized.message}`;
  const credentials = normalized.category === "cloud-credentials-unavailable" ||
    (route === "bedrock" ? isBedrockCredentialError(detail) : isVertexCredentialError(detail));
  // Claude tags Google's 403 as a failed sign-in, but a new sign-in changes nothing.
  const refused = route === "vertex" && normalized.category === "auth-required" && isVertexAccessError(detail);
  // The provider's HTTP body may omit its own name. Keep the route with the
  // failure so persisted history still offers the correct repair.
  return {
    ...normalized,
    category: refused ? "protocol-error" as const : credentials ? "auth-required" as const : normalized.category,
    message: `${CLAUDE_ROUTE_NAMES[route]}: ${normalized.message}`,
  };
}

export class ClaudeSdkAdapter implements AgentAdapter {
  readonly agentId = "claude";
  readonly capabilityPorts = {
    sessionTools: {
      list: ({ sessionId }) => this.readSessionTools(sessionId),
      inventory: ({ sessionId }) => this.readSessionTools(sessionId, true),
    },
    extensions: {
      list: async (opts) => {
        if (opts.executionBoundary) return this.discoverExtensions(opts);
        if (opts.category !== "apps" && opts.category !== "mcp") return null;
        const state = [...this.sessions.values()]
          .reverse()
          .find(
            (session) =>
              session.query &&
              (opts.scope === "user" ||
                personalRepoRoot(session.cwd) === personalRepoRoot(opts.cwd)),
          );
        const query = state?.query ?? null;
        const result = await readClaudeConnectors(
          query,
          opts.category,
          state?.queryConnectorMembership,
        );
        if (state && (this.sessions.get(state.zerosSessionId) !== state || state.query !== query))
          throw new Error("The chat connection changed. Refresh to retry.");
        if (state) result.identity = state.zerosSessionId;
        return result;
      },
    },
    browser: { nativeSession: true },
    backgroundWork: {
      promptAdmission: ({ sessionId, browserEnabled, modeId }) => {
        const state = this.sessions.get(sessionId);
        // Admission may only wait on work the user can see and stop.
        if (!state?.translator.hasActiveWork && !(modeId && state?.query && this.agentRuns(state))) return;
        return state.pendingRestart || this.queryModeRequiresRestart(state, modeId ? normalizeModeId(modeId) ?? undefined : undefined) || state.pendingHistoryCarry ||
          state.browserUse !== browserEnabled || !state.query || state.input.closed
          ? "restart" : "reuse";
      },
    },
    eachStep: {
      begin: async ({ sessionId }) => {
        const state = this.mustState(sessionId);
        state.eachStep = { before: new Set(state.translator.runningWork().keys()) };
        // After a plan's yes Claude goes back to the mode it planned from, and that has to ask too.
        if (state.permissionMode !== "plan" || !state.query) return;
        await this.setMode({ sessionId, modeId: "default" });
        await this.setMode({ sessionId, modeId: "plan" });
      },
      end: ({ sessionId }) => {
        const state = this.sessions.get(sessionId);
        if (state) state.eachStep = undefined;
      },
      since: ({ sessionId }) => {
        const state = this.sessions.get(sessionId);
        if (!state) return { running: false, work: "none" };
        const began = state.query ? [...state.translator.runningWork()].filter(([id]) => !state.eachStep?.before.has(id)) : [];
        return { running: this.agentRuns(state), work: began.some(([, kind]) => kind === "agent") ? "agent" : began.length ? "command" : "none" };
      },
    },
    runtimeConfiguration: {
      updateCredentials: (opts) => this.updateCredentials(opts),
    },
    configuration: {
      readProvenance: async (opts) =>
        configurationProvenanceFor("claude", {
          protectedTerritory: Boolean(opts.territory),
          suppressUnsafeSources: false,
          nativeSettingSources: claudeSettingSources(opts.executionBoundary, Boolean(this.ctx.hostSandboxDenied)),
        }),
    },
  } satisfies AgentCapabilityPorts;
  /** Claude's Agent SDK exposes a native `systemPrompt` append channel. Using
   * it keeps the territory rule out of user speech and reapplies it after
   * compaction, idle recreation, and resume. */
  readonly nativeSystemInstruction = true;
  /** Steering sends Zeros' leading blocks as their own synthetic message. */
  readonly acceptsGatewayPrefixLength = true;

  private readonly ctx: AgentAdapterContext;
  private readonly sessions = new Map<string, SdkSession>();
  private readonly providerLogs = new Map<string, (message: string) => void>();
  private readonly permissionModeRevisions = new WeakMap<SdkSession, number>();
  private readonly queryPlugins = new WeakMap<Query, SessionToolGroup>();

  private async readSessionTools(
    sessionId: string,
    includeInventory = false,
  ): Promise<SessionToolsInventorySnapshot> {
    const state = this.sessions.get(sessionId);
    if (!state) throw new Error("This chat session ended.");
    // Prepare the control connection without sending a prompt or rebuilding a
    // live query whose settings may have staged changes.
    if (!state.query) {
      await this.settleHistoryCarry(state);
      if (this.sessions.get(sessionId) !== state)
        throw new Error("This chat session ended.");
      if (!state.query) this.ensureQuery(state);
    }
    const query = state.query!;
    void this.emitSupportedCommands(state, true);
    try {
      const result = await readClaudeSessionTools(query, {
        accountConnectorsEnabled: state.queryAccountConnectorsEnabled,
        readConnectorMembership: state.queryConnectorMembership,
        includeInventory,
        plugins: this.queryPlugins.get(query),
        markLocalServers: claudeSettingSources(state.executionBoundary, Boolean(this.ctx.hostSandboxDenied)).includes("project"),
      });
      if (this.sessions.get(sessionId) !== state || state.query !== query)
        throw new Error("The chat connection changed. Refresh to retry.");
      // A system/init receipt may arrive during connector discovery.
      if (includeInventory && this.queryPlugins.has(query))
        result.groups = result.groups?.map((group) =>
          group.kind === "plugins" ? this.queryPlugins.get(query)! : group,
        );
      return result;
    } finally {
      if (state.query === query) this.refreshIdleTeardown(state);
    }
  }

  private async discoverExtensions(
    opts: Parameters<
      NonNullable<AgentCapabilityPorts["extensions"]>["list"]
    >[0],
  ) {
    const input = new InputQueue<SDKUserMessage>();
    const abort = new AbortController();
    const processes = new Set<ContainedClaudeProcess>();
    let query: Query | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const cli = resolveClaudeCli({ override: opts.cliBinary, pathValue: opts.env?.PATH });
      if (!cli.path) throw new Error("Claude runtime unavailable");
      query = this.queryFn({
        prompt: input,
        options: {
          cwd: opts.cwd,
          env: stripEngineAuthorityEnv({ ...(opts.env ?? {}) }),
          pathToClaudeCodeExecutable: cli.path,
          abortController: abort,
          persistSession: false,
          tools: [],
          permissionMode: "dontAsk",
          settingSources:
            opts.scope === "user" ? ["user"] : ["user", "project", "local"],
          settings: { disableAllHooks: true },
          settingsDelivery: isPinnedClaudeRuntime(cli.source) ? "initialize" : "argv",
          strictMcpConfig:
            opts.category === "skills" || opts.category === "plugins",
          spawnClaudeCodeProcess: (spawnOptions) =>
            spawnContainedClaudeProcess(
              spawnOptions,
              {
                onSpawn: (tracked) => processes.add(tracked),
                onStderr: () => {},
              },
              opts.executionBoundary!,
            ),
        },
      });
      const result = await Promise.race([
        Promise.all([
          readClaudeDiscovery(query, opts.category,
            this.connectorMembershipReaderFactory(opts.env ?? {}, abort.signal)),
          query.accountInfo().catch(() => null),
        ]).then(([inventory, account]) => {
          if (account?.email) inventory.account = { label: account.email };
          return inventory;
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            abort.abort();
            reject(new Error("Claude discovery timed out"));
          }, 15_000);
        }),
      ]);
      // A new discovery session is a new identity. A later failed lookup must
      // never revive extensions from an earlier login or policy snapshot.
      result.identity = randomUUID();
      return result;
    } finally {
      if (timer) clearTimeout(timer);
      input.end();
      abort.abort();
      try {
        query?.close();
      } catch {
        /* Already closed. */
      }
      await Promise.all(
        [...processes].map((process) =>
          terminateContainedClaudeProcess(process),
        ),
      );
    }
  }
  /** ADAPTER-LEVEL index of parked questions: questionId → the SdkSession
   *  object whose map holds it. respondToQuestion resolves through this
   *  FIRST — the session-map scan alone misses a question parked on a state
   *  object that a rebuild replaced in `sessions` (the resolvers on the
   *  orphaned object are still live and still block the old query's turn).
   *  Entries are removed in settleQuestion; the state ref pins the orphan
   *  only until its question settles. */
  private readonly questionIndex = new Map<string, SdkSession>();
  private cachedInitialize: InitializeResponse | null = null;
  private readonly modelDiscovery = new AccountModelDiscovery(
    () => this.ctx.authenticationContext?.() ?? "default",
  );
  /** Injectable so tests can drive the lifecycle with a scripted query
   *  without spawning a real `claude` process. Defaults to the SDK's. */
  private readonly queryFn: typeof query;
  private readonly oauthTokenProvider: ClaudeOAuthTokenProvider | undefined;
  private readonly connectorMembershipReaderFactory: typeof createClaudeConnectorMembershipReader;
  /** Test-only millisecond override; production always uses the bounded env. */
  private readonly idleTimeoutOverrideMs: number | undefined;

  constructor(
    ctx: AgentAdapterContext,
    opts?: {
      queryFn?: typeof query;
      idleTimeoutMs?: number;
      oauthTokenProvider?: ClaudeOAuthTokenProvider;
      connectorMembershipReaderFactory?: typeof createClaudeConnectorMembershipReader;
    },
  ) {
    this.ctx = ctx;
    this.queryFn = opts?.queryFn ?? query;
    this.idleTimeoutOverrideMs = opts?.idleTimeoutMs;
    this.connectorMembershipReaderFactory = opts?.connectorMembershipReaderFactory ?? createClaudeConnectorMembershipReader;
    const oauthAuthority = defaultMacClaudeOAuthAuthority(homedir());
    this.oauthTokenProvider =
      opts?.oauthTokenProvider ??
      (oauthAuthority
        ? ({ forceRefresh, signal }) =>
            oauthAuthority.getAccessToken({ forceRefresh, signal })
        : undefined);
  }

  // ── initialize ────────────────────────────────────────

  async initialize(): Promise<InitializeResponse> {
    if (!this.cachedInitialize) {
      this.cachedInitialize = {
        protocolVersion: 1,
        agentInfo: { name: "Claude Code", version: "sdk" },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: {
            image: true,
            audio: false,
            embeddedContext: true,
          },
          // Mid-turn steering: steer() pushes a user message into the live
          // streaming-input queue; the CLI's async command queue injects it
          // into the running loop. Drives the queued-card "Send now" action.
          steering: true,
        },
        authMethods: [
          {
            type: "terminal",
            id: "terminal",
            name: "Sign in via Terminal",
            description: "Open Terminal.app and run `claude /login`.",
          },
        ],
        // Model carried via ANTHROPIC_MODEL. `modelsDynamic` (with no models
        // yet) makes the gateway re-poll until discoverModels() fills
        // `_meta.models` from the SDK's query.supportedModels() — which needs a
        // live query, so it runs after the first prompt. The renderer's
        // cold-start floor covers the picker until then.
        _meta: {
          modelEnvVar: "ANTHROPIC_MODEL",
          modelsDynamic: true,
        },
      };
    }
    const models = this.modelDiscovery.current().models;
    if (this.cachedInitialize._meta?.models !== models) {
      const { models: _previous, ...meta } = this.cachedInitialize._meta ?? {};
      this.cachedInitialize = {
        ...this.cachedInitialize,
        _meta: { ...meta, ...(models ? { models } : {}) },
      };
    }
    return advertiseAgentCapabilities(this, this.cachedInitialize);
  }

  /** Surface Claude's live model catalog onto the cached InitializeResponse's
   *  `_meta.models` from the SDK's `query.supportedModels()`. The SDK is the
   *  source of truth for CAPABILITIES — it returns per-model effort/fast for
   *  whatever the pinned claude-code CLI knows. It does NOT name the picker's
   *  rows: `displayName` travels as advisory `label` and the renderer keeps the
   *  curated name (see AdvertisedModel.label / model-catalog.ts
   *  `overlayLiveCapabilities`), so a CLI rebrand can't rename a model
   *  mid-release. Needs a live query, so it runs once after the first prompt creates
   *  one (best-effort; the gateway re-poll then surfaces the live list to the
   *  empty composer + subsequent chats). `ultracode` is OUR setting-layer tier
   *  (xhigh + dynamic workflows) which the SDK's effort enum (capped at "max")
   *  doesn't list. Append it only when xhigh is available and the curated
   *  model enables this separate mode; xhigh alone must not give Sonnet 5.5
   *  an Ultracode control. */
  private async discoverModels(state: SdkSession): Promise<void> {
    // Capture the live query ONCE — don't re-read state.query after the await
    // (a concurrent dispose/restart could null it mid-flight). With no live
    // query there's nothing to ask yet; do NOT memoize that case so the next
    // prompt (which creates the query) retries.
    const q = state.query;
    if (!q) return Promise.resolve();
    return this.modelDiscovery.discover(state.modelState, async () => {
      const infos = await q.supportedModels();
      const models: AdvertisedModel[] = (infos ?? []).map((mi) => {
        const wire = mi.resolvedModel?.trim() || mi.value;
        const value = claudeCatalogModel(wire, state.env);
        const baseValue = value.replace(/\[1m\]$/i, "").replace(/-\d{8}$/, "");
        const curated = modelCatalogJson.families.claude.find(
          (model) => model.value.replace(/\[1m\]$/i, "") === baseValue,
        );
        const base = Array.isArray(mi.supportedEffortLevels)
          ? (mi.supportedEffortLevels as string[])
          : undefined;
        const effortLevels =
          mi.supportsEffort === false
            ? []
            : base
              ? base.includes("xhigh") && (!curated || curated.effortLevels.includes("ultracode"))
                ? [...base, "ultracode"]
                : base
              : undefined;
        return {
          // supportedModels may expose a stable selector (`opus`) plus the
          // exact wire model it currently resolves to. Capability overlays
          // must key by that canonical id; a local alias table can lag a new
          // generation and attach Opus 5 capabilities to Opus 4.8.
          value,
          // Advisory only — the curated catalog names every claude row.
          label: mi.displayName || mi.value,
          ...(effortLevels !== undefined ? { effortLevels } : {}),
          ...(typeof mi.supportsFastMode === "boolean"
            ? { supportsFast: mi.supportsFastMode }
            : {}),
        };
      });
      return models;
    });
  }

  // ── newSession / loadSession ──────────────────────────

  async newSession(opts: {
    authenticationContext?: string;
    executionId?: string;
    cwd: string;
    env?: Record<string, string>;
    cliBinary?: string;
    mcpServers?: McpServerRegistration[];
    designSkill?: boolean;
    systemInstruction?: string;
    territory?: AgentFilesystemTerritory;
    executionBoundary?: PreparedBoundary;
    browserUse?: AgentBrowserUse;
  }): Promise<{ session: NewSessionResponse; initialize: InitializeResponse }> {
    const modelState = this.modelDiscovery.capture(opts.authenticationContext);
    const initialize = await this.initialize();
    const zerosSessionId = opts.executionId ?? randomUUID();
    await ensureSessionDir(zerosSessionId);
    await writeSessionMeta(zerosSessionId, {
      agentId: this.agentId,
      cwd: opts.cwd,
      pid: process.pid,
      createdAt: Date.now(),
    });
    const state = this.makeState(zerosSessionId, opts, modelState);
    await this.checkHostSandbox(state);
    this.sessions.set(zerosSessionId, state);
    const session: NewSessionResponse = {
      executionId: zerosSessionId,
      sessionId: zerosSessionId,
      modes: {
        // Report the resolved default (from settings.json) so the permission
        // pill shows it immediately. A persisted per-chat mode overrides it via
        // the renderer's reconcile right after bind.
        currentModeId: state.permissionMode,
        availableModes: MODES,
      } as never,
    } as never;
    return { session, initialize };
  }

  async loadSession(opts: {
    authenticationContext?: string;
    executionId?: string;
    providerBinding?: import("@zeros/protocol/identities").ProviderBinding;
    sessionId?: string;
    cwd: string;
    env?: Record<string, string>;
    cliBinary?: string;
    mcpServers?: McpServerRegistration[];
    designSkill?: boolean;
    systemInstruction?: string;
    territory?: AgentFilesystemTerritory;
    executionBoundary?: PreparedBoundary;
    browserUse?: AgentBrowserUse;
  }): Promise<LoadSessionResponse> {
    const modelState = this.modelDiscovery.capture(opts.authenticationContext);
    const executionId = opts.executionId ?? opts.sessionId ?? randomUUID();
    const existing = this.sessions.get(executionId);
    if (existing) {
      const territoryChanged =
        existing.territory?.designDirectory !==
          opts.territory?.designDirectory ||
        JSON.stringify(existing.territory?.protectedDesignDirectories ?? []) !==
          JSON.stringify(opts.territory?.protectedDesignDirectories ?? []) ||
        JSON.stringify(
          existing.territory?.writeCapabilities.deniedPaths ?? [],
        ) !==
          JSON.stringify(opts.territory?.writeCapabilities.deniedPaths ?? []);
      const instructionChanged =
        existing.systemInstruction !== opts.systemInstruction || existing.designSkill !== opts.designSkill;
      const boundaryChanged =
        existing.executionBoundary !== opts.executionBoundary;
      if (
        territoryChanged ||
        instructionChanged ||
        boundaryChanged ||
        existing.modelState !== modelState
      ) {
        // Authority is creation-time state. Never retarget a live query that
        // may own scheduled/background work under the old execution scope.
        this.sessions.delete(executionId);
        await this.teardown(existing);
      } else {
        existing.cwd = opts.cwd;
        existing.env = opts.env;
        existing.cliBinary = opts.cliBinary?.trim() || undefined;
        existing.mcpServers = opts.mcpServers;
        existing.territory = opts.territory;
        existing.executionBoundary = opts.executionBoundary;
        existing.systemInstruction = opts.systemInstruction;
        const browserUse = opts.browserUse?.kind === "claude-agent-sdk";
        if (existing.browserUse !== browserUse && existing.query) {
          // Chrome/no-Chrome are subprocess flags, not live SDK settings. Keep an
          // in-flight turn intact and resume-rebuild at the next prompt boundary.
          existing.pendingRestart = true;
        }
        existing.browserUse = browserUse;
        await this.checkHostSandbox(existing);
        this.refreshIdleTeardown(existing);
        return loadResponseWithModes(existing.permissionMode, false);
      }
    }
    await ensureSessionDir(executionId);
    const state = this.makeState(executionId, opts, modelState);
    await this.checkHostSandbox(state);
    // Re-attach the SDK session id so the next prompt resumes the real
    // conversation (the renderer hydrates the transcript from its own
    // SQLite — we never re-replay Claude's JSONL). Survives engine restart.
    if (opts.providerBinding?.kind === "native") {
      state.claudeSessionId = opts.providerBinding.resumeId;
      state.legacySessionId = opts.providerBinding.legacySessionId ?? null;
    } else {
      const legacyLocator =
        opts.providerBinding?.legacySessionId ??
        opts.providerBinding?.resumeId ??
        opts.sessionId;
      state.legacySessionId = legacyLocator ?? null;
      state.claudeSessionId = legacyLocator
        ? await this.readClaudeSessionId(legacyLocator)
        : null;
    }
    if (state.claudeSessionId) {
      await this.persistClaudeSessionId(executionId, state.claudeSessionId);
    }
    this.sessions.set(executionId, state);
    // Re-advertise modes on resume. Without this the renderer's permission
    // pill falls back to its generic local ids (full/auto-edit/ask/plan-only)
    // for a resumed chat, and "Full Access" wouldn't route to bypass.
    // No persisted Claude session id → the next prompt starts a FRESH
    // conversation (nothing to `--resume`), so the first-turn preamble isn't in
    // any history; tell the gateway to re-inject it (resumedFresh).
    return {
      ...loadResponseWithModes(
        state.permissionMode,
        state.claudeSessionId == null,
      ),
      executionId,
      ...(state.claudeSessionId
        ? {
            providerBinding: providerBindingForResume(
              "claude",
              state.claudeSessionId,
              state.legacySessionId
                ? { legacySessionId: state.legacySessionId }
                : {},
            ),
          }
        : {}),
    };
  }

  async listSessions(): Promise<ListSessionsResponse> {
    return { sessions: [] };
  }

  private makeState(
    zerosSessionId: string,
    opts: {
      cwd: string;
      env?: Record<string, string>;
      cliBinary?: string;
      mcpServers?: McpServerRegistration[];
      designSkill?: boolean;
      systemInstruction?: string;
      territory?: AgentFilesystemTerritory;
      executionBoundary?: PreparedBoundary;
      browserUse?: AgentBrowserUse;
    },
    modelState: AccountModelState,
  ): SdkSession {
    return {
      modelState,
      zerosSessionId,
      cwd: opts.cwd,
      env: opts.env,
      cliBinary: opts.cliBinary?.trim() || undefined,
      mcpServers: opts.mcpServers,
      territory: opts.territory,
      executionBoundary: opts.executionBoundary,
      designSkill: opts.designSkill,
      systemInstruction: opts.systemInstruction,
      browserUse: opts.browserUse?.kind === "claude-agent-sdk",
      // Fresh chat → honour the user's configured default mode (settings.json
      // hierarchy); a persisted per-chat mode overrides via reconcile.
      permissionMode: (opts.env?.ZEROS_PERMISSION_MODE ? defaultModeTokenToClaudeMode(opts.env.ZEROS_PERMISSION_MODE) : null) ??
        resolveDefaultPermissionMode(opts.cwd),
      claudeSessionId: null,
      // Protocol-v8 builds persisted chats.session_id and can only reopen a
      // Claude session directory by this Zeros locator. Keep it as the
      // downgrade mirror while the durable binding itself uses Claude's native
      // session id once the init event arrives.
      legacySessionId: zerosSessionId,
      query: null,
      contextUsageRevision: 0,
      input: new InputQueue<SDKUserMessage>(),
      consumer: null,
      containedProcesses: new Set(),
      translator: new ClaudeStreamTranslator({
        sessionId: zerosSessionId,
        onLog: this.providerLog(zerosSessionId),
        emit: (n) => {
          const state = this.sessions.get(zerosSessionId);
          if (n.update.sessionUpdate === "model_fallback") {
            n = { ...n, update: { ...n.update, toModel: claudeCatalogModel(n.update.toModel, state?.env),
              ...(n.update.fromModel ? { fromModel: claudeCatalogModel(n.update.fromModel, state?.env) } : {}) } };
          }
          const update = n.update;
          if (state && update.sessionUpdate === "model_fallback") {
            if (this.stopUnexpectedExactModel(state, update.toModel)) {
              this.ctx.emit.onSessionUpdate(this.agentId, n);
              return;
            }
          }
          if (state && update.sessionUpdate === "model_fallback" && update.scope === "session" && !update.parentToolId &&
              !isCuratedModel(this.agentId, update.toModel)) {
            // Only curated models become the chat's model. This response used
            // the provider's fallback; reassert the user's choice before the
            // next send and narrate the fallback as response-local.
            const selected = state.model ?? state.env?.ANTHROPIC_MODEL?.trim();
            if (selected && selected !== update.toModel) state.pendingModelReapply = { model: selected };
            const message = `Claude switched models (${update.reason}): ${update.fromModel ?? "default"} → ${update.toModel}`;
            this.providerLog(zerosSessionId)(message);
            this.ctx.emit.onSessionUpdate(this.agentId, { ...n,
              update: { ...update, scope: "local", ...(update.reason === "refusal" ? {} : { display: "quiet" }) } });
            return;
          }
          if (state && update.sessionUpdate === "model_fallback" && update.scope === "session" && !update.parentToolId) {
            const adopted = state.modelSelection.adopt(update.toModel, update.fromModel, update.turnStartedAt);
            if (adopted) {
              // The SDK already made this session fallback persistent. Mirror
              // it in recreation options before the next queued send starts.
              state.model = adopted.model;
              state.env = { ...state.env, ANTHROPIC_MODEL: adopted.model };
              state.translator.armFallbackDetection(adopted.model, false);
              state.pendingModelReapply = null;
              this.ctx.emit.onSessionUpdate(this.agentId, { sessionId: zerosSessionId, update: adopted });
            } else if (state.model && state.model !== update.toModel) {
              // A late native fallback can overwrite the SDK's sticky model
              // after a newer manual control already succeeded. Reassert the
              // user's choice before dispatching any more input.
              state.pendingModelReapply = { model: state.model };
            }
          }
          if (state?.sendNow?.holds(n)) return;
          this.ctx.emit.onSessionUpdate(this.agentId, n);
        },
        // Token-by-token live streaming: render text/thinking from
        // `stream_event` deltas (see includePartialMessages below) and skip
        // the matching full blocks of the final assistant message.
        streamPartials: true,
        // Streamed tool arguments feed engine-local observers (Design drafts).
        onToolInput: (event) => this.ctx.emit.onToolInput?.(this.agentId, zerosSessionId, event),
        onUnknown: () => {
          /* benign — the SDK emits many message subtypes we don't render */
        },
      }),
      firstToken: new FirstTokenLatency("claude-sdk"),
      modelSelection: new FallbackModelSelection(opts.env?.ANTHROPIC_MODEL?.trim() || null),
      pendingModelReapply: null,
      pendingModelControlStop: null,
      sawFirstTurnOutput: false,
      sawFirstContent: false,
      turn: null,
      usageLedger: new TurnUsageLedger((turnId, usage) => this.ctx.emit.onSessionUpdate(this.agentId, {
        sessionId: zerosSessionId, update: { sessionUpdate: "turn_usage_update", turnId, usage },
      })),
      usageTurnIds: new Map(),
      turnMessageUuids: new Set(),
      pendingSteers: new Map(),
      queryCapabilities: new Set(),
      cancelOperation: null,
      turnIdle: null,
      scheduledWakeupStop: null,
      sendNow: null,
      idleTeardownTimer: null,
      idleSince: null,
      pendingPromptCalls: 0,
      turnlessRunsPending: 0,
      turnlessMessageUuids: new Set(),
      providerRunActive: false,
      pendingPermissions: new Map(),
      pendingQuestions: new Map(),
      pendingElicitations: new Map(),
      questionByToolUse: new Map(),
      abort: new AbortController(),
      cancelRequested: false,
      cancelSeq: 0,
      disposed: false,
      pendingRestart: false,
      queryAllowsBypass: false,
      skillNames: new Set(),
      commandRevision: 0,
      commandsReadyQuery: null,
      commandDiscovery: null,
      skillRefresh: null,
      queryAccountConnectorsEnabled: false,
      queryConnectorMembership: undefined,
    };
  }

  private idleTimeoutMs(state: SdkSession): number {
    if (
      typeof this.idleTimeoutOverrideMs === "number" &&
      Number.isFinite(this.idleTimeoutOverrideMs) &&
      this.idleTimeoutOverrideMs >= 0
    ) {
      return this.idleTimeoutOverrideMs;
    }
    const minutes = Number(state.env?.[CLAUDE_IDLE_TIMEOUT_ENV_VAR]);
    const boundedMinutes = ALLOWED_CLAUDE_IDLE_TIMEOUT_MINUTES.has(minutes)
      ? minutes
      : DEFAULT_CLAUDE_IDLE_TIMEOUT_MINUTES;
    return boundedMinutes * 60_000;
  }

  private clearIdleTeardown(state: SdkSession): void {
    if (state.idleTeardownTimer !== null) clearTimeout(state.idleTeardownTimer);
    state.idleTeardownTimer = null;
  }

  private markSessionBusy(state: SdkSession): void {
    this.clearIdleTeardown(state);
    state.idleSince = null;
  }

  /** Rechecked both when arming and when the callback fires. In particular,
   * wake-ups, queued input, provider-owned work, and approval/question gates
   * keep the process alive. A conversation needs a resumable SDK id; an empty
   * control connection opened by Tools can be discarded without losing input. */
  private canDetachIdleQuery(state: SdkSession, reservedPrompts = 0): boolean {
    return Boolean(
      !state.disposed &&
      state.query &&
      !state.input.closed &&
      (state.claudeSessionId || !state.sawFirstTurnOutput) &&
      !this.agentRuns(state, reservedPrompts) &&
      state.scheduledWakeupStop === null &&
      state.pendingPermissions.size === 0 &&
      state.pendingQuestions.size === 0 &&
      !state.translator.hasProcessWork,
    );
  }

  /** A turn, a run that Claude began by itself, or a message on its way to either. */
  private agentRuns(state: SdkSession, reservedPrompts = 0): boolean {
    return state.turn !== null || state.turnIdle !== null || state.pendingPromptCalls !== reservedPrompts ||
      state.turnlessRunsPending !== 0 || state.providerRunActive || state.input.pendingCount !== 0 ||
      state.pendingSteers.size !== 0 || !!state.cancelOperation;
  }

  private refreshIdleTeardown(state: SdkSession): void {
    this.clearIdleTeardown(state);
    if (!this.canDetachIdleQuery(state)) {
      state.idleSince = null;
      return;
    }
    if (state.idleSince == null) state.idleSince = Date.now();
    const remaining = Math.max(
      0,
      state.idleSince + this.idleTimeoutMs(state) - Date.now(),
    );
    const timer = setTimeout(() => {
      if (state.idleTeardownTimer !== timer) return;
      state.idleTeardownTimer = null;
      if (!this.canDetachIdleQuery(state)) {
        state.idleSince = null;
        this.refreshIdleTeardown(state);
        return;
      }
      const deadline =
        (state.idleSince ?? Date.now()) + this.idleTimeoutMs(state);
      if (Date.now() < deadline) {
        this.refreshIdleTeardown(state);
        return;
      }
      this.detachIdleQuery(state);
    }, remaining);
    state.idleTeardownTimer = timer;
  }

  /** End only the resumable live query. The SdkSession, translator, SDK
   * session id, and on-disk metadata remain intact for ensureQuery() to lazily
   * resume on the next turn. Null the generation slot before abort/close so a
   * stale consumer can never clobber a concurrently-created replacement. */
  private detachIdleQuery(state: SdkSession): void {
    const q = state.query;
    if (!q) return;
    this.clearIdleTeardown(state);
    state.idleSince = null;
    state.query = null;
    this.finishPendingSteers(state, "interrupted");
    state.translator.endActivity();
    this.clearCommandDiscovery(state);
    state.consumer = null;
    state.queryAllowsBypass = false;
    state.input.end();
    try {
      state.abort.abort();
    } catch {
      /* already aborted */
    }
    try {
      q.close();
    } catch {
      /* already closed */
    }
    const retiringProcesses = [...state.containedProcesses];
    void this.terminateContainedProcesses(state, retiringProcesses).catch(
      (error) => {
        console.error(
          `[agents] claude-sdk idle process cleanup failed for ${state.zerosSessionId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    );
    console.info(
      `[claude-sdk] released idle query for ${state.zerosSessionId}`,
    );
  }

  // ── prompt ────────────────────────────────────────────

  async prompt(opts: {
    sessionId: string;
    turnId?: string;
    prompt: ContentBlock[];
    onNativePromptStage?: (stage: NativePromptStage) => void;
    onNativeOutput?: (kind: NativePromptOutputKind, receivedAtMs?: number) => void;
  }): Promise<{ stopReason: StopReason; response: PromptResponse }> {
    let state = this.mustState(opts.sessionId);
    if (state.exactModelFailure) throw state.exactModelFailure;
    if (state.turn || state.pendingModelControlStop) {
      throw new AgentFailureError({
        kind: "protocol-error",
        message: "a prompt is already in flight for this session",
        stage: "prompt",
        agentId: this.agentId,
      });
    }
    // Captured before the first await: from here on, a cancel belongs to THIS
    // turn (the engine has already accepted it), so the stale-flag reset below
    // must not erase it. See cancelSeq.
    const entryState = state;
    const entryCancelSeq = state.cancelSeq;
    let reservedState = state;
    reservedState.pendingPromptCalls += 1;
    this.markSessionBusy(reservedState);
    const transferPromptReservation = (next: SdkSession) => {
      if (next === reservedState) return;
      reservedState.pendingPromptCalls = Math.max(
        0,
        reservedState.pendingPromptCalls - 1,
      );
      this.refreshIdleTeardown(reservedState);
      reservedState = next;
      reservedState.pendingPromptCalls += 1;
      this.markSessionBusy(reservedState);
    };
    try {
      if (state.cancelOperation) await state.cancelOperation;
      // The consumer clears `turn` immediately before settling its result, but
      // prompt() may still be unwinding. Serialize on the explicit teardown
      // seam so a control action cannot observe that transient half-idle state.
      const previousTurnIdle = state.turnIdle;
      if (previousTurnIdle) {
        await previousTurnIdle.promise;
        state = this.mustState(opts.sessionId);
        transferPromptReservation(state);
        if (state.turn) {
          throw new AgentFailureError({
            kind: "protocol-error",
            message: "a prompt is already in flight for this session",
            stage: "prompt",
            agentId: this.agentId,
          });
        }
      }
      // A scheduled-wakeup stop must issue its interrupt while the persistent
      // query is genuinely idle. A queued prompt that arrives at the previous
      // turn boundary waits here until that control request has settled.
      const pendingWakeupStop = state.scheduledWakeupStop;
      if (pendingWakeupStop) {
        await pendingWakeupStop.catch(() => undefined);
        state = this.mustState(opts.sessionId);
        transferPromptReservation(state);
        if (state.turn) {
          throw new AgentFailureError({
            kind: "protocol-error",
            message: "a prompt is already in flight for this session",
            stage: "prompt",
            agentId: this.agentId,
          });
        }
      }
      // A connection change that landed during the previous turn moves the
      // conversation now: that turn is over, so retire its process and copy
      // the finished history before the new query resumes it.
      if (state.pendingHistoryCarry) {
        if (state.query) this.detachIdleQuery(state);
        await this.settleHistoryCarry(state);
        state = this.mustState(opts.sessionId);
        transferPromptReservation(state);
        if (state.turn) {
          throw new AgentFailureError({
            kind: "protocol-error",
            message: "a prompt is already in flight for this session",
            stage: "prompt",
            agentId: this.agentId,
          });
        }
      }
      // Keep a Stop recorded while this send waited on teardown. It owns the
      // not-yet-dispatched prompt as well: return cancelled before opening a
      // query or pushing input. A later user send captures the newer sequence
      // and can reuse the still-live session normally.
      state.cancelRequested =
        state === entryState && state.cancelSeq !== entryCancelSeq;
      if (state.cancelRequested) {
        return {
          stopReason: "cancelled",
          response: { stopReason: "cancelled" } as PromptResponse,
        };
      }
      const network = readSessionNetwork();
      if (state.claudeSessionId && networkChanged(state.lastNetwork, network) && this.canDetachIdleQuery(state, 1))
        this.detachIdleQuery(state);
      this.ensureQuery(state);

      const review = opts.prompt.length === 1 && opts.prompt[0]?.type === "text" && opts.prompt[0].text.trim() === "/review"
        ? state.env?.ZEROS_REVIEW_MODEL?.trim() : undefined;
      if (review?.startsWith("claude-")) {
        state.pendingModelReapply = { model: review };
        state.reviewModelActive = true;
        await this.applyReviewFlags(state, true);
      } else if (state.reviewModelActive) {
        const previous = state.model ?? state.env?.ANTHROPIC_MODEL?.trim();
        if (previous) state.pendingModelReapply = { model: previous };
        else if (state.query) await this.setQueryModelWithinDeadline(state.query);
        state.reviewModelActive = false;
        await this.applyReviewFlags(state, false);
      }

      while (state.pendingModelReapply && state.query) {
        const pending = state.pendingModelReapply;
        const query = state.query;
        const stopped = createDeferred<void>();
        const stopControl = () => stopped.resolve();
        state.pendingModelControlStop = stopControl;
        try {
          await Promise.race([this.setQueryModelWithinDeadline(query, claudeSdkModel(pending.model, state.env)), stopped.promise]);
        } catch (error) {
          if (!state.cancelRequested && !state.disposed)
            throw providerErrorFailure("claude", normalizeClaudeError(error, state.env), "prompt");
        } finally {
          if (state.pendingModelControlStop === stopControl) state.pendingModelControlStop = null;
        }
        if (state.cancelRequested || state.disposed || state.cancelSeq !== entryCancelSeq) {
          return { stopReason: "cancelled", response: { stopReason: "cancelled" } as PromptResponse };
        }
        if (state.query !== query) {
          this.ensureQuery(state);
        } else if (state.pendingModelReapply === pending) {
          state.pendingModelReapply = null;
        }
      }

      const turn = createDeferred<{
        stopReason: StopReason;
        usage?: TurnUsage;
        apiDurationMs?: number;
      }>();
      const turnIdle = createDeferred<void>();
      state.turn = turn;
      const userMessageUuid = randomUUID();
      state.turnMessageUuids.clear();
      state.turnMessageUuids.add(userMessageUuid);
      state.nativePromptObservation = (opts.onNativePromptStage || opts.onNativeOutput) && state.query ? {
        query: state.query, turn, uuid: userMessageUuid,
        ...(opts.onNativePromptStage ? { callback: opts.onNativePromptStage } : {}),
        ...(opts.onNativeOutput ? { outputCallback: opts.onNativeOutput } : {}),
        seen: new Set(), seenOutput: new Set(), assistantIds: new Set(), stream: null,
      } : undefined;
      state.pendingUsageTurnId = opts.turnId;
      if (opts.turnId) {
        state.usageTurnIds.set(userMessageUuid, opts.turnId);
        if (state.usageTurnIds.size > 512) state.usageTurnIds.delete(state.usageTurnIds.keys().next().value!);
      }
      state.turnIdle = turnIdle;
      try {
        state.modelSelection.beginTurn();
        state.translator.beginTurn(state.modelSelection.startedAt);
        // Clock starts where the prompt leaves us, so the number that lands in
        // the log is the provider's wait and not our queueing above it.
        state.firstToken.beginTurn();
        state.input.push({
          type: "user",
          message: { role: "user", content: this.buildContent(opts.prompt) },
          parent_tool_use_id: null,
          uuid: userMessageUuid,
        } as SDKUserMessage);
        const { stopReason, usage, apiDurationMs } = await turn.promise;
        if (network && stopReason === "end_turn") state.lastNetwork = network;
        // Prefer the session's configured model. Claude's perModel list is
        // sorted priciest-first for the usage popover and can lead with an
        // expensive subagent/fallback instead of the foreground turn model.
        const effectiveModel =
          (state.reviewModelActive ? review : undefined) || state.model ||
          usage?.perModel?.find((entry) => entry.model)?.model ||
          undefined;
        // (The context-gauge usage refresh fires in runConsumer on every
        // `result` — including turnless runs like compactContext's /compact —
        // so there's nothing to emit here.)
        // stopReason ALWAYS rides inside the response: the gateway returns only
        // the inner response (discarding the outer field), so the old
        // usage-gated `{}` shape dropped the stop reason whenever the
        // translator had no usage — e.g. a clean cancel resolve persisted as a
        // "completed" turn row instead of "cancelled".
        return {
          stopReason,
          response: {
            stopReason,
            ...(effectiveModel ? { effectiveModel } : {}),
            ...(usage ? { usage } : {}),
            ...(apiDurationMs ? { apiDurationMs } : {}),
          } as PromptResponse,
        };
      } finally {
        if (state.nativePromptObservation?.turn === turn) state.nativePromptObservation = undefined;
        // A turn that produced nothing (error, cancel) must not hand its
        // pending measurement to whichever turn runs next.
        state.firstToken.endTurn();
        if (state.turn === turn) {
          state.turn = null;
          state.turnMessageUuids.clear();
        }
        if (state.turnIdle === turnIdle) state.turnIdle = null;
        turnIdle.resolve();
      }
    } finally {
      reservedState.pendingPromptCalls = Math.max(
        0,
        reservedState.pendingPromptCalls - 1,
      );
      this.refreshIdleTeardown(reservedState);
    }
  }

  /** Chrome enablement is a query-generation flag. Reconcile it immediately
   * before dispatch so a session created before the Settings broadcast but not
   * yet bound to a durable Claude conversation cannot launch its first query
   * with the stale inverse flag. Live queries restart only at the next safe
   * prompt boundary; the renderer separately close/resumes already-bound idle
   * conversations when the setting changes. */
  updateBrowserUse(opts: {
    sessionId: string;
    browserUse?: AgentBrowserUse;
  }): void {
    const state = this.mustState(opts.sessionId);
    const browserUse = opts.browserUse?.kind === "claude-agent-sdk";
    if (state.browserUse === browserUse) return;
    state.browserUse = browserUse;
    if (state.query) state.pendingRestart = true;
  }

  /** Lazily (re)create the persistent query. resume is set ONLY when we
   *  already know the SDK session id (never on a truly first turn — that
   *  would trigger "No conversation found with session ID").
   *
   *  pendingRestart forces a recreate even when a query is alive: a
   *  restart-only knob (CLAUDE_MAX_TURNS / "max" effort) changed and can't be
   *  applied live, so we rebuild HERE — race-free, because prompt() is
   *  single-flight (its state.turn guard). The bounded idle releaser is safe
   *  for the same reason: prompt() synchronously cancels its timer, and the
   *  callback nulls the old query generation before abort/close. */
  private ensureQuery(state: SdkSession): void {
    if (state.query && !state.input.closed && !state.pendingRestart && !this.queryModeRequiresRestart(state)) return;
    this.clearIdleTeardown(state);
    state.idleSince = null;
    // Wind down an alive query we're replacing for a restart-only change.
    // runConsumer's `catch`/`finally` are generation-guarded (they act only
    // while state.query is still THEIR query), so the old loop can neither
    // clobber the query installed below nor settle a turn that isn't its own.
    if (state.query && !state.input.closed) {
      state.input.end();
      try {
        state.abort.abort();
      } catch {
        /* no-op */
      }
    }
    state.pendingRestart = false;
    state.lastNetwork = undefined;
    this.finishPendingSteers(state, "interrupted");
    state.queryCapabilities.clear();
    state.turnlessRunsPending = 0;
    state.turnlessMessageUuids.clear();
    state.providerRunActive = false;
    // A fresh query re-pays every once-per-process cost (CLI spawn, MCP and
    // hook wiring, prompt-cache write), so the first turn on it is cold again
    // — an idle teardown mid-conversation is exactly the case where that
    // qualifier stops a normal number from reading as a regression.
    state.sawFirstTurnOutput = false;
    state.sawFirstContent = false;
    state.input = new InputQueue<SDKUserMessage>();
    state.abort = new AbortController();
    state.skillNames = new Set();
    state.commandsReadyQuery = null;
    // Query identity, not the per-turn system/init event, owns background
    // tasks, wakeups and workflow state. Reset even if startup emits no init.
    state.translator.beginProcess();
    try {
      const options = this.buildOptions(state);
      state.queryAccountConnectorsEnabled = options.strictMcpConfig !== true;
      state.queryConnectorMembership = state.queryAccountConnectorsEnabled
        ? this.connectorMembershipReaderFactory({
            ...(options.env ?? process.env),
            ...(state.executionBoundary?.providerHomePath
              ? { HOME: state.executionBoundary.providerHomePath } : {}),
          }, state.abort.signal)
        : undefined;
      state.query = this.queryFn({
        prompt: state.input,
        options,
      });
      state.pendingModelReapply = null;
      // Mirrors buildOptions' flag decision: the query just built carries
      // allowDangerouslySkipPermissions iff it was created in bypass.
      state.queryAllowsBypass = state.permissionMode === "bypass";
    } catch (err) {
      state.query = null;
      this.clearCommandDiscovery(state);
      throw err instanceof AgentFailureError ? err : providerErrorFailure(
        "claude", normalizeClaudeError(err, state.env), "prompt",
      );
    }
    state.consumer = this.runConsumer(state);
    // A live query now exists → pull the SDK's real model catalog into
    // `_meta.models` (once per process; best-effort, non-blocking).
    void this.discoverModels(state);
    // The control handshake exposes bundled commands/skills before the first
    // prompt. system/init is a streamed turn event and is too late for a cold
    // composer. Preserve the native settings policy while reading capabilities.
    void this.emitSupportedCommands(state, true);
  }

  /** Run a real context compaction through Claude. The Agent
   *  SDK exposes no compact() control call — the trigger is the literal
   *  "/compact" slash command, which the CLI intercepts server-side (wire-
   *  verified 2026-07-12). Routed here (AGENT_COMPACT) instead of a normal
   *  prompt so NO user bubble lands in the transcript; the compaction
   *  narrates itself through the status/compact_boundary messages as the
   *  standalone two-state row ("Compacting.." → "Context compacted", or
   *  "Compaction failed" + the CLI's reason).
   *
   *  Deliberately TURNLESS: the message is pushed into the streaming input
   *  without creating a turn deferred, mirroring codex's fire-and-
   *  acknowledge thread/compact/start. The run's `result` lands with
   *  state.turn === null, which runConsumer already ignores — and its
   *  every-result usage refresh makes the gauge drop when the compaction
   *  lands. If a real turn IS in flight, the CLI queues the /compact and
   *  compacts right after the run — same contract as steer. */
  async compactContext(opts: { sessionId: string }): Promise<void> {
    const state = this.mustState(opts.sessionId);
    if (!state.query) {
      await this.settleHistoryCarry(state);
      this.mustState(opts.sessionId);
    }
    this.markSessionBusy(state);
    this.ensureQuery(state);
    state.translator.expectManualCompaction();
    const userMessageUuid = randomUUID();
    state.turnlessRunsPending += 1;
    state.turnlessMessageUuids.add(userMessageUuid);
    try {
      state.input.push({
        type: "user",
        message: { role: "user", content: "/compact" },
        parent_tool_use_id: null,
        uuid: userMessageUuid,
      } as SDKUserMessage);
    } catch (error) {
      state.turnlessRunsPending = Math.max(0, state.turnlessRunsPending - 1);
      state.turnlessMessageUuids.delete(userMessageUuid);
      this.refreshIdleTeardown(state);
      throw error;
    }
  }

  /** Refresh context fill independently of turn billing. Summary mode uses
   * the SDK's last-response usage/local estimates without per-category token
   * counting calls. Only the current query generation's latest refresh may
   * publish; failures leave the last confirmed renderer snapshot untouched.
   * Older CLIs may lack this optional control, so refreshes are best-effort.
   * A mid-run refresh is skipped while a read is pending or one started
   * within CLAUDE_MID_RUN_CONTEXT_REFRESH_MS; other refreshes queue one
   * follow-up behind it. */
  private async emitContextUsage(state: SdkSession, midRun = false): Promise<void> {
    const query = state.query;
    const q = query as unknown as {
      getContextUsage?: (options: { detail: "summary" }) => Promise<unknown>;
    } | null;
    if (state.disposed || !query || !q || state.contextUsageModelControl?.query === query || typeof q.getContextUsage !== "function") return;
    const reads = state.contextUsageReads?.query === query
      ? state.contextUsageReads
      : (state.contextUsageReads = { query, pending: 0, startedAt: 0 });
    if (midRun) {
      if (reads.pending > 0 || Date.now() - reads.startedAt < CLAUDE_MID_RUN_CONTEXT_REFRESH_MS) return;
    } else if (reads.midRun) {
      reads.midRun.followUp = true;
      state.contextUsageRevision++;
      return;
    }
    const mid: NonNullable<typeof reads.midRun> | undefined = midRun ? (reads.midRun = { followUp: false }) : undefined;
    // A stuck mid-run read releases its queued follow-up after 5s.
    const release = () => {
      if (!mid || reads.midRun !== mid) return;
      clearTimeout(mid.timer);
      reads.midRun = undefined;
      if (mid.followUp && !state.disposed && state.query === query) void this.emitContextUsage(state);
    };
    if (mid) {
      mid.timer = setTimeout(release, 5_000);
      mid.timer.unref?.();
    }
    reads.pending++;
    reads.startedAt = Date.now();
    const revision = ++state.contextUsageRevision;
    try {
      const usage = await q.getContextUsage({ detail: "summary" });
      if (
        state.disposed || state.query !== query ||
        state.contextUsageRevision !== revision
      ) return;
      const update = mapClaudeContextUsage(usage);
      if (!update) return;
      this.ctx.emit.onSessionUpdate(this.agentId, {
        sessionId: state.zerosSessionId,
        update,
      });
    } catch {
      /* best-effort — the gauge just keeps its previous reading */
    } finally {
      reads.pending--;
      release();
    }
  }

  // ── steer ─────────────────────────────────────────────

  /** Queue an instruction in the live query, then wait for provider evidence
   * that its exact UUID was consumed. Enqueuing locally is not delivery. */
  async steer(opts: {
    sessionId: string;
    prompt: ContentBlock[];
    gatewayPrefixLength?: number;
    sendNow?: boolean;
  }): Promise<SteerOutcome> {
    const state = this.mustState(opts.sessionId);
    if (
      !state.turn ||
      !state.query ||
      state.input.closed ||
      state.cancelRequested ||
      state.cancelOperation
    )
      return "queued";
    const uuid = randomUUID();
    const receipt = createDeferred<SteerOutcome>();
    // Auto mode (CLI 2.1.332+) treats every mid-turn user message as the
    // person's own instruction unless it is marked synthetic. Zeros' session
    // brief must not ride in the same message as what the person typed.
    const prefix = Math.max(0, Math.min(opts.gatewayPrefixLength ?? 0, opts.prompt.length - 1));
    const briefUuid = prefix > 0 ? randomUUID() : undefined;
    state.pendingSteers.set(uuid, receipt);
    state.turnMessageUuids.add(uuid);
    if (briefUuid) state.turnMessageUuids.add(briefUuid);
    try {
      if (briefUuid) {
        state.input.push({
          type: "user",
          message: { role: "user", content: this.buildContent(opts.prompt.slice(0, prefix)) },
          parent_tool_use_id: null,
          isSynthetic: true,
          uuid: briefUuid,
        } as SDKUserMessage);
      }
      state.input.push({
        type: "user",
        message: { role: "user", content: this.buildContent(opts.prompt.slice(prefix)) },
        parent_tool_use_id: null,
        uuid,
      } as SDKUserMessage);
    } catch (error) {
      state.pendingSteers.delete(uuid);
      state.turnMessageUuids.delete(uuid);
      if (briefUuid) state.turnMessageUuids.delete(briefUuid);
      throw error;
    }
    if (opts.sendNow) state.sendNow?.sent(uuid);
    return receipt.promise;
  }

  private settleSteer(
    state: SdkSession,
    uuid: string,
    outcome: SteerOutcome,
  ): void {
    const pending = state.pendingSteers.get(uuid);
    state.pendingSteers.delete(uuid);
    state.sendNow?.settled(uuid, outcome === "delivered");
    if (!pending) return;
    if (pending.completionTimer) clearTimeout(pending.completionTimer);
    pending.resolve(outcome);
    this.refreshIdleTeardown(state);
  }

  /** Some wrappers omit message correlation or lose the final lifecycle
   * frame. Allow terminal events to arrive after result, but do not retain an
   * unacknowledged input forever once the provider reports no queued work. */
  private boundFinishedSteering(state: SdkSession): void {
    for (const [uuid, receipt] of state.pendingSteers) {
      if (receipt.completionTimer) continue;
      receipt.completionTimer = setTimeout(() => {
        if (
          state.pendingSteers.get(uuid) === receipt &&
          !state.cancelOperation
        ) {
          this.settleSteer(state, uuid, "interrupted");
        }
      }, 5_000);
      receipt.completionTimer.unref?.();
    }
  }

  private finishPendingSteers(state: SdkSession, outcome: SteerOutcome): void {
    for (const uuid of state.pendingSteers.keys())
      this.settleSteer(state, uuid, outcome);
    state.sendNow?.turnEnded();
  }

  private observeNativePromptStage(state: SdkSession, query: Query | null, uuid: string, stage: NativePromptStage): void {
    const observation = state.nativePromptObservation;
    if (!observation?.callback || state.disposed || state.cancelRequested || state.cancelOperation ||
      observation.query !== query || state.query !== query || observation.turn !== state.turn ||
      observation.uuid !== uuid || observation.seen.has(stage)) return;
    observation.seen.add(stage);
    try { void Promise.resolve(observation.callback(stage)).catch(() => {}); } catch { /* Timing never owns transport or turn settlement. */ }
  }

  private observeNativePromptOutput(state: SdkSession, query: Query, value: unknown, accepted: boolean, receivedAtMs?: number): void {
    const observation = state.nativePromptObservation;
    if (!observation?.outputCallback || state.disposed || state.cancelRequested || state.cancelOperation ||
      observation.query !== query || state.query !== query || observation.turn !== state.turn ||
      !value || typeof value !== "object" || Array.isArray(value)) return;
    const record = (item: unknown): Record<string, unknown> | null => item && typeof item === "object" && !Array.isArray(item) ? item as Record<string, unknown> : null;
    const frame = value as Record<string, unknown>, event = record(frame.event), message = record(frame.message);
    if (frame.parent_tool_use_id) return;
    const correlated = typeof frame.user_message_uuid === "string" || Array.isArray(frame.user_message_uuids);
    const own = frame.user_message_uuid === observation.uuid || (Array.isArray(frame.user_message_uuids) &&
      frame.user_message_uuids.length <= 64 && frame.user_message_uuids.includes(observation.uuid));
    if (correlated && !own) { observation.stream = null; return; }
    if (frame.error || frame.isSynthetic || frame.is_synthetic || message?.model === "<synthetic>") return;
    const emit = (kind: NativePromptOutputKind) => {
      if (observation.seenOutput.has(kind)) return;
      observation.seenOutput.add(kind);
      try { void Promise.resolve(observation.outputCallback!(kind, receivedAtMs)).catch(() => {}); } catch { /* Observation never owns the native run. */ }
    };
    const nonempty = (text: unknown): text is string => typeof text === "string" && text.length > 0;
    const remember = (id: unknown): id is string => {
      if (typeof id !== "string" || id.length === 0 || id.length > 512 || observation.assistantIds.size >= 16) return false;
      observation.assistantIds.add(id); return true;
    };
    if (frame.type === "assistant") {
      if (!accepted || !message || (own && !remember(message.id)) || !observation.assistantIds.has(String(message.id))) return;
      if (!Array.isArray(message.content) || message.content.length > 4096) return;
      for (const raw of message.content) {
        const block = record(raw);
        if (block?.type === "text" && nonempty(block.text)) emit("text");
        else if ((block?.type === "tool_use" || block?.type === "server_tool_use") && nonempty(block.id) && nonempty(block.name)) emit("tool");
      }
      return;
    }
    if (frame.type !== "stream_event" || !event) return;
    if (event.type === "message_stop") { observation.stream = null; return; }
    if (event.type === "message_start") {
      const start = record(event.message);
      observation.stream = accepted && own && start?.model !== "<synthetic>" && remember(start?.id)
        ? { id: start!.id as string, blocks: new Map() } : null;
      return;
    }
    const stream = observation.stream, index = event.index;
    if (!stream || !Number.isSafeInteger(index) || (index as number) < 0 || (index as number) > 4095) return;
    if (event.type === "content_block_stop") { stream.blocks.delete(index as number); return; }
    if (!accepted) return;
    if (event.type === "content_block_start") {
      const block = record(event.content_block);
      if (stream.blocks.size >= 64) return;
      if (block?.type === "text") {
        stream.blocks.set(index as number, "text"); if (nonempty(block.text)) emit("text");
      } else if ((block?.type === "tool_use" || block?.type === "server_tool_use") && nonempty(block.id) && nonempty(block.name)) {
        stream.blocks.set(index as number, "tool"); emit("tool");
      }
    } else if (event.type === "content_block_delta") {
      const delta = record(event.delta), kind = stream.blocks.get(index as number);
      if (kind === "text" && delta?.type === "text_delta" && nonempty(delta.text)) emit("text");
      else if (kind === "tool" && delta?.type === "input_json_delta" && nonempty(delta.partial_json)) emit("tool");
    }
  }

  private observeNativePromptReceipt(state: SdkSession, query: Query, message: unknown): void {
    if (!message || typeof message !== "object") return;
    const frame = message as { type?: unknown; state?: unknown; command_uuid?: unknown; parent_tool_use_id?: unknown };
    if (frame.type === "command_lifecycle" && !frame.parent_tool_use_id && typeof frame.command_uuid === "string" &&
      (frame.state === "started" || frame.state === "completed"))
      this.observeNativePromptStage(state, query, frame.command_uuid, "native_acceptance_ack");
  }

  private observeSteering(state: SdkSession, message: unknown): void {
    const m = message as {
      type?: string;
      state?: string;
      command_uuid?: string;
      parent_tool_use_id?: string | null;
      agent_id?: string;
      user_message_uuid?: unknown;
      user_message_uuids?: unknown;
    };
    if (m.parent_tool_use_id || m.agent_id) return;
    // Native 0.3.266 command_lifecycle is forwarded by the wrapper although
    // absent from its exported SDKMessage union. command_uuid identifies the
    // input; uuid identifies the lifecycle frame and must never be joined here.
    if (m.type === "command_lifecycle" && typeof m.command_uuid === "string") {
      if (m.state === "started" || m.state === "completed")
        this.settleSteer(state, m.command_uuid, "delivered");
      else if (m.state === "refused" || m.state === "discarded")
        this.settleSteer(state, m.command_uuid, "queued");
      else if (m.state === "cancelled" && !state.cancelOperation)
        this.settleSteer(state, m.command_uuid, "interrupted");
    }
    if (
      m.type === "assistant" ||
      m.type === "stream_event" ||
      m.type === "result" ||
      (m.type === "system" &&
        (message as { subtype?: unknown }).subtype === "thinking_tokens" &&
        isClaudeParentProgress(message as Record<string, unknown>))
    ) {
      const ids = Array.isArray(m.user_message_uuids)
        ? m.user_message_uuids
        : [];
      for (const uuid of [m.user_message_uuid, ...ids]) {
        if (typeof uuid === "string")
          this.settleSteer(state, uuid, "delivered");
      }
    }
  }

  /** The long-lived loop that drains ONE persistent query across all of a
   *  session's turns. Captures the SDK session id, feeds every message to
   *  the translator (which emits SessionNotifications), and settles each
   *  turn's deferred when its `result` arrives. */
  private async runConsumer(state: SdkSession): Promise<void> {
    const q = state.query;
    if (!q) return;
    let continuationFailure = false;
    let streamError: string | null = null;
    let rejectedPrompt = false;
    // Init names a prospective conversation before Claude authenticates. Do
    // not persist or advertise it as resumable until actual model content or
    // a successful root result confirms that the conversation was used.
    let initializedSessionId: string | null = null;
    // The SDK can yield a structured startup error and then throw it again
    // when the process exits. The rejected send already owns that diagnostic.
    let reportedStartupFailure = false;
    const reportContinuation = (
      code: string, message: string, recovered = false, failureKind?: string,
    ) => {
      this.ctx.emit.onSessionUpdate(this.agentId, {
        sessionId: state.zerosSessionId,
        update: {
          sessionUpdate: "error_notice", noticeId: `claude-background-${randomUUID()}`,
          severity: recovered ? "warning" : "error", recoverable: recovered, code, message,
          ...(failureKind ? { failureKind } : {}),
        },
      });
    };
    try {
      for await (const msg of q as AsyncIterable<SDKMessage>) {
        // Engine-process arrival, sampled before translation/subscribers can
        // defer delivery. Native packet clocks are never observation authority.
        const receivedAtMs = state.nativePromptObservation?.outputCallback ? performance.now() : undefined;
        if (state.disposed) break;
        // Generation guard: if a restart (pendingRestart) installed a fresh
        // query, THIS loop is still draining the wound-down old one — abort()
        // does NOT contractually preclude a buffered message, and processing
        // one here would settle the NEW turn or null the fresh query against
        // re-pointed shared state. Stop the instant we're no longer the active
        // query (the catch/finally below carry the same guard).
        if (state.query !== q) break;
        this.observeNativePromptReceipt(state, q, msg);
        this.observeSteering(state, msg);
        state.sendNow?.observe(msg);
        const m = msg as unknown as {
          type?: string;
          subtype?: string;
          model?: string;
          session_id?: string;
          skills?: unknown;
          plugins?: unknown;
          capabilities?: unknown;
          user_message_uuid?: unknown;
          user_message_uuids?: unknown;
          queued_turn_count?: number;
          startup_failure_reason?: unknown;
          parent_tool_use_id?: string | null;
          agent_id?: string;
          state?: "idle" | "running" | "requires_action";
        };

        if (m.type === "system" && m.subtype === "init") {
          if (typeof m.model === "string" && this.stopUnexpectedExactModel(state, m.model)) break;
          if (Array.isArray(m.capabilities)) state.queryCapabilities = new Set(m.capabilities.filter((v): v is string => typeof v === "string"));
          this.queryPlugins.set(q, claudeSessionPluginGroup(m.plugins));
          if (typeof m.session_id === "string" && m.session_id)
            initializedSessionId = m.session_id;
          // The init message carries the skill-NAME subset separately from the
          // merged command list (`init.skills: string[]`). Capture it so the
          // emitted commands can be tagged skill vs command — without it the
          // SDK's merged supportedCommands() list is indistinguishable.
          if (Array.isArray(m.skills)) {
            state.skillNames = new Set(
              m.skills.filter((s): s is string => typeof s === "string"),
            );
          }
          // Discover slash commands. supportedCommands() is captured at
          // initialize and returns the COMPLETE list (built-ins + custom
          // commands + skills + plugins), so the composer picker reflects
          // exactly what this Claude session can run. Fire-and-forget — a
          // discovery failure must never block the turn.
          void this.emitSupportedCommands(state);
          // The init message advertises the mode the CLI ACTUALLY honored,
          // which can silently differ from what buildOptions requested
          // ("auto" is model-gated). Reconcile so state/UI never claim a
          // permissiveness the session doesn't have. Fire-and-forget.
          void this.reconcileAdvertisedPermissionMode(
            state,
            q,
            (msg as unknown as { permissionMode?: string }).permissionMode,
          );
        }

        // The SDK fire-and-forget pushes the FULL command list again
        // whenever it changes mid-session (e.g. a skill discovered as the
        // agent cd's into a subdir). REPLACE the cached list with it —
        // refreshing the skill-name set first (commands_changed carries no
        // skills subset) so a newly-discovered skill stays tagged correctly.
        if (m.type === "system" && m.subtype === "commands_changed") {
          const cmds = (msg as unknown as { commands?: SlashCommand[] })
            .commands;
          if (Array.isArray(cmds)) void this.refreshSkillsThenEmit(state, cmds);
        }

        // Classify result ownership before translation can publish activity.
        // Attached clients have no optimistic pending-turn marker to protect
        // them from an unrelated result briefly parking the current send.
        const result = m.type === "result" ? msg as Extract<SDKMessage, { type: "result" }> : null;
        const correlatedMessageUuids = result ? new Set<string>() : null;
        if (correlatedMessageUuids) {
          if (typeof m.user_message_uuid === "string" && m.user_message_uuid.length > 0)
            correlatedMessageUuids.add(m.user_message_uuid);
          if (Array.isArray(m.user_message_uuids)) {
            for (const uuid of m.user_message_uuids) {
              if (typeof uuid === "string" && uuid.length > 0) correlatedMessageUuids.add(uuid);
            }
          }
        }
        const hasCorrelation = (correlatedMessageUuids?.size ?? 0) > 0;
        const backgroundAcknowledgement = result !== null && isClaudeBackgroundAcknowledgement(result);
        const unownedResult = result !== null && isUnownedClaudeResult(result);
        // Explicit UUIDs win even when the user send was folded into an
        // autonomous turn. Legacy uncorrelated results still settle normally.
        const resultBelongsToTurn = state.turn !== null && correlatedMessageUuids !== null &&
          !backgroundAcknowledgement && ((!hasCorrelation && !unownedResult) ||
            [...correlatedMessageUuids].some(uuid => state.turnMessageUuids.has(uuid)));

        // Translate → emit. The SDK shapes match the raw stream-json the
        // translator already understands (system/assistant/user/result).
        const hadProcessWork = state.translator.hasProcessWork;
        let accepted = true;
        let translated = false;
        try {
          accepted = state.translator.feed(msg, {
            preserveTurnActivity: result !== null && state.turn !== null && !resultBelongsToTurn,
          });
          translated = true;
        } catch (err) {
          console.warn(`[agents] claude-sdk translate failed: ${String(err)}`);
        }
        if (hadProcessWork !== state.translator.hasProcessWork) {
          if (hadProcessWork && !state.translator.hasActiveWork) {
            state.translator.publishProcessWorkReleased();
          }
          this.refreshIdleTeardown(state);
        }
        this.observeNativePromptOutput(state, q, msg, translated && accepted, receivedAtMs);

        // Replayed native completions cannot settle a later send or revive
        // idle activity. Stream replay controls were still consumed so their
        // following deltas retain the correct native message owner.
        if (!accepted) continue;

        if (initializedSessionId && state.claudeSessionId !== initializedSessionId &&
            !state.cancelRequested && !state.disposed &&
            (hasClaudeModelContent(msg) ||
              (m.type === "result" && !m.parent_tool_use_id && !m.agent_id &&
                !isClaudeBackgroundAcknowledgement(msg as Extract<SDKMessage, { type: "result" }>) &&
                !state.translator.terminalError && state.translator.stopReason === "end_turn"))) {
          state.claudeSessionId = initializedSessionId;
          void this.persistClaudeSessionId(state.zerosSessionId, initializedSessionId);
          this.ctx.emit.onSessionUpdate(this.agentId, {
            executionId: state.zerosSessionId, sessionId: state.zerosSessionId,
            update: {
              sessionUpdate: "provider_binding_update",
              providerBinding: providerBindingForResume("claude", initializedSessionId,
                state.legacySessionId ? { legacySessionId: state.legacySessionId } : {}),
            },
          });
        }

        if (m.type === "system" && m.subtype === "session_state_changed" && m.state && !state.cancelRequested) {
          state.providerRunActive = m.state !== "idle";
          if (state.providerRunActive) this.markSessionBusy(state);
          else this.refreshIdleTeardown(state);
        }
        if (m.type === "system" && m.subtype === "status" && !m.parent_tool_use_id && !state.cancelRequested) {
          // Native plan entry/exit is authoritative. The creation-time auto
          // fallback must not override a deliberate mid-turn mode change.
          void this.reconcileAdvertisedPermissionMode(
            state,
            q,
            (msg as unknown as { permissionMode?: string }).permissionMode,
            false,
          );
        }

        // A provider wake-up/autonomous continuation has no local prompt()
        // deferred. Treat visible provider traffic as active until its result
        // so an already-armed idle timer cannot close the process mid-run.
        if (
          state.turn === null &&
          state.turnlessRunsPending === 0 &&
          !state.cancelRequested &&
          !m.parent_tool_use_id &&
          !m.agent_id &&
          (m.type === "assistant" ||
            m.type === "stream_event" ||
            isClaudeParentProgress(msg as unknown as Record<string, unknown>))
        ) {
          reportedStartupFailure = false;
          state.providerRunActive = true;
          this.markSessionBusy(state);
        }

        // Preserve the existing stream-seen idle guard. Measure latency only
        // when the parent produces actual content, not a message_start/empty
        // block, usage/signature metadata, or a background child's output.
        if (
          state.firstToken.awaitingFirstOutput &&
          (m.type === "assistant" || m.type === "stream_event")
        ) {
          state.sawFirstTurnOutput = true;
          if (hasClaudeModelContent(msg)) {
            const line = state.firstToken.firstOutput({
              cold: !state.sawFirstContent,
              model: state.model,
            });
            state.sawFirstContent = true;
            // Keep the existing channel, format, and slow-turn threshold.
            if (line) console.info(line);
          }
        }

        // Long runs move the gauge between replies too. Child agents do not.
        if (m.type === "assistant" && !m.parent_tool_use_id && !m.agent_id && !state.cancelRequested) {
          void this.emitContextUsage(state, true);
        }

        if (result && correlatedMessageUuids) {
          // Refresh the real context-window reading for the
          // gauge on EVERY settled run — including turnless ones (the
          // compactContext "/compact", a steered follow-on) where there is
          // no prompt() awaiting to do it. Fire-and-forget: a control-
          // channel call (zero model tokens) that must never delay or fail
          // the turn.
          if (!backgroundAcknowledgement && typeof m.startup_failure_reason !== "string") reportedStartupFailure = false;
          if (!backgroundAcknowledgement) void this.emitContextUsage(state);
          const turn = state.turn;
          if (!backgroundAcknowledgement) state.providerRunActive = false;

          // A correlated result can settle any /compact input it explicitly
          // names. With no correlation fields, retain the pre-0.3.265 fallback:
          // an otherwise-turnless result consumes the oldest pending count.
          let matchedTurnless = 0;
          if (hasCorrelation) {
            for (const uuid of correlatedMessageUuids) {
              if (state.turnlessMessageUuids.delete(uuid)) {
                matchedTurnless += 1;
              }
            }
          } else if (!turn && !backgroundAcknowledgement && !unownedResult && state.turnlessRunsPending > 0) {
            const oldestUuid = state.turnlessMessageUuids.values().next().value;
            if (typeof oldestUuid === "string") {
              state.turnlessMessageUuids.delete(oldestUuid);
            }
            matchedTurnless = 1;
          }
          if (matchedTurnless > 0) {
            state.turnlessRunsPending = Math.max(
              0,
              state.turnlessRunsPending - matchedTurnless,
            );
          }

          // Correlated autonomous results belong to their earlier user turn,
          // even while a newer prompt is queued on the same query.
          const owners = new Set([...correlatedMessageUuids].flatMap((id) => {
            const owner = state.usageTurnIds.get(id);
            return owner ? [owner] : [];
          }));
          const usageTurnId = owners.size === 1 ? [...owners][0]
            : owners.size > 1 ? undefined
            : resultBelongsToTurn ? state.pendingUsageTurnId : state.usageOwnerTurnId;
          if (resultBelongsToTurn) state.usageOwnerTurnId = usageTurnId;
          const accountedUsage = owners.size > 1 ? undefined
            : state.usageLedger.add(usageTurnId, state.translator.turnUsage, "estimated");
          if (!m.parent_tool_use_id && typeof m.queued_turn_count === "number" && m.queued_turn_count > 0) {
            // New queued-work evidence supersedes an earlier empty result,
            // including autonomous acknowledgements that return below.
            for (const receipt of state.pendingSteers.values()) {
              if (receipt.completionTimer) clearTimeout(receipt.completionTimer);
              delete receipt.completionTimer;
            }
          }
          if (backgroundAcknowledgement) {
            this.refreshIdleTeardown(state);
            continue;
          }
          if ((!turn || resultBelongsToTurn) && !m.parent_tool_use_id &&
              !(typeof m.queued_turn_count === "number" && m.queued_turn_count > 0) &&
              !state.cancelOperation) {
            this.boundFinishedSteering(state);
          }
          if (!turn || !resultBelongsToTurn) {
            if (!turn && !state.cancelRequested && !state.disposed) {
              const error = state.translator.terminalFailure;
              if (error) {
                const failure = providerErrorFailure(
                  "claude", normalizeClaudeError(error, state.env), "prompt",
                ).failure;
                reportContinuation("claude-background-failed", sanitizeProviderDisplayText(failure.message) || "Claude could not finish its background work.", false, failure.kind);
                continuationFailure = true;
              } else if (continuationFailure && state.translator.stopReason === "end_turn") {
                reportContinuation("claude-background-recovered", "Claude continued successfully.", true);
                continuationFailure = false;
              }
            }
            this.refreshIdleTeardown(state);
            continue;
          }
          state.turn = null;
          state.turnMessageUuids.clear();
          state.sendNow?.turnEnded();
          continuationFailure = false;
          const terminalError = state.translator.terminalError;
          if (state.cancelRequested || state.disposed) {
            turn.resolve({ stopReason: "cancelled", usage: accountedUsage });
            continue;
          }
          if (terminalError) {
            reportedStartupFailure = typeof m.startup_failure_reason === "string" && m.startup_failure_reason.trim().length > 0;
            const native = normalizeClaudeError(state.translator.terminalFailure, state.env);
            if (native.category === "auth-required" && claudeRoute(state.env)) {
              // Rerun the cloud's credential chain on Retry, including external processes.
              state.pendingRestart = true;
            }
            if (native.category === "session-expired") {
              state.query = null;
              state.translator.endActivity();
              this.clearCommandDiscovery(state);
              state.input.end();
            }
            if (native.category === "transport-closed") {
              this.ctx.emit.onSessionUpdate(this.agentId, {
                sessionId: state.zerosSessionId,
                update: {
                  sessionUpdate: "error_notice",
                  noticeId: `claude-neterr-${randomUUID()}`,
                  severity: "error",
                  recoverable: true,
                  // Live reconnect status, then a quiet row; never a lasting banner.
                  code: "connection_lost",
                  message: "Connection lost — reconnecting…",
                },
              });
            }
            turn.reject(providerErrorFailure("claude", native, "prompt"));
            continue;
          }
          const stopReason: StopReason = state.cancelRequested
            ? ("cancelled" as StopReason)
            : (state.translator.stopReason as StopReason);
          // Claude's API time excludes tool runs, so output over it is a speed.
          const apiDurationMs = typeof result?.duration_api_ms === "number" && Number.isFinite(result.duration_api_ms) &&
            result.duration_api_ms > 0 ? result.duration_api_ms : undefined;
          turn.resolve({ stopReason, usage: accountedUsage, ...(apiDurationMs ? { apiDurationMs } : {}) });
        }
      }
    } catch (err) {
      // If a restart (pendingRestart) already installed a fresh query, THIS
      // loop is stale — prompt() re-points state.query synchronously before
      // this async catch runs, so a mismatch means the in-flight turn (if any)
      // belongs to the NEW query. Bail without settling it (the `finally` is
      // likewise guarded, so it won't null the new query either).
      if (state.query !== q) return;
      // The CLI exits nonzero after a result whose only error is an action Auto
      // mode could not check. That reply already settled; the exit is not news.
      if (!state.turn && state.translator.lastResultUncheckedOnly && !state.translator.pendingUserActionFailure) return;
      const nativeError = normalizeClaudeError(state.translator.pendingUserActionFailure ?? err, state.env);
      streamError = nativeError.message;
      const failure = err instanceof AgentFailureError ? err : providerErrorFailure(
        "claude", nativeError, "prompt",
      );
      // The query errored or was aborted. A deliberate teardown/cancel is
      // not a failure; anything else settles the in-flight turn so prompt()
      // doesn't hang forever.
      const turn = state.turn;
      rejectedPrompt = turn !== null;
      state.turn = null;
      state.turnMessageUuids.clear();
      if (turn) {
        if (state.cancelRequested || state.disposed) {
          turn.resolve({ stopReason: "cancelled" as StopReason });
        } else {
          turn.reject(failure);
        }
      } else if (
        !reportedStartupFailure && !state.cancelRequested && !state.disposed &&
        (failure.failure.kind === "verification-required" || failure.failure.kind === "cloud-credentials-unavailable")
      ) {
        reportContinuation("claude-background-failed", failure.message, false, failure.failure.kind);
        continuationFailure = true;
      }
    } finally {
      // The query is spent (iterator returned/threw); a future prompt
      // recreates it with `resume`. Guard against a restart that already
      // installed a newer query — only clear the slot if it's still OURS, so a
      // stale teardown can't null the fresh query prompt() just created.
      if (state.query === q) {
        const lostBackgroundWork = state.translator.hasActiveWork || state.providerRunActive;
        const pendingError = state.translator.pendingUserActionFailure;
        const actionFailure = pendingError ? providerErrorFailure(
          "claude", normalizeClaudeError(pendingError, state.env), "prompt",
        ) : null;
        // A clean iterator return is still a disconnect when the current send
        // never received its result. Detach before settling so a continuation
        // cannot enqueue its next prompt into this spent query.
        const unfinished = state.turn;
        if (!state.cancelOperation) this.finishPendingSteers(state, "interrupted");
        state.turn = null;
        state.turnMessageUuids.clear();
        state.input.end();
        this.clearIdleTeardown(state);
        state.idleSince = null;
        state.providerRunActive = false;
        state.turnlessRunsPending = 0;
        state.turnlessMessageUuids.clear();
        state.query = null;
        state.translator.endActivity();
        this.clearCommandDiscovery(state);
        state.consumer = null;
        if (!unfinished && !rejectedPrompt && !reportedStartupFailure && !state.cancelRequested && !state.disposed && !continuationFailure && (actionFailure || lostBackgroundWork || streamError)) {
          if (actionFailure) {
            reportContinuation("claude-background-failed", actionFailure.message, false, actionFailure.failure.kind);
          } else {
            reportContinuation("claude-background-transport-closed", "Claude disconnected before its background work finished.");
          }
        }
        if (unfinished) {
          if (state.cancelRequested || state.disposed) {
            unfinished.resolve({ stopReason: "cancelled" });
          } else {
            unfinished.reject(
              actionFailure ?? new AgentFailureError({
                kind: "transport-closed",
                message:
                  "Claude disconnected before confirming that the turn finished.",
                stage: "prompt",
                agentId: this.agentId,
                // The CLI ended its stream without a result or an error.
                runtimeCause: "disconnected",
              }),
            );
          }
        }
      }
    }
  }

  // ── slash-command discovery ───────────────────────────

  private clearCommandDiscovery(state: SdkSession): void {
    state.commandRevision += 1;
    state.commandsReadyQuery = null;
    state.commandDiscovery = null;
    state.skillRefresh = null;
  }

  /** Ask the live query for its supported slash commands and emit them to
   *  the UI. Best-effort: never throws into the consumer loop. */
  private async emitSupportedCommands(
    state: SdkSession,
    refreshSkills = false,
  ): Promise<void> {
    const q = state.query;
    if (!q) return;
    if (refreshSkills) {
      if (state.commandsReadyQuery === q) return;
      if (state.commandDiscovery?.query === q)
        return state.commandDiscovery.promise;
    }
    const revision = ++state.commandRevision;
    const promise = this.readAndEmitSupportedCommands(
      state, q, revision, refreshSkills,
    ).finally(() => {
      if (state.commandDiscovery?.promise === promise)
        state.commandDiscovery = null;
    });
    state.commandDiscovery = { query: q, promise };
    return promise;
  }

  private async readAndEmitSupportedCommands(
    state: SdkSession,
    q: Query,
    revision: number,
    refreshSkills: boolean,
  ): Promise<void> {
    try {
      const cmds = await q.supportedCommands();
      if (!Array.isArray(cmds) || !this.commandReadCurrent(state, q, revision))
        return;
      const skills = refreshSkills ? await this.readSkillNames(state, q) : null;
      if (!this.commandReadCurrent(state, q, revision)) return;
      if (skills) state.skillNames = skills;
      if (!refreshSkills || skills || typeof q.reloadSkills !== "function")
        state.commandsReadyQuery = q;
      this.emitCommands(state, cmds);
      const agents = typeof q.supportedAgents === "function" ? await q.supportedAgents() : null;
      if (!Array.isArray(agents) || !this.commandReadCurrent(state, q, revision)) return;
      this.ctx.emit.onSessionUpdate(this.agentId, {
        sessionId: state.zerosSessionId,
        update: { sessionUpdate: "available_subagents_update", availableSubagents: claudeAvailableSubagents(agents) },
      });
    } catch {
      // Best-effort metadata; provider errors can contain account information.
    }
  }

  private commandReadCurrent(
    state: SdkSession,
    query: Query,
    revision: number,
  ): boolean {
    return !state.disposed && state.query === query &&
      state.commandRevision === revision;
  }

  private readSkillNames(
    state: SdkSession,
    query: Query,
  ): Promise<Set<string> | null> {
    if (state.skillRefresh?.query === query) return state.skillRefresh.promise;
    // A reload may itself produce commands_changed. Share this control read
    // with that push so discovery cannot create a recursive reload loop.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const promise = Promise.race([
      Promise.resolve().then(async () => {
        if (typeof query.reloadSkills !== "function") return null;
        const result = await query.reloadSkills();
        return Array.isArray(result?.skills)
          ? new Set(result.skills
              .map((s) => s.name)
              .filter((name) => typeof name === "string"))
          : null;
      }).catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 1_000);
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
      if (state.skillRefresh?.promise === promise) state.skillRefresh = null;
    });
    state.skillRefresh = { query, promise };
    return promise;
  }

  /** Map the SDK's SlashCommand[] → our AvailableCommand[] and emit an
   *  available_commands_update. The renderer unions this with the curated
   *  built-in floor, so emitting the raw SDK list (authoritative) is right. */
  private emitCommands(state: SdkSession, cmds: SlashCommand[]): void {
    this.ctx.emit.onSessionUpdate(this.agentId, {
      sessionId: state.zerosSessionId,
      update: {
        sessionUpdate: "available_commands_update",
        availableCommands: claudeAvailableCommands(cmds, state.skillNames),
      } as never,
    });
  }

  /** Refresh the skill-name set via the SDK's `reloadSkills()` (best-effort —
   *  the method is absent on older SDKs), then re-emit the merged command list
   *  so a mid-session skill change (commands_changed, which carries no skills
   *  subset) keeps its skill tag instead of silently degrading to "command". */
  private async refreshSkillsThenEmit(
    state: SdkSession,
    cmds: SlashCommand[],
  ): Promise<void> {
    const q = state.query;
    if (!q) return;
    const revision = ++state.commandRevision;
    const skills = await this.readSkillNames(state, q);
    if (!this.commandReadCurrent(state, q, revision)) return;
    if (skills) state.skillNames = skills;
    if (skills || typeof q.reloadSkills !== "function")
      state.commandsReadyQuery = q;
    this.emitCommands(state, cmds);
  }

  // ── cancel / setMode ──────────────────────────────────

  private stopUnexpectedExactModel(state: SdkSession, model: string): boolean {
    const observed = claudeCatalogModel(model, state.env);
    const failure = exactModelFallbackError(state.env, "ANTHROPIC_MODEL", observed);
    if (!failure) return false;
    state.exactModelFailure ??= failure;
    state.turn?.reject(state.exactModelFailure);
    state.abort.abort();
    state.input.end();
    void this.cancel({ sessionId: state.zerosSessionId }).catch(() => undefined);
    return true;
  }

  async cancel(opts: { sessionId: string; foregroundPrompt?: boolean }): Promise<void> {
    const state = this.sessions.get(opts.sessionId);
    if (!state) return;
    this.markSessionBusy(state);
    if (state.cancelOperation) return state.cancelOperation;
    state.cancelRequested = true;
    state.cancelSeq += 1;
    state.pendingModelControlStop?.();
    // Taken before the waiting messages settle below, which would make the
    // commands moved for them ordinary background work.
    const movedForSendNow = state.sendNow?.stopped() ?? [];
    const supportsQueueCancellation = state.queryCapabilities.has(
      "interrupt_cancel_queued_v1",
    );
    // A successful interrupt keeps the query and its shell processes alive.
    // If the receipt fails, detachIdleQuery ends the remaining commands too.
    state.translator.endActivity({
      keepCommands: !this.ctx.onHost && !!state.query && supportsQueueCancellation &&
        (!!state.turn || state.pendingPromptCalls > 0 || opts.foregroundPrompt === true),
    });
    // Release any OPEN permission gate so a turn blocked inside canUseTool
    // unwinds immediately. interrupt() alone does NOT reliably cancel an
    // outstanding can_use_tool control request (the per-tool AbortSignal is
    // the SDK's per-request controller, fired only by a CLI-sent
    // control_cancel_request — not by interrupt), so without this the gate
    // (and its renderer permission card) would linger until the response
    // timeout. Retain the process only if its cancellation receipt proves
    // that no queued input can restart work behind Stop.
    if (state.pendingPermissions.size > 0) {
      const resolvers = [...state.pendingPermissions.values()];
      state.pendingPermissions.clear();
      for (const resolve of resolvers) {
        resolve({
          outcome: { outcome: "cancelled" },
        } as RequestPermissionResponse);
      }
    }
    // Cancel the local side first; interrupt's native receipt cannot account
    // for input the SDK has not pulled yet. A buffered original prompt also
    // needs local settlement because no native result will ever arrive for it.
    let discardedPrompt = false;
    for (const message of state.input.discardPending()) {
      if (message.uuid && state.pendingSteers.has(message.uuid))
        this.settleSteer(state, message.uuid, "queued");
      else if (!message.isSynthetic) discardedPrompt = true;
    }
    const query = state.query;
    const cancelSeq = state.cancelSeq;
    const operation = (async () => {
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        // The pinned wrapper's JS implements cancelQueued, while its .d.ts
        // omits the argument. Isolate that compatibility seam and require the
        // native capability plus a valid receipt before retaining the query.
        const interrupt = supportsQueueCancellation
          ? (
              query as unknown as {
                interrupt(opts: {
                  cancelQueued: true;
                }): Promise<{ still_queued?: unknown; cancelled?: unknown }>;
              } | null
            )?.interrupt({ cancelQueued: true })
          : query?.interrupt();
        // An interrupt leaves background work running, and the move may win.
        // A task that has ended by then confirms too.
        const movedEnded = Promise.all(movedForSendNow.map(async (taskId) => query?.stopTask(taskId)))
          .then(() => true, () => false);
        const late = new Promise<undefined>((resolve) => {
          deadline = setTimeout(() => resolve(undefined), 5_000);
          deadline.unref?.();
        });
        const receipt = await Promise.race([interrupt, late]);
        if (
          state.cancelSeq !== cancelSeq ||
          (state.query && state.query !== query)
        )
          return;
        if (receipt && Array.isArray(receipt.cancelled)) {
          for (const uuid of receipt.cancelled)
            if (typeof uuid === "string")
              this.settleSteer(state, uuid, "queued");
        }
        const movedStopped = await Promise.race([movedEnded, late]);
        const queueStopped =
          supportsQueueCancellation &&
          receipt &&
          Array.isArray(receipt.still_queued) &&
          receipt.still_queued.length === 0 &&
          Array.isArray(receipt.cancelled);
        if (
          (!queueStopped || discardedPrompt || !movedStopped) &&
          query &&
          state.query === query
        ) {
          // Older/mismatched wrappers, surviving sends and moved commands
          // cannot stay alive behind Stop. Resume this same conversation on
          // the next send.
          const turn = state.turn;
          state.turn = null;
          state.turnMessageUuids.clear();
          state.providerRunActive = false;
          state.turnlessRunsPending = 0;
          state.turnlessMessageUuids.clear();
          this.detachIdleQuery(state);
          turn?.resolve({ stopReason: "cancelled" });
        }
      } catch {
        if (query && state.query === query && state.cancelSeq === cancelSeq) {
          const turn = state.turn;
          state.turn = null;
          state.turnMessageUuids.clear();
          state.providerRunActive = false;
          state.turnlessRunsPending = 0;
          state.turnlessMessageUuids.clear();
          this.detachIdleQuery(state);
          turn?.resolve({ stopReason: "cancelled" });
        }
      } finally {
        if (deadline) clearTimeout(deadline);
        if (state.cancelSeq === cancelSeq)
          this.finishPendingSteers(state, "interrupted");
      }
    })();
    state.cancelOperation = operation;
    // The interrupt is on its way, and only now is a parked question let go: a
    // refusal that comes first would tell Claude to carry on without an answer.
    for (const questionId of [...state.pendingQuestions.keys()]) {
      this.settleQuestion(state, questionId, { outcome: "dismissed", stopped: true });
    }
    for (const questionId of [...state.pendingElicitations.keys()]) {
      this.settleElicitation(state, questionId, { outcome: "dismissed", stopped: true });
    }
    try {
      await operation;
    } finally {
      if (state.cancelOperation === operation) state.cancelOperation = null;
      this.refreshIdleTeardown(state);
    }
  }

  async stopBackgroundTask(opts: {
    sessionId: string;
    taskId: string;
  }): Promise<void> {
    const state = this.mustState(opts.sessionId);
    if (!state.query) {
      throw new AgentFailureError({
        kind: "transport-closed",
        message: "Claude background task is no longer connected",
        stage: "stopBackgroundTask",
        agentId: this.agentId,
      });
    }
    if (isScheduledWakeupTaskId(opts.taskId)) {
      // ScheduleWakeup's one-shot timers live outside the normal task
      // registry, so stopTask cannot address them. The Claude runtime's idle
      // interrupt path is its documented user-abort seam and cancels pending
      // dynamic-loop wakeups. Stop hooks expose at most one such wakeup (a new
      // one supersedes the old one), and recurring cron jobs never enter this
      // branch because task 008 remains intentionally excluded.
      if (state.scheduledWakeupStop) {
        await state.scheduledWakeupStop;
        return;
      }
      const operation = Promise.resolve().then(async () => {
        const q = state.query;
        if (!q) {
          throw new AgentFailureError({
            kind: "transport-closed",
            message: "Claude scheduled wake-up is no longer connected",
            stage: "stopBackgroundTask",
            agentId: this.agentId,
          });
        }
        const turnIdle = state.turnIdle;
        if (turnIdle) await turnIdle.promise;
        // The prompt gate above prevents a new turn from entering after the
        // awaited prompt teardown. Keep the explicit guard as a fail-safe for
        // any future code path that bypasses prompt().
        if (
          state.query !== q ||
          state.disposed ||
          state.turn !== null ||
          state.turnIdle !== null
        ) {
          throw new AgentFailureError({
            kind: "protocol-error",
            message: "Claude scheduled wake-up is no longer idle",
            stage: "stopBackgroundTask",
            agentId: this.agentId,
          });
        }
        try {
          await q.interrupt();
        } catch (error) {
          throw new AgentFailureError({
            kind: "transport-closed",
            message: `Claude could not stop the scheduled wake-up: ${
              error instanceof Error ? error.message : String(error)
            }`,
            stage: "stopBackgroundTask",
            agentId: this.agentId,
          });
        }
        state.translator.clearScheduledWakeups();
      });
      state.scheduledWakeupStop = operation;
      this.refreshIdleTeardown(state);
      try {
        await operation;
      } finally {
        if (state.scheduledWakeupStop === operation) {
          state.scheduledWakeupStop = null;
        }
        this.refreshIdleTeardown(state);
      }
      return;
    }
    const stopTask = (
      state.query as unknown as {
        stopTask?: (taskId: string) => Promise<void>;
      }
    ).stopTask;
    if (typeof stopTask !== "function") {
      throw new AgentFailureError({
        kind: "protocol-error",
        message:
          "This Claude Agent SDK does not support stopping background tasks; update Claude before retrying.",
        stage: "stopBackgroundTask",
        agentId: this.agentId,
        advice: "Update Claude Code, then retry Stop.",
      });
    }
    try {
      await stopTask.call(state.query, opts.taskId);
    } catch (error) {
      throw new AgentFailureError({
        kind: "protocol-error",
        message: `Claude could not stop background task ${opts.taskId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
        stage: "stopBackgroundTask",
        agentId: this.agentId,
      });
    }
  }

  async readBackgroundTaskOutput(opts: {
    sessionId: string;
    taskId: string;
  }): Promise<BackgroundTaskOutput> {
    const state = this.mustState(opts.sessionId);
    // The SDK reads the tail the terminal's /tasks view shows; it is a runtime
    // method its type declarations do not list yet.
    const getTaskOutput = (
      state.query as unknown as {
        getTaskOutput?: (taskId: string) => Promise<{ output?: unknown; total_bytes?: unknown; truncated?: unknown }>;
      } | null
    )?.getTaskOutput;
    if (!state.query || typeof getTaskOutput !== "function") {
      throw new AgentFailureError({
        kind: state.query ? "protocol-error" : "transport-closed",
        message: state.query
          ? "This Claude version cannot show background task output; update Claude Code."
          : "This task's output is no longer available.",
        stage: "readBackgroundTaskOutput",
        agentId: this.agentId,
      });
    }
    let reply: { output?: unknown; total_bytes?: unknown; truncated?: unknown };
    try {
      reply = await getTaskOutput.call(state.query, opts.taskId);
    } catch {
      // Native error text can carry private paths or commands.
      throw new AgentFailureError({
        kind: "protocol-error",
        message: "Claude could not read that background task's output.",
        stage: "readBackgroundTaskOutput",
        agentId: this.agentId,
      });
    }
    return {
      taskId: opts.taskId,
      output: typeof reply?.output === "string" ? reply.output : "",
      totalBytes: typeof reply?.total_bytes === "number" && reply.total_bytes >= 0 ? reply.total_bytes : 0,
      truncated: reply?.truncated === true,
    };
  }

  async setMode(opts: { sessionId: string; modeId: string }): Promise<void> {
    const state = this.mustState(opts.sessionId);
    const requestedMode = normalizeModeId(opts.modeId);
    const mode = requestedMode;
    // The mode we report back to the renderer — normally the requested id,
    // but a model-gated "auto" degrades to accept-edits (see catch below).
    let appliedId =
      requestedMode && mode !== requestedMode ? mode : opts.modeId;
    let claudeApplied: ClaudeMode | undefined;
    if (mode) {
      const revision = (this.permissionModeRevisions.get(state) ?? 0) + 1;
      this.permissionModeRevisions.set(state, revision);
      const stillCurrent = () => this.sessions.get(opts.sessionId) === state && this.permissionModeRevisions.get(state) === revision;
      if (state.permissionMode === "plan" && mode === "bypass") state.plansOn = true;
      // Nobody clicks through the modes in the moment after a plan's yes.
      const approved = Date.now() - (state.planApprovedAt ?? -Infinity) < 1_000;
      state.planApprovedAt = undefined;
      state.permissionMode = mode;
      state.bypassHolds = false;
      let forbidden = false;
      // Apply live to an alive query (the SDK supports mid-session mode
      // changes — a per-turn-spawn adapter can't do this). This does NOT
      // interrupt the current turn; it changes the gate for subsequent
      // tools.
      try {
        // 0.3.337 answers with the mode it applied, which a managed setting
        // can change (for example, Auto disabled by the organization).
        const response = await state.query?.setPermissionMode(toSdkPermissionMode(mode));
        state.plansOn = false;
        const applied = response?.mode ? defaultModeTokenToClaudeMode(response.mode) : undefined;
        if (applied && applied !== mode && stillCurrent()) {
          state.permissionMode = applied;
          appliedId = applied;
          claudeApplied = applied;
        }
      } catch (error) {
        if (!stillCurrent()) return;
        // Settings can forbid Bypass, an organization's among them. Any other
        // refusal only says that this query was built without it.
        forbidden = mode === "bypass" && /disabled by settings|is on hold/i.test(error instanceof Error ? error.message : String(error));
        // A LIVE query can reject "auto": the classifier is MODEL-GATED
        // ("Cannot set permission mode to auto: auto mode unavailable for
        // this model" — e.g. Haiku, verified on CLI 2.1.170/2.1.186).
        // Without a fallback the session silently stays in its previous
        // mode while the UI says Auto — the "Auto asks for every Edit/Bash"
        // bug. Degrade to acceptEdits: the closest posture-Auto semantics
        // the model supports (auto-approve edits, still ask for the rest).
        // Any other throw keeps the old contract: mode stored, applied at
        // the next query creation (where reconcileAdvertisedPermissionMode
        // re-checks what the CLI actually honored).
        if (mode === "auto" && state.query) {
          try {
            const response = await state.query.setPermissionMode("acceptEdits");
            if (!stillCurrent()) return;
            const applied = (response?.mode ? defaultModeTokenToClaudeMode(response.mode) : undefined) ?? "accept-edits";
            state.permissionMode = applied;
            appliedId = applied;
            if (applied !== mode) claudeApplied = applied;
          } catch {
            /* between turns / dead query — reconciled at next creation */
          }
        }
      }

      if (!stillCurrent()) return;

      // For code-only sessions, if the user switches to "Full Access"
      // (bypass) while a tool-permission prompt is OPEN, the turn is
      // blocked inside canUseTool waiting on a decision — and setMode alone
      // never releases it, so the agent "stops" mid-turn (the reported
      // bug). "Full Access" means "stop asking, allow it", so auto-approve
      // every pending request for this session; the blocked turn then
      // proceeds instead of hanging until the response timeout. Only once the
      // person has stayed in it: passing it on the way to another mode is no yes.
      // From then on it holds for the rest of this turn as well.
      if (state.permissionMode === "bypass" && state.query && !forbidden) {
        const release = setTimeout(() => {
          if (!stillCurrent()) return;
          state.bypassHolds = true;
          // However much is allowed, Claude goes on planning until it hears that Plan is over. Its normal mode says so, also in a running turn.
          if (state.plansOn) void state.query?.setPermissionMode("default").catch(() => {});
          state.plansOn = false;
          for (const [permissionId, resolve] of state.pendingPermissions) {
            // Native once-only gates and plans still need their own deliberate decision.
            if (resolve.requiresExplicitApproval) continue;
            state.pendingPermissions.delete(permissionId);
            resolve({
              outcome: { outcome: "selected", optionId: "allow_once" },
            } as RequestPermissionResponse);
          }
        }, approved ? 0 : FULL_ACCESS_STAYS_MS);
        release.unref?.();
      }
      if (claudeApplied) this.emitClaudeAppliedMode(opts.sessionId, mode, claudeApplied);
    }
    this.ctx.emit.onSessionUpdate(this.agentId, {
      sessionId: opts.sessionId,
      update: {
        sessionUpdate: "current_mode_update",
        currentModeId: appliedId,
      } as never,
    });
  }

  /** Claude ran another mode than the one chosen: a managed setting changed it,
   * or Auto is unavailable for the model. The person's own mode changes show
   * only in the pill; this one also leaves a "Switched to" row explaining why
   * the next action asks or doesn't. */
  private emitClaudeAppliedMode(sessionId: string, requested: ClaudeMode, applied: ClaudeMode): void {
    this.ctx.emit.onSessionUpdate(this.agentId, {
      sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: `claude-applied-mode-${randomUUID()}`,
        title: `Switched to ${MODES.find((entry) => entry.id === applied)?.name ?? applied}`,
        kind: "harness_switch",
        status: "completed",
        rawInput: { provider: "claude", fromModeId: requested, toModeId: applied },
      },
    });
  }

  /** Reconcile our mode state with what the CLI's `system/init` says is
   *  ACTUALLY in effect. The two can diverge because "auto" is MODEL-GATED
   *  (no permission classifier on e.g. Haiku) and the CLI communicates that
   *  in two ways: a mid-session setPermissionMode("auto") throws, but a
   *  creation-time `permissionMode: "auto"` is SILENTLY downgraded to
   *  "default" (both verified on CLI 2.1.170 and 2.1.186). Left alone, that
   *  silent downgrade is the "Auto mode asks for every Edit/Bash" bug: the
   *  pill shows Auto while the session prompts like Default. When we wanted
   *  auto and didn't get it, degrade to acceptEdits — the closest available
   *  posture-Auto semantics (auto-approve edits, still ask for the rest).
   *  For any other mismatch, adopt the CLI's advertised mode. Either way the
   *  renderer gets a truthful current_mode_update (accept-edits still folds
   *  into the "Auto" posture bucket, so the pill stays on Auto). */
  private async reconcileAdvertisedPermissionMode(
    state: SdkSession,
    q: Query,
    advertised: string | undefined,
    allowAutoFallback = true,
  ): Promise<void> {
    if (!advertised || state.disposed || state.query !== q) return;
    // What Claude runs in while the person's Bypass holds in a query that was built without it. It changes nothing of theirs.
    if (advertised === "default" && state.permissionMode === "bypass" && !state.queryAllowsBypass) return;
    let applied = defaultModeTokenToClaudeMode(advertised);
    if (!applied) return;
    const revision = (this.permissionModeRevisions.get(state) ?? 0) + 1;
    this.permissionModeRevisions.set(state, revision);
    if (advertised === toSdkPermissionMode(state.permissionMode)) return;
    if (allowAutoFallback && state.permissionMode === "auto") {
      try {
        await q.setPermissionMode("acceptEdits");
        applied = "accept-edits";
      } catch {
        /* keep the CLI's own downgrade */
      }
    }
    if (
      state.disposed || state.query !== q ||
      this.permissionModeRevisions.get(state) !== revision
    ) return;
    if (!applied || applied === state.permissionMode) return;
    // Only the mode the query started with; native plan entry and exit have
    // their own transcript rows.
    if (allowAutoFallback) this.emitClaudeAppliedMode(state.zerosSessionId, state.permissionMode, applied);
    state.permissionMode = applied;
    this.ctx.emit.onSessionUpdate(this.agentId, {
      sessionId: state.zerosSessionId,
      update: {
        sessionUpdate: "current_mode_update",
        currentModeId: applied,
      } as never,
    });
  }

  private queryModeRequiresRestart(state: SdkSession, mode = state.permissionMode): boolean {
    return (mode === "bypass") !== state.queryAllowsBypass;
  }

  /** Change the model of a live session without rebuilding it. Applies to
   *  the next turn (the SDK can't swap the model mid-turn). Persisted on the
   *  session so buildOptions uses it if the query is later recreated. */
  async setModel(opts: { sessionId: string; model: string }): Promise<void> {
    const state = this.sessions.get(opts.sessionId);
    if (!state || !opts.model.trim()) return;
    const sdkModel = claudeSdkModel(opts.model.trim(), state.env);
    state.model = opts.model.trim();
    state.modelSelection.select(state.model);
    state.pendingModelReapply = { model: state.model };
    // The fallback detector compares against the current primary;
    // re-arm so a live model switch isn't misread as an overload fallback.
    state.translator.armFallbackDetection(state.model, false);
    const query = state.query;
    if (!query) return;
    const control = { query };
    state.contextUsageModelControl = control;
    state.contextUsageRevision++;
    try {
      await this.setQueryModelWithinDeadline(query, sdkModel);
    } catch {
      /* A pending model selection is reapplied before the next prompt. */
    } finally {
      if (state.contextUsageModelControl === control) {
        state.contextUsageModelControl = undefined;
        if (state.query === query) void this.emitContextUsage(state);
      }
    }
  }

  private async setQueryModelWithinDeadline(query: NonNullable<SdkSession["query"]>, model?: string): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([query.setModel(model), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Claude model update timed out.")), 5_000);
        timer.unref?.();
      })]);
    } finally { clearTimeout(timer); }
  }

  /** Live config update: re-derive the composer knobs (effort/fast/ultracode/
   *  add-dirs/allow-deny) from the new env and apply them to the RUNNING query
   *  via applyFlagSettings — no recreation, so an in-flight turn isn't
   *  disturbed. Two knobs the flag-settings layer can't express live —
   *  CLAUDE_MAX_TURNS (a creation-time Options.maxTurns) and the "max" effort
   *  tier (a top-level Options.effort, not a Settings.effortLevel) — instead
   *  need a fresh query; we restart ONLY when idle (never mid-turn) so the
   *  next prompt picks them up via buildOptions, preserving resume. */
  async updateConfig(opts: {
    sessionId: string;
    env: Record<string, string>;
  }): Promise<void> {
    const state = this.sessions.get(opts.sessionId);
    if (!state) return;
    const prevEnv = state.env ?? {};
    const incomingModel = opts.env.ANTHROPIC_MODEL?.trim() || undefined;
    const currentModel =
      state.model ?? prevEnv.ANTHROPIC_MODEL?.trim() ?? undefined;
    const modelChanged = Boolean(
      incomingModel && incomingModel !== currentModel,
    );
    // opts.env is the composer's CURRENT snapshot (from envForChat), which emits
    // the Fast/add-dirs knobs BY OMISSION (absent = off / none). A plain merge
    // can't delete a key, so a stale "on" value would survive a toggle-OFF —
    // fastMode/dirs silently stuck (the live-clear contract in buildFlagSettings
    // defeated upstream). Drop those by-omission keys from the prior env first so
    // the incoming snapshot is authoritative, while still preserving the
    // creation-time provider keys (CLAUDE_*/ANTHROPIC_* from deriveProviderEnv)
    // that envForChat does NOT carry.
    const carried = { ...prevEnv };
    delete carried.ZEROS_FAST_MODE;
    delete carried.ZEROS_SPEED;
    delete carried.ZEROS_THINKING_EFFORT;
    delete carried.ZEROS_ADDITIONAL_DIRS;
    // Retired app configuration must not survive older clients or saved env.
    delete carried.CLAUDE_FALLBACK_MODEL;
    delete carried.CLAUDE_MAX_BUDGET_USD;
    delete carried[CLAUDE_IDLE_TIMEOUT_ENV_VAR];
    delete carried[CLAUDE_AUTO_MEMORY_ENV_VAR];
    delete carried[CLAUDE_IDLE_COMPACTION_ENV_VAR];
    delete carried[CLAUDE_OUTPUT_STYLE_ENV_VAR];
    delete carried[CLAUDE_AUTO_COMPACT_WINDOW_ENV_VAR];
    state.env = { ...carried, ...opts.env };
    delete state.env.CLAUDE_FALLBACK_MODEL;
    delete state.env.CLAUDE_MAX_BUDGET_USD;
    const maxTurnsChanged =
      prevEnv.CLAUDE_MAX_TURNS !== state.env.CLAUDE_MAX_TURNS;
    const maxEffortToggled =
      (prevEnv.ZEROS_THINKING_EFFORT === "max") !==
      (state.env.ZEROS_THINKING_EFFORT === "max");
    // Stage creation-only changes before the live model update can suspend.
    if (maxTurnsChanged || maxEffortToggled) state.pendingRestart = true;
    // The composer sends a complete native-config snapshot. Keep the live SDK
    // query and the creation-time state aligned even when this update arrives
    // without a preceding AGENT_SET_MODEL (relay/recovery paths do exactly
    // that). setModel also re-arms fallback detection for the new primary.
    if (modelChanged && incomingModel) {
      await this.setModel({ sessionId: opts.sessionId, model: incomingModel });
    }
    // Preserve the original idleSince while re-scheduling: shortening a
    // timeout below time already elapsed releases immediately; lengthening it
    // extends the same idle interval rather than restarting the clock.
    this.refreshIdleTeardown(state);
    if (!maxTurnsChanged && !maxEffortToggled) {
      try {
        const settings = {
          ...this.buildFlagSettings(state),
          // On restores the lower-precedence native policy. Omission cannot
          // clear a live false override, and true cannot force-enable it.
          idleCompaction: state.env[CLAUDE_IDLE_COMPACTION_ENV_VAR] === "1" ? null : false,
          // Default clears the flag-layer window so Claude's own rule applies.
          autoCompactWindow: claudeAutoCompactWindowFromEnv(state.env) ?? null,
        };
        await state.query?.applyFlagSettings(
          state.env.ZEROS_THINKING_EFFORT?.trim()
            ? settings
            : {
                ...settings,
                // applyFlagSettings shallow-merges and drops `undefined` during
                // serialization. Explicit null is the SDK's reset operation;
                // without it, switching to a model with no effort knob leaves
                // the prior model's live effort override in place.
                effortLevel: null,
              },
        );
      } catch {
        /* older CLI / between turns — staged for next creation */
      }
      return;
    }
  }

  /** Local connection change (API key, CLI login or saved account). The CLI
   * reads credentials only at spawn, so the next turn runs in a new query that
   * resumes this conversation. A running turn and its background work keep the
   * process they started with until that turn boundary. */
  async updateCredentials(opts: ProviderCredentialUpdate): Promise<void> {
    const state = this.sessions.get(opts.sessionId);
    if (!state) return;
    // The live process writes under the root it started with.
    const from = state.pendingHistoryCarry?.from ?? nativeHistoryRoot("claude", state.env);
    state.env = withProviderConnection(state.env, opts);
    state.cliBinary = opts.cliBinary?.trim() || undefined;
    state.modelState = this.modelDiscovery.capture(opts.authenticationContext);
    if (this.canDetachIdleQuery(state)) this.detachIdleQuery(state);
    else if (state.query) state.pendingRestart = true;
    const to = nativeHistoryRoot("claude", state.env);
    state.pendingHistoryCarry = from === to ? undefined : { from, to };
    await this.settleHistoryCarry(state);
  }

  /** Claude keeps a conversation under its config root; without a copy,
   * resuming under another account reports "No conversation found". The copy
   * waits until no process writes the conversation, and every path that
   * starts a query settles it first. */
  private async settleHistoryCarry(state: SdkSession): Promise<void> {
    const carry = state.pendingHistoryCarry;
    if (!carry || state.query) return;
    state.pendingHistoryCarry = undefined;
    if (!state.claudeSessionId) return;
    await carryClaudeConversation({ ...carry, sessionId: state.claudeSessionId }).catch((error) => {
      this.ctx.emit.onAgentStderr(
        this.agentId,
        `[claude-sdk] conversation history was not carried to the new connection: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
  }

  // ── permission round-trip (replaces the PreToolUse HTTP hook) ──

  respondToPermission(opts: {
    permissionId: string;
    response: RequestPermissionResponse;
  }): boolean {
    for (const state of this.sessions.values()) {
      const resolver = state.pendingPermissions.get(opts.permissionId);
      if (!resolver) continue;
      state.pendingPermissions.delete(opts.permissionId);
      resolver(opts.response);
      return true;
    }
    return false;
  }

  /** The SDK calls this before running any tool that isn't auto-allowed.
   *  We raise the same permission UI the hook path used, await the user's
   *  decision (keyed by permissionId so N concurrent/subagent requests
   *  resolve independently — no deadlock), and map it to allow/deny. */
  private canUseTool(
    state: SdkSession,
    nativeChromeEnabled: boolean,
    zerosControlServers: ReadonlySet<string> = new Set(),
  ) {
    return (
      toolName: string,
      input: Record<string, unknown>,
      options: {
        signal: AbortSignal;
        toolUseID?: string;
        /** Newer SDKs provide user-facing request copy/correlation metadata.
         * They enrich the canonical PermissionCard only; helper identity never
         * selects a separate renderer. */
        title?: string;
        displayName?: string;
        description?: string;
        requestId?: string;
        agentID?: string;
        mcpServer?: { name: string; source: string };
        defaultToNo?: boolean;
        suppressAlwaysAllowRule?: boolean;
        autoModeUnchecked?: true;
        matchedAskRule?: {
          source: string;
          toolName: string;
          ruleContent?: string;
        };
        /** SDK-proposed permission rules for "always allow". We persist the
         *  scoped `addRules` ones (re-destined to localSettings) as the project
         *  rule; edit tools with no such rule fall back to a family allow (see
         *  the projectRules computation below). */
        suggestions?: PermissionUpdate[];
      },
    ): Promise<PermissionResult> => {
      // AskUserQuestion is a QUESTION, not a permission gate — route it to the
      // blocking question channel instead of a spurious Allow/Deny card. This
      // canUseTool path is the DEMONSTRABLE one (it fires today); onUserDialog
      // is wired defensively (see options block) for SDK versions that route it
      // there instead. Deduped by toolUseID so at most one card appears.
      if (/^AskUserQuestion$/i.test(toolName)) {
        return this.handleAskUserQuestionTool(state, input, options);
      }
      if (isClaudeChromeTool(toolName, nativeChromeEnabled, options.mcpServer)) {
        return this.requestClaudeChromePermission(
          state,
          toolName,
          input,
          options,
        );
      }
      if (
        state.permissionMode !== "plan" &&
        // The gateway asks by itself, for each of its tools that a person set to Ask.
        (isZerosControlTool(toolName, zerosControlServers, options.mcpServer) && (!state.eachStep || options.mcpServer?.name === MCP_GATEWAY_SERVER_NAME) ||
          !state.eachStep && isZerosControlShellCommand(toolName, input, zerosControlServers)) &&
        // Explicit user and SDK approval requirements win for every control
        // namespace, including browser and computer actions.
        !claudeRequiresExplicitApproval(options)
      ) {
        return Promise.resolve({ behavior: "allow", updatedInput: input });
      }
      // A rule for this chat or project would also cover a later retry outside the host's sandbox.
      const requiresExplicitApproval = claudeRequiresExplicitApproval(options) ||
        (Boolean(this.ctx.hostSandboxDenied) && state.hostSandbox?.available === true && claudeToolRunsOutsideSandbox(toolName, input));
      const permissionId = randomUUID();
      const toolCallId = options.toolUseID ?? `${Date.now()}`;
      // Only edits can fall back to a tool-wide rule. A shell rule must come from the SDK.
      const scopedRules = (options.suggestions ?? [])
        .filter(s => s.type === "addRules").filter(s => s.behavior === "allow")
        .map((s) => ({ ...s, destination: "localSettings" as const }));
      let projectRules: PermissionUpdate[] = requiresExplicitApproval ? [] : scopedRules;
      let projectName = this.ctx.onHost ? "Allow for this project" : claudeRuleName("project", scopedRules);
      if (!requiresExplicitApproval && scopedRules.length === 0 && EDIT_TOOLS.has(toolName)) {
        projectRules = [
          {
            type: "addRules",
            rules: [...EDIT_TOOLS].map((t) => ({ toolName: t })),
            behavior: "allow",
            destination: "localSettings",
          },
        ];
        projectName = "Allow all edits in this project";
      }
      const offerProject = projectRules.length > 0;
      const request: RequestPermissionRequest = {
        sessionId: state.zerosSessionId,
        ...(requiresExplicitApproval
          ? { requiresExplicitApproval: true, allowLocalPolicies: false }
          : {}),
        ...(typeof options.title === "string" && options.title.trim()
          ? { title: options.title.trim() }
          : {}),
        ...claudeAutoUncheckedGate(options),
        ...(this.ctx.onHost && offerProject && { host: { rules: projectRules.flatMap(update => "rules" in update ? update.rules : []) } }),
        nativeRequestId:
          typeof options.requestId === "string" && options.requestId
            ? options.requestId
            : (options.toolUseID ?? permissionId),
        toolCall: {
          toolCallId,
          title: toolName,
          kind: "other",
          rawInput: input,
          status: "pending",
        },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          ...(!requiresExplicitApproval
            ? [{ optionId: "allow_always", name: this.ctx.onHost ? "Allow for this chat" : chatApprovalName(toolName, input.command), kind: "allow_always" }]
            : []),
          ...(offerProject
            ? [
                {
                  optionId: "allow_project",
                  name: projectName,
                  kind: "allow_always_project",
                },
              ]
            : []),
          { optionId: "reject_once", name: "Deny", kind: "reject_once" },
        ],
      } as never;

      return new Promise<PermissionResult>((resolve) => {
        let settled = false;
        const finish = (result: PermissionResult) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          options.signal.removeEventListener("abort", onAbort);
          this.ctx.emit.onPermissionSettled?.(
            this.agentId,
            permissionId,
            state.zerosSessionId,
          );
          resolve(result);
        };
        const allow = (updatedPermissions?: PermissionUpdate[]) =>
          finish(
            updatedPermissions && updatedPermissions.length > 0
              ? { behavior: "allow", updatedInput: input, updatedPermissions }
              : { behavior: "allow", updatedInput: input },
          );
        // Deny WITHOUT interrupt — the model is told the tool was refused and
        // keeps going (e.g. denying ExitPlanMode must keep the session
        // planning, not kill the turn).
        const deny = () =>
          finish({
            behavior: "deny",
            message: "User denied this tool call.",
          });

        // Map the picked option → SDK result. "Allow for this project" persists
        // `projectRules` to localSettings (`.claude/settings.local.json`) so the
        // rule survives across chats/CLI AND the session stops re-prompting.
        // "Allow once"/"Allow for this chat" just allow. Cancelled / unknown /
        // timeout / abort → deny.
        const unanswered = () => finish({ behavior: "deny", message: "Nobody answered." });
        const settle = (response: RequestPermissionResponse) => {
          const outcome = (
            response as { outcome?: { outcome?: string; optionId?: string } }
          ).outcome;
          const optionId =
            outcome?.outcome === "selected" ? (outcome.optionId ?? "") : "";
          // Validate at the adapter too: a stale renderer choice must not
          // restore a broader grant that this particular ask never offered.
          if (!request.options.some((option) => option.optionId === optionId)) {
            unanswered();
            return;
          }
          if (optionId === "allow_project") {
            if (projectRules.length > 0) state.translator.noteProjectRuleTool(options.toolUseID);
            allow(projectRules);
          } else if (optionId === "allow_once" || optionId === "allow_always") {
            if (toolName === "ExitPlanMode") state.planApprovedAt = Date.now();
            allow();
          } else {
            if (optionId === "reject_once") state.translator.noteCommandDenied(options.toolUseID, this.ctx.onHost);
            deny();
          }
        };

        // If the whole query aborts (cancel/dispose) while we're waiting,
        // release the gate so the SDK can unwind.
        const onAbort = () => {
          if (!state.pendingPermissions.has(permissionId)) return;
          state.pendingPermissions.delete(permissionId);
          unanswered();
        };
        const timer = this.ctx.onHost ? setTimeout(onAbort, PERMISSION_RESPONSE_TIMEOUT_MS) : undefined;
        timer?.unref?.();
        options.signal.addEventListener("abort", onAbort, { once: true });

        state.pendingPermissions.set(permissionId, Object.assign(settle, { requiresExplicitApproval: requiresExplicitApproval || toolName === "ExitPlanMode" }));
        if (options.signal.aborted) {
          onAbort();
          return;
        }
        this.ctx.emit.onPermissionRequest(this.agentId, permissionId, request);
      });
    };
  }

  /** Preserve Claude in Chrome's own approval semantics. The bundled CLI
   * offers one action or one domain for THIS session. Its domain suggestion
   * must never be rewritten into `.claude/settings.local.json`, and Zeros-side
   * title policies must never replay it across a later native request. */
  private requestClaudeChromePermission(
    state: SdkSession,
    toolName: string,
    input: Record<string, unknown>,
    options: {
      signal: AbortSignal;
      toolUseID?: string;
      title?: string;
      displayName?: string;
      description?: string;
      requestId?: string;
      suggestions?: PermissionUpdate[];
      defaultToNo?: boolean;
      suppressAlwaysAllowRule?: boolean;
      autoModeUnchecked?: true;
      matchedAskRule?: {
        source: string;
        toolName: string;
        ruleContent?: string;
      };
    },
  ): Promise<PermissionResult> {
    const permissionId = randomUUID();
    const requiresExplicitApproval =
      options.defaultToNo === true || options.suppressAlwaysAllowRule === true || options.autoModeUnchecked === true;
    const domain = requiresExplicitApproval ? null : claudeChromeSessionPermission(options);
    const request: RequestPermissionRequest = {
      sessionId: state.zerosSessionId,
      title:
        typeof options.title === "string" && options.title.trim()
          ? options.title.trim()
          : "Claude in Chrome wants to use your browser",
      ...claudeAutoUncheckedGate(options),
      nativeRequestId:
        typeof options.requestId === "string" && options.requestId
          ? options.requestId
          : (options.toolUseID ?? permissionId),
      useOptionNames: !requiresExplicitApproval,
      allowLocalPolicies: false,
      ...(requiresExplicitApproval ? { requiresExplicitApproval: true } : {}),
      toolCall: {
        toolCallId: options.toolUseID ?? `${Date.now()}`,
        title:
          typeof options.displayName === "string" && options.displayName.trim()
            ? options.displayName.trim()
            : "Claude in Chrome",
        kind: "mcp",
        rawInput: input,
        status: "pending",
      },
      options: [
        { optionId: "allow_once", name: "Allow", kind: "allow_once" },
        ...(domain
          ? [
              {
                optionId: "allow_chrome_domain",
                name: `Allow all actions on ${domain.host} for this session`,
                kind: "allow_always" as const,
              },
            ]
          : []),
        { optionId: "reject_once", name: "Deny", kind: "reject_once" },
      ],
    };

    return new Promise<PermissionResult>((resolve) => {
      let settled = false;
      const finish = (result: PermissionResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal.removeEventListener("abort", onAbort);
        this.ctx.emit.onPermissionSettled?.(
          this.agentId,
          permissionId,
          state.zerosSessionId,
        );
        resolve(result);
      };
      const deny = () =>
        finish({
          behavior: "deny",
          message: "User denied this browser action.",
        });
      const unanswered = () => finish({ behavior: "deny", message: "Nobody answered." });
      const settle = (response: RequestPermissionResponse) => {
        const outcome = response.outcome;
        if (outcome.outcome !== "selected") return unanswered();
        if (outcome.optionId === "allow_once") {
          return finish({ behavior: "allow", updatedInput: input });
        }
        if (outcome.optionId === "allow_chrome_domain" && domain) {
          return finish({
            behavior: "allow",
            updatedInput: input,
            updatedPermissions: domain.updates,
          });
        }
        deny();
      };
      const onAbort = () => {
        if (!state.pendingPermissions.has(permissionId)) return;
        state.pendingPermissions.delete(permissionId);
        unanswered();
      };
      const timer = this.ctx.onHost ? setTimeout(onAbort, PERMISSION_RESPONSE_TIMEOUT_MS) : undefined;
      timer?.unref?.();
      options.signal.addEventListener("abort", onAbort, { once: true });
      state.pendingPermissions.set(permissionId, Object.assign(settle, { requiresExplicitApproval }));
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      this.ctx.emit.onPermissionRequest(this.agentId, permissionId, request);
    });
  }

  private async handleAskUserQuestionHook(
    state: SdkSession,
    input: Record<string, unknown>,
    toolUseID: string | undefined,
    signal: AbortSignal,
    ownsQuery: () => boolean,
  ): Promise<ReturnType<typeof claudeQuestionHookOutput>> {
    if (!ownsQuery() || signal.aborted) return claudeQuestionHookOutput(input);
    let pending: PendingQuestion | undefined;
    try {
      const pq = this.raiseQuestion(state, toolUseID, input, question => {
        pending = question;
        if (question.hookResponse) return;
        question.hookResponse = new Promise(resolve => { question.hookResolve = resolve; });
        const abort = () => this.settleQuestion(state, question.questionId, { outcome: "dismissed" });
        signal.addEventListener("abort", abort, { once: true });
        question.detach.push(() => signal.removeEventListener("abort", abort));
        if (signal.aborted) abort();
      });
      const response = await pq.hookResponse!;
      return claudeQuestionHookOutput(pq.input, ownsQuery() && !signal.aborted ? response : undefined);
    } catch {
      if (pending) this.settleQuestion(state, pending.questionId, { outcome: "dismissed" });
      return claudeQuestionHookOutput(input);
    }
  }

  /** canUseTool path (B): park the tool resolver on the question. */
  private handleAskUserQuestionTool(
    state: SdkSession,
    input: Record<string, unknown>,
    options: { signal: AbortSignal; toolUseID?: string },
  ): Promise<PermissionResult> {
    return new Promise<PermissionResult>((resolve) => {
      this.raiseQuestion(state, options.toolUseID, input, (pq) => {
        pq.toolResolve = resolve;
        const onAbort = () =>
          this.settleQuestion(state, pq.questionId, { outcome: "dismissed" });
        options.signal.addEventListener("abort", onAbort, { once: true });
        pq.detach.push(() =>
          options.signal.removeEventListener("abort", onAbort),
        );
      });
    });
  }

  /** onUserDialog path (A): the SDK's blocking dialog channel. */
  private onUserDialog(state: SdkSession) {
    return (
      request: UserDialogRequest,
      options?: { signal: AbortSignal },
    ): Promise<UserDialogResult> => {
      const payload = request.payload as Record<string, unknown> | undefined;
      const hasQuestions =
        Array.isArray(payload?.questions) &&
        (payload!.questions as unknown[]).length > 0;
      // Diagnostic: surfaces the real dialogKind in the user's Mac
      // logs so we can confirm whether AskUserQuestion flows through here.
      this.ctx.emit.onAgentStderr(
        this.agentId,
        `[zeros] onUserDialog dialogKind=${request.dialogKind} hasQuestions=${hasQuestions}`,
      );
      if (request.dialogKind === "permission_workflow" && payload) {
        return this.raiseWorkflowApproval(
          state,
          request,
          payload,
          options?.signal,
        );
      }
      // The SDK contract requires unrecognized kinds be answered `cancelled`.
      if (!hasQuestions) return Promise.resolve({ behavior: "cancelled" });
      return new Promise<UserDialogResult>((resolve) => {
        this.raiseQuestion(state, request.toolUseID, payload!, (pq) => { pq.dialogResolve = resolve; });
      });
    };
  }

  /** MCP servers can synchronously ask the SDK host for structured form data
   * or confirmation before opening an authorization URL. Leaving
   * Options.onElicitation unset makes the SDK decline every request, which is
   * indistinguishable from a broken MCP tool in the chat. Park the callback on
   * the same canonical question card used by AskUserQuestion. */
  private onElicitation(state: SdkSession) {
    return (
      native: ElicitationRequest,
      options: { signal: AbortSignal },
    ): Promise<ElicitationResult> => {
      if (state.pendingElicitations.size >= MAX_PENDING_MCP_ELICITATIONS) {
        this.ctx.emit.onAgentStderr(
          this.agentId,
          `[zeros] refusing concurrent MCP elicitation above ${MAX_PENDING_MCP_ELICITATIONS}; responding cancel`,
        );
        return Promise.resolve({ action: "cancel" });
      }
      const questionId = randomUUID();
      const nativeRequestId =
        native.elicitationId || `${native.serverName || "mcp"}:${questionId}`;
      const toolCallId = `mcp-elicitation:${nativeRequestId}`;
      const request = buildMcpElicitationQuestion({
        sessionId: state.zerosSessionId,
        questionId,
        nativeRequestId,
        toolCallId,
        request: native,
        expiresAt: Date.now() + PERMISSION_RESPONSE_TIMEOUT_MS,
        serverUrl: configuredMcpServerUrl(state.mcpServers ?? this.ctx.mcpServers, native.serverName),
      });

      return new Promise<ElicitationResult>((resolve) => {
        const timer = setTimeout(() => {
          this.settleElicitation(state, questionId, {
            outcome: "dismissed",
          });
        }, PERMISSION_RESPONSE_TIMEOUT_MS);
        timer.unref?.();
        const onAbort = () => {
          this.settleElicitation(state, questionId, {
            outcome: "dismissed",
          });
        };
        options.signal.addEventListener("abort", onAbort, { once: true });
        const pending: PendingElicitation = {
          questionId,
          native,
          request,
          resolve,
          timer,
          detach: () => options.signal.removeEventListener("abort", onAbort),
        };
        state.pendingElicitations.set(questionId, pending);
        this.questionIndex.set(questionId, state);
        state.translator.emitBlockingQuestionToolCall(
          toolCallId,
          "MCP input requested",
          mcpElicitationAuditInput(native),
        );
        this.ctx.emit.onQuestionRequest(this.agentId, questionId, request);
        if (options.signal.aborted) onAbort();
      });
    };
  }

  /** Claude's native workflow gate is a blocking dialog, but visually it is
   * still the ONE PermissionCard. Only the title, phase pills, and row copy are
   * data-driven; the renderer/card chrome is shared with every other gate. */
  private raiseWorkflowApproval(
    state: SdkSession,
    dialog: UserDialogRequest,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<UserDialogResult> {
    const permissionId = randomUUID();
    const payloadRequestId =
      typeof payload.requestId === "string" && payload.requestId
        ? payload.requestId
        : undefined;
    const nativeRequestId =
      payloadRequestId ?? dialog.toolUseID ?? permissionId;
    const workflowName =
      typeof payload.workflowName === "string" && payload.workflowName.trim()
        ? payload.workflowName.trim()
        : "Workflow";
    const phases = parseWorkflowApprovalPhases(payload.script);
    // Every pill carries its own unit. Stating it once (first pill only) made
    // the rest read as bare numbers — and a pill is shown on its own, so
    // "Verify · 4" has nothing to inherit the unit from.
    const contextItems = phases.map((phase) =>
      phase.agents === null
        ? phase.title
        : `${phase.title} · ${phase.agents} ${
            phase.agents === 1 ? "agent" : "agents"
          }`,
    );
    const request: RequestPermissionRequest = {
      sessionId: state.zerosSessionId,
      title: "Workflow approval",
      nativeRequestId,
      ...(contextItems.length > 0 ? { contextItems } : {}),
      useOptionNames: true,
      toolCall: {
        toolCallId: dialog.toolUseID ?? nativeRequestId,
        title: "Workflow",
        kind: "other",
        status: "pending",
        rawInput: {
          workflowName,
          ...(typeof payload.description === "string"
            ? { description: payload.description }
            : {}),
        },
      },
      options: [
        { optionId: "allow_once", name: "Run once", kind: "allow_once" },
        {
          optionId: "allow_always",
          name: "Always allow in this chat",
          kind: "allow_always",
        },
        { optionId: "reject_once", name: "Deny", kind: "reject_once" },
      ],
    };

    return new Promise<UserDialogResult>((resolve) => {
      let settled = false;
      const finish = (result: UserDialogResult) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        this.ctx.emit.onPermissionSettled?.(
          this.agentId,
          permissionId,
          state.zerosSessionId,
        );
        resolve(result);
      };
      const onAbort = () => {
        if (!state.pendingPermissions.has(permissionId)) return;
        state.pendingPermissions.delete(permissionId);
        clearTimeout(timer);
        finish({ behavior: "cancelled" });
      };
      const timer = this.ctx.onHost ? setTimeout(onAbort, PERMISSION_RESPONSE_TIMEOUT_MS) : undefined;
      timer?.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
      state.pendingPermissions.set(permissionId, (response) => {
        clearTimeout(timer);
        const outcome = response.outcome;
        if (outcome.outcome !== "selected") {
          finish({ behavior: "cancelled" });
          return;
        }
        const optionId = outcome.optionId;
        if (optionId === "allow_once" || optionId === "allow_always") {
          finish({
            behavior: "completed",
            result: { behavior: "allow" },
          } as UserDialogResult);
        } else {
          finish({
            behavior: "completed",
            result: {
              behavior: "deny",
              message: "User denied this workflow.",
            },
          } as UserDialogResult);
        }
      });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      this.ctx.emit.onPermissionRequest(this.agentId, permissionId, request);
    });
  }

  /** Mint (or adopt, by toolUseID) a pending question and emit it once. `beforePublish`: a listener may answer while it is
   * told, so whatever waits for the answer is set there. */
  private raiseQuestion(
    state: SdkSession,
    toolUseID: string | undefined,
    input: Record<string, unknown>,
    beforePublish: (pending: PendingQuestion) => void,
  ): PendingQuestion {
    const existingId = toolUseID
      ? state.questionByToolUse.get(toolUseID)
      : undefined;
    const existing = existingId
      ? state.pendingQuestions.get(existingId)
      : undefined;
    if (existing) { beforePublish(existing); return existing; }

    const questionId = randomUUID();
    const request = buildClaudeQuestionRequest(
      state.zerosSessionId,
      questionId,
      toolUseID,
      input,
      Date.now() + PERMISSION_RESPONSE_TIMEOUT_MS,
    );
    const timer = setTimeout(() => {
      this.settleQuestion(state, questionId, { outcome: "dismissed" });
    }, PERMISSION_RESPONSE_TIMEOUT_MS);
    timer.unref?.();
    const pq: PendingQuestion = {
      questionId,
      toolUseID,
      input,
      request,
      timer,
      detach: [],
    };
    state.pendingQuestions.set(questionId, pq);
    if (toolUseID) state.questionByToolUse.set(toolUseID, questionId);
    this.questionIndex.set(questionId, state);
    beforePublish(pq);
    if (state.pendingQuestions.has(questionId)) this.ctx.emit.onQuestionRequest(this.agentId, questionId, request);
    return pq;
  }

  /** Settle a pending question — resolves whichever channel-resolvers parked. */
  private settleQuestion(
    state: SdkSession,
    questionId: string,
    outcome: QuestionResponse["outcome"],
  ): void {
    const pq = state.pendingQuestions.get(questionId);
    if (!pq) return;
    state.pendingQuestions.delete(questionId);
    if (pq.toolUseID) state.questionByToolUse.delete(pq.toolUseID);
    this.questionIndex.delete(questionId);
    clearTimeout(pq.timer);
    for (const off of pq.detach) off();
    pq.hookResolve?.({ outcome });

    if (outcome.outcome === "answered") {
      // Channel preference (2026-07-04): when the TOOL resolver is parked
      // (canUseTool fired — the demonstrably-working path), ALWAYS deliver
      // via deny+message, even if a dialog is also parked. The old dual-
      // channel path (`dialog completed` + `tool allow`) let the CLI run
      // AskUserQuestion natively after the allow — in a headless stdin-closed
      // process that can hang the turn forever if the CLI doesn't consume
      // the completed dialog result ("answered but still loading"). The
      // deny message is read by the model same-turn either way.
      if (pq.toolResolve) {
        pq.toolResolve({
          behavior: "deny",
          message: formatAnswerForClaude(pq.input, outcome.answers),
        });
        // A dialog parked for the same ask is now moot — release it.
        pq.dialogResolve?.({ behavior: "cancelled" });
      } else {
        // Dialog-only (A): complete it with the reconstructed output.
        pq.dialogResolve?.({
          behavior: "completed",
          result: buildAskUserQuestionOutput(pq.input, outcome.answers),
        });
      }
    } else {
      // Dismissed / timed out / aborted. Same channel preference as above:
      // the tool is ALWAYS denied (never allowed to run its native dialog in
      // a headless process); a parked dialog is cancelled alongside.
      pq.dialogResolve?.({ behavior: "cancelled" });
      const { stopped = false, unanswerable = false } = outcome.outcome === "dismissed" ? outcome : {};
      pq.toolResolve?.({
        behavior: "deny",
        ...(stopped && { interrupt: true }),
        message: stopped
          ? "The user stopped you without answering. Wait for their next message."
          : unanswerable
          ? "The user can't answer this here. Go on with your best judgment, and say in your reply what is still open."
          : "The user dismissed the question without answering; proceed with your best judgment or ask again if essential.",
      });
    }

    this.recordQuestionSettlement(
      state,
      questionId,
      pq.request,
      pq.toolUseID,
      outcome,
    );
  }

  private settleElicitation(
    state: SdkSession,
    questionId: string,
    outcome: QuestionResponse["outcome"],
  ): void {
    const pending = state.pendingElicitations.get(questionId);
    if (!pending) return;
    state.pendingElicitations.delete(questionId);
    this.questionIndex.delete(questionId);
    clearTimeout(pending.timer);
    pending.detach();

    const mapped = answerMcpElicitation(pending.native, { outcome });
    const sdkResult: ElicitationResult = {
      action: mapped.response.action,
      ...(mapped.response.content
        ? { content: mapped.response.content as never }
        : {}),
    };
    // Resolve the native SDK callback before best-effort transcript work so a
    // renderer/bridge failure can never strand the MCP tool.
    pending.resolve(sdkResult);
    // The mapper fails closed: a value that does not satisfy the requested
    // schema goes out as `cancel`, so the server got nothing. Receipt what was
    // delivered rather than what the user intended, and say so on the agent log
    // — the card is already gone by the time the mapping runs.
    // Only a fail-closed `cancel` is a surprise. Picking a Decline row is an
    // intentional refusal and reads correctly on its own.
    const delivered = deliveredQuestionOutcome(outcome, mapped.response);
    if (delivered !== outcome && mapped.response.action === "cancel") {
      this.ctx.emit.onAgentStderr(
        this.agentId,
        `[zeros] MCP request ${pending.request.nativeRequestId}: the submitted answer does not satisfy the requested schema — the request was cancelled and nothing was sent to the server`,
      );
    }
    this.recordQuestionSettlement(
      state,
      questionId,
      pending.request,
      pending.request.toolCallId,
      delivered,
    );
  }

  /** Durable transcript stamp + renderer delivery receipt shared by native
   * AskUserQuestion and host-side MCP elicitation. */
  private recordQuestionSettlement(
    state: SdkSession,
    questionId: string,
    request: QuestionRequest,
    nativeToolUseId: string | undefined,
    outcome: QuestionResponse["outcome"],
  ): void {
    // Everything here is best-effort AFTER the provider resolver.
    try {
      const mintedId = nativeToolUseId
        ? state.translator.toolCallIdFor(nativeToolUseId)
        : undefined;
      if (mintedId) {
        this.ctx.emit.onSessionUpdate(this.agentId, {
          sessionId: state.zerosSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: mintedId,
            status: "completed",
            rawOutput: {
              zerosQuestion: buildQuestionStamp(request, outcome),
            },
          },
        } as never);
      }
      this.ctx.emit.onQuestionSettled?.(
        this.agentId,
        questionId,
        state.zerosSessionId,
        outcome,
      );
    } catch (err) {
      try {
        this.ctx.emit.onAgentStderr(
          this.agentId,
          `[zeros] question settle emit failed for ${questionId}: ${String(err)}`,
        );
      } catch { /* Receipt diagnostics cannot strand a native question callback. */ }
    }
  }

  respondToQuestion(opts: {
    questionId: string;
    response: QuestionResponse;
    nativeRequestId?: string;
  }): boolean {
    // 1) Adapter-level index — survives a session rebuild that orphaned the
    //    state object out of `sessions` (the parked resolver is still live).
    const indexed = this.questionIndex.get(opts.questionId);
    if (indexed?.pendingQuestions.has(opts.questionId)) {
      this.settleQuestion(indexed, opts.questionId, opts.response.outcome);
      return true;
    }
    if (indexed?.pendingElicitations.has(opts.questionId)) {
      this.settleElicitation(indexed, opts.questionId, opts.response.outcome);
      return true;
    }
    // 2) Live-session scan by questionId.
    for (const state of this.sessions.values()) {
      if (state.pendingQuestions.has(opts.questionId)) {
        this.settleQuestion(state, opts.questionId, opts.response.outcome);
        return true;
      }
      if (state.pendingElicitations.has(opts.questionId)) {
        this.settleElicitation(state, opts.questionId, opts.response.outcome);
        return true;
      }
    }
    // 3) Vendor-id fallback: an SDK replay / session rebuild re-raised the
    //    SAME underlying ask under a fresh questionId, while the renderer
    //    deduped on nativeRequestId and kept the ORIGINAL id. The answer is
    //    for the same question — settle it by the vendor correlation id.
    if (opts.nativeRequestId) {
      const states = new Set([
        ...this.questionIndex.values(),
        ...this.sessions.values(),
      ]);
      for (const state of states) {
        for (const pq of state.pendingQuestions.values()) {
          if (pq.request.nativeRequestId === opts.nativeRequestId) {
            this.settleQuestion(state, pq.questionId, opts.response.outcome);
            return true;
          }
        }
        for (const pending of state.pendingElicitations.values()) {
          if (pending.request.nativeRequestId === opts.nativeRequestId) {
            this.settleElicitation(
              state,
              pending.questionId,
              opts.response.outcome,
            );
            return true;
          }
        }
      }
    }
    // No resolver anywhere — the question already settled (timeout / abort /
    // another client). The answer is dropped by design, but NEVER silently:
    // this is the "user answered and the agent kept loading" signature, and
    // the stderr line is how we find it in the field.
    this.ctx.emit.onAgentStderr(
      this.agentId,
      `[zeros] respondToQuestion: no pending question ${opts.questionId} (native ${opts.nativeRequestId ?? "-"}) — answer dropped (already settled or session rebuilt)`,
    );
    return false;
  }

  // ── account ───────────────────────────────────────────

  /** Read the signed-in Claude account via the SDK's `query.accountInfo()`.
   *  Prefers an already-live session's query (no extra process); falls back
   *  to a short-lived throwaway query when no chat is open. Best-effort — any
   *  failure (or an API-key / 3P backend, which carries no account identity)
   *  returns null so the panel shows "—". */
  async getAccountInfo(opts?: {
    liveOnly?: boolean;
    env?: Record<string, string>;
    executionBoundary?: PreparedBoundary;
  }): Promise<AccountDetails | null> {
    // Fast path: reuse a live session's query — no extra process.
    for (const state of this.sessions.values()) {
      if (!state.query) continue;
      try {
        return this.mapAccount(await state.query.accountInfo());
      } catch {
        /* fall through to a throwaway query */
      }
      break;
    }
    if (opts?.liveOnly) return null;
    // No live query → spin a throwaway one. accountInfo() is a control
    // request, so we keep an empty (never-fed) input open so no turn runs,
    // then close it. NOTE: that accountInfo() resolves on a pre-turn query is
    // verified only on a Mac with the claude CLI signed in — not in the
    // Linux cloud VM; on failure this degrades to null (panel shows "—").
    const input = new InputQueue<SDKUserMessage>();
    let q: Query | null = null;
    const containedProcesses = new Set<ContainedClaudeProcess>();
    try {
      q = this.queryFn({
        prompt: input,
        options: {
          cwd: this.ctx.projectRoot,
          ...(opts?.executionBoundary
            ? { env: stripEngineAuthorityEnv({ ...(opts.env ?? {}) }) }
            : opts?.env
              ? {
                  env: preserveAmbientConfigRoots({
                    ...(process.env as Record<string, string>),
                    ...opts.env,
                  }),
                }
              : {}),
          ...(opts?.executionBoundary
            ? {
                spawnClaudeCodeProcess: (spawnOptions) =>
                  spawnContainedClaudeProcess(
                    spawnOptions,
                    {
                      onSpawn: (tracked) => containedProcesses.add(tracked),
                      onStderr: (data) => {
                        const line = data.trimEnd();
                        if (line) {
                          this.ctx.emit.onAgentStderr(this.agentId, line);
                        }
                      },
                    },
                    opts.executionBoundary,
                  ),
              }
            : {}),
        },
      });
      const info = await Promise.race([
        q.accountInfo(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("accountInfo timeout")), 8_000),
        ),
      ]);
      return this.mapAccount(info);
    } catch {
      return null;
    } finally {
      input.end();
      try {
        q?.close();
      } catch {
        /* already closed */
      }
      await Promise.all(
        [...containedProcesses].map((tracked) =>
          terminateContainedClaudeProcess(tracked).catch(() => undefined),
        ),
      );
    }
  }

  /** Map the SDK's AccountInfo onto the panel's AccountDetails. Null when
   *  there's nothing identifying. `subscriptionType` is sent raw — the
   *  renderer title-cases it ("max" → "Max"). */
  private mapAccount(info: AccountInfo): AccountDetails | null {
    const email = info.email || undefined;
    const org = info.organization || undefined;
    const plan = info.subscriptionType || undefined;
    if (!email && !org && !plan) return null;
    return { provider: "Anthropic", plan, org, email };
  }

  // ── dispose ───────────────────────────────────────────

  private providerLog(sessionId: string): (message: string) => void {
    let onLog = this.providerLogs.get(sessionId);
    if (!onLog) {
      onLog = distinctProviderLog(message => this.ctx.emit.onAgentStderr(this.agentId, redactLogSecrets(message)));
      this.providerLogs.set(sessionId, onLog);
    }
    return onLog;
  }

  async disposeSession(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    // Drop the routing entry first: teardown must never leave a half-torn-down
    // session reachable, and a retry that re-entered it would only repeat the
    // same failure against the same dead handles.
    this.sessions.delete(sessionId);
    await this.teardown(state);
  }

  async dispose(): Promise<void> {
    this.providerLogs.clear();
    const states = Array.from(this.sessions.values());
    this.sessions.clear();
    await Promise.all(states.map((s) => this.teardown(s)));
    // teardown → settleQuestion already removed each entry; clear catches any
    // orphaned-state stragglers so a disposed adapter pins no session objects.
    this.questionIndex.clear();
  }

  private async teardown(state: SdkSession): Promise<void> {
    state.disposed = true;
    state.pendingModelControlStop?.();
    this.finishPendingSteers(state, "interrupted");
    state.cancelRequested = true;
    // Same reason as cancel(): a prompt() parked on a teardown seam must not
    // clear a stop that was recorded after it started.
    state.cancelSeq += 1;
    state.translator.endActivity();
    // Teardown detaches the query before its consumer unwinds. Settle our
    // outstanding send here because the consumer's generation guard will
    // correctly ignore that detached query, including any late result.
    const turn = state.turn;
    state.turn = null;
    state.turnMessageUuids.clear();
    turn?.resolve({ stopReason: "cancelled" });
    this.clearIdleTeardown(state);
    state.idleSince = null;
    // Release any open permission gates so canUseTool unwinds.
    for (const resolver of state.pendingPermissions.values()) {
      resolver({
        outcome: { outcome: "cancelled" },
      } as RequestPermissionResponse);
    }
    state.pendingPermissions.clear();
    // Release every parked question so onUserDialog / canUseTool and MCP
    // onElicitation callbacks unwind even when the SDK gave the callback a
    // request-local AbortSignal that is independent of this session abort.
    for (const questionId of [...state.pendingQuestions.keys()]) {
      this.settleQuestion(state, questionId, { outcome: "dismissed" });
    }
    for (const questionId of [...state.pendingElicitations.keys()]) {
      this.settleElicitation(state, questionId, { outcome: "dismissed" });
    }
    try {
      state.abort.abort();
    } catch {
      /* no-op */
    }
    state.input.end();
    try {
      state.query?.close();
    } catch {
      // The retained process-group handle below is authoritative. `close()`
      // throwing is benign only because teardown still proves that group gone.
    }
    state.query = null;
    this.clearCommandDiscovery(state);
    const processResults = await Promise.allSettled(
      [...state.containedProcesses].map((tracked) =>
        terminateContainedClaudeProcess(tracked),
      ),
    );
    if (state.consumer) {
      await state.consumer.catch(() => {});
    }
    await removeSessionDir(state.zerosSessionId).catch((err) => {
      console.warn(
        `[agents] claude-sdk session-dir cleanup failed for ${state.zerosSessionId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
    const processFailure = processResults.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (processFailure) throw processFailure.reason;
  }

  private async terminateContainedProcesses(
    state: SdkSession,
    processes: readonly ContainedClaudeProcess[],
  ): Promise<void> {
    const results = await Promise.allSettled(
      processes.map((tracked) => terminateContainedClaudeProcess(tracked)),
    );
    for (let index = 0; index < results.length; index += 1) {
      if (results[index]?.status === "fulfilled") {
        state.containedProcesses.delete(processes[index]!);
      }
    }
    const failure = results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failure) throw failure.reason;
  }

  // ── internals ─────────────────────────────────────────

  private mustState(sessionId: string): SdkSession {
    const state = this.sessions.get(sessionId);
    if (!state) {
      // Recoverable: the engine restarted and the renderer is prompting a
      // sessionId from the previous process. session-expired → the renderer
      // re-establishes (loadSession) and retries.
      throw new AgentFailureError({
        kind: "session-expired",
        message: `unknown session: ${sessionId}`,
        stage: "prompt",
        agentId: this.agentId,
      });
    }
    return state;
  }

  /** A /review turn with the repository's review model takes its review effort
   *  and Fast; the next turn puts the chat's back. Only live-mutable efforts
   *  apply ("max" is creation-time), so the settings screen offers only those. */
  private async applyReviewFlags(state: SdkSession, review: boolean): Promise<void> {
    const effort = state.env?.ZEROS_REVIEW_EFFORT?.trim();
    const effortLevel = effort && ["low", "medium", "high", "xhigh"].includes(effort) ? effort as Settings["effortLevel"] : undefined;
    const fast = state.env?.ZEROS_REVIEW_FAST === "1";
    if (review ? !effortLevel && !fast : !state.reviewFlagsActive) return;
    state.reviewFlagsActive = review;
    const chat = this.buildFlagSettings(state);
    try {
      await state.query?.applyFlagSettings(review
        ? { ...chat, ...(effortLevel ? { effortLevel } : {}), ...(fast ? { fastMode: true } : {}) }
        // Explicit null clears a review effort the chat itself does not set.
        : { ...chat, effortLevel: chat.effortLevel ?? null });
    } catch {
      /* older CLI: the review runs with the chat's settings */
    }
  }

  /** On a remote host, whether Claude's own sandbox can run this session's commands; an unavailable one runs commands as Local does. */
  private async checkHostSandbox(state: SdkSession): Promise<void> {
    if (!this.ctx.hostSandboxDenied) return;
    const cli = resolveClaudeCli({ override: state.cliBinary, pathValue: state.env?.PATH });
    const env = preserveAmbientConfigRoots({ ...(process.env as Record<string, string>), ...state.env });
    state.hostSandbox = cli.path ? await claudeHostSandboxStatus(cli.path, env) : { available: false, reason: "Claude Code isn't installed." };
    if (!state.hostSandbox.available)
      this.ctx.emit.onAgentStderr(this.agentId, `[claude-sdk] Claude's sandbox is unavailable on this host: ${state.hostSandbox.reason}`);
  }

  /** Derive the live-mutable knobs (effort ≤ xhigh, fast, ultracode, and the
   *  COMPLETE permissions set) from state.env into a flag-settings object.
   *  This is the single source of truth shared by buildOptions (creation-time,
   *  via Options.settings) and updateConfig (mid-session, via
   *  query.applyFlagSettings) — so a knob is wired identically whether the
   *  query is being created or live-updated.
   *
   *  CRITICAL: applyFlagSettings shallow-merges top-level keys and REPLACES the
   *  whole `permissions` object on each call. So we ALWAYS send the COMPLETE
   *  permissions (additionalDirectories + allow + deny TOGETHER) and represent
   *  a removed value as an EMPTY ARRAY (not by omission) — otherwise clearing a
   *  rule mid-session would silently leave the prior value in place.
   *
   *  Note: Settings.effortLevel is low|medium|high|xhigh — it has NO "max".
   *  The "max" tier rides top-level Options.effort instead (see buildOptions),
   *  so it is NOT represented here. */
  private buildFlagSettings(state: SdkSession): Partial<Settings> {
    const env = state.env;
    const effortEnv = env?.ZEROS_THINKING_EFFORT?.trim();
    const fast = env?.ZEROS_FAST_MODE === "1";
    const ultracode = effortEnv === "ultracode";
    // ultracode ⇒ xhigh effort + the standing dynamic-workflow permission.
    // Plain low/medium/high/xhigh map 1:1; "max" is excluded (top-level Option).
    const SETTINGS_EFFORTS = new Set(["low", "medium", "high", "xhigh"]);
    const effortLevel: Settings["effortLevel"] | undefined = ultracode
      ? "xhigh"
      : effortEnv && SETTINGS_EFFORTS.has(effortEnv)
        ? (effortEnv as Settings["effortLevel"])
        : undefined;
    // Extra working dirs (the `/add-dir` command) + the tool allow/deny rules.
    // All three live together inside permissions (the whole-object replacement
    // contract above), each defaulting to [] so a removal actually clears.
    const additionalDirectories = parseAdditionalDirs(
      env?.ZEROS_ADDITIONAL_DIRS,
    );
    const allow = parseToolList(env?.CLAUDE_ALLOWED_TOOLS);
    const deny = [
      ...parseToolList(env?.CLAUDE_DISALLOWED_TOOLS),
      ...(this.ctx.hostSandboxDenied ? claudeHostDenyRules(this.ctx.hostSandboxDenied(), state.cwd) : []),
    ];
    const fixed = this.ctx.onHost ? fixedGitLogin(env) : null;
    return {
      // This account's own settings can name variables too, and these come after them.
      ...(fixed ? { env: fixed } : {}),
      // effortLevel is omitted for the "max"/invalid/absent tier. updateConfig
      // turns an absent effort into explicit null before live apply so the SDK
      // clears, rather than shallow-merges, a previous model's effort.
      ...(effortLevel ? { effortLevel } : {}),
      // fastMode/ultracode are EXPLICIT booleans (never omitted): applyFlagSettings
      // shallow-merges top-level keys, so omitting them when off would leave a
      // prior `true` in place and the toggle-OFF would silently no-op. Sending
      // `false` is what actually clears them on the live query.
      fastMode: fast,
      ultracode,
      // Claude auto-memory is repo-scoped and live-mutable. Keep an explicit
      // boolean so turning it off (or back on) clears the prior query value.
      autoMemoryEnabled: env?.[CLAUDE_AUTO_MEMORY_ENV_VAR] !== "0",
      // SDK Settings.idleCompaction only disables. On leaves native policy
      // in charge; an absent/legacy preference keeps Zeros' default Off.
      ...(env?.[CLAUDE_IDLE_COMPACTION_ENV_VAR] === "1" ? {} : { idleCompaction: false }),
      ...autoCompactWindowSetting(env),
      permissions: {
        additionalDirectories:additionalDirectories,
        allow:allow,
        deny: [...new Set(deny)],
      },
    };
  }

  private buildOptions(state: SdkSession): Options {
    const env = state.env;
    const exact = requireExplicitModel(env, "ANTHROPIC_MODEL");
    const queryAbort = state.abort;
    // One per query: the callbacks and hooks below belong to this one.
    state.sendNow?.close();
    const sendNow: ClaudeSendNow = state.sendNow = new ClaudeSendNow(() => state.sendNow === sendNow ? state.query : null,
      event => this.ctx.emit.onSessionUpdate(this.agentId, event));
    const ownsActivity = () => !state.disposed && !state.cancelRequested &&
      !state.input.closed && state.abort === queryAbort && !queryAbort.signal.aborted;
    const fullAccessQuestions = state.permissionMode === "bypass" && typeof this.ctx.emit.onQuestionRequest === "function";
    // A live setModel() override wins over the creation-time env model.
    const model = state.model ?? env?.ANTHROPIC_MODEL?.trim();
    if (exact !== null && model !== exact) {
      throw new Error("The exact requested Claude model changed; qualification cannot continue");
    }
    // The live-mutable knobs (effort ≤ xhigh, fast, ultracode, permissions)
    // ride the flag-settings layer so updateConfig can mutate them mid-session
    // via applyFlagSettings — buildFlagSettings is the shared derivation.
    const settings = this.buildFlagSettings(state);
    const settingSources = claudeSettingSources(state.executionBoundary, Boolean(this.ctx.hostSandboxDenied));
    const denied = this.ctx.hostSandboxDenied;
    const host = denied ? {
      // Restricted actors load no instruction files anywhere.
      instructions: settingSources.length ? claudeHostInstructions(state.cwd) : "",
      sandbox: state.hostSandbox?.available ? claudeHostSandbox(denied(), state.cwd, this.ctx.hostSandboxShown?.()) : undefined,
      hooks: [claudeHostCheckoutHook, claudeHostReadHook(state.cwd), claudeHostWriteHook(denied, state.cwd), state.hostSandbox?.available ? claudeOutsideSandboxHook : claudeUnsandboxedHook(state.cwd, () => ["accept-edits", "auto"].includes(state.permissionMode ?? "") || this.ctx.hostOwnRules?.(state.zerosSessionId) === true,
        () => state.permissionMode === "plan" ? path.join(state.env?.CLAUDE_CONFIG_DIR || process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), ".claude"), "plans") : null)],
    } : this.ctx.onHost ? { instructions: "", sandbox: undefined, hooks: [claudeHostCheckoutHook] } : undefined;
    // "max" is NOT a Settings.effortLevel — it's only a top-level Options.effort
    // tier. So the top-level `effort` is set ONLY for "max"; every other tier
    // (low/medium/high/xhigh/ultracode⇒xhigh) is carried inside `settings`.
    const effortEnv = env?.ZEROS_THINKING_EFFORT?.trim();
    const fast = env?.ZEROS_FAST_MODE === "1";
    const ultracode = effortEnv === "ultracode";
    const maxEffort: EffortLevel | undefined =
      effortEnv === "max" ? "max" : undefined;
    const maxTurns = Number.parseInt(env?.CLAUDE_MAX_TURNS ?? "", 10);
    const appendSys = env?.CLAUDE_APPEND_SYSTEM_PROMPT?.trim();
    // Territory is an engine invariant, so never trust a caller to supply the
    // corresponding prose. The gateway normally passes the complete native
    // instruction; this fallback keeps direct adapter consumers safe too.
    const nativeInstruction =
      state.systemInstruction?.trim() ||
      (state.territory
        ? buildCodeAgentDesignTerritoryNotice(state.territory.designDirectory)
        : "");
    const systemAppend = [appendSys, nativeInstruction, host && CLAUDE_HOST_TURN_RULE, host?.instructions]
      .filter((value): value is string => Boolean(value))
      .join("\n\n");
    // Zeros no longer configures an overload backup or a spend ceiling.
    // Ignore legacy env values from saved sessions/older clients. Explicit
    // native fallback notices continue to drive narration and model adoption.
    state.translator.armFallbackDetection(model ?? null, false);
    state.translator.budgetCapUsd = null;

    // Per-session registry (gateway-resolved for this cwd: user + repo +
    // workspace layers, RCE-gated) wins; fall back to the global view.
    const sessionMcp = materializeMcpServerRegistrations(
      state.mcpServers ?? this.ctx.mcpServers,
      state.env ?? {},
    );
    const mcpServers: Options["mcpServers"] =
      sessionMcp.length > 0
        ? (Object.fromEntries(
            sessionMcp.map((s) => [
              s.name,
              s.transport === "stdio"
                ? claudeMcpStdio(s, state.cwd, state.env?.PATH ?? process.env.PATH)
                : {
                    type: s.transport,
                    url: s.url,
                    ...(s.headers ? { headers: s.headers } : {}),
                    // Local CLI waits can run for minutes; give the SDK the
                    // server's own deadline (other servers keep the default).
                    ...(s.name === LOCAL_ORCHESTRATION_TOOL_SERVER && s.toolTimeoutSec
                      ? { timeout: s.toolTimeoutSec * 1000 }
                      : {}),
                  },
            ]),
          ) as Options["mcpServers"])
        : undefined;

    // Resolve the `claude` executable OURSELVES rather than letting the SDK do
    // it. See binary-resolver.ts — the SDK's lookup can only work where a real
    // node_modules sits next to sdk.mjs, which is true in dev and false in every
    // packaged build. Failing HERE (before query()) turns an opaque
    // "AGENT RESPONSE FAILURE" into a message that names the fix.
    const cli = resolveClaudeCli({ override: state.cliBinary, pathValue: state.env?.PATH });
    if (!cli.path) {
      throw new AgentFailureError({
        kind: "auth-required",
        message: claudeCliMissingMessage(),
        stage: "prompt",
        agentId: this.agentId,
      });
    }
    const cliPath = cli.path;
    // One line per engine boot recording WHICH tier answered. A "well-known" or
    // "path" hit inside a packaged app means the staged runtime is missing and
    // packaging regressed — that is the signal a field log needs to show it.
    if (loggedCliSource !== cli.source) {
      loggedCliSource = cli.source;
      console.info(
        `[claude-sdk] claude CLI: ${cliPath} (source=${cli.source}${
          isPinnedClaudeRuntime(cli.source)
            ? ""
            : ", NOT the app's pinned runtime"
        })`,
      );
    }

    // Native preset + host append stay fresh when a conversation is resumed
    // with changed workspace/custom instructions. 0.3.267+ defaults to a
    // recorded prompt, so query recreation alone would retain the old append.
    // Older SDKs ignore this optional flag and already render fresh prompts.
    const systemPrompt: Extract<Options["systemPrompt"], { type: "preset" }> & { snapshot: false } = {
      type: "preset", preset: "claude_code", snapshot: false,
      ...(systemAppend ? { append: systemAppend } : {}),
    };
    const observationInput = state.input, observationAbort = state.abort;
    const plugin = state.designSkill && designSkillPackage();
    const options: ClaudeOptionsWithOAuthRefresh = {
      ...(plugin ? { plugins: [{ type: "local" as const, path: plugin }] } : {}),
      cwd: state.cwd,
      // The SDK REPLACES the subprocess env entirely when `env` is set, so
      // we MUST spread process.env (PATH/HOME/keychain access depend on it).
      env: state.executionBoundary
        ? stripEngineAuthorityEnv({ ...(env ?? {}), CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1", CLAUDE_CODE_STARTUP_FAILURE_RESULTS: "1" })
        : preserveAmbientConfigRoots({
            ...(process.env as Record<string, string>),
            ...env,
            CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1",
            CLAUDE_CODE_STARTUP_FAILURE_RESULTS: "1",
          }),
      permissionMode: toSdkPermissionMode(state.permissionMode),
      ...(fullAccessQuestions ? { permissionPromptToolName: "stdio" } : {}),
      ...(state.executionBoundary
        ? {
            spawnClaudeCodeProcess: (spawnOptions) =>
              spawnContainedClaudeProcess(
                spawnOptions,
                {
                  onSpawn: (tracked) => state.containedProcesses.add(tracked),
                  onUserMessageWrite: uuid => {
                    if (state.input === observationInput && state.abort === observationAbort)
                      this.observeNativePromptStage(state, state.query, uuid, "native_write");
                  },
                  isUserMessageObservationActive: () => state.input === observationInput && state.abort === observationAbort &&
                    !!state.nativePromptObservation && !state.disposed && !state.cancelRequested && !state.cancelOperation,
                  onStderr: (data) => {
                    const line = data.trimEnd();
                    if (line) this.ctx.emit.onAgentStderr(this.agentId, line);
                  },
                },
                state.executionBoundary,
              ),
          }
        : {}),
      ...(this.oauthTokenProvider && !claudeRoute(state.env) && !hasExplicitClaudeCredential(state.env) &&
        (!state.env?.CLAUDE_CONFIG_DIR || state.env.CLAUDE_CONFIG_DIR === process.env.CLAUDE_CONFIG_DIR)
        ? {
            // The pinned CLI emits this control request only when it needs an
            // OAuth refresh. The trusted engine serializes the rotating
            // Keychain token and returns only the access token; neither the
            // refresh token nor Keychain access is handed to the provider.
            getOAuthToken: ({ signal }: { signal: AbortSignal }) =>
              this.oauthTokenProvider!({ forceRefresh: true, signal }),
          }
        : {}),
      // The SDK rejects canUseTool together with bypassPermissions. Full access
      // needs the stdio channel to expose AskUserQuestion, whose anchored hook
      // supplies human answers without adding a permission gate to other tools.
      ...(state.permissionMode === "bypass"
        ? { allowDangerouslySkipPermissions: true }
        : { canUseTool: sendNow.whileAsking(this.canUseTool(
            state,
            state.browserUse && !sessionMcp.some((server) => server.name === "claude-in-chrome"),
            new Set(
              sessionMcp
                .filter((server) => server.transport === "http" && (ZEROS_CONTROL_NAMESPACES.includes(server.name) ||
                  // D52: the Zeros gateway asks for tools set to Ask itself.
                  (server.name === MCP_GATEWAY_SERVER_NAME && server.defaultToolsApproval === "approve")))
                .map((server) => server.name),
            ),
          )),
          // Claude runs a call its Auto mode check could not judge once the
          // callback allows it, so only a host whose prompts reach a person
          // may ask; others keep Claude's refusal.
          ...(this.ctx.personAnswersPermissions ? { askWhenAutoModeCannotCheck: true } : {}) }),
      // (A) Blocking-dialog channel. Wired defensively: if this CLI routes
      // AskUserQuestion through onUserDialog we handle it here; otherwise the
      // canUseTool special-case (B) covers it. Deliberately exclude Claude in
      // Chrome's `chrome_install_upsell` and `chrome_install_setup`: the native
      // CLI streams changing setup phases to its UI, whereas the public SDK
      // callback exposes one request payload. Settings provides the stable
      // extension/docs entry points instead. Also exclude
      // `refusal_fallback_prompt` so refusal behavior is unchanged.
      onUserDialog: sendNow.whileAsking(this.onUserDialog(state)),
      // MCP elicitation is a separate SDK callback (it does not flow through
      // canUseTool/onUserDialog). Without it the SDK declines every form/link
      // request, so an MCP tool that needs input appears to fail mysteriously.
      onElicitation: sendNow.whileAsking(this.onElicitation(state)),
      // Passive lifecycle taps. `background_tasks_changed` does not include
      // session-scoped one-shot wakeups; StopHookInput.session_crons is the
      // SDK's authoritative snapshot for those. Recurring crons are filtered
      // by the translator so the explicitly deferred schedules feature (008)
      // remains untouched. A loop wake clears its now-fired timer before the
      // new turn starts.
      hooks: {
        // A host answers for its own chats, by the rights of the person whose turn it is.
        ...(host ? { PreToolUse: host.hooks } : state.permissionMode !== "bypass" ? { PreToolUse: [claudeBypassHook(state), claudeLaterHook(state)] } : {}),
        ...(fullAccessQuestions ? { PreToolUse: [...(host?.hooks ?? []), { matcher: "^AskUserQuestion$", timeout: PERMISSION_RESPONSE_TIMEOUT_MS / 1_000 + 5,
          hooks: [sendNow.whileAsking(async (input, toolUseID, options) => {
            if (input.hook_event_name !== "PreToolUse" || input.tool_name !== "AskUserQuestion") return {};
            const payload = input.tool_input;
            if (!payload || typeof payload !== "object" || Array.isArray(payload)) return claudeQuestionHookOutput({});
            return this.handleAskUserQuestionHook(state, payload as Record<string, unknown>, toolUseID ?? input.tool_use_id,
              AbortSignal.any([queryAbort.signal, options.signal]), ownsActivity);
          })],
        }] } satisfies Partial<NonNullable<Options["hooks"]>> : {}),
        Stop: [
          {
            timeout: LISTENING_HOOK_LIMIT,
            hooks: [
              async (input) => {
                if (input.hook_event_name === "Stop" && ownsActivity()) {
                  state.translator.setScheduledWakeups(
                    input.session_crons ?? [],
                  );
                  this.refreshIdleTeardown(state);
                }
                return {};
              },
            ],
          },
        ],
        UserPromptSubmit: [
          {
            timeout: LISTENING_HOOK_LIMIT,
            hooks: [
              async (input) => {
                if (
                  input.hook_event_name === "UserPromptSubmit" &&
                  ownsActivity() &&
                  !input.agent_id &&
                  (input.source === "loop_wakeup" ||
                    input.source === "schedule_wakeup")
                ) {
                  state.translator.resumeActivity();
                  state.translator.announceWakeup({
                    source: input.source,
                    prompt: input.prompt,
                    promptId: input.prompt_id,
                  });
                  state.translator.clearScheduledWakeups();
                  state.providerRunActive = true;
                  this.markSessionBusy(state);
                }
                return {};
              },
            ],
          },
        ],
        PostToolUse: [{ matcher: CLAUDE_MOVABLE_TOOLS, timeout: LISTENING_HOOK_LIMIT, hooks: [async (input) => sendNow.note(input)] }],
        // Claude waits for this before it confirms the compaction. The
        // translator ignores it after a Stop; `ownsActivity` would also drop
        // it for a Compact now that follows one. A subagent's own compaction
        // has no row here.
        PostCompact: [
          {
            timeout: LISTENING_HOOK_LIMIT,
            hooks: [
              async (input) => {
                if (
                  input.hook_event_name === "PostCompact" &&
                  !input.agent_id && !state.disposed &&
                  state.abort === queryAbort && !queryAbort.signal.aborted
                ) {
                  try {
                    state.translator.noteCompactionSummary(input.compact_summary);
                  } catch {
                    /* the compaction itself still stands */
                  }
                }
                return {};
              },
            ],
          },
        ],
      },
      supportedDialogKinds: [
        "ask_user_question",
        "user_question",
        "tool_use_question",
        "permission_workflow",
      ],
      // Emit token-by-token `stream_event` deltas → the translator renders
      // a live typing animation (streamPartials) and de-dupes against the
      // final full message.
      includePartialMessages: true,
      forwardSubagentText: true,
      // Code chats load Claude's own settings layers, including MCP servers
      // declared in local settings. Strict MCP keeps only admitted servers for
      // restricted actors and the host opt-out; it would also disable claude.ai
      // connector discovery, so ordinary chats never use it.
      settingSources,
      ...(host ? { disallowedTools: [...CLAUDE_HOST_DISALLOWED_TOOLS] } : {}),
      ...(host?.sandbox ? { sandbox: host.sandbox } : {}),
      ...(nativeMcpPassthroughEnabled(undefined, state.executionBoundary)
        ? {}
        : { strictMcpConfig: true }),
      // Headless thinking display is independent of the interactive summary
      // preference. Request native summaries without changing the model's budget.
      extraArgs: {
        ...claudeNativeBrowserExtraArgs(state.browserUse),
        "thinking-display": "summarized",
      },
      ...(mcpServers ? { mcpServers } : {}),
      // Stdin keeps server env, headers and settings.env off the command line
      // but needs Claude Code 2.1.327+. Only the pinned runtime's version is known.
      mcpServersDelivery: isPinnedClaudeRuntime(cli.source) ? "initialize" : "argv",
      settingsDelivery: isPinnedClaudeRuntime(cli.source) ? "initialize" : "argv",
      abortController: state.abort,
      stderr: (data: string) => {
        const line = data.trimEnd();
        if (line) this.ctx.emit.onAgentStderr(this.agentId, line);
      },
      ...(state.claudeSessionId ? { resume: state.claudeSessionId } : {}),
      ...(model ? { model: claudeSdkModel(model, env) } : {}),
      // effort/fast/ultracode + permissions (additionalDirectories, allow,
      // deny) all ride the flag-settings layer now (live-mutable via
      // applyFlagSettings). Only the "max" tier — which Settings.effortLevel
      // can't express — stays top-level.
      ...(maxEffort ? { effort: maxEffort } : {}),
      settings: {
        ...settings,
        // Only at process start: a style change mid-conversation would rewrite
        // the system prompt under an existing transcript.
        ...startupOutputStyle(env),
        showThinkingSummaries: true,
        ...(settingSources.includes("project")
          ? { pluginConfigs: CLAUDE_INSTRUCTION_FILES }
          : {}),
      },
      ...(Number.isFinite(maxTurns) && maxTurns > 0 ? { maxTurns } : {}),
      // ALWAYS attach the `claude_code` preset. The Agent SDK ships NO system
      // prompt by default, and the preset is what injects the dynamic `<env>`
      // block — Working directory / Is directory a git repo / Platform / git
      // status / date. Omitting it (the old `appendSys ? … : {}` made the whole
      // preset ride on a rarely-set custom append) left the model BLIND to its
      // own cwd: on its first write it would guess an absolute path like
      // `/changes.md`, hit macOS's read-only root volume (EROFS), then recover
      // by running `pwd`. Only the user's optional append text is conditional.
      systemPrompt,
      // ALWAYS pass an explicit executable. The SDK's own fallback — resolving
      // its platform package relative to sdk.mjs — is IMPOSSIBLE in the packaged
      // app (bun-compiled single-file engine: sdk.mjs lives in $bunfs and there
      // is no node_modules on disk), so leaving this unset made `query()` throw
      // "Native CLI binary for darwin-arm64 not found" and every send fail with
      // "AGENT RESPONSE FAILURE" — in packaged builds only, since dev runs `bun
      // apps/desktop/src/cli.ts` where that lookup works. See binary-resolver.ts for the tier
      // order (user override → staged Contents/Resources/claude → bundled
      // package → the user's own install).
      pathToClaudeCodeExecutable: cliPath,
    };
    // Verification breadcrumb: one line per query (re)creation echoing the
    // composer knobs actually sent to the SDK. Tail the engine log (main.log /
    // `pnpm serve:engine` stderr) and confirm it flips as you toggle the
    // composer — the concrete "is it wired?" signal for model/effort/fast/
    // ultracode/plan. Dev-only — silent in a release build (gate it behind
    // ZEROS_DEV so the prod engine log isn't a per-turn firehose).
    if (isDevRuntime()) {
      // effort here is the EFFECTIVE tier: the flag-settings effortLevel
      // (low/medium/high/xhigh, incl. ultracode⇒xhigh) or the top-level "max".
      const effortLog = maxEffort ?? settings.effortLevel ?? "(default)";
      const addDirs = settings.permissions?.additionalDirectories?.length ?? 0;
      console.info(
        `[claude-sdk] turn options: model=${model ?? "(default)"} ` +
          `effort=${effortLog} fastMode=${fast} ultracode=${ultracode} ` +
          `permissionMode=${toSdkPermissionMode(state.permissionMode)} ` +
          `addDirs=${addDirs}`,
      );
    }
    return options;
  }

  /** Build the SDK message content from Zeros ContentBlocks. Images go
   *  inline as base64 image blocks (the SDK sends them over stdin, so the
   *  ARG_MAX/temp-file dance the per-turn CLI adapter needed is gone). */
  private buildContent(
    blocks: ContentBlock[],
  ): string | Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    for (const b of blocks) {
      const block = b as unknown as {
        type?: string;
        text?: string;
        source?: { media_type?: string; data?: string; url?: string };
        mimeType?: string;
        data?: string;
        uri?: string;
      };
      if (block.type === "text" && typeof block.text === "string") {
        out.push({ type: "text", text: block.text });
      } else if (block.type === "image") {
        const dataB64 = block.source?.data ?? block.data;
        const media = block.source?.media_type ?? block.mimeType;
        if (dataB64 && media) {
          out.push({
            type: "image",
            source: { type: "base64", media_type: media, data: dataB64 },
          });
        } else if (block.source?.url) {
          out.push({ type: "text", text: `![image](${block.source.url})` });
        }
      } else if (
        block.type === "resource_link" &&
        typeof block.uri === "string"
      ) {
        out.push({
          type: "text",
          text: `@${block.uri.replace(/^file:\/\//, "")}`,
        });
      }
    }
    // A single text block can collapse to a plain string (most turns).
    if (out.length === 1 && out[0].type === "text") {
      return out[0].text as string;
    }
    return out.length > 0 ? out : "";
  }

  // ── claudeSessionId persistence (cross-restart resume) ──

  private async persistClaudeSessionId(
    zerosSessionId: string,
    claudeSessionId: string,
  ): Promise<void> {
    try {
      await fsp.writeFile(
        path.join(sessionDir(zerosSessionId), SDK_SESSION_FILE),
        JSON.stringify({ claudeSessionId }),
      );
    } catch {
      /* best-effort — without it, a post-restart resume starts cold */
    }
  }

  private async readClaudeSessionId(
    zerosSessionId: string,
  ): Promise<string | null> {
    try {
      const raw = await fsp.readFile(
        path.join(sessionDir(zerosSessionId), SDK_SESSION_FILE),
        "utf-8",
      );
      const parsed = JSON.parse(raw) as { claudeSessionId?: unknown };
      return typeof parsed.claudeSessionId === "string"
        ? parsed.claudeSessionId
        : null;
    } catch {
      return null;
    }
  }
}

const MODES = [
  { id: "default", name: "Default", description: "Ask before edits." },
  { id: "plan", name: "Plan", description: "Design without executing." },
  {
    id: "accept-edits",
    name: "Accept Edits",
    description: "Auto-approve file edits.",
  },
  {
    id: "auto",
    name: "Auto",
    description:
      "A model classifier approves or denies each permission prompt. Models without the classifier (e.g. Haiku) fall back to Accept Edits.",
  },
  {
    id: "bypass",
    name: "Bypass",
    description: "Auto-approve EVERYTHING. Disables all permission checks.",
  },
] as const;

/** Absent (Default) leaves Claude's own auto-compact rule and the user's own settings. */
function autoCompactWindowSetting(env: Record<string, string> | undefined): Pick<Settings, "autoCompactWindow"> {
  const window = claudeAutoCompactWindowFromEnv(env);
  return window === undefined ? {} : { autoCompactWindow: window };
}

/** The chosen output style; Default sends nothing so the user's own Claude
 *  configuration applies. */
function startupOutputStyle(env: Record<string, string> | undefined): Pick<Settings, "outputStyle"> {
  const style = env?.[CLAUDE_OUTPUT_STYLE_ENV_VAR];
  return isClaudeOutputStyle(style) && style !== DEFAULT_CLAUDE_OUTPUT_STYLE ? { outputStyle: style } : {};
}

/** A LoadSessionResponse that re-advertises the mode list, so a resumed
 *  chat's permission pill uses the agent modes (and routes "Full Access"
 *  to bypass) instead of falling back to the generic local pill. */
function loadResponseWithModes(
  currentModeId: ClaudeMode,
  resumedFresh = false,
): LoadSessionResponse {
  return {
    modes: {
      currentModeId,
      availableModes: MODES,
    },
    ...(resumedFresh ? { resumedFresh: true } : {}),
  } as never as LoadSessionResponse;
}

/** Parse the ZEROS_ADDITIONAL_DIRS env value (a JSON array of absolute paths
 *  from the `/add-dir` command) into a clean string[]. Tolerant — an unset or
 *  malformed value yields [] (no extra dirs), never throws into buildOptions. */
function parseAdditionalDirs(raw: string | undefined): string[] {
  const value = raw?.trim();
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const v of parsed) {
      if (typeof v !== "string") continue;
      const p = v.trim();
      if (!p || seen.has(p)) continue;
      seen.add(p);
      out.push(p);
    }
    return out;
  } catch {
    return [];
  }
}

/** Parse a comma-separated tool-rule env (CLAUDE_ALLOWED_TOOLS /
 *  CLAUDE_DISALLOWED_TOOLS) into a trimmed, non-empty string[]. An unset or
 *  whitespace-only value yields [] — which, sent through buildFlagSettings'
 *  permissions, EXPLICITLY clears the prior rule (the whole-object replacement
 *  applyFlagSettings does means an empty array, not omission, clears it). */
function parseToolList(raw: string | undefined): string[] {
  const value = raw?.trim();
  if (!value) return [];
  return value
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
}
