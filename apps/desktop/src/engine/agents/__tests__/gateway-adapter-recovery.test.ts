// gateway.adapterForSession — recovery classification. Verifies that a
// prompt against a sessionId the gateway no longer knows about (the
// classic "engine restarted between turns, renderer still holds the old
// sessionId" case) fails with a RECOVERABLE `session-expired` failure
// rather than a bare Error the renderer treats as a hard, non-recoverable
// "claude: Agent error — adapter not live" toast. See the comment in
// gateway.ts adapterForSession + isRecoverable() in zeros/bridge/failure.ts.

import { describe, expect, it, vi } from "vitest";

import { AgentGateway } from "../gateway";
import { AgentFailureError, type AgentAdapter } from "../types";
import { testExecutionBoundary } from "./helpers/test-execution-boundary";
import { normalizeProviderError, providerErrorFailure } from "../adapters/shared/provider-error";
import { ClaudeStreamTranslator } from "../adapters/claude/translator";

function makeGateway() {
  return new AgentGateway({
    projectRoot: "/tmp/zeros-test",
    executionBoundary: testExecutionBoundary(),
    events: {
      onSessionUpdate: () => {},
      onPermissionRequest: () => {},
      onQuestionRequest: () => {},
      onAgentStderr: () => {},
      onAgentExit: () => {},
    },
  });
}

describe("AgentGateway session/adapter recovery classification", () => {
  it.each([
    ["org_config_required_unavailable", false],
    ["org_config_refused", true],
    ["org_signin_ended", true],
    ["consumer_terms_review_in_terminal", false],
    ["consumer_terms_accept_on_web", false],
    [undefined, true],
    ["future_startup_reason", true],
  ] as const)("invalidates local sign-in only for an auth failure from the real translator (%s)", async (code, authFailed) => {
    const translator = new ClaudeStreamTranslator({ sessionId: "s-error", emit: () => {} });
    translator.feed({ type: "result", subtype: "error_during_execution", startup_failure_reason: code, errors: ["Native settings failure: please sign in and retry."] });
    const error = providerErrorFailure("claude", normalizeProviderError("claude", translator.terminalFailure), "prompt");
    const gw = makeGateway() as unknown as {
      executionToAgent: Map<string, string>;
      adapters: Map<string, AgentAdapter>;
      markAuthFailed(agentId: string): void;
      prompt(a: string, s: string, p: unknown[]): Promise<unknown>;
    };
    const failed = vi.spyOn(gw, "markAuthFailed").mockImplementation(() => {});
    gw.adapters.set("claude", {
      agentId: "claude", prompt: async () => { throw error; }, respondToPermission: () => {},
    } as unknown as AgentAdapter);
    gw.executionToAgent.set("s-error", "claude");
    await expect(gw.prompt("claude", "s-error", [])).rejects.toBe(error);
    expect(failed).toHaveBeenCalledTimes(authFailed ? 1 : 0);
  });

  it.each([
    ["verification_required", false],
    ["cloud_credential_error", false],
    ["authentication_failed", true],
  ] as const)("only changes Claude sign-in health for a login failure: %s", async (code, authFailed) => {
    const gw = makeGateway() as unknown as {
      executionToAgent: Map<string, string>;
      adapters: Map<string, AgentAdapter>;
      markAuthFailed(agentId: string): void;
      markAuthOk(agentId: string): void;
      prompt(a: string, s: string, p: unknown[]): Promise<unknown>;
    };
    const failed = vi.spyOn(gw, "markAuthFailed").mockImplementation(() => {});
    const ok = vi.spyOn(gw, "markAuthOk").mockImplementation(() => {});
    const error = providerErrorFailure("claude", normalizeProviderError("claude", {
      code, status: 401, message: "Credentials expired.",
    }), "prompt");
    gw.adapters.set("claude", {
      agentId: "claude", prompt: async () => { throw error; }, respondToPermission: () => {},
    } as unknown as AgentAdapter);
    gw.executionToAgent.set("s-error", "claude");
    await expect(gw.prompt("claude", "s-error", [])).rejects.toBe(error);
    expect(failed).toHaveBeenCalledTimes(authFailed ? 1 : 0);
    expect(ok).not.toHaveBeenCalled();
  });
  it("throws a recoverable session-expired failure when no route AND no adapter exist (fresh gateway after engine restart)", async () => {
    const gw = makeGateway();
    let caught: unknown;
    try {
      await gw.prompt("claude", "stale-session-id", [
        { type: "text", text: "hi" },
      ] as never);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AgentFailureError);
    expect((caught as AgentFailureError).failure.kind).toBe("session-expired");
  });

  it("throws session-expired (NOT protocol-error) when the route survived but the adapter map was cleared", async () => {
    const gw = makeGateway() as unknown as {
      executionToAgent: Map<string, string>;
      adapters: Map<string, AgentAdapter>;
      prompt(a: string, s: string, p: unknown[]): Promise<unknown>;
    };
    // A route exists (renderer's sessionId still maps to "claude") but the
    // adapter is gone — exactly what gateway.dispose() leaves behind on an
    // engine respawn.
    gw.executionToAgent.set("s1", "claude");

    let caught: unknown;
    try {
      await gw.prompt("claude", "s1", []);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AgentFailureError);
    const failure = (caught as AgentFailureError).failure;
    expect(failure.kind).toBe("session-expired");
    expect(failure.message).toContain("adapter not live");
  });

  it("routes to the live adapter when both the route and adapter are present", async () => {
    const gw = makeGateway() as unknown as {
      executionToAgent: Map<string, string>;
      adapters: Map<string, AgentAdapter>;
      prompt(a: string, s: string, p: unknown[]): Promise<unknown>;
    };
    const seen: string[] = [];
    gw.adapters.set("claude", {
      agentId: "claude",
      prompt: async ({ sessionId }: { sessionId: string }) => {
        seen.push(sessionId);
        return { stopReason: "end_turn", response: {} };
      },
      respondToPermission: () => {},
    } as unknown as AgentAdapter);
    gw.executionToAgent.set("s2", "claude");

    await gw.prompt("claude", "s2", []);
    expect(seen).toEqual(["s2"]);
  });

  it("classifies a missing task-stop capability at the operation boundary", async () => {
    const gw = makeGateway() as unknown as {
      executionToAgent: Map<string, string>;
      adapters: Map<string, AgentAdapter>;
      stopBackgroundTask(a: string, s: string, taskId: string): Promise<void>;
    };
    gw.adapters.set("claude", {
      agentId: "claude",
      respondToPermission: () => {},
    } as unknown as AgentAdapter);
    gw.executionToAgent.set("s3", "claude");

    const failure = await gw.stopBackgroundTask("claude", "s3", "task-1").then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(AgentFailureError);
    expect((failure as AgentFailureError).failure).toMatchObject({
      kind: "protocol-error",
      stage: "stopBackgroundTask",
      agentId: "claude",
    });
  });
});
