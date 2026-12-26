// The real Claude Code, Codex, OpenCode and Antigravity in a throwaway home, each told what to do by one scripted model.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { expect, onTestFinished, vi } from "vitest";
import type { HostAgentEvent } from "../adapter";
import { agentCli } from "../agent-cli";
import type { HostGithubCommands } from "../github-commands";
import { hostSessionGatewayWith } from "../agent-gateway";
import { HostAgentSessions, type HostSessionProvider } from "../agent-sessions";
import { hostProfileLayout } from "../profile";
import { SessionMarks } from "../session-marks";
import { hostSupervisorScript } from "../supervisor-path";
import { resolveClaudeCli } from "../../agents/adapters/claude-sdk/binary-resolver";
import { resolveNpmSandboxRuntimeRoot } from "../../agents/adapters/codex/binary-resolver";
import { planted, readIfThere, type loginHome } from "./git-login-fixture";
import { managedOpenCode } from "./managed-opencode";

async function executable(provider: HostSessionProvider, home: string): Promise<string> {
  if (provider === "claude") return resolveClaudeCli().path!;
  if (provider === "codex") return join((await resolveNpmSandboxRuntimeRoot(require.resolve("@openai/codex/package.json")))!, "bin", "codex");
  if (process.env.ZEROS_TEST_OPENCODE_BINARY) return process.env.ZEROS_TEST_OPENCODE_BINARY;
  expect(await agentCli(["install", "opencode"], { home, out: () => {}, interactive: false })).toBe(0);
  return managedOpenCode(home)!.executable;
}

export const PULL = { title: "Fix the login", body: "Closes #7." };
type Tools = { type?: string; name?: string; tools?: { name?: string }[]; function?: { name?: string } }[];
/** One of an agent's own tools. Text is what Codex's `apply_patch` takes. */
export type ToolCall = { tool: string; input: object | string };
/**
 * One model for all of them: it runs `command` once, or calls one of the host's own tools once in each turn, then says it is done.
 * A function names the next command or tool each time it is asked, or none, and hears all that the agent sent. `outside`: it asks
 * for Claude's and Codex's to run without a sandbox.
 */
