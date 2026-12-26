import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { McpToolApprovals } from "../tool-approvals";
import type { McpToolApprovalRequest } from "../callers";
import { assertAnswerAllowed, cardKind, projectCard } from "../../../local-orchestration/cards";

function harness(timeoutMs = 60_000) {
  const requested: { agentId: string; permissionId: string; request: unknown }[] = [];
  const settled: string[] = [];
  const approvals = new McpToolApprovals({
    onPermissionRequest: (agentId, permissionId, request) => requested.push({ agentId, permissionId, request }),
    onPermissionSettled: (_agentId, permissionId) => settled.push(permissionId),
  }, timeoutMs);
  return { approvals, requested, settled };
}

const ask = (signal = new AbortController().signal, executionId = "exec-1"): McpToolApprovalRequest => ({
  caller: { agentId: "codex", executionId }, server: "Linear", tool: "create_issue", readOnly: false,
  arguments: { title: "x" }, canAlwaysAllow: true, signal,
});

describe("McpToolApprovals", () => {
  afterEach(() => vi.useRealTimers());

  it("asks in the calling chat and runs only on an answer", async () => {
    const { approvals, requested, settled } = harness();
    const pending = approvals.request(ask());
    expect(requested).toHaveLength(1);
    expect(requested[0]!.agentId).toBe("codex");
    expect(requested[0]!.request).toMatchObject({ sessionId: "exec-1", executionId: "exec-1", allowLocalPolicies: false, useOptionNames: true });
    expect(approvals.respond(requested[0]!.permissionId, { outcome: { outcome: "selected", optionId: "allow_always" } })).toBe(true);
    await expect(pending).resolves.toBe("allow_always");
    expect(settled).toEqual([requested[0]!.permissionId]);
    expect(approvals.respond(requested[0]!.permissionId, { outcome: { outcome: "selected", optionId: "allow_once" } })).toBe(false);
  });

  it("maps Deny and a cancelled card to not running", async () => {
    const { approvals, requested } = harness();
    const denied = approvals.request(ask());
    approvals.respond(requested[0]!.permissionId, { outcome: { outcome: "selected", optionId: "deny" } });
    await expect(denied).resolves.toBe("deny");
    const cancelled = approvals.request(ask());
    approvals.respond(requested[1]!.permissionId, { outcome: { outcome: "cancelled" } });
    await expect(cancelled).resolves.toBe("expired");
  });

  it("ends the wait when the agent cancels the call, the chat stops, or nobody answers", async () => {
    vi.useFakeTimers();
    const { approvals, settled } = harness(1_000);
    const abort = new AbortController();
    const aborted = approvals.request(ask(abort.signal));
    abort.abort();
    await expect(aborted).resolves.toBe("expired");
    const stopped = approvals.request(ask(undefined, "exec-2"));
    const other = approvals.request(ask(undefined, "exec-3"));
    approvals.cancelExecution("exec-2");
    await expect(stopped).resolves.toBe("expired");
    expect(approvals.pendingCount()).toBe(1);
    vi.advanceTimersByTime(1_000);
    await expect(other).resolves.toBe("expired");
    expect(settled).toHaveLength(3);
    expect(approvals.pendingCount()).toBe(0);
  });

  it("does not ask for a call already cancelled", async () => {
    const { approvals, requested } = harness();
    const abort = new AbortController(); abort.abort();
    await expect(approvals.request(ask(abort.signal))).resolves.toBe("expired");
    expect(requested).toHaveLength(0);
  });

  it("asks about work for another computer once, in full, and takes only the person's own yes", async () => {
    const { approvals, requested } = harness(), caller = { agentId: "claude", executionId: "exec-1" }, signal = new AbortController().signal;
    const question = { computer: "Server", title: "Hand this work to Server?", text: "Run the tests\n".repeat(400), details: ["Claude", "website"] };
    const yes = approvals.confirm(caller, question, signal);
    expect(requested[0]!.request).toMatchObject({ sessionId: "exec-1", title: question.title, text: question.text, contextItems: question.details, requiresExplicitApproval: true, approveOnce: true, allowLocalPolicies: false,
      options: [{ kind: "allow_once" }, { kind: "reject_once" }] });
    approvals.respond(requested[0]!.permissionId, { outcome: { outcome: "selected", optionId: "allow_once" } });
    expect(await yes).toBe("once");
    // "Always" counts only on a card that offers it.
    for (const outcome of [{ outcome: "selected", optionId: "deny" }, { outcome: "selected", optionId: "allow_always" }, { outcome: "cancelled" }] as const) {
      const no = approvals.confirm(caller, question, signal); approvals.respond(requested.at(-1)!.permissionId, { outcome }); expect(await no).toBeNull();
    }
    const stopped = approvals.confirm(caller, question, signal); approvals.cancelExecution("exec-1"); expect(await stopped).toBeNull();
    const kept = approvals.confirm(caller, { ...question, always: "Always allow in web" }, signal), offered = requested.at(-1)!;
    expect(offered.request).toMatchObject({ offersAlways: true, requiresExplicitApproval: true, options: [{ kind: "allow_once" }, { kind: "allow_always", name: "Always allow in web" }, { kind: "reject_once" }] });
    approvals.respond(offered.permissionId, { outcome: { outcome: "selected", optionId: "allow_always" } });
    expect(await kept).toBe("always");
    // An agent with full access gets only the no of it.
    const record = { type: "permission", id: "p2", agentId: "claude", executionId: "exec-1", chatId: "c", permission: offered.request } as never;
    expect(projectCard(record, "").options.map(({ id }) => id)).toEqual(["deny"]);
    const card = { type: "permission", id: "p1", agentId: "claude", executionId: "exec-1", chatId: "c", permission: requested[0]!.request } as never;
    expect(() => assertAnswerAllowed({ kind: cardKind(card), approving: true, callerLevel: "full", targetLevel: "plan", requiresExplicitApproval: true })).toThrow("needs the user's own approval");
  });

  it("asks whether agents may go on in two words of its own, once, and never by a saved rule", async () => {
    const { approvals, requested } = harness(), caller = { agentId: "claude", executionId: "exec-1" }, signal = new AbortController();
    const title = "Agents passed work on 24 times in 4 minutes without you. Continue?";
    const yes = approvals.goOn(caller, title, signal.signal);
    expect(requested[0]!.request).toMatchObject({ sessionId: "exec-1", title, requiresExplicitApproval: true, approveOnce: true, ownAnswers: true, allowLocalPolicies: false,
      options: [{ name: "Continue", kind: "allow_once" }, { name: "Stop here", kind: "reject_once" }] });
    approvals.respond(requested[0]!.permissionId, { outcome: { outcome: "selected", optionId: "allow_once" } });
    expect(await yes).toBe(true);
    for (const optionId of ["deny", "allow_always"]) {
      const no = approvals.goOn(caller, title, signal.signal); approvals.respond(requested.at(-1)!.permissionId, { outcome: { outcome: "selected", optionId } }); expect(await no).toBe(false);
    }
    // The person wrote in that chat instead.
    const written = approvals.goOn(caller, title, signal.signal); signal.abort(); expect(await written).toBeNull();
  });

  it("keeps that question for a person who is away, and takes its end without an answer for no answer", async () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const { approvals, requested } = harness(), caller = { agentId: "claude", executionId: "exec-1" }, settled = vi.fn();
    const answer = approvals.goOn(caller, "Continue?", new AbortController().signal);
    void answer.then(settled);
    await vi.advanceTimersByTimeAsync(12 * 60 * 60_000);
    expect([settled.mock.calls.length, approvals.pendingCount()]).toEqual([0, 1]);
    approvals.cancelExecution("exec-1");
    expect(await answer).toBeNull();
    const morning = approvals.goOn(caller, "Continue?", new AbortController().signal);
    await vi.advanceTimersByTimeAsync(12 * 60 * 60_000);
    approvals.respond(requested.at(-1)!.permissionId, { outcome: { outcome: "selected", optionId: "allow_once" } });
    expect(await morning).toBe(true);
  });
});
