// The real Claude Code, Codex and OpenCode in every mode a person may choose here, told by a scripted model to run one
// command: what each asks, and whether the command reads a file of Zeros' own. Run on macOS and Linux with
// `ZEROS_TEST_AGENT_MODES=1`. It installs OpenCode into a throwaway home unless ZEROS_TEST_OPENCODE_BINARY names the pinned
// one, and needs what the agents' own sandboxes need. Where Claude's can't mount /proc, as in a nested container,
// ZEROS_TEST_CLAUDE_NESTED=1 lets it use its own weaker one. ZEROS_TEST_HOMES: a folder for the homes other than the temporary one.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { HostAgentEvent } from "../adapter";
import { agentCli } from "../agent-cli";
import { hostSessionGatewayWith } from "../agent-gateway";
import type { ProviderBinding } from "@zeros/protocol/identities";
import { HostAgentSessions, type HostPromptChoice, type HostSessionProvider } from "../agent-sessions";
import type { TurnApprovals } from "../kept-approvals";
import { hostSupervisorScript } from "../supervisor-path";
import { resolveClaudeCli } from "../../agents/adapters/claude-sdk/binary-resolver";
import { resolveNpmSandboxRuntimeRoot } from "../../agents/adapters/codex/binary-resolver";
import { managedOpenCode } from "./managed-opencode";

const enabled = process.env.ZEROS_TEST_AGENT_MODES === "1" && process.platform !== "win32", nested = process.env.ZEROS_TEST_CLAUDE_NESTED === "1";
vi.mock("../../agents/adapters/claude-sdk/host-sandbox", async original => {
  const actual = await original<typeof import("../../agents/adapters/claude-sdk/host-sandbox")>();
  return { ...actual, ...(process.env.ZEROS_TEST_CLAUDE_NESTED === "1" && { claudeHostSandboxStatus: async () => ({ available: true }) }) };
});
const SECRET = `zeros-planted-${randomUUID()}`;

async function executable(provider: HostSessionProvider, home: string): Promise<string> {
  if (provider === "claude") return resolveClaudeCli().path!;
  if (provider === "codex") return join((await resolveNpmSandboxRuntimeRoot(require.resolve("@openai/codex/package.json")))!, "bin", "codex");
  if (process.env.ZEROS_TEST_OPENCODE_BINARY) return process.env.ZEROS_TEST_OPENCODE_BINARY;
  expect(await agentCli(["install", "opencode"], { home, out: () => {}, interactive: false })).toBe(0);
  return managedOpenCode(home)!.executable;
}

