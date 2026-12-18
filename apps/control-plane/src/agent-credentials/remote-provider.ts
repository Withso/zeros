import { z } from "zod";
import { abortable, boundedJson } from "../zeros-dev-auth-workos.js";
import type { CloudAgentCredentialKind } from "./agent-credential-envelope.js";
import type { Dependencies } from "./remote-agent-login.js";
import { createRemoteAgentRoutes } from "./remote-agent-routes.js";

type Turn = Parameters<Dependencies["run"]>[0];
type Send = (request: Request) => Promise<Response>;
const maxPromptBytes = 4096;
const CLAUDE = "claude-haiku-4-5";
const CODEX = "gpt-6-luna";
const text = z.string().max(16_384);
const claudeReply = z.object({
  type: z.literal("message"), role: z.literal("assistant"),
  model: z.enum([CLAUDE, "claude-haiku-4-5-20251001"]), stop_reason: z.literal("end_turn"),
  content: z.array(z.object({ type: z.literal("text"), text })).min(1),
});
const openAIReply = z.object({
  model: z.literal(CODEX), status: z.literal("completed"), error: z.null().optional(),
  output: z.array(z.discriminatedUnion("type", [
    z.object({ type: z.literal("reasoning") }),
    z.object({ type: z.literal("message"), role: z.literal("assistant"), status: z.literal("completed"),
      content: z.array(z.object({ type: z.literal("output_text"), text })).min(1) }),
  ])),
});

function supports(kind: CloudAgentCredentialKind, model: string) {
  return (kind === "claude-api-key" && model === CLAUDE) || (kind === "codex-api-key" && model === CODEX);
}

/** Direct model access only. Never forward host headers, tool definitions, provider URLs or a refresh credential. */
export async function runRemoteProvider({ material, model, prompt, signal }: Turn, send: Send = fetch): Promise<string> {
  try {
    if (!("apiKey" in material) || !supports(material.kind, model) ||
        !prompt.trim() || Buffer.byteLength(prompt) > maxPromptBytes) throw new Error();
    const claude = material.kind === "claude-api-key";
    const headers = new Headers({ "content-type": "application/json", "cache-control": "no-store" });
    if (claude) {
      headers.set("x-api-key", material.apiKey);
      headers.set("anthropic-version", "2023-06-01");
    } else {
      headers.set("authorization", "Bearer " + material.apiKey);
    }
    const stop = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    stop.throwIfAborted();
    const request = new Request(claude ? "https://api.anthropic.com/v1/messages" : "https://api.openai.com/v1/responses", {
      method: "POST", headers, signal: stop, redirect: "error", credentials: "omit",
      body: JSON.stringify(claude
        ? { model, messages: [{ role: "user", content: prompt }], max_tokens: 256 }
        : { model, input: prompt, store: false, reasoning: { effort: "none" }, max_output_tokens: 256 }),
    });
    const response = await abortable(send(request), stop);
    if (response.status !== 200 || response.redirected ||
        response.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") {
      void response.body?.cancel().catch(() => {});
      throw new Error();
    }
    const json = await boundedJson(response, 256 * 1024, stop);
    const answer = claude ? claudeReply.parse(json).content.map(part => part.text).join("")
      : openAIReply.parse(json).output.flatMap(item => item.type === "message"
        ? [item.content.map(part => part.text).join("")] : []).join("\n");
    if (stop.aborted || !answer.trim() || Buffer.byteLength(answer) > 16_384) throw new Error();
    return answer;
  } catch {
    throw new Error("Remote provider unavailable");
  }
}

/** Only the trusted server composition can choose the network transport. */
export function createRemoteProviderRoutes({ pool, keys, send, requireOwnerSession }: Pick<Dependencies, "pool" | "keys"> & { send?: Send; requireOwnerSession?: boolean }) {
  return createRemoteAgentRoutes({ pool, keys, provider: { supports, maxPromptBytes }, run: input => runRemoteProvider(input, send) }, requireOwnerSession);
}
