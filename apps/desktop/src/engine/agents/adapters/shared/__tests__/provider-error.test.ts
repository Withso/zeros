import { describe, expect, it } from "vitest";
import { PROVIDER_OUTAGE_CODE } from "@zeros/protocol/provider-notice-policy";
import { normalizeProviderError, providerErrorFailure } from "../provider-error";

describe("normalizeProviderError", () => {
  it.each([
    { name: "refreshed login (invalid_request)", error: { error: "invalid_request", message: "Claude Code couldn't save to the macOS Keychain. Unlock it, run claude outside any sandbox, retry, or sign in again" } },
    { name: "older pins (authentication_failed)", error: { error: "authentication_failed", message: "Couldn't save to the Keychain · If locked, run security unlock-keychain" } },
  ])("names a Claude Keychain save failure instead of asking to sign in: $name", ({ error }) => {
    const native = normalizeProviderError("claude", error);
    expect(native.category).toBe("protocol-error");
    expect(providerErrorFailure("claude", native, "prompt").failure).toMatchObject({
      kind: "protocol-error",
      advice: "Claude couldn't save your refreshed sign-in to the macOS Keychain. Unlock the Keychain or allow Claude's access to it, then retry.",
    });
  });

  it.each([
    "apiKeySpendLimitExceeded",
    "projectSpendLimitExceeded",
    "organizationSpendLimitExceeded",
    "gatewaySpendLimitExceeded",
    "bioPolicy",
    "inferenceHookDenied",
  ])("keeps the Codex 0.172 terminal %s ahead of HTTP 429 rate-limit recovery", (code) => {
    const message = "Request blocked by account policy.";
    expect(normalizeProviderError("codex", { message, codexErrorInfo: code, httpStatusCode: 429 })).toEqual({
      category: "protocol-error", code, message, status: 429,
    });
  });

  it.each([
    { data: { type: "modelProviderMismatch", modelProvider: "old-provider", currentModelProvider: "openai" },
      message: "This chat uses old-provider, but your current provider is openai. Switch to old-provider to continue." },
    { data: { type: "modelProviderNotConfigured", modelProvider: "unavailable" },
      message: "This chat uses model provider “unavailable”, which is no longer configured. Restore this provider’s configuration to continue." },
    { data: { type: "modelProviderPolicyConflict", modelProvider: "unavailable", requiredModelProvider: "openai" },
      message: "This chat uses model provider “unavailable”, but your organization requires “openai”. Contact your administrator or start a new chat using the required provider." },
  ])("retains a Codex provider admission failure before model recovery: $data.type", ({ data, message }) => {
    const native = normalizeProviderError("codex", new Error(message, { cause: { code: -32600, data } }));
    expect(native).toEqual({ category: "protocol-error", code: data.type, message });
    expect(providerErrorFailure("codex", native, "loadSession").failure).toMatchObject({ kind: "protocol-error", message });
  });

  it("keeps unknown Codex RPC error types on the ordinary fallback", () => {
    expect(normalizeProviderError("codex", {
      message: "The model `gpt-6.1-terra` is unavailable.", data: { type: "futureProviderError" },
    }).category).toBe("model-unavailable");
  });

  it.each(["The model `gpt-6.1-terra` was not found.", "Request rejected for model `gpt-6.1-terra`."])("classifies Codex 0.165 modelNotFound as a terminal model refusal: %s", message => {
    const native = normalizeProviderError("codex", {
      message, codexErrorInfo: "modelNotFound",
    });
    expect(native).toMatchObject({ category: "model-unavailable", code: "modelNotFound" });
    expect(providerErrorFailure("codex", native, "prompt").failure).toMatchObject({
      message: "Your Codex connection can't use GPT-6.1 Terra. Pick another model.",
      advice: "Your Codex connection can't use GPT-6.1 Terra. Pick another model.",
    });
  });

  it.each([
    ["The model `gpt-6-luna` is unavailable.", "Your Codex connection can't use GPT-6 Luna. Pick another model."],
    ["The model `gpt-4.9` is unavailable.", "Your Codex connection can't use gpt-4.9. Pick another model."],
    ["Project access denied for model: gpt-6.1-sol.", "Your OpenAI key can't use GPT-6.1 Sol. Pick another model."],
    ["Codex model unavailable: Project `project-fixture` does not have access to model `gpt-6.1-sol`.", "Your OpenAI key can't use GPT-6.1 Sol. Pick another model."],
    ["Model `https://proxy.example.test/?request_id=private` is unavailable.", "Your Codex connection can't use the selected model. Pick another model."],
    ["Model `request-fixture-secret` is unavailable.", "Your Codex connection can't use the selected model. Pick another model."],
    ["Model unavailable, request id: fixture-request", "Your Codex connection can't use the selected model. Pick another model."],
  ])("uses safe model names in refusal copy (%s)", (message, expected) => {
    const { failure } = providerErrorFailure("codex", { category: "model-unavailable", message }, "prompt");
    expect(failure.message).toBe(expected);
    expect(failure.advice).toBe(expected);
  });

  it("keeps OpenAI model refusal diagnostics out of the user-facing failure", () => {
    const message = "unexpected status 403 Forbidden: Project `proj_fixture` does not have access to model `gpt-6.1-sol`, url: https://proxy.example.test/v2/cloud/proxy/openai/responses, cf-ray: fixture-ray, request id: fixture-request";
    const native = normalizeProviderError("codex", { status: 403, message });
    const error = providerErrorFailure("codex", native, "prompt");
    const { failure } = error;
    expect(native.message).toBe(message);
    expect(failure).toMatchObject({ kind: "protocol-error", message: "Your OpenAI key can't use GPT-6.1 Sol. Pick another model.",
      advice: "Your OpenAI key can't use GPT-6.1 Sol. Pick another model." });
    expect(JSON.stringify(failure)).not.toMatch(/proj_fixture|https:|fixture-ray|fixture-request/);
    expect(JSON.stringify(error)).not.toMatch(/proj_fixture|https:|fixture-ray|fixture-request/);
    expect(error.rawMessage).toBe(message);
    expect(error.cause).toBe(native);
    expect(normalizeProviderError("codex", error).category).toBe("model-unavailable");
  });

  it("reads Cursor's RATE_LIMITED run status as a rate limit, not an unexplained failure", () => {
    expect(normalizeProviderError("cursor", { code: "RATE_LIMITED", message: "Run ended." })).toMatchObject({ category: "rate-limited", code: "RATE_LIMITED" });
  });

  it("recognizes OpenAI project model access refusals without changing auth or transport precedence", () => {
    const message = "unexpected status 403 Forbidden: Project `proj_fixture` does not have access to model `gpt-6.1-sol`, url: https://proxy.example.test/v2/cloud/proxy/openai/responses, cf-ray: fixture-ray, request id: fixture-request";
    for (const value of [new Error(message), { status: 403, message }, {
      codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 403 } }, message,
    }]) expect(normalizeProviderError("codex", value)).toMatchObject({ category: "model-unavailable", message });
    for (const [status, category] of [[401, "auth-required"], [429, "rate-limited"], [503, "transport-closed"]] as const)
      expect(normalizeProviderError("codex", { status, message }).category).toBe(category);
    expect(normalizeProviderError("codex", { status: 403, message: "Project access denied while requesting model gpt-6.1-sol." }).category).toBe("protocol-error");
    expect(normalizeProviderError("codex", { message: "Request refused.", advice: message }).category).toBe("protocol-error");
  });

  it.each([
    ["verification_required", "verification-required"],
    ["cloud_credential_error", "cloud-credentials-unavailable"],
  ] as const)("keeps Claude's %s separate from login, model and transport recovery", (code, category) => {
    const message = "The model is unavailable. Invalid credentials. See https://example.com/provider-help";
    for (const value of [
      { code, message },
      { error: code, message },
      { code, message, status: 401, name: "AuthenticationError" },
      { code, message, cause: { code: "invalid_token", message: "Expired credential." } },
      { code, message, cause: { code: "ECONNRESET" } },
      new Error(message, { cause: { code } }),
    ]) {
      const normalized = normalizeProviderError("claude", value);
      expect(normalized).toMatchObject({ category, code });
      const { failure } = providerErrorFailure("claude", normalized, "prompt");
      expect(failure.kind).toBe(category);
      expect(failure.message).toContain(message);
      expect(failure.advice).not.toMatch(/Settings|sign in|model menu/i);
    }
  });

  it("uses the API verification detail before its generic permission wrapper", () => {
    const body = { error: { type: "permission_error", message: "Verify at https://example.com/verify", details: { error_code: "verification_required", privateDetail: "do-not-display" } } };
    for (const value of [
      { status: 403, ...body },
      new Error(`API Error: 403 ${JSON.stringify(body)}`),
    ]) {
      const normalized = normalizeProviderError("claude", value);
      expect(normalized).toMatchObject({ category: "verification-required", code: "verification_required", status: 403 });
      expect(normalized.message).toContain("https://example.com/verify");
    }
    expect(normalizeProviderError("claude", body).message).not.toContain("do-not-display");
  });

  it.each([
    ["verification_required", "verification-required", /verification/i],
    ["cloud_credential_error", "cloud-credentials-unavailable", /cloud provider.*credentials/i],
  ] as const)("gives a missing explanation for %s useful fallback copy", (code, kind, copy) => {
    for (const value of [code, { code }, { code, message: code }, { error: code }, { code, message: "error_during_execution" }]) {
      const { failure } = providerErrorFailure("claude", normalizeProviderError("claude", value), "prompt");
      expect(failure.kind).toBe(kind);
      expect(failure.message).toMatch(copy);
      expect(failure.message).toMatch(/retry/i);
      expect(failure.message).not.toContain(code);
    }
  });

  it("does not infer new Claude categories from advice or change other providers", () => {
    for (const provider of ["codex", "cursor"] as const) {
      expect(normalizeProviderError(provider, { code: "verification_required", message: "Request failed." }).category).toBe("protocol-error");
      expect(normalizeProviderError(provider, { code: "cloud_credential_error", status: 401, message: "Invalid credentials." }).category).toBe("auth-required");
    }
    for (const value of [
      { message: "A tool mentioned verification_required in its documentation." },
      { message: "Request failed.", advice: "cloud_credential_error" },
      { message: "Request failed.", details: { unrelated: "verification_required" } },
    ]) expect(normalizeProviderError("claude", value).category).toBe("protocol-error");
  });

  it.each(["claude", "cursor", "codex"] as const)(
    "keeps %s error categories independent",
    (provider) => {
      for (const [error, category] of [
        [
          { code: "unauthenticated", message: "Credential rejected." },
          "auth-required",
        ],
        [
          { code: "rate_limit_exceeded", message: "Check your API key." },
          "rate-limited",
        ],
        [
          {
            code: "model_not_found",
            status: 403,
            message: "Selection rejected.",
          },
          "model-unavailable",
        ],
        [
          { code: "session_expired", message: "Conversation was removed." },
          "session-expired",
        ],
        [
          { code: "ECONNRESET", message: "Request interrupted." },
          "transport-closed",
        ],
        [
          { code: "future_code", message: "Check your API key." },
          "protocol-error",
        ],
        [
          {
            code: "repository_access",
            status: 403,
            message: "Permission denied.",
          },
          "protocol-error",
        ],
        [
          { message: "OAuth session expired. Please sign in again." },
          "auth-required",
        ],
        [{ status: 403, message: "Forbidden." }, "protocol-error"],
        [
          { status: 429, message: "Authentication request timed out." },
          "rate-limited",
        ],
        [
          {
            code: "permission_error",
            status: 403,
            message: "The model `restricted` is not available.",
          },
          "model-unavailable",
        ],
        [
          {
            name: "RateLimitError",
            message: "The model is unavailable while requests are limited.",
          },
          "rate-limited",
        ],
        [
          { code: "NetworkError", message: "Request interrupted." },
          "transport-closed",
        ],
        [
          {
            code: "ECONNRESET",
            message: "The model is unavailable while reconnecting.",
          },
          "transport-closed",
        ],
        [
          {
            name: "NetworkError",
            status: 503,
            message: "The model is unavailable while reconnecting.",
          },
          "transport-closed",
        ],
      ] as const) {
        const normalized = normalizeProviderError(provider, error);
        expect(normalized.category, JSON.stringify(error)).toBe(category);
        expect(normalized.message).toBe(error.message);
      }
    },
  );

  it("reads structured errors inside SDK strings without discarding the explanation", () => {
    const message =
      'API Error: 429 {"error":{"type":"rate_limit_error","message":"Check your API key."}}';
    expect(normalizeProviderError("claude", new Error(message))).toMatchObject({
      message,
      code: "rate_limit_error",
      category: "rate-limited",
    });
  });

  it("reads JSON-RPC error data and nested causes before wrapper wording", () => {
    const cause = {
      data: { error: { code: "model_not_found", message: "Model retired." } },
    };
    const error = new Error("Request refused. Check credentials.", { cause });
    expect(normalizeProviderError("codex", error)).toMatchObject({
      code: "model_not_found",
      category: "model-unavailable",
    });
    expect(normalizeProviderError("codex", error).message).toContain(
      "Model retired.",
    );
  });

  it("reads native codes from individual entries of Claude's joined errors array", () => {
    const message =
      'Request failed.\nAPI Error: 401 {"error":{"type":"authentication_error","message":"Credential rejected."}}\nProvider diagnostic.';
    expect(normalizeProviderError("claude", { message })).toMatchObject({
      message,
      category: "auth-required",
      code: "authentication_error",
    });
  });

  it("preserves additional provider details and never classifies generated advice", () => {
    const error = {
      message: "Unexpected response.",
      additionalDetails: "Provider explanation.",
      advice: "Invalid API key. Sign in again.",
    };
    expect(normalizeProviderError("codex", error)).toMatchObject({
      message: "Unexpected response.\nProvider explanation.",
      category: "protocol-error",
    });
  });

  it("handles empty, malformed, and cyclic error payloads", () => {
    const cyclic: { cause?: unknown } = {};
    cyclic.cause = cyclic;
    for (const value of [
      null,
      undefined,
      {},
      cyclic,
      { message: {} },
      { message: "{broken JSON" },
    ]) {
      const error = normalizeProviderError("cursor", value);
      expect(error.category).toBe("protocol-error");
      expect(error.message).not.toContain("[object Object]");
      expect(error.message.length).toBeGreaterThan(0);
    }
  });
});

