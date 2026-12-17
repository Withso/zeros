import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import type { GenerateText } from "./text-turns";

type Access = { apiKey: string } | { loopbackPort: number };

/** Source-only host probe. The loopback test server must never receive a real key. */
export function devClaudeText(access: Access): GenerateText {
  const credentials: Record<string, string> = {};
  if ("loopbackPort" in access) {
    const port = access.loopbackPort;
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid test port");
    credentials.ANTHROPIC_BASE_URL = `http://127.0.0.1:${port}`;
    credentials.ANTHROPIC_API_KEY = "local-only";
  } else {
    if (!access.apiKey.trim()) throw new Error("Missing provider credential");
    credentials.ANTHROPIC_API_KEY = access.apiKey;
  }

  return async function* ({ prompt, signal }) {
    signal.throwIfAborted();
    const abortController = new AbortController();
    const abort = () => abortController.abort();
    const cwd = mkdtempSync(join(realpathSync(tmpdir()), "zeros-text-"));
    signal.addEventListener("abort", abort, { once: true });
    let stream: ReturnType<typeof query> | undefined;
    try {
      stream = query({
        prompt,
        options: {
          cwd,
          env: {
            ...credentials, HOME: cwd, TMPDIR: cwd, CLAUDE_CONFIG_DIR: cwd, PATH: "/usr/bin:/bin",
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_MAX_RETRIES: "0", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "256",
          },
          abortController, settingSources: [], settings: { disableAllHooks: true }, strictMcpConfig: true,
          permissionMode: "dontAsk", tools: [], plugins: [], mcpServers: {}, persistSession: false,
          model: "haiku", systemPrompt: "Reply briefly in plain text.", includePartialMessages: true,
          maxTurns: 1, thinking: { type: "disabled" }, maxBudgetUsd: 0.20,
          extraArgs: { bare: null, "disable-slash-commands": null },
        },
      });
      let streamed = false;
      for await (const message of stream) {
        signal.throwIfAborted();
        if (message.type === "system" && message.subtype === "init" && message.tools.length) break;
        if (message.type === "assistant" && message.error) break;
        if (message.type === "stream_event" && message.event.type === "content_block_delta" &&
            message.event.delta.type === "text_delta") {
          streamed = true;
          yield message.event.delta.text;
        }
        if (message.type === "result") {
          if (message.subtype !== "success" || message.is_error) break;
          if (!streamed) yield message.result;
          return;
        }
      }
      throw new Error("Agent unavailable");
    } finally {
      signal.removeEventListener("abort", abort);
      try {
        stream?.close();
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }
  };
}
