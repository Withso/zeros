import type { SessionModeState } from "./agent-events";
import type { CloudAgentProviderId } from "./agent-providers";

export type CloudPermissionMode = "plan" | "bypass";
export type CloudInteractionAgent = CloudAgentProviderId;

export function claudeRequiresExplicitApproval(options: { matchedAskRule?: unknown; decisionReasonType?: unknown; defaultToNo?: boolean; suppressAlwaysAllowRule?: boolean; autoModeUnchecked?: unknown }): boolean {
  // Claude names an ask rule by `matchedAskRule` only where the request has another reason of its own.
  return options.matchedAskRule != null || options.decisionReasonType === "rule" || options.defaultToNo === true || options.suppressAlwaysAllowRule === true ||
    options.autoModeUnchecked === true;
}

export function cloudModeId(agent: CloudInteractionAgent, mode: CloudPermissionMode): string {
  return mode === "plan" ? (agent === "codex" ? "read-only" : "plan")
    : agent === "codex" ? "full-access" : agent === "cursor" ? "agent" : "bypass";
}

export function cloudPermissionMode(agent: CloudInteractionAgent, modeId: string): CloudPermissionMode | undefined {
  if (modeId === cloudModeId(agent, "plan")) return "plan";
  if (modeId === cloudModeId(agent, "bypass")) return "bypass";
  return undefined;
}

export function cloudSessionModes(agent: CloudInteractionAgent, mode: CloudPermissionMode): SessionModeState {
  return { currentModeId: cloudModeId(agent, mode), availableModes: [
    { id: cloudModeId(agent, "plan"), name: "Plan", description: "Plan before making changes." },
    { id: cloudModeId(agent, "bypass"), name: "Full access", description: "Run tools with full permissions in this workspace." },
  ] };
}

export function claudePermissionMode(mode: "default" | "plan" | "accept-edits" | "auto" | "bypass") {
  switch (mode) {
    case "accept-edits": return "acceptEdits";
    case "bypass": return "bypassPermissions";
    case "plan": return "plan";
    case "auto": return "auto";
    default: return "default";
  }
}

export function cursorSdkMode(modeId: "agent" | "plan" | "auto" | "ask"): "agent" | "plan" {
  return modeId === "plan" ? "plan" : "agent";
}
export function cursorAutoReview(modeId: "agent" | "plan" | "auto" | "ask"): boolean { return modeId === "auto"; }

/** Default collaboration mode omits request_user_input unless this native feature is enabled. */
export function codexQuestionFeatureArgs(): string[] {
  return ["-c", "features.default_mode_request_user_input=true", "-c", "suppress_unstable_features_warning=true"];
}

const MCP_QUESTIONS = {
  sandbox_approval: false, rules: false, skill_approval: false, request_permissions: false, mcp_elicitations: true,
} as const;

function allowsMcpQuestions(policies: readonly unknown[] | null | undefined): boolean {
  return !Array.isArray(policies) || policies.some(policy => {
    const switches = policy?.granular;
    return switches && Object.entries(MCP_QUESTIONS).every(([key, value]) => switches[key] === value);
  });
}

interface CodexPermissionPolicy {
  approvalPolicy: "untrusted" | "on-request" | "never" | { granular: typeof MCP_QUESTIONS };
  sandboxMode: "workspace-write" | "danger-full-access" | "read-only";
  sandboxPolicy: { type: "dangerFullAccess" } | { type: "readOnly"; networkAccess: boolean } |
    { type: "workspaceWrite"; writableRoots: string[]; networkAccess: boolean; excludeTmpdirEnvVar: boolean; excludeSlashTmp: boolean };
}

export type CodexPermissionModeId = "ask" | "auto-edit" | "full-access" | "read-only";

export function codexModePolicy(
  modeId: CodexPermissionModeId,
  requirements?: CodexPolicyRequirements | null,
  reviewer: { approvalsReviewer?: CodexApprovalsReviewer } = codexApprovalsReviewer(requirements, null, modeId),
): CodexPermissionPolicy {
  switch (modeId) {
    case "ask":
      return {
        // Ask First gates commands independently of the model's escalation choice.
        approvalPolicy: "untrusted",
        sandboxMode: "workspace-write",
        sandboxPolicy: {
          type: "workspaceWrite",
          writableRoots: [],
          networkAccess: false,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        },
      };
    case "auto-edit":
      return {
        // Codex's Auto preset allows sandboxed work and asks on escalation.
        approvalPolicy: "on-request",
        sandboxMode: "workspace-write",
        sandboxPolicy: {
          type: "workspaceWrite",
          writableRoots: [],
          networkAccess: false,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        },
      };
    case "full-access":
      return {
        // A native checker can approve commands blocked under "never".
        // Only the user route lets the adapter decline them first.
        approvalPolicy: reviewer.approvalsReviewer === "user" && allowsMcpQuestions(requirements?.allowedApprovalPolicies)
          ? { granular: { ...MCP_QUESTIONS } } : "never",
        sandboxMode: "danger-full-access",
        sandboxPolicy: { type: "dangerFullAccess" },
      };
    case "read-only":
      return {
        approvalPolicy: "on-request",
        sandboxMode: "read-only",
        sandboxPolicy: { type: "readOnly", networkAccess: false },
      };
  }
}

/** The approval and sandbox allow-lists of Codex `configRequirements/read`
 * (requirements.toml, MDM or the ChatGPT workspace). A null or absent list is
 * unrestricted. */