describe("Claude startup reason recovery", () => {
  it.each([
    ["gateway_signin_required", "auth-required", /sign in/i],
    ["gateway_access_denied", "protocol-error", /administrator/i],
    ["org_pin_api_key_conflict", "protocol-error", /credential/i],
    ["provider_not_allowed", "protocol-error", /provider.*administrator/i],
    ["org_verify_failed", "protocol-error", /organization/i],
    ["org_pin_mismatch", "protocol-error", /organization/i],
    ["managed_settings_invalid", "protocol-error", /administrator/i],
    ["remote_settings_required_unavailable", "protocol-error", /settings/i],
    ["org_config_required_unavailable", "protocol-error", /connection.*retry/i],
    ["org_config_refused", "auth-required", /sign in again.*administrator/i],
    ["proxy_invalid", "protocol-error", /proxy/i],
    ["temp_dir_unusable", "protocol-error", /temporary/i],
    ["cwd_unavailable", "protocol-error", /directory/i],
    ["shell_tool_missing", "protocol-error", /shell/i],
    ["session_held_by_background", "protocol-error", /background/i],
    ["worktree_resume_refused", "protocol-error", /worktree/i],
    ["worktree_unverified", "protocol-error", /worktree/i],
    ["cli_version_too_old", "protocol-error", /update/i],
    ["bypass_root", "protocol-error", /root/i],
    ["sandbox_required_unavailable", "protocol-error", /sandbox/i],
    ["initialize_not_first", "protocol-error", /wrapper/i],
    ["config_file_invalid", "protocol-error", /configuration file/i],
    ["managed_settings_not_delivered", "protocol-error", /managed settings/i],
    ["initialize_fields_not_delivered", "protocol-error", /settings/i],
    ["sideload_flags_disabled", "protocol-error", /administrator/i],
    ["resume_target_not_found", "protocol-error", /new chat/i],
    ["consumer_terms_review_in_terminal", "protocol-error", /Terminal.*Consumer Terms/i],
    ["consumer_terms_accept_on_web", "protocol-error", /claude\.ai/i],
    ["org_signin_ended", "auth-required", /sign in again/i],
  ] as const)("uses %s before incidental sign-in or transport advice", (code, category, advice) => {
    for (const value of [{ code }, { startup_failure_reason: code }]) {
      const error = normalizeProviderError("claude", { ...value, message: "Native explanation: please sign in or check the network error.", cause: { code: "invalid_token" } });
      expect(error).toMatchObject({ code, category });
      const { failure } = providerErrorFailure("claude", error, "prompt");
      expect(failure.advice).toMatch(advice);
      expect(failure.message).toBe("Native explanation: please sign in or check the network error.");
    }
  });

  it("does not classify other providers or prose as Claude startup reasons", () => {
    for (const provider of ["cursor", "codex"] as const) {
      expect(normalizeProviderError(provider, { code: "proxy_invalid", message: "Invalid credentials." }).category).toBe("auth-required");
    }
    expect(normalizeProviderError("claude", { message: "Documentation says gateway_signin_required" }).category).toBe("protocol-error");
    expect(normalizeProviderError("claude", { startup_failure_reason: "future_kind", message: "An unfamiliar startup failure" })).toMatchObject({ code: "future_kind", category: "protocol-error" });
  });

  it("supplies useful copy for a startup error containing only a generic subtype", () => {
    const { failure } = providerErrorFailure("claude", normalizeProviderError("claude", { code: "cwd_unavailable", message: "error_during_execution" }), "prompt");
    expect(failure.message).toMatch(/directory/i);
    expect(failure.message).not.toBe("error_during_execution");
  });
});