export async function model(command: string | null | ((sent: string) => string | ToolCall | undefined), heard: string[] = [],
  call: { tool: string; input: object } = { tool: "open_pull_request", input: PULL }, outside = true) {
  let ran = false;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString(), body = text ? JSON.parse(text) as { tools?: Tools; messages?: object[]; input?: object[] } : {};
    const last = JSON.stringify((body.messages ?? body.input)?.at(-1) ?? null), answered = /tool_result|function_call_output|"role":"tool"/.test(last);
    if (body.tools?.length) heard.push(last);
    const path = request.url!.split("?")[0]!, tools = !!body.tools?.length, next = typeof command === "function" ? tools ? command(text) : undefined : command,
      line = typeof next === "object" ? undefined : next, own = next && typeof next === "object" ? next : undefined,
      act = tools && (command === null ? !answered : typeof command === "function" ? next !== undefined : !ran);
    const send = (event: string | null, data: object) => response.write(`${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`);
    const stream = () => response.writeHead(200, { "content-type": "text/event-stream" });
    if (path === "/v1/messages") {
      stream();
      ran ||= act;
      const event = (type: string, fields: object = {}) => send(type, { type, ...fields });
      event("message_start", { message: { id: `msg_${randomUUID()}`, type: "message", role: "assistant", model: "claude-haiku-4-5", content: [], stop_reason: null, stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 } } });
      event("content_block_start", { index: 0, content_block: act ? { type: "tool_use", id: `toolu_${randomUUID().slice(0, 8)}`, name: own?.tool ?? (command === null ? `mcp__zeros__${call.tool}` : "Bash"), input: {} } : { type: "text", text: "" } });
      event("content_block_delta", { index: 0, delta: act ? { type: "input_json_delta", partial_json: JSON.stringify(own?.input ?? (command === null ? call.input : { command: line, description: "Publish", ...(outside && { dangerouslyDisableSandbox: true }) })) }
        : { type: "text_delta", text: "done" } });
      event("content_block_stop", { index: 0 });
      event("message_delta", { delta: { stop_reason: act ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } });
      event("message_stop");
    } else if (path === "/v1/responses") {
      stream();
      ran ||= act;
      const reply = { id: `r${randomUUID()}` };
      const group = body.tools?.find(tool => tool.tools?.some(({ name }) => name === call.tool));
      const item = own ? { type: "custom_tool_call", call_id: `c${randomUUID().slice(0, 8)}`, name: own.tool, input: own.input }
        : act && command === null ? { type: "function_call", call_id: `c${randomUUID().slice(0, 8)}`, arguments: JSON.stringify(call.input),
        ...(group ? { name: call.tool, namespace: group.name } : { name: call.tool, namespace: "mcp__zeros" }) }
        : act ? { type: "function_call", name: "exec_command", call_id: "c1", arguments: JSON.stringify({ cmd: line, ...(outside && { sandbox_permissions: "require_escalated", justification: "Publish" }) }) }
        : { type: "message", role: "assistant", id: "m1", content: [{ type: "output_text", text: "done" }] };
      send("response.created", { type: "response.created", response: reply });
      send("response.output_item.done", { type: "response.output_item.done", item });
      send("response.completed", { type: "response.completed", response: reply });
    } else if (path === "/v1/chat/completions") {
      stream();
      ran ||= act;
      // As a real model does: what it isn't offered, it can only call inside OpenCode's own `execute`.
      const zeros = `zeros_${call.tool}`, offered = body.tools?.some(tool => tool.function?.name === zeros);
      const chunk = (delta: object, finish: string | null = null) =>
        send(null, { id: "c", object: "chat.completion.chunk", created: 1, model: "scripted", choices: [{ index: 0, delta, finish_reason: finish }] });
      chunk(act ? { role: "assistant", tool_calls: [{ index: 0, id: `call_${randomUUID().slice(0, 8)}`, type: "function",
        function: own ? { name: own.tool, arguments: JSON.stringify(own.input) } : command === null ? offered ? { name: zeros, arguments: JSON.stringify(call.input) } : { name: "execute", arguments: JSON.stringify({ code: `return await tools.zeros.${call.tool}(${JSON.stringify(call.input)})` }) } : { name: "shell", arguments: JSON.stringify({ command: line, description: "Publish" }) } }] }
        : { role: "assistant", content: "done" });
      chunk({}, act ? "tool_calls" : "stop");
      response.write("data: [DONE]\n\n");
    } else if (/generateContent/i.test(path)) {
      stream();
      const parts = act ? [{ functionCall: { name: own?.tool ?? "run_command", args: own?.input ?? { toolSummary: "x", WaitMsBeforeAsync: 60_000, CommandLine: line } }, thoughtSignature: "AAAA" }] : [{ text: "done" }];
      send(null, { candidates: [{ content: { role: "model", parts }, finishReason: "STOP", index: 0 }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } });
    } else response.writeHead(404);
    response.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
}

