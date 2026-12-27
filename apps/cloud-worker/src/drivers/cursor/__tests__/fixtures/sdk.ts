import { setTimeout as delay } from "node:timers/promises";
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentOptions, SDKUserMessage, SteerAckOutcome } from "@cursor/sdk";
import type { Serializable } from "node:child_process";
import type { NativeRun, NativeSend } from "../../native-types";
import { cursorProjectSlug } from "../../subagent-transcript";

export const emptyFs = () => ({});
export const Cursor = { models: { list: async () => [
  { id: "composer-2.5" }, { id: "composer-2.5-fast" },
  { id: "default", aliases: ["auto"] },
  { id: "grok-4.7", parameters: [
    { id: "effort", values: ["low", "high", "xhigh"].map(value => ({ value })) },
    { id: "fast", values: ["true", "false"].map(value => ({ value })) },
  ], variants: [{ displayName: "Default", isDefault: true, params: [
    { id: "context", value: "large" }, { id: "effort", value: "high" }, { id: "fast", value: "false" },
  ] }] },
] } };

/** Closes this host's IPC channel but stays alive for a while, as a dying host does before its exit is known. */
function lingerDisconnected(): void {
  process.removeAllListeners("disconnect");
  process.disconnect!();
  setTimeout(() => process.exit(0), 1_500);
}

/** Offline SDK double behind the real child host and IPC protocol. No test
 * hooks enter the shipped host; esbuild aliases this module in tests only. */