it("keeps how Claude's process ended, whatever else its message was read as", () => {
  for (const [message, exit] of [
    ["Claude Code process exited with code 1. stderr: not logged in", { code: 1, signal: null }],
    ["Claude Code process terminated by signal SIGKILL", { code: null, signal: "SIGKILL" }],
    ["Usage limit reached", undefined],
  ] as const)
    expect(providerErrorFailure("claude", normalizeProviderError("claude", new Error(message)), "prompt").failure.exit).toEqual(exit && { ...exit, stderrTail: "" });
});

describe("a company's own outage", () => {
  const failed = (provider: "claude" | "codex" | "cursor", error: unknown) =>
    providerErrorFailure(provider, normalizeProviderError(provider, error), "prompt").failure;

  it.each([
    ["claude", { code: "overloaded", message: "API Error: Repeated 529 Overloaded errors. The API is at capacity." }, "transport-closed"],
    ["claude", new Error("API Error: 500 Internal server error"), "transport-closed"],
    ["codex", { codexErrorInfo: "internalServerError", message: "We're currently experiencing high demand, which may cause temporary errors." }, "transport-closed"],
    ["codex", { codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 503 } }, message: "exceeded retry limit" }, "transport-closed"],
    ["codex", { codexErrorInfo: "other", message: "unexpected status 503 Service Unavailable: upstream" }, "protocol-error"],
    ["cursor", { status: 502, message: "Bad gateway" }, "transport-closed"],
    ["cursor", { code: "unavailable", message: "[unavailable] The service is down for maintenance" }, "transport-closed"],
  ] as const)("marks a %s server fault and keeps how it recovers: %j", (provider, error, kind) => {
    const failure = failed(provider, error);
    expect(failure).toMatchObject({ kind, providerCode: PROVIDER_OUTAGE_CODE });
    const name = { claude: "Claude", codex: "Codex", cursor: "Cursor" }[provider];
    expect(failure.message).toBe(`${name} is temporarily unavailable: ${(error as { message: string }).message}`);
    expect(failure.advice).toBeUndefined();
  });

  it.each([
    [{ code: "ENOTFOUND", message: "getaddrinfo ENOTFOUND api.example.test" }],
    [{ code: "unavailable", message: "[unavailable] getaddrinfo ENOTFOUND api.example.test" }],
    [new Error("connect ECONNREFUSED 192.0.2.1:443")],
    [new Error("fetch failed")],
    [new Error("Request timed out")],
    [{ name: "APIConnectionError", message: "Connection error." }],
    [{ status: 429, message: "Too many requests" }],
    [{ code: "usage_limit_exceeded", message: "You've hit your usage limit." }],
    [{ status: 401, message: "Invalid credentials" }],
    [{ status: 400, message: "The tool returned: service overloaded" }],
  ])("never blames the company for the person's own network, limit or sign-in: %j", (error) => {
    for (const provider of ["claude", "codex", "cursor"] as const) expect(failed(provider, error).providerCode).toBeUndefined();
  });

  it("does not call a busy OpenAI server a rate limit, and never resends to it by itself", () => {
    const failure = failed("codex", { codexErrorInfo: "serverOverloaded", message: "Selected model is at capacity. Please try a different model." });
    expect(failure.message).toBe("Codex is temporarily unavailable: Selected model is at capacity. Please try a different model.");
    expect(failure).toMatchObject({ kind: "rate-limited", providerCode: PROVIDER_OUTAGE_CODE });
    expect(failure.advice).toBeUndefined();
    expect(failure.retryAt).toBeUndefined();
  });

  it("does not point to OpenAI when Codex's own process on this computer is busy", () => {
    const failure = failed("codex", new Error("Server overloaded; retry later."));
    expect(failure).toMatchObject({ kind: "rate-limited", message: "Codex is temporarily unavailable: Server overloaded; retry later." });
    expect(failure.providerCode).toBeUndefined();
  });
});