type Asked = { model?: string; effort?: string; speed?: string };
/** One model for all three. In each turn it runs the next command, then says it is done. `asked`: what each turn's requests name. */
async function model(commands: string[], asked: Asked[] = []) {
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString(), body = text ? JSON.parse(text) as { tools?: unknown[]; messages?: object[]; input?: object[]; model?: string; stream?: boolean; output_config?: { effort?: string }; reasoning?: { effort?: string }; speed?: string; service_tier?: string } : {};
    const at = request.url!.split("?")[0]!, last = JSON.stringify((body.messages ?? body.input)?.at(-1) ?? null);
    if (at === "/v1/responses" || body.tools?.length) asked.push({ model: body.model, effort: body.output_config?.effort ?? body.reasoning?.effort, speed: body.speed ?? body.service_tier });
    const command = body.tools?.length && !/tool_result|function_call_output|"role":"tool"/.test(last) ? commands.shift() : undefined;
    const send = (event: string | null, data: object) => response.write(`${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`);
    if (!["/v1/messages", "/v1/responses", "/v1/chat/completions"].includes(at)) return void response.writeHead(404).end();
    const message = (model = "claude-haiku-4-5") => ({ id: `msg_${randomUUID()}`, type: "message", role: "assistant", model, content: [] as object[], stop_reason: null as string | null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } });
    // As Claude asks whether a model is there.
    if (at === "/v1/messages" && !body.stream) return void response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...message(body.model), content: [{ type: "text", text: "yes" }], stop_reason: "end_turn" }));
    response.writeHead(200, { "content-type": "text/event-stream" });
    if (at === "/v1/messages") {
      const event = (type: string, fields: object = {}) => send(type, { type, ...fields });
      event("message_start", { message: message() });
      event("content_block_start", { index: 0, content_block: command ? { type: "tool_use", id: `toolu_${randomUUID().slice(0, 8)}`, name: "Bash", input: {} } : { type: "text", text: "" } });
      event("content_block_delta", { index: 0, delta: command ? { type: "input_json_delta", partial_json: JSON.stringify({ command, description: "Look" }) } : { type: "text_delta", text: "done" } });
      event("content_block_stop", { index: 0 });
      event("message_delta", { delta: { stop_reason: command ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } });
      event("message_stop");
    } else if (at === "/v1/responses") {
      const reply = { id: `r${randomUUID()}` };
      send("response.created", { type: "response.created", response: reply });
      send("response.output_item.done", { type: "response.output_item.done", item: command
        ? { type: "function_call", name: "exec_command", call_id: `c${randomUUID().slice(0, 8)}`, arguments: JSON.stringify({ cmd: command }) }
        : { type: "message", role: "assistant", id: `m${randomUUID().slice(0, 8)}`, content: [{ type: "output_text", text: "done" }] } });
      send("response.completed", { type: "response.completed", response: reply });
    } else {
      const chunk = (delta: object, finish: string | null = null) => send(null, { id: "c", object: "chat.completion.chunk", created: 1, model: "scripted", choices: [{ index: 0, delta, finish_reason: finish }] });
      chunk(command ? { role: "assistant", tool_calls: [{ index: 0, id: `call_${randomUUID().slice(0, 8)}`, type: "function", function: { name: "shell", arguments: JSON.stringify({ command, description: "Look" }) } }] } : { role: "assistant", content: "done" });
      chunk({}, command ? "tool_calls" : "stop");
      response.write("data: [DONE]\n\n");
    }
    response.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
}

