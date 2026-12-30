import { describe, expect, it, vi } from "vitest";
import type { RequestPermissionRequest } from "../../../platform/bridge/agent-events";
import { claudeAutoUncheckedGate } from "@zeros/protocol/claude-auto-mode";
import { loadPolicies, permissionPolicyOption, savePolicies, type PolicyRule } from "../policies";

const rule: PolicyRule = {
  id: "saved",
  chatId: "chat",
  toolTitle: "Bash",
  decision: "allow",
  createdAt: 1,
};
const request: RequestPermissionRequest = {
  sessionId: "session",
  toolCall: { toolCallId: "tool", title: "Bash", kind: "execute" },
  options: [
    { optionId: "once", kind: "allow_once", name: "Yes" },
    { optionId: "chat", kind: "allow_always", name: "Allow for this chat" },
    { optionId: "deny", kind: "reject_once", name: "No" },
  ],
};

describe("permission policy eligibility", () => {
  it("reuses a saved Bash choice across commands and subagents only in its chat", () => {
    const storage = new Map<string, string>();
    vi.stubGlobal("window", { localStorage: {
      getItem: (key: string) => storage.get(key),
      setItem: (key: string, value: string) => storage.set(key, value),
    } });
    try {
      savePolicies({ byChat: { chat: [{ ...rule, toolKind: "other" }] } });
      const next = { ...request, toolCall: { ...request.toolCall, kind: "other" as const,
        toolCallId: "subagent-2", rawInput: { command: "git status" } } };
      const saved = loadPolicies().byChat;
      expect(permissionPolicyOption(saved.chat, next)?.optionId).toBe("chat");
      expect(permissionPolicyOption(saved.another ?? [], next)).toBeNull();
      expect(permissionPolicyOption(saved.chat, { ...next, requiresExplicitApproval: true })).toBeNull();
      expect(permissionPolicyOption(saved.chat, { ...next, toolCall: { ...next.toolCall, title: "WebFetch" } })).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps ordinary saved approvals and once-only fallback working", () => {
    expect(permissionPolicyOption([rule], request)?.optionId).toBe("chat");
    expect(
      permissionPolicyOption([rule], {
        ...request,
        options: request.options.filter((o) => o.kind !== "allow_always"),
      })?.optionId,
    ).toBe("once");
  });
  it("never bypasses an explicit Yes/No request, even with stale broad options", () => {
    expect(
      permissionPolicyOption([rule], {
        ...request,
        requiresExplicitApproval: true,
      }),
    ).toBeNull();
    expect(
      permissionPolicyOption([{ ...rule, decision: "reject" }], {
        ...request,
        requiresExplicitApproval: true,
      }),
    ).toBeNull();
  });
  it("never answers a call Auto mode couldn't check from a saved policy", () => {
    const unchecked = { ...request, ...claudeAutoUncheckedGate({ autoModeUnchecked: true }) };
    expect(permissionPolicyOption([rule], unchecked)).toBeNull();
    expect(permissionPolicyOption([{ ...rule, decision: "reject" }], unchecked)).toBeNull();
  });
  it("retains native provider policy isolation", () => {
    expect(
      permissionPolicyOption([rule], { ...request, allowLocalPolicies: false }),
    ).toBeNull();
  });
  it("does not match a saved rule for a different tool", () => {
    expect(
      permissionPolicyOption([{ ...rule, toolTitle: "Read" }], request),
    ).toBeNull();
  });
  it("keeps ordinary saved denials scoped to an offered option", () => {
    expect(
      permissionPolicyOption([{ ...rule, decision: "reject" }], request)
        ?.optionId,
    ).toBe("deny");
    expect(
      permissionPolicyOption([{ ...rule, decision: "reject" }], {
        ...request,
        options: [],
      }),
    ).toBeNull();
  });
});
