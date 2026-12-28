import { linuxWorkload } from "./linux-workload";
import { createPrivateDirectory } from "../env/private-directory";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { mcpSecretForms } from "@zeros/protocol/mcp-secret-forms";
import { JsonRpcStdioClient } from "../agents/adapters/shared/jsonrpc";
import { spawnStdioAgent } from "../agents/adapters/shared/stdio-process";
import { finishProvider, type GenerateText } from "./text-turns";

type Access = { apiKey: string } | { loopbackPort: number };
const unavailable = () => new Error("Antigravity unavailable");
const REPLY_MAX_BYTES = 32_768;
// Antigravity runs these before each of its own tools, including the ones it
// never asks permission for (web search, schedules). The host runs workspace
// commands itself, so every one of them is refused.
const DENY_OWN_TOOLS = {
  "zeros-host": { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", timeout: 5,
    command: `echo '{"decision":"deny","reason":"Antigravity tools are unavailable on this host."}'` }] }] },
};
const sessionUpdate = z.object({
  sessionId: z.string(),
  update: z.object({ sessionUpdate: z.string(), status: z.unknown().optional(), content: z.unknown().optional() }),
});
const textChunk = z.object({ type: z.literal("text"), text: z.string() });

/** A turn-private profile signed in with the API key only: no Google login, Keychain
 * item, owner home, telemetry or update check. Antigravity loads rules, skills and
 * hooks from its working directory up to the enclosing repository root, so the
 * working directory is marked as its own repository, and nothing above it loads. */
function profile() {
  const root = createPrivateDirectory("antigravity-");
  const dirs = { home: join(root, "home"), tmp: join(root, "tmp"), gemini: join(root, "gemini"), work: join(root, "work") };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { mode: 0o700 });
  mkdirSync(join(dirs.gemini, "config"), { mode: 0o700 });
  writeFileSync(join(dirs.gemini, "config", "hooks.json"), JSON.stringify(DENY_OWN_TOOLS), { mode: 0o600, flag: "wx" });
  for (const dir of ["objects", "refs"]) mkdirSync(join(dirs.work, ".git", dir), { recursive: true, mode: 0o700 });
  writeFileSync(join(dirs.work, ".git", "HEAD"), "ref: refs/heads/main\n", { mode: 0o600, flag: "wx" });
  return { root, ...dirs };
}

/** One prompt per Antigravity process over ACP, with no client files or terminal.
 * A permission request or a completed tool of its own ends the turn unanswered. */
export function antigravityText(executable: () => string, access: Access): GenerateText {
  const local = "loopbackPort" in access;
  const base = local ? "http://127.0.0.1:" + z.int().min(1024).max(65535).parse(access.loopbackPort) : undefined;
  const key = local ? "offline" : access.apiKey;
  return async function* ({ prompt, signal }) {
    signal.throwIfAborted();
    const dirs = profile();
    let proc: ReturnType<typeof spawnStdioAgent> | undefined;
    let rpc: JsonRpcStdioClient | undefined;
    let refused = false;
    const cancel = () => rpc?.close();
    const refuse = () => { refused = true; cancel(); };
    try {
      const file = executable(), flags = ["acp", "--gemini-dir", dirs.gemini, "--disable-telemetry"];
      // Keep the private environment exact, including on shells that add their own variables.
      const [command, args] = process.platform === "linux"
        ? linuxWorkload("/usr/bin/env", ["-u", "PWD", "-u", "OLDPWD", "-u", "SHLVL", "-u", "_", file, ...flags])
        : [file, flags] as const;
      proc = spawnStdioAgent({
        cwd: dirs.work, command, args,
        env: { HOME: dirs.home, TMPDIR: dirs.tmp, PATH: "/usr/bin:/bin", LANG: "C", AGY_CLI_DISABLE_AUTO_UPDATE: "true",
          GEMINI_API_KEY: key, ...(base ? { GOOGLE_GEMINI_BASE_URL: base } : {}) },
      });
      proc.child.stderr?.resume();
      rpc = new JsonRpcStdioClient(proc.child, { strictFrames: true });
      proc.child.stdin?.on("error", cancel);
      signal.addEventListener("abort", cancel, { once: true });
      let sessionId = "";
      let reply = "";
      rpc.onRequest("session/request_permission", async () => {
        refuse();
        return { outcome: { outcome: "cancelled" } };
      });
      rpc.onNotification("session/update", params => {
        const parsed = sessionUpdate.safeParse(params);
        if (!parsed.success) return refuse();
        const { update } = parsed.data;
        if (update.sessionUpdate.startsWith("tool_call") && update.status === "completed") return refuse();
        if (update.sessionUpdate !== "agent_message_chunk" || parsed.data.sessionId !== sessionId) return;
        const chunk = textChunk.safeParse(update.content);
        if (!chunk.success) return refuse();
        reply += chunk.data.text;
        if (Buffer.byteLength(reply) > REPLY_MAX_BYTES) refuse();
      });
      const init = z.object({ protocolVersion: z.literal(1), authMethods: z.array(z.object({ id: z.string() })) })
        .parse(await rpc.request("initialize", { protocolVersion: 1, clientInfo: { name: "zeros-host", version: "1" },
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }));
      if (!init.authMethods.some(method => method.id === "gemini-api-key")) throw unavailable();
      await rpc.request("authenticate", { methodId: "gemini-api-key" });
      sessionId = z.object({ sessionId: z.string().min(1) })
        .parse(await rpc.request("session/new", { cwd: dirs.work, mcpServers: [] })).sessionId;
      signal.throwIfAborted();
      const { stopReason } = z.object({ stopReason: z.string() })
        .parse(await rpc.request("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] }));
      signal.throwIfAborted();
      if (refused || stopReason !== "end_turn" || !reply.trim() ||
          mcpSecretForms([key]).some(form => reply.includes(form))) throw unavailable();
      yield reply;
    } finally {
      cancel();
      signal.removeEventListener("abort", cancel);
      await finishProvider(() => proc?.stop(), () => rmSync(dirs.root, { force: true, recursive: true }));
    }
  };
}