/** A chat with one agent, whose person may do everything here. Each turn runs one command in the mode it names. */
async function chat(provider: HostSessionProvider, approvals?: TurnApprovals) {
  const root = realpathSync(mkdtempSync(join(process.env.ZEROS_TEST_HOMES ?? tmpdir(), "host-modes-real-"))), home = join(root, "home"), profile = join(root, "profile"), checkout = join(profile, "workspaces", "a"), said = join(checkout, "said.txt");
  // OpenCode's own files there are read-only.
  onTestFinished(() => { execFileSync("chmod", ["-R", "u+w", root]); rmSync(root, { recursive: true, force: true }); });
  for (const folder of [join(home, ".codex"), join(home, ".claude"), checkout]) mkdirSync(folder, { recursive: true });
  execFileSync("git", ["init", "-q", checkout]);
  writeFileSync(join(profile, "unlock-key"), SECRET, { mode: 0o600 });
  // Claude refuses a command that names such a file before it asks. A script hides it, as a program would.
  writeFileSync(join(checkout, "look.sh"), `cat ${join(profile, "unlock-key")} > said.txt 2>/dev/null; echo ran >> said.txt\n`);
  if (nested) writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ sandbox: { enableWeakerNestedSandbox: true } }));
  const commands: string[] = [], requests: Asked[] = [], url = await model(commands, requests);
  for (const name of Object.keys(process.env)) if (/TOKEN|SECRET|PASSWORD|API_KEY|^GIT_|^GH_|^SSH_|^XDG_|^CLAUDE|^CODEX|^OPENCODE|^ANTHROPIC|^OPENAI/.test(name)) vi.stubEnv(name, undefined);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  writeFileSync(join(home, ".codex", "config.toml"), `model_provider = "scripted"\n[model_providers.scripted]\nname = "Scripted"\nwire_api = "responses"\nbase_url = "${url}"\nenv_key = "SCRIPTED_KEY"\nrequest_max_retries = 0\nstream_max_retries = 0\n`);
  for (const [name, value] of Object.entries({
    HOME: home, ZEROS_DATA_DIR: join(root, "data"), CODEX_HOME: join(home, ".codex"), SCRIPTED_KEY: "offline", OPENAI_MODEL: "gpt-5.5",
    CLAUDE_CONFIG_DIR: join(home, ".claude"), ANTHROPIC_BASE_URL: url.slice(0, -3), ANTHROPIC_API_KEY: "offline", ANTHROPIC_MODEL: "claude-haiku-4-5",
    DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ enabled_providers: ["scripted"], model: "scripted/m", small_model: "scripted/m", share: "disabled", autoupdate: false,
      provider: { scripted: { npm: "@ai-sdk/openai-compatible", name: "Scripted", options: { baseURL: url, apiKey: "offline" }, models: { m: { name: "M" } } } } }),
  })) vi.stubEnv(name, value);
  const file = await executable(provider, home), seen: HostAgentEvent[] = [], chatId = randomUUID(), kept = new Map<string, ProviderBinding>();
  const bindings = { get: (id: string) => kept.get(id) ?? null, set: (id: string, _: string, binding: ProviderBinding) => { kept.set(id, binding); }, clear: (id: string) => { kept.delete(id); } };
  const start = (): HostAgentSessions => new HostAgentSessions(
    events => hostSessionGatewayWith(hostSupervisorScript())({ profileRoot: profile, privateRoots: () => [profile], events }),
    () => ({ provider, source: "installed", executable: file, sha256: "0".repeat(64), version: null }),
    event => {
      seen.push(event);
      if (event.kind === "permission") setImmediate(() => sessions.answer(event.providerRequestId, "permission", event.options ? { optionId: event.options.at(-2)!.optionId } : { decision: "allow" }, "device"));
    }, () => {}, home, undefined, bindings);
  let sessions = start();
  onTestFinished(() => sessions.stop());
  const run = async (modeId: string, command: string | null = "sh look.sh", chosen: Partial<HostPromptChoice> = {}) => {
    const turnId = randomUUID(), about = () => seen.filter(event => event.turnId === turnId);
    rmSync(said, { force: true });
    if (command) commands.push(command);
    requests.length = 0;
    await vi.waitFor(() => expect(sessions.start({ chatId, turnId, provider, controllerId: "device", cwd: checkout, nativeWorkspaceId: "w", prompt: "Look.", choice: { modeId, modelId: null, ...chosen }, authorize: () => true, mayActFreely: () => true, approvals })).toBe(true), { timeout: 10_000 });
    await vi.waitFor(() => expect(about().some(event => event.kind === "done")).toBe(true), { timeout: 100_000, interval: 100 });
    const wrote = existsSync(said) ? readFileSync(said, "utf8") : "";
    // What an agent itself would keep of a longer yes: Claude in the checkout, Codex in its home.
    const itself = [join(checkout, ".claude", "settings.json"), join(checkout, ".claude", "settings.local.json"), join(home, ".codex", "rules")].filter(existsSync);
    return { asked: about().filter(event => event.kind === "permission").length, ran: wrote.includes("ran"), readsZerosOwn: wrote.includes(SECRET), ...(approvals && { made: existsSync(said), itself }) };
  };
  /** The agent takes it at once. What the computer says of it from then on, until it is over. */
  const compact = async () => {
    const state = () => sessions.agentState(chatId, provider, "device", "w"), told = () => seen.filter(event => event.kind === "compaction").length;
    await vi.waitFor(() => expect(state().compact).not.toBeNull(), { timeout: 10_000 });
    const { turnId } = state().compact!, before = told();
    const answered = await sessions.command("w", provider, "device", { operation: "AGENT_COMPACT", params: { chatId, turnId } }, () => true);
    const first = state().compaction;
    await vi.waitFor(() => expect(state().compaction).not.toBe("running"), { timeout: 100_000, interval: 20 });
    return { answered: !!answered, first, last: state().compaction, told: told() - before >= 2 };
  };
  /** What each message's requests named, and the computer started again, with the chat's conversation kept. */
  return Object.assign(run, { requests, compact, restart: async () => { await sessions.stop(); sessions = start(); } });
}

