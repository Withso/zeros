import { expect, it } from "vitest";
import { normalizeProviderError } from "./provider-error";
import { codexModelUnavailableMessage } from "@zeros/protocol/model-rejection";

it.each([
  "apiKeySpendLimitExceeded",
  "projectSpendLimitExceeded",
  "organizationSpendLimitExceeded",
  "gatewaySpendLimitExceeded",
  "bioPolicy",
  "inferenceHookDenied",
])("keeps the Codex 0.172 terminal %s ahead of HTTP 429 rate-limit recovery", code => {
  const message = "Request blocked by account policy.";
  expect(normalizeProviderError("codex", { message, codexErrorInfo: code, httpStatusCode: 429 })).toEqual({
    category: "protocol-error", code, message, status: 429,
  });
});

it("keeps Codex policy capacity failures out of overload recovery", () => {
  expect(normalizeProviderError("codex", { message: "server overloaded", codexErrorInfo: "policyCapacityUnavailable" })).toEqual({
    category: "protocol-error", code: "policyCapacityUnavailable", message: "server overloaded",
  });
});

it.each([
  { message: "Selected model is at capacity. Please try a different model.", codexErrorInfo: "serverOverloaded" },
  { message: "server overloaded" },
  { message: "unexpected status 503 Service Unavailable: upstream", codexErrorInfo: "other" },
])("reports a busy or failing OpenAI server as unavailable, not as a rate limit: %j", error => {
  expect(normalizeProviderError("codex", error).category).toBe("transport-closed");
});

it.each(["The model `gpt-6.1-terra` was not found.", "Request rejected for model `gpt-6.1-terra`."])("classifies Codex 0.165 modelNotFound with the same model recovery as Local: %s", message => {
  const native = normalizeProviderError("codex", {
    message, codexErrorInfo: "modelNotFound",
  });
  expect(native).toMatchObject({ category: "model-unavailable", code: "modelNotFound" });
  expect(codexModelUnavailableMessage(native.message)).toBe("Your Codex connection can't use GPT-6.1 Terra. Pick another model.");
});

it("reads Cursor's RATE_LIMITED run status as a rate limit, not an unexplained failure", () => {
  expect(normalizeProviderError("cursor", { code: "RATE_LIMITED", message: "Run ended." })).toMatchObject({ category: "rate-limited", code: "RATE_LIMITED" });
});

it("recognizes the OpenAI project model-access wording while retaining other failure categories", () => {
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
  ["proxy_token_invalid", "cloud-credentials-unavailable"],
  ["agent_credentials_unavailable", "cloud-credentials-unavailable"],
  ["agent_login_expired", "auth-required"],
  ["agent_login_required", "auth-required"],
  ["payload_too_large", "protocol-error"],
] as const)("classifies the Zeros proxy's own %s refusal by its code, not as the provider's 401", (code, category) => {
  const body = JSON.stringify({ error: { type: "zeros_proxy_error", code, message: "Refused by Zeros" } });
  const message = `unexpected status 401 Unauthorized: ${body}`;
  for (const value of [{ message, codexErrorInfo: "unauthorized" }, { message, codexErrorInfo: { responseStreamConnectionFailed: { httpStatusCode: 401 } } }, new Error(message)])
    expect(normalizeProviderError("codex", value)).toMatchObject({ category, code });
  expect(normalizeProviderError("codex", { message: "unexpected status 401 Unauthorized: {\"error\":{\"code\":\"token_expired\"}}" }).category).toBe("auth-required");
});
