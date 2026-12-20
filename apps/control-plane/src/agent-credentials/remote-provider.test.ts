import { randomBytes } from "node:crypto";
import { expect, it, vi } from "vitest";
import { runRemoteProvider } from "./remote-provider.js";

const signal = new AbortController().signal;
const prompt = "test";
const apiKey = randomBytes(24).toString("hex");
const claude = { material: { kind: "claude-api-key", apiKey }, model: "claude-haiku-4-5", prompt, signal } as const;
const codex = { material: { kind: "codex-api-key", apiKey }, model: "gpt-6-luna", prompt, signal } as const;
const message = { type: "message", role: "assistant", model: "claude-haiku-4-5-20251001", stop_reason: "end_turn",
  content: [{ type: "text", text: "ok" }] };
const output = { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok" }] };
const response = { status: "completed", model: codex.model, output: [{ type: "reasoning" }, output] };

it.each([claude, codex])("sends one bounded, tool-free request to the pinned endpoint for $model", async input => {
  const anthropic = input === claude;
  const send = vi.fn(async (_: Request) => Response.json(anthropic ? message : response));
  expect(await runRemoteProvider(input, send)).toBe("ok");
  expect(send).toHaveBeenCalledTimes(1);
  const [req] = send.mock.calls[0]!;
  expect(req.method).toBe("POST");
  expect(req.url).toBe(anthropic ? "https://api.anthropic.com/v1/messages" : "https://api.openai.com/v1/responses");
  expect(req.redirect).toBe("error");
  expect(req.credentials).toBe("omit");
  expect(req.headers.get("cache-control")).toBe("no-store");
  expect(req.headers.has(anthropic ? "authorization" : "x-api-key")).toBe(false);
  expect(await req.json()).toEqual(anthropic
    ? { model: input.model, max_tokens: 256, messages: [{ role: "user", content: prompt }] }
    : { model: input.model, max_output_tokens: 256, reasoning: { effort: "none" }, store: false, input: prompt });
});

it("refuses incompatible credentials, an aborted turn and excessive input before submission", async () => {
  const send = vi.fn();
  for (const request of [
    { ...claude, model: codex.model }, { ...codex, prompt: "中".repeat(1500) }, { ...claude, prompt: "  " },
    { ...codex, signal: AbortSignal.abort() }, { ...claude, material: { kind: "claude-setup-token", accessToken: apiKey } as const },
    { ...codex, material: { kind: "codex-chatgpt", accessToken: apiKey, accountId: "test", expiresAt: 1 } as const },
    { ...codex, material: { kind: "cursor-api-key", apiKey } as const },
  ]) await expect(runRemoteProvider(request, send)).rejects.toThrow("Remote provider unavailable");
  expect(send).not.toHaveBeenCalled();
});

it("discards partial text, tools, refusals, mismatched models and oversized bodies", async () => {
  for (const body of [
    { ...message, stop_reason: "max_tokens" }, { ...message, model: "another" },
    { ...message, content: [...message.content, { type: "tool_use" }] },
    { ...response, output: [...response.output, { type: "function_call" }] },
    { ...response, status: "incomplete" }, { ...response, output: [{ ...output, content: [{ type: "refusal" }] }] },
    { ...response, model: "another" }, { ...response, error: { message: "private" } },
    { ...response, metadata: "x".repeat(300_000) },
  ]) await expect(runRemoteProvider("stop_reason" in body ? claude : codex, async () => Response.json(body)))
    .rejects.toThrow("Remote provider unavailable");
});

it("never retries redirects or provider errors and cancels pending work", async () => {
  for (const result of [Response.redirect("https://other.test"), new Response("private", { status: 429 })]) {
    const send = vi.fn(async () => result);
    await expect(runRemoteProvider(codex, send)).rejects.toThrow("Remote provider unavailable");
    expect(send).toHaveBeenCalledTimes(1);
  }
  const abort = new AbortController();
  const running = runRemoteProvider({ ...claude, signal: abort.signal }, async () => new Promise<Response>(() => {}));
  abort.abort();
  await expect(running).rejects.toThrow("Remote provider unavailable");
});
