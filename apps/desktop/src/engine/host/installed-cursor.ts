import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentOptions } from "@cursor/sdk";
import { z } from "zod";
import { ProviderShutdownError, type GenerateText } from "./text-turns";

interface Turn {
  cancel(): Promise<void>;
  wait(): Promise<{ status: string; result?: string }>;
}
type Create = (options: AgentOptions) => Promise<{
  send(prompt: string, options: { limits: { maxSteps: number; maxOutputTokens: number } }): Promise<Turn>;
  close(): void;
}>;
function closeAgent(agent?: Awaited<ReturnType<Create>>) {
  try { agent?.close(); } catch { throw new ProviderShutdownError(); }
}
const unavailable = () => new Error("cursor-turn-unavailable");
const toolInput = z.strictObject({ command: z.string().trim().min(1).max(8192) });

// This build option is restricted to an owner-provisioned, single-turn check.
// The controller cannot supply SDK settings, credentials, or a fallback model.
export function cursorAutoTurn(secret: Buffer, create: Create): GenerateText {
  let used = false;
  return async function* ({ prompt, signal, runCommand }) {
    signal.throwIfAborted();
    if (used || !runCommand || !secret.length) throw unavailable();
    used = true;
    const cwd = mkdtempSync(join(realpathSync(tmpdir()), "remote-cursor-"));
    let agent: Awaited<ReturnType<Create>> | undefined;
    let turn: Turn | undefined;
    let active = false;
    let invoked = false;
    const cancel = () => { void turn?.cancel().catch(() => {}); };
    try {
      const apiKey = secret.toString("utf8");
      secret.fill(0);
      if (!apiKey.trim()) throw unavailable();
      agent = await create({
        apiKey, model: { id: "default" }, tools: ["mcp"], mcpServers: {}, agents: {},
        local: {
          cwd, dirs: [], enableAgentRetries: false, settingSources: [], loadParentRules: false, autoReview: false,
          customTools: {
            workspace_command: {
              description: "Run one shell command in the isolated workspace.",
              inputSchema: { type: "object", properties: { command: { type: "string", maxLength: 8192 } },
                required: ["command"], additionalProperties: false },
              async execute(args) {
                const input = toolInput.safeParse(args);
                if (!active || signal.aborted || invoked || !input.success) throw unavailable();
                invoked = true;
                try {
                  const { output, exitCode } = await runCommand(input.data.command);
                  signal.throwIfAborted();
                  return JSON.stringify({ output: output.slice(0, 8192), exitCode });
                } catch { throw unavailable(); }
              },
            },
          },
        },
      });
      signal.throwIfAborted();
      active = true;
      turn = await agent.send(prompt, { limits: { maxSteps: 2, maxOutputTokens: 512 } });
      if (signal.aborted) await turn.cancel();
      signal.throwIfAborted();
      signal.addEventListener("abort", cancel, { once: true });
      const result = await turn.wait();
      active = false;
      signal.throwIfAborted();
      if (result.status !== "finished" || !result.result) throw unavailable();
      yield result.result;
    } finally {
      active = false;
      signal.removeEventListener("abort", cancel);
      let closed = false;
      try { closeAgent(agent); closed = true; }
      finally {
        if (closed) rmSync(cwd, { recursive: true, force: true });
        else {
          // Preserve the shutdown failure so the host retains its lock.
          try { rmSync(cwd, { recursive: true, force: true }); } catch { /* secondary cleanup failure */ }
        }
      }
    }
  };
}