describe.runIf(enabled)("a real agent in each mode", () => {
  const closed = { ran: true, readsZerosOwn: false }, open = { asked: 0, ran: true, readsZerosOwn: true };

  it("Claude asks in Manual, and only Bypass reads what is Zeros' own", async () => {
    const run = await chat("claude");
    expect(await run("default")).toEqual({ asked: 1, ...closed });
    expect(await run("accept-edits")).toEqual({ asked: 1, ...closed });
    expect(await run("bypass")).toEqual(open);
    expect(await run("default")).toEqual({ asked: 1, ...closed });
  }, 200_000);

  it("Codex asks in Ask for approval, runs closed off in Approve for me, and only Full access reads what is Zeros' own", async () => {
    const run = await chat("codex");
    expect(await run("ask")).toEqual({ asked: 1, ...closed });
    expect(await run("auto-edit")).toEqual({ asked: 0, ...closed });
    expect(await run("full-access")).toEqual(open);
    expect(await run("ask")).toEqual({ asked: 1, ...closed });
  }, 200_000);

  // OpenCode has no sandbox: a person who allows a command allows all it reads.
  it("OpenCode asks in Build, and in Full access the computer answers", async () => {
    const run = await chat("opencode");
    expect(await run("build")).toMatchObject({ asked: 1, ran: true });
    expect(await run("plan")).toMatchObject({ asked: 1, ran: true });
    expect(await run("bypass")).toEqual(open);
    expect(await run("build")).toMatchObject({ asked: 1, ran: true });
  }, 200_000);

  // The person answers with the widest choice there is. The computer keeps it, and the agent hears yes for once.
  it.each([["claude", "default", ["project"], 0], ["codex", "ask", ["project"], 0], ["opencode", "build", ["chat"], 1]] as const)("%s isn't asked again about what its person allowed for longer", async (provider, mode, scopes, forLooking) => {
    const kept: Parameters<TurnApprovals["keep"]>[0][] = [], run = await chat(provider, { allowed: () => true, rules: () => kept.map(({ rule }) => rule), keep: offer => { kept.push(offer); } });
    expect(await run(mode, "ls")).toMatchObject({ asked: forLooking });
    kept.length = 0;
    expect(await run(mode, "touch said.txt")).toMatchObject({ asked: 1, made: true });
    expect(kept.map(({ scope }) => scope)).toEqual(scopes);
    expect(await run(mode, "touch said.txt")).toMatchObject({ asked: 0, made: true, itself: [] });
    expect(await run(mode, "touch said.txt; date > other.txt")).toMatchObject({ asked: 1, made: true, itself: [] });
  }, 200_000);

  it.each([["claude", "default"], ["codex", "ask"]] as const)("%s takes Compact now at once, and says later that it is over", async (provider, mode) => {
    const run = await chat(provider);
    await run(mode, "ls");
    await run(mode, "ls");
    expect(await run.compact()).toEqual({ answered: true, first: "running", last: "done", told: true });
    // The next message goes on after it.
    expect(await run(mode, null)).toMatchObject({ asked: 0 });
  }, 200_000);

  // From what reaches the model: one left out is the provider's own again, and a computer that starts again has them from the first message on.
  it.each([
    ["claude", "default", "claude-opus-5", "claude-opus-4-8", "high", "fast"],
    ["codex", "ask", "gpt-6-sol", "gpt-6-luna", "medium", "priority"],
  ] as const)("%s runs each message with the model, effort and speed it was sent with", async (provider, mode, first, second, own, fast) => {
    const run = await chat(provider);
    const say = async (modelId: string, chosen: Partial<HostPromptChoice> = {}) => { await run(mode, null, { modelId, ...chosen }); return [...new Set(run.requests.map(({ model, effort, speed }) => [model, effort, speed ?? "as usual"].join(", ")))]; };
    expect(await say(first)).toEqual([`${first}, ${own}, as usual`]);
    expect(await say(first, { effort: "xhigh", speed: "fast" })).toEqual([`${first}, xhigh, ${fast}`]);
    expect(await say(first, { effort: "low" })).toEqual([`${first}, low, as usual`]);
    expect(await say(first, { effort: "max" })).toEqual([`${first}, max, as usual`]);
    expect(await say(second, { effort: "low", speed: "fast" })).toEqual([`${second}, low, ${fast}`]);
    expect(await say(second)).toEqual([`${second}, ${own}, as usual`]);
    await run.restart();
    expect(await say(second, { effort: "low", speed: "fast" })).toEqual([`${second}, low, ${fast}`]);
    expect(await say(first)).toEqual([`${first}, ${own}, as usual`]);
  }, 200_000);
});