export interface CodexPolicyRequirements {
  allowedApprovalPolicies?: readonly unknown[] | null;
  allowedSandboxModes?: readonly unknown[] | null;
  allowedApprovalsReviewers?: readonly unknown[] | null;
  /** `autoReview.requiredOnModels`: models whose approvals managed policy reviews automatically. */
  autoReviewRequiredOnModels?: readonly unknown[] | null;
  /** `allowLocal`: false when managed policy disallows local Codex sessions. */
  allowLocal?: boolean | null;
}

export const CODEX_LOCAL_SESSIONS_BLOCKED_MESSAGE =
  "Your organization's Codex policy does not allow local Codex sessions. Ask your administrator to allow them, or choose another agent.";

/** Codex defaults `allowLocal` to true, including when an older server omits it. */
export function codexLocalSessionsAllowed(requirements: CodexPolicyRequirements | null | undefined): boolean {
  return requirements?.allowLocal !== false;
}

const CODEX_REVIEWERS = ["user", "auto_review", "guardian_subagent"] as const;
export type CodexApprovalsReviewer = (typeof CODEX_REVIEWERS)[number];

/** Who answers what Codex asks: its own checker in Approve for me, the person
 * in every other mode, unless managed policy decides otherwise. A reviewer is
 * always sent on thread and turn: unset, Codex defaults eligible sessions to
 * automatic review, and an omitted field would keep a reviewer already stored
 * on a resumed thread. */
export function codexApprovalsReviewer(
  requirements: CodexPolicyRequirements | null | undefined,
  model?: string | null,
  modeId?: CodexPermissionModeId,
): { approvalsReviewer: CodexApprovalsReviewer } | Record<string, never> {
  const required = requirements?.autoReviewRequiredOnModels;
  const preferred: CodexApprovalsReviewer =
    modeId === "auto-edit" || (typeof model === "string" && Array.isArray(required) && required.includes(model)) ? "auto_review" : "user";
  const allowed = requirements?.allowedApprovalsReviewers;
  if (!Array.isArray(allowed)) return { approvalsReviewer: preferred };
  const reviewer = allowed.includes(preferred) ? preferred : CODEX_REVIEWERS.find((value) => allowed.includes(value));
  return reviewer ? { approvalsReviewer: reviewer } : {};
}

/** Most to least restrictive. Read-only with on-request still asks before any
 * write, so it is the nearest stricter stand-in for Ask First. */
const CODEX_MODE_RESTRICTIVENESS: readonly CodexPermissionModeId[] = ["read-only", "ask", "auto-edit", "full-access"];

/** Whether managed policy allows any of `offered`, so a refusal can say which
 * modes the user may choose instead of claiming none are allowed. */
export function codexAnyModeAllowed(
  requirements: CodexPolicyRequirements | null | undefined,
  offered: readonly CodexPermissionModeId[] = CODEX_MODE_RESTRICTIVENESS,
): boolean {
  return offered.some((id) => codexModeAllowed(id, requirements));
}

export function codexModeAllowed(modeId: CodexPermissionModeId, requirements: CodexPolicyRequirements | null | undefined): boolean {
  const { approvalPolicy, sandboxMode } = codexModePolicy(modeId, requirements);
  const approvals = requirements?.allowedApprovalPolicies;
  const sandboxes = requirements?.allowedSandboxModes;
  return (!Array.isArray(approvals) || typeof approvalPolicy === "object" || approvals.includes(approvalPolicy)) &&
    (!Array.isArray(sandboxes) || sandboxes.includes(sandboxMode));
}

/** The exact mode when allowed, else the nearest MORE restrictive allowed mode
 * among `offered`. Never a less restrictive one: dropping the sandbox or the
 * approval prompt needs the user's own choice. Null when policy allows neither
 * the mode nor anything stricter. */
export function resolveCodexMode(
  modeId: CodexPermissionModeId,
  requirements: CodexPolicyRequirements | null | undefined,
  offered: readonly CodexPermissionModeId[] = CODEX_MODE_RESTRICTIVENESS,
): CodexPermissionModeId | null {
  const ranked = CODEX_MODE_RESTRICTIVENESS.filter((id) => offered.includes(id));
  const at = ranked.indexOf(modeId);
  const candidates = at < 0 ? ranked : ranked.slice(0, at + 1).reverse();
  return candidates.find((id) => codexModeAllowed(id, requirements)) ?? null;
}

function allowedList(values: readonly unknown[] | null | undefined): string {
  if (!Array.isArray(values)) return "any";
  const names = values.map((value) => typeof value === "string" ? value
    : value && typeof value === "object" && "granular" in value ? "granular" : "").filter(Boolean).slice(0, 8);
  return names.length ? names.join(", ") : "none";
}

/** User-facing refusal naming the managed policy. Without a mode it means no
 * Zeros permission mode can start a Codex thread. */
export function codexPolicyBlockedMessage(
  requirements: CodexPolicyRequirements | null | undefined,
  modeId?: CodexPermissionModeId,
): string {
  const allowed = `Allowed approval policies: ${allowedList(requirements?.allowedApprovalPolicies)}; allowed sandbox modes: ${allowedList(requirements?.allowedSandboxModes)}.`;
  if (!modeId) {
    return `Your organization's Codex policy allows none of Zeros' permission modes. ${allowed} Ask your administrator to allow one.`;
  }
  const { approvalPolicy, sandboxMode } = codexModePolicy(modeId, requirements);
  return `Your organization's Codex policy does not allow the "${modeId}" permission mode (approval "${typeof approvalPolicy === "string" ? approvalPolicy : "granular"}", sandbox "${sandboxMode}"). ${allowed} Choose another mode.`;
}