export class Agent {
  private sends = 0;
  private billed: unknown;
  constructor(readonly agentId: string, private options: AgentOptions, private resumed: boolean) {}
  static async create(options: AgentOptions) { return new Agent("native-agent", options, false); }
  static async resume(id: string, options: AgentOptions) { return new Agent(id, options, true); }
  close() {}
  async getUsage() { return this.billed; }
  async summarize(): Promise<NativeRun> {
    const mode = this.agentId, id = "summary";
    return { id, async *stream() {
      yield { type: "summary", status: "running" };
      if (mode !== "missing") yield { type: "summary", status: "completed", text: "private summary", run_id: mode === "wrong" ? "other" : id };
    }, wait: async () => ({ id, status: mode === "error" ? "error" : "finished" }), cancel: async () => {} };
  }
  async send(message: SDKUserMessage, options: NativeSend): Promise<NativeRun> {
    const instruction = /^<system_instruction>\n[\s\S]*?\n<\/system_instruction>\n\n/.exec(message.text)?.[0];
    const fixture = JSON.parse(instruction ? message.text.slice(instruction.length) : message.text) as {
      before?: Array<{ kind: string; value: unknown }>;
      frames?: Array<{ kind: string; value: unknown }>;
      result?: Record<string, unknown>; billed?: unknown;
      inspect?: boolean; applicationEnvironment?: boolean; hang?: boolean; sendHang?: boolean; sendDelay?: number;
      waitHang?: boolean; eof?: boolean; authError?: boolean; steer?: SteerAckOutcome; outputFailure?: boolean;
      backgroundShell?: boolean; ambientPid?: number; rateLimited?: "send" | "stream"; blockMcp?: string; mcpNames?: boolean; stderr?: number; cliConfig?: boolean;
      reconnect?: number; streamError?: boolean; killed?: boolean; disconnect?: "turn" | "idle";
    };
    // As the hosted service does for an account without custom system prompt access (@cursor/sdk 1.5.6 options.d.ts).
    if (this.options.systemPrompt !== undefined)
      throw Object.assign(new Error("Custom system prompt is not enabled for this account. Contact Cursor support to request access."), { code: "invalid_argument" });
    const id = `run-${++this.sends}`;
    this.billed = fixture.billed;
    if (fixture.backgroundShell || fixture.ambientPid) {
      const cwd = this.options.local?.cwd ?? process.cwd();
      const terminals = join(homedir(), ".cursor", "projects", cursorProjectSlug(cwd), "terminals");
      await mkdir(terminals, { recursive: true });
      if (fixture.backgroundShell) {
        const shell = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
        shell.unref();
        await writeFile(join(terminals, "1234.txt"), `---\npid: ${shell.pid}\ncwd: "${cwd}"\nstatus: running  \n---\n`);
        await writeFile(join(cwd, "fixture-cursor-pid"), String(shell.pid));
      }
      if (fixture.ambientPid)
        await writeFile(join(terminals, "1235.txt"), `---\npid: ${fixture.ambientPid}\nstatus: running  \n---\n`);
    }
    const callbacks = async (frame: { kind: string; value: unknown }) => {
      if (frame.kind === "delta") await options.onDelta({ update: frame.value });
      if (frame.kind === "step") await options.onStep({ step: frame.value });
    };
    for (const frame of fixture.before ?? []) await callbacks(frame);
    if (fixture.sendDelay) await delay(fixture.sendDelay);
    if (fixture.reconnect) {
      const report = options.local.onConnectionStateChange;
      report?.({ state: "reconnecting", attempt: 1 }); report?.({ state: "reconnecting", attempt: 2 });
      await delay(fixture.reconnect); report?.({ state: "connected" });
    }
    if (fixture.sendHang) await new Promise(() => {});
    if (fixture.authError) throw new Error(`401 invalid api key: ${process.env.CURSOR_API_KEY}`);
    if (fixture.stderr) process.stderr.write(Array.from({ length: fixture.stderr },
      (_, line) => `[cursor-sdk] request req-${line} failed for ${process.env.CURSOR_API_KEY}\n`).join(""));
    const rateLimited = () => Object.assign(new Error("Too many requests"), { name: "RateLimitError", status: 429,
      code: "resource_exhausted", isRetryable: true, retryAfterMs: 42_000, rateLimit: { limit: 50, remaining: 0, reset: 1_900_000_000 } });
    if (fixture.rateLimited === "send") throw rateLimited();
    const servers = Object.keys(this.options.mcpServers ?? {});
    if (fixture.blockMcp && servers.includes(fixture.blockMcp)) throw Object.assign(new Error("Inline mcpServers were rejected by team MCP policy"), {
      name: "InlineMcpServersBlockedError", servers: [{ name: fixture.blockMcp, reason: "server_not_allowed", message: "Not allowed" }] });
    let release!: () => void, stopped = false;
    const done = new Promise<void>(resolve => { release = resolve; });
    return { id,
      stream: async function* () {
        if (fixture.eof) process.exit(0);
        if (fixture.killed) process.kill(process.pid, "SIGKILL");
        for (const frame of fixture.frames ?? []) {
          if (stopped) break;
          if (frame.kind === "message") yield frame.value; else await callbacks(frame);
        }
        if (fixture.rateLimited === "stream") throw rateLimited();
        if (fixture.streamError) throw new Error("Synthetic stream failure");
        if (fixture.disconnect === "turn") { lingerDisconnected(); await done; }
        if (fixture.hang) { yield { type: "assistant", message: { content: [{ type: "text", text: "Ready" }] } }; await done; }
      },
      wait: async () => {
        if (fixture.waitHang) await new Promise(() => {});
        if (fixture.disconnect === "idle") setTimeout(lingerDisconnected, 50);
        if (fixture.outputFailure) {
          const send = process.send!.bind(process);
          process.send = ((frame: Serializable, callback: (error: Error | null) => void) => {
            if ((frame as { kind?: string }).kind === "result") { queueMicrotask(() => callback(new Error("Synthetic IPC delivery failure"))); return false; }
            return send(frame, callback);
          }) as typeof process.send;
        }
        return { id, status: stopped ? "cancelled" : "finished", model: options.model, ...fixture.result,
          ...(fixture.inspect ? { result: JSON.stringify({ sends: this.sends, resumed: this.resumed, model: options.model, initialModel: this.options.model,
            mode: options.mode, cwd: this.options.local?.cwd, ...(instruction ? { instruction } : {}), local: this.options.local, images: message.images,
            tools: this.options.tools, mcpServers: Object.keys(this.options.mcpServers ?? {}), payload: instruction ? message.text.slice(instruction.length) : message.text,
            ownLogin: !!process.env.CURSOR_API_KEY && process.env.CURSOR_API_KEY === this.options.apiKey,
            forbidden: ["ZEROS_WORKER_TOKEN", "ANTHROPIC_AUTH_TOKEN", "ZEROS_CLOUD_PROXY_TOKEN", "NODE_OPTIONS", "GH_TOKEN"].some(key => !!process.env[key]),
          }) } : {}),
          ...(fixture.mcpNames ? { result: JSON.stringify(servers) } : {}),
          // What the real SDK's user settings would read at this run.
          ...(fixture.cliConfig ? { result: await readFile(join(homedir(), ".cursor", "cli-config.json"), "utf8").catch(() => "missing") } : {}),
          ...(fixture.applicationEnvironment ? { result: JSON.stringify({ application: process.env.APP_SECRET === "synthetic-app-native",
            selected: process.env.CURSOR_API_KEY === this.options.apiKey, worker: "CLOUD_V2_WORKER_TOKEN" in process.env, foreignLogin: "ANTHROPIC_API_KEY" in process.env }) } : {}),
        };
      },
      cancel: async () => { stopped = true; release(); },
      steer: async text => {
        if (text === "finish run") { release(); return "complete_delivered"; }
        if (text === "lost receipt") return new Promise(() => {});
        if (text !== "follow up\n\n.context/reference.md") throw new Error("Text blocks were lost.");
        return fixture.steer ?? "complete_delivered";
      },
    };
  }
}
