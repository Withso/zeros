import { mkdtempSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, win32 } from "node:path";
import { z } from "zod";
import { JsonRpcStdioClient } from "../agents/adapters/shared/jsonrpc";
import { spawnStdioAgent } from "../agents/adapters/shared/stdio-process";
import { TRANSCRIPT_ENTRY_MAX_BYTES } from "./operation-params";
import { windowsProviderEnvironment } from "./windows-provider-env";
import { type GenerateText, ProviderShutdownError } from "./text-turns";

const model = "localtest/qwenlocal";
const session = z.object({
  sessionId: z.string().min(1),
  configOptions: z.array(z.object({ id: z.string(), currentValue: z.unknown() })).optional(),
  models: z.object({ currentModelId: z.string() }).optional(),
});
const notification = z.object({
  sessionId: z.string(),
  update: z.object({ sessionUpdate: z.string(), content: z.unknown().optional() }),
});
const chunk = z.object({ type: z.literal("text"), text: z.string() });

export function openCodeTestEnvironment(
  home: string, port: number, platform = process.platform, system = process.env.SystemRoot,
) {
  const launch = platform === "win32" ? windowsProviderEnvironment(home, home, system) : { PATH: "/usr/bin:/bin" };
  if (!launch) throw new Error("Invalid provider environment");
  const subdir = platform === "win32" ? win32.join : join;
  const config = {
    enabled_providers: ["localtest"],
    provider: {
      localtest: {
        npm: "@ai-sdk/openai-compatible", name: "Local Test",
        options: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "local-only" },
        models: { qwenlocal: { name: "Local Qwen" } },
      },
    },
    model, small_model: model, permission: { "*": "deny" }, share: "disabled", autoupdate: false,
  };
  return {
    ...launch, HOME: home, TMPDIR: home,
    XDG_CONFIG_HOME: subdir(home, "config"), XDG_DATA_HOME: subdir(home, "data"),
    XDG_CACHE_HOME: subdir(home, "cache"), XDG_STATE_HOME: subdir(home, "state"),
    HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1", NO_PROXY: "127.0.0.1",
    OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_DEFAULT_PLUGINS: "1", OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
  };
}

export async function requestAcpText(rpc: JsonRpcStdioClient, cwd: string, prompt: string, signal: AbortSignal,
  configure?: (sessionId: string, options: unknown) => Promise<void>) {
  let refused = false;
  const refuse = () => {
    refused = true;
    rpc.close();
  };
  let reply = "";
  signal.addEventListener("abort", refuse, { once: true });
  try {
    rpc.onRequest("session/request_permission", refuse);
    const hello = await rpc.request("initialize", {
      protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    z.object({ protocolVersion: z.literal(1) }).parse(hello);
    const raw = await rpc.request("session/new", { cwd, mcpServers: [] });
    const created = session.parse(raw);
    const selected = created.configOptions?.find(option => option.id === "model")?.currentValue;
    if (configure) await configure(created.sessionId, (raw as { configOptions?: unknown }).configOptions);
    else if ((selected ?? created.models?.currentModelId) !== model) throw new Error("Unexpected model");
    let bytes = 0;
    rpc.onNotification("session/update", params => {
      const parsed = notification.safeParse(params);
      if (!parsed.success || parsed.data.sessionId !== created.sessionId) return refuse();
      const { update } = parsed.data;
      if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") return refuse();
      if (update.sessionUpdate !== "agent_message_chunk") return;
      const content = chunk.safeParse(update.content);
      if (!content.success) return refuse();
      bytes += Buffer.byteLength(content.data.text);
      if (bytes > TRANSCRIPT_ENTRY_MAX_BYTES) return refuse();
      reply += content.data.text;
    });
    signal.throwIfAborted();
    const result = await rpc.request("session/prompt", {
      sessionId: created.sessionId, prompt: [{ type: "text", text: prompt }],
    });
    z.object({ stopReason: z.literal("end_turn") }).parse(result);
    if (refused || !reply.trim()) throw new Error("No valid text reply");
    return reply;
  } finally {
    signal.removeEventListener("abort", refuse);
    rpc.close();
  }
}

async function cleanUp(agent: ReturnType<typeof spawnStdioAgent> | undefined, cwd: string) {
  try {
    await agent?.stop();
  } finally {
    // On Windows the last file handle can outlive the process exit signal.
    // Wait for bounded filesystem retries before publishing any reply.
    await rm(cwd, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
}

/** Source-only probe. The host supplies the verified binary and a disposable loopback model. */
export function devOpenCodeText({ executable, loopbackPort }: { executable: string; loopbackPort: number }): GenerateText {
  if (!isAbsolute(executable) || !Number.isInteger(loopbackPort) || loopbackPort < 1024 || loopbackPort > 65535) {
    throw new Error("Invalid local provider");
  }
  return async function* ({ prompt, signal }) {
    signal.throwIfAborted();
    const cwd = mkdtempSync(join(realpathSync(tmpdir()), "zeros-oc-"));
    let reply: string;
    let agent: ReturnType<typeof spawnStdioAgent> | undefined;
    try {
      agent = spawnStdioAgent({ command: executable, args: ["acp"], cwd, env: openCodeTestEnvironment(cwd, loopbackPort) });
      agent.child.stderr?.resume();
      const rpc = new JsonRpcStdioClient(agent.child, { strictFrames: true });
      agent.child.stdin?.on("error", () => rpc.close());
      reply = await requestAcpText(rpc, cwd, prompt, signal);
    } finally {
      await cleanUp(agent, cwd).catch(() => {
        throw new ProviderShutdownError();
      });
    }
    signal.throwIfAborted();
    yield reply;
  };
}
