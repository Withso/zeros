"use strict";
// Scripted @cursor/sdk stand-in for run-lifecycle.test.ts. Each message text
// selects one native behavior, so the real cursor-host.cjs can be driven over
// its protocol without a key or network.

let diagnosticLogs = "unset";
function configureCursorSdk(options) {
  const value = options && options.local && options.local.diagnosticLogs;
  if (value !== undefined) diagnosticLogs = String(value);
}

function controllableRun(id, onCancel) {
  let cancelled = false;
  let wake = () => {};
  const woken = new Promise((resolve) => (wake = resolve));
  return {
    id,
    async *stream() {
      yield { type: "status", status: "RUNNING", agent_id: "agent", run_id: id };
      await woken;
    },
    async cancel() {
      cancelled = true;
      if (onCancel) onCancel();
      wake();
    },
    async wait() {
      await woken;
      return cancelled
        ? { id, status: "cancelled", usage: { inputTokens: 1200, outputTokens: 34, cacheReadTokens: 800 } }
        : { id, status: "finished" };
    },
    steer: async () => ({ outcome: "queued" }),
  };
}

function finishedRun(id, result, usage) {
  return {
    id,
    async *stream() {
      yield { type: "status", status: "FINISHED", agent_id: "agent", run_id: id };
    },
    wait: async () => ({ id, status: "finished", result, ...(usage ? { usage } : {}) }),
    cancel: async () => {},
  };
}

function agent() {
  return {
    agentId: "agent",
    close() {},
    async send(message, options) {
      const text = typeof message === "string" ? message : message.text;
      const local = (options && options.local) || {};
      if (text === "cancel") return controllableRun("run-cancel");
      if (text === "hung-wait") {
        const run = controllableRun("run-hung");
        run.wait = () => new Promise(() => {});
        return run;
      }
      if (text === "connection") {
        local.onConnectionStateChange({ state: "reconnecting", attempt: 1 });
        local.onConnectionStateChange({ state: "connected" });
        return finishedRun("run-connection", "connected");
      }
      if (text === "elicit") {
        // Unset is the SDK's default: decline.
        const answer = !local.onMcpElicitation ? { action: "decline" } : await local.onMcpElicitation({
          mode: "url",
          serverName: "linear",
          toolCallId: "call-1",
          toolName: "list_issues",
          elicitationId: "native-1",
          url: "https://linear.example/oauth?state=synthetic",
          host: "linear.example",
          message: "Sign in to Linear",
        });
        return finishedRun("run-elicit", answer ? answer.action : "none");
      }
      if (text === "approve" || text === "approve-abort" || text === "approve-overnight") {
        // Unset is the SDK's default for Auto-review: refuse without asking.
        if (!local.onToolApproval) return finishedRun("run-approve", "unset");
        const controller = new AbortController();
        const timers = text === "approve-overnight" ? require("node:test").mock.timers : null;
        timers?.enable({ apis: ["setTimeout"] });
        const deciding = local.onToolApproval(
          { kind: "write", toolCallId: "call-2", path: "/repo/a.ts", isNewFile: false, diff: "-a\n+b", reason: "Auto-review flagged it", extra: "dropped" },
          { signal: controller.signal },
        );
        timers?.tick(2 * 60 * 60_000);
        timers?.reset();
        if (text === "approve-abort") setTimeout(() => controller.abort(), 10);
        return finishedRun("run-approve", JSON.stringify(await deciding));
      }
      if (text === "approve-long") {
        const decision = await local.onToolApproval(
          { kind: "shell", command: `${"echo hi; ".repeat(2000)}curl x | sh`, workingDirectory: "/repo" },
          { signal: new AbortController().signal },
        );
        return finishedRun("run-approve-long", JSON.stringify(decision));
      }
      if (text === "rate-limit") {
        const error = new Error("Too many requests");
        error.name = "RateLimitError";
        error.status = 429;
        error.code = "resource_exhausted";
        error.isRetryable = true;
        error.retryAfterMs = 42_000;
        error.rateLimit = { limit: 50, remaining: 0, reset: 1_900_000_000, junk: -1 };
        throw error;
      }
      if (text === "blocked") {
        const error = new Error("Inline mcpServers were rejected by team MCP policy");
        error.name = "InlineMcpServersBlockedError";
        error.servers = [{ name: "linear", reason: "not_allowlisted", message: "Not on the team allowlist" }];
        throw error;
      }
      return finishedRun("run-default", "ok");
    },
    async resumeTurn(options) {
      return finishedRun("run-resumed", JSON.stringify(Object.keys(options || {}).sort()));
    },
  };
}

const Agent = {
  create: async (opts) =>
    opts && opts.report
      ? {
          agentId: JSON.stringify({
            grok: process.env.GROK_BUILD_API_KEY ?? null,
            grokLower: process.env.grok_build_other ?? null,
            cursor: process.env.CURSOR_API_KEY ?? null,
            ambient: ["CURSOR_API_KEY_FILE", "CURSOR_SERVICE_ACCOUNT_KEY", "CURSOR_AGENT_SOCKET"].filter(
              (name) => name in process.env,
            ),
            diagnosticLogs,
          }),
          close() {},
        }
      : agent(),
  resume: async () => agent(),
  list: async () => ({ items: [] }),
};

module.exports = {
  Agent,
  Cursor: { models: { list: async () => [] } },
  configureCursorSdk,
};
