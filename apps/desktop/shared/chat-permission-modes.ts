export type ChatPermissionMode = "plan" | "auto" | "tool-approval" | "danger";

// The Permissions menu's four postures (Plan, Auto, Tool approval, Danger) map
// to a concrete native mode per agent, by id. Cursor has only plan and agent,
// so every execute posture collapses to "agent".

/** posture → native mode id, keyed by agent family. */
export const NATIVE_MODE_BY_POSTURE: Record<
  string,
  Partial<Record<ChatPermissionMode, string>>
> = {
  claude: {
    plan: "plan",
    auto: "auto",
    "tool-approval": "default",
    danger: "bypass",
  },
  codex: {
    plan: "read-only",
    auto: "auto-edit",
    "tool-approval": "ask",
    danger: "full-access",
  },
  opencode: { plan: "plan", auto: "build" },
  cursor: {
    plan: "plan",
    auto: "auto",
    // Cursor has no per-tool ask; the classifier-gated Auto is the nearest.
    "tool-approval": "auto",
    danger: "agent",
  },
};

/** native mode id → posture, keyed by family (reverse of the above; Claude's
 *  accept-edits and auto both fold into "auto"). */
export const POSTURE_BY_NATIVE: Record<string, Record<string, ChatPermissionMode>> = {
  claude: {
    plan: "plan",
    default: "tool-approval",
    "accept-edits": "auto",
    auto: "auto",
    bypass: "danger",
  },
  codex: {
    "read-only": "plan",
    ask: "tool-approval",
    "auto-edit": "auto",
    "full-access": "danger",
  },
  opencode: { build: "auto", plan: "plan" },
  cursor: { plan: "plan", auto: "auto", agent: "danger" },
};

/** family → the native mode ids to show, in product display order. */
export const PERMISSION_MODE_ORDER: Record<string, string[]> = {
  claude: ["default", "accept-edits", "plan", "auto", "bypass"],
  codex: ["ask", "auto-edit", "full-access"],
  opencode: ["build", "plan"],
  cursor: ["plan", "auto", "agent"],
};