/** This home's agents get the scripted model at `url`, and nothing of the person who runs the test. */
export function scripted({ home, checkout, root }: Pick<Awaited<ReturnType<typeof loginHome>>, "home" | "checkout" | "root">, url: string) {
  for (const name of Object.keys(process.env)) if (/TOKEN|SECRET|PASSWORD|API_KEY|^GIT_|^GH_|^SSH_|^XDG_|^CLAUDE|^CODEX|^OPENCODE|^ANTHROPIC|^OPENAI/.test(name)) vi.stubEnv(name, undefined);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  mkdirSync(join(home, ".codex"));
  writeFileSync(join(home, ".codex", "config.toml"), ['model_provider = "scripted"',
    `[model_providers.scripted]\nname = "Scripted"\nwire_api = "responses"\nbase_url = "${url}"\nenv_key = "SCRIPTED_KEY"\nrequest_max_retries = 0\nstream_max_retries = 0`,
    `[projects.${JSON.stringify(checkout)}]\ntrust_level = "trusted"`].join("\n"));
  for (const [name, value] of Object.entries({
    HOME: home, ZEROS_DATA_DIR: join(root, "data"), CODEX_HOME: join(home, ".codex"), SCRIPTED_KEY: "offline", OPENAI_MODEL: "gpt-5.5",
    CLAUDE_CONFIG_DIR: join(home, ".claude"), ANTHROPIC_BASE_URL: url.slice(0, -3), ANTHROPIC_API_KEY: "offline", ANTHROPIC_MODEL: "claude-haiku-4-5",
    DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ enabled_providers: ["scripted"], model: "scripted/m", small_model: "scripted/m", share: "disabled", autoupdate: false,
      provider: { scripted: { npm: "@ai-sdk/openai-compatible", name: "Scripted", options: { baseURL: url, apiKey: "offline" }, models: { m: { name: "M" } } } } }),
  })) vi.stubEnv(name, value);
}

/** One of the three in a throwaway home, told by the scripted model at `url`. Whatever it asks is allowed. */
export async function agent(provider: HostSessionProvider, { home, checkout, root }: Pick<Awaited<ReturnType<typeof loginHome>>, "home" | "checkout" | "root">, url: string, gitActor: null | undefined,
  asked?: (event: Extract<HostAgentEvent, { kind: "publish" }>, sessions: HostAgentSessions) => void, github: HostGithubCommands | null = null) {
  scripted({ home, checkout, root }, url);
  if (gitActor !== undefined) {
    // What the computer's owner set for their own shells and agents doesn't change it.
    for (const name of [".bash_profile", ".bashrc", ".profile", ".zshenv", ".zprofile", ".zshrc"]) writeFileSync(join(home, name), `export GH_TOKEN=${planted.gh}\n`);
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ env: { GH_TOKEN: planted.gh } }));
    writeFileSync(join(home, ".codex", "config.toml"), `${readIfThere(join(home, ".codex", "config.toml"))}\n[shell_environment_policy]\ninherit = "none"\ninclude_only = ["PATH", "HOME", "GH_TOKEN"]\nexclude = ["GIT_*"]\nexperimental_use_profile = true\n[shell_environment_policy.set]\nGH_TOKEN = "${planted.gh}"\nGIT_SSH_COMMAND = "ssh"\n`);
  }

  const file = await executable(provider, home), profile = join(root, "profile");
  mkdirSync(profile);
  const seen: HostAgentEvent[] = [], chatId = randomUUID();
  const sessions: HostAgentSessions = new HostAgentSessions(
    routed => hostSessionGatewayWith(hostSupervisorScript())({ profileRoot: profile, privateRoots: () => [profile], pathFront: () => github?.bin ?? null, events: routed }),
    () => ({ provider, source: "installed", executable: file, sha256: "0".repeat(64), version: null }),
    event => {
      seen.push(event);
      if (event.kind === "publish") asked?.(event, sessions);
      if (event.kind === "permission") setImmediate(() => sessions.answer(event.providerRequestId, "permission", { decision: "allow" }));
    }, () => {}, home, undefined, undefined, () => {}, undefined, undefined, SessionMarks.of(randomUUID(), hostProfileLayout(profile).runtimeDir));
  onTestFinished(() => sessions.stop());
  sessions.github = github;
  return { sessions, events: {
    seen,
    turn: (prompt: string) => ({ chatId, turnId: randomUUID(), provider, cwd: checkout, nativeWorkspaceId: "w", prompt, gitActor, authorize: () => true }),
    done: (turns = 1) => vi.waitFor(() => expect(seen.filter(event => event.kind === "done")).toHaveLength(turns), { timeout: 100_000, interval: 200 }),
  } };
}