describe("Cursor SDK 1.5 rate-limit detail", () => {
  it("names the quota and the reset the provider reported", () => {
    const before = Date.now();
    const native = normalizeProviderError("cursor", {
      name: "RateLimitError", message: "Too many requests", status: 429, code: "resource_exhausted",
      isRetryable: true, retryAfterMs: 42_000, rateLimit: { limit: 50, remaining: 0, reset: 1_900_000_000 },
    });
    expect(native).toMatchObject({ category: "rate-limited", retryAfterMs: 42_000, rateLimit: { limit: 50, remaining: 0, reset: 1_900_000_000 } });
    const { failure } = providerErrorFailure("cursor", native, "prompt");
    expect(failure.kind).toBe("rate-limited");
    expect(failure.message).toBe("Cursor rate limit: Cursor is rate-limiting requests. 0 of 50 requests left in this window. Retry is available when it resets.");
    expect(failure.retryAt).toBeGreaterThanOrEqual(before + 42_000);
    expect(failure.retryAt).toBeLessThan(Date.now() + 43_000);
  });

  it("uses the window reset when the provider sent no Retry-After, and ignores a past one", () => {
    const future = Math.floor(Date.now() / 1000) + 600;
    const withReset = providerErrorFailure("cursor", normalizeProviderError("cursor", { status: 429, message: "Too many requests", rateLimit: { reset: future } }), "prompt");
    expect(withReset.failure.retryAt).toBe(future * 1000);
    const past = providerErrorFailure("cursor", normalizeProviderError("cursor", { status: 429, message: "Too many requests", rateLimit: { reset: 1 } }), "prompt");
    expect(past.failure.retryAt).toBeUndefined();
    expect(past.failure.message).toContain("Wait for the provider reset, then try again.");
  });
});
