import { describe, expect, it } from "vitest";
import { CODEX_LOCAL_SESSIONS_BLOCKED_MESSAGE, codexAnyModeAllowed, codexLocalSessionsAllowed, codexModeAllowed, codexModePolicy, codexPolicyBlockedMessage, resolveCodexMode } from "../agent-modes";

describe("Codex managed mode resolution", () => {
  it("keeps every mode when no allow-list is configured", () => {
    for (const mode of ["ask", "auto-edit", "full-access", "read-only"] as const) {
      expect(resolveCodexMode(mode, null)).toBe(mode);
      expect(resolveCodexMode(mode, { allowedApprovalPolicies: null, allowedSandboxModes: null })).toBe(mode);
    }
  });

  it("falls back only to the nearest more restrictive allowed mode", () => {
    const noDanger = { allowedApprovalPolicies: null, allowedSandboxModes: ["read-only", "workspace-write"] };
    expect(resolveCodexMode("full-access", noDanger)).toBe("auto-edit");
    const onRequestOnly = { allowedApprovalPolicies: ["on-request"], allowedSandboxModes: null };
    expect(resolveCodexMode("ask", onRequestOnly)).toBe("read-only");
  });

  it("never silently grants a less restrictive mode, such as Plan becoming Full access", () => {
    const neverOnly = { allowedApprovalPolicies: ["never"], allowedSandboxModes: null };
    expect(resolveCodexMode("ask", neverOnly)).toBeNull();
    expect(resolveCodexMode("read-only", neverOnly)).toBeNull();
    expect(resolveCodexMode("read-only", neverOnly, ["read-only", "full-access"])).toBeNull();
    expect(codexAnyModeAllowed(neverOnly)).toBe(true);
    expect(codexPolicyBlockedMessage(neverOnly, "read-only")).toContain('does not allow the "read-only" permission mode');
  });

  it("limits fallback to the offered modes and reports none when nothing is allowed", () => {
    const requirements = { allowedApprovalPolicies: ["untrusted", "on-request"], allowedSandboxModes: ["read-only", "workspace-write"] };
    expect(resolveCodexMode("full-access", requirements, ["read-only", "full-access"])).toBe("read-only");
    expect(resolveCodexMode("ask", { allowedApprovalPolicies: [], allowedSandboxModes: null })).toBeNull();
  });

  it("uses only the exact questions-only policy or an allowed never fallback", () => {
    const granular = { sandbox_approval: false, skill_approval: false, rules: false, request_permissions: false, mcp_elicitations: true };
    const allowed = { allowedApprovalPolicies: [{ granular }] };
    expect(codexModeAllowed("full-access", allowed)).toBe(true);
    expect(codexModePolicy("full-access", allowed).approvalPolicy).toEqual({ granular });
    expect(codexPolicyBlockedMessage(allowed, "full-access")).toContain('approval "granular"');
    const different = { granular: { ...granular, rules: true } };
    expect(codexModeAllowed("full-access", { allowedApprovalPolicies: [different] })).toBe(false);
    expect(codexModePolicy("full-access", { allowedApprovalPolicies: [different, "never"] }).approvalPolicy).toBe("never");
  });

  it.each([["auto_review"], ["guardian_subagent"], ["unknown"]])("requires the user route for granular approvals even with reviewer %s", reviewer => {
    const requirements = { allowedApprovalsReviewers: [reviewer] };
    expect(codexModePolicy("full-access", requirements).approvalPolicy).toBe("never");
    const granular = codexModePolicy("full-access").approvalPolicy;
    expect(codexModeAllowed("full-access", { ...requirements, allowedApprovalPolicies: [granular] })).toBe(false);
  });

  it("rejects malformed granular approval entries", () => {
    const requirements = { allowedApprovalPolicies: [{ granular: {} }], allowedSandboxModes: null };
    expect(codexModeAllowed("auto-edit", requirements)).toBe(false);
    expect(codexPolicyBlockedMessage(requirements)).toBe(
      "Your organization's Codex policy allows none of Zeros' permission modes. Allowed approval policies: granular; allowed sandbox modes: any. Ask your administrator to allow one.",
    );
  });
});

describe("Codex managed local sessions", () => {
  it("allows local sessions unless managed policy explicitly disallows them", () => {
    expect(codexLocalSessionsAllowed(null)).toBe(true);
    expect(codexLocalSessionsAllowed({})).toBe(true);
    expect(codexLocalSessionsAllowed({ allowLocal: null })).toBe(true);
    expect(codexLocalSessionsAllowed({ allowLocal: true })).toBe(true);
    expect(codexLocalSessionsAllowed({ allowLocal: false })).toBe(false);
  });

  it("names the organization policy and the next step", () => {
    expect(CODEX_LOCAL_SESSIONS_BLOCKED_MESSAGE).toBe(
      "Your organization's Codex policy does not allow local Codex sessions. Ask your administrator to allow them, or choose another agent.",
    );
  });
});
