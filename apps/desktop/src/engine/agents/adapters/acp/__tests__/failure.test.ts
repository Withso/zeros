import { expect, it } from "vitest";
import { JsonRpcRequestError } from "../../shared/jsonrpc";
import { acpReason, acpRequestFailure } from "../failure";

it.each([
  "OPENAI_API_KEY=fixture-private", "MY_SERVICE_TOKEN=fixture-private",
  "AWS_SECRET_ACCESS_KEY=fixture-private", "user:fixture-private@host",
  "user:fixture-private@example.test", "host/login?token=fixture-private",
  "?token=fixture-private", "[~/Documents/fixture-private]",
  "key=fixture-private", "Token fixture-private", "api-key: fixture-private",
  "Authorization: Bearer fixture-private", "sk-" + "x".repeat(35),
  "https://user:fixture-private@example.test", "https://example.test/auth?code=fixture-private",
  "/home/fixture-private/my folder/notes.md", "C:\\Users\\fixture-private\\app.ini",
  "`~/fixture-private/key`", "./fixture-private/file", "file:///tmp/fixture-private",
  "src/fixture-private/app.ts", "\\\\fixture-private\\share", "../fixture-private",
])("keeps only the reason before private detail in case %#", value => {
  expect(acpReason("Invalid model. " + value)).toBe("Invalid model.");
});

it("keeps a provider/model name and drops the stack and terminal escapes", () => {
  expect(acpReason("Internal error: \u001b[31mModel not found: qwen/qwen3.5-coder.\u001b[0m\n    at read (/private/x:10)"))
    .toBe("Model not found: qwen/qwen3.5-coder.");
});

it.each([
  "Model not found: openrouter/qwen/qwen3-coder.",
  "Invalid API key provided.",
  "Your token has expired.",
])("retains %s", message => {
  expect(acpReason(message)).toBe(message);
});

it("takes plain text from error data through the same cleaning", () => {
  const error = new JsonRpcRequestError("session/prompt", {
    code: -32603, message: "Internal error", data: "Model unavailable. /home/fixture-private/config",
  });
  expect(acpRequestFailure(error, "opencode", "prompt").message).toBe("Model unavailable.");
});

it.each([
  { message: "Insufficient\nbalance." },
  { error: { type: "quota", message: "Please wait." } },
  { message: "HTTP 429: Please wait." },
  { message: "Request failed with status 429." },
])("recognizes a limit in the provider's data, case %#", data => {
  const error = new JsonRpcRequestError("session/prompt", { code: -32603, message: "Internal error", data });
  expect(acpRequestFailure(error, "opencode", "prompt")).toMatchObject({ failure: { kind: "rate-limited" } });
});

it("clips the joined reason at 160 characters including the ellipsis", () => {
  const message = "Word ".repeat(31) + "again";
  expect(acpReason(message)).toBe(message);
  expect(acpReason(message + " later.")).toBe(message.slice(0, 159) + "…");
});

it("ignores non-message data", () => {
  const failure = acpRequestFailure(new JsonRpcRequestError("session/prompt", {
    code: -32603, message: "Internal error", data: { body: "private", stack: "private" },
  }), "opencode", "prompt");
  expect(failure.message).toBe("The agent could not complete the turn.");
});

it.each(["HTTP 429: Please wait.", "Internal error: 402 Try again later."])("keeps the limit classification for %s", message => {
  const failure = acpRequestFailure(new JsonRpcRequestError("session/prompt", { code: -32603, message }), "opencode", "prompt");
  expect(failure).toMatchObject({ failure: { kind: "rate-limited" } });
});

it("keeps token limit instructions and handles a quota tag without extra prose", () => {
  expect(acpReason("Token limit reached. Try a shorter message.")).toBe("Token limit reached. Try a shorter message.");
  const error = new JsonRpcRequestError("session/prompt", { code: -32603, message: "Internal error: Wait a minute.", data: "quota" });
  expect(acpRequestFailure(error, "opencode", "prompt")).toMatchObject({ failure: { kind: "rate-limited" } });
});

it("does not classify from paths or transport diagnostics", () => {
  const error = new JsonRpcRequestError("session/prompt", {
    code: -32603, message: "Internal error: Invalid model.\n    at read (/private/quota.js:10)",
  });
  expect(acpRequestFailure(error, "opencode", "prompt")).toMatchObject({
    failure: { kind: "protocol-error", message: "Invalid model." },
  });
});
