import { describe, expect, it } from "vitest";
import { claudeRequiresExplicitApproval } from "../agent-modes";
import { CLAUDE_APPROVAL_UNAVAILABLE_CODE, CLAUDE_AUTO_UNCHECKED_CODE, claudeAutoUncheckedGate, claudeUncheckedAutoCode, claudeUncheckedAutoDenials, claudeUncheckedAutoMessage } from "../claude-auto-mode";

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

  it("says a call nobody could approve was not an Auto mode check", () => {
    const nobody = (command: string) => ({ tool_name: "Bash", tool_input: { command }, auto_mode_unchecked: "nobody_to_ask" });
    const auto = { tool_name: "Bash", tool_input: { command: "b" }, auto_mode_unchecked: "no_verdict" };
    expect(claudeUncheckedAutoMessage([nobody("rm -rf build")])).toBe("rm -rf build needed approval and nobody could be asked, so Claude didn't run it.");
    expect(claudeUncheckedAutoMessage([nobody("a"), nobody("b")])).toBe("2 actions needed approval and nobody could be asked, so Claude didn't run them.");
    expect(claudeUncheckedAutoCode([nobody("a")])).toBe(CLAUDE_APPROVAL_UNAVAILABLE_CODE);
    expect(claudeUncheckedAutoMessage([nobody("a"), auto])).toBe("Auto mode couldn't check 2 actions, so Claude didn't run them.");
    expect(claudeUncheckedAutoCode([nobody("a"), auto])).toBe(CLAUDE_AUTO_UNCHECKED_CODE);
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

  it("takes an ask rule for one, whichever way Claude names it, and not a command whose parts were checked", () => {
    for (const options of [{ matchedAskRule: { source: "userSettings", toolName: "Write" } }, { decisionReasonType: "rule" }]) expect(claudeRequiresExplicitApproval(options)).toBe(true);
    for (const decisionReasonType of ["subcommandResults", "mode", undefined]) expect(claudeRequiresExplicitApproval({ decisionReasonType })).toBe(false);
  });
});
