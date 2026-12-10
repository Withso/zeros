import { describe, expect, it } from "vitest";
import { claudeRequiresExplicitApproval } from "../agent-modes";
import { claudeAutoUncheckedGate, claudeUncheckedAutoDenials, claudeUncheckedAutoMessage } from "../claude-auto-mode";

describe("Claude unchecked Auto mode actions", () => {
  it("keeps only denials Auto mode could not check", () => {
    const unchecked = { tool_name: "Bash", tool_input: { command: "rm -rf build" }, auto_mode_unchecked: "no_verdict" };
    expect(claudeUncheckedAutoDenials([unchecked, { tool_name: "Bash", tool_input: {} }, null, "invalid"])).toEqual([unchecked]);
    expect(claudeUncheckedAutoDenials(undefined)).toEqual([]);
  });

  it("names one action by its first line, bounded, or counts several", () => {
    const denial = (tool_input: Record<string, unknown>, tool_name = "Bash") => ({ tool_name, tool_input, auto_mode_unchecked: "no_check_in_session" });
    expect(claudeUncheckedAutoMessage([denial({ command: "rm -rf build\necho done" })])).toBe("Auto mode couldn't check rm -rf build, so Claude didn't run it.");
    expect(claudeUncheckedAutoMessage([denial({ file_path: "/repo/src/app.ts" }, "Edit")])).toBe("Auto mode couldn't check /repo/src/app.ts, so Claude didn't run it.");
    expect(claudeUncheckedAutoMessage([denial({}, "WebFetch")])).toBe("Auto mode couldn't check WebFetch, so Claude didn't run it.");
    expect(claudeUncheckedAutoMessage([denial({ command: "x".repeat(200) })])).toMatch(/^Auto mode couldn't check x{79}…, so/);
    expect(claudeUncheckedAutoMessage([denial({ command: "a" }), denial({ command: "b" })])).toBe("Auto mode couldn't check 2 actions, so Claude didn't run them.");
    expect(claudeUncheckedAutoMessage([])).toBeUndefined();
  });

  it("redacts credentials in the named command", () => {
    // Assembled at runtime so the repository's secret scan sees no key literal.
    const key = ["sk", "ant", "api03", "abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnopqrstuvwxyz"].join("-");
    const message = claudeUncheckedAutoMessage([{ tool_name: "Bash", auto_mode_unchecked: "no_verdict",
      tool_input: { command: `export ANTHROPIC_API_KEY=${key}` } }]);
    expect(message).not.toContain(key.slice(0, 24));
  });
});

describe("Claude actions Auto mode hands to a person", () => {
  it("makes only a literal autoModeUnchecked an explicit, once-only, policy-free gate", () => {
    expect(claudeAutoUncheckedGate({ autoModeUnchecked: true })).toEqual({
      requiresExplicitApproval: true, allowLocalPolicies: false, approveOnce: true, title: "Auto mode couldn't check this",
    });
    for (const options of [{}, { autoModeUnchecked: false }, { autoModeUnchecked: "true" }, { auto_mode_unchecked: true }])
      expect(claudeAutoUncheckedGate(options)).toEqual({});
    expect(claudeRequiresExplicitApproval({ autoModeUnchecked: true })).toBe(true);
    expect(claudeRequiresExplicitApproval({ autoModeUnchecked: "true" })).toBe(false);
  });
});
