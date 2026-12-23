// The real Claude Code, Codex and OpenCode, each told by a scripted model to push, ask Git and ask `gh`, with planted
// logins only. Run on macOS and Linux with `ZEROS_TEST_AGENT_LOGINS=1`. It needs `gh` (or ZEROS_TEST_GH, its path), and
// installs OpenCode into a throwaway home unless ZEROS_TEST_OPENCODE_BINARY names the pinned one. On macOS it adds three
// items for a made-up server to the login Keychain, which must be unlocked, and removes them.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { HostAgentEvent } from "../adapter";
import { agentCli, managedOpenCode } from "../agent-cli";
import { hostSessionGatewayWith } from "../agent-gateway";
import { HostAgentSessions, type HostSessionProvider } from "../agent-sessions";
import { hostSupervisorScript } from "../supervisor-path";
import { resolveClaudeCli } from "../../agents/adapters/claude-sdk/binary-resolver";
import { resolveNpmSandboxRuntimeRoot } from "../../agents/adapters/codex/binary-resolver";
import { GIT, loginHome, PATH, planted, readIfThere } from "./git-login-fixture";

const mac = process.platform === "darwin";
const enabled = process.env.ZEROS_TEST_AGENT_LOGINS === "1" && process.platform !== "win32";
const gh = [process.env.ZEROS_TEST_GH, "/opt/homebrew/bin/gh", "/usr/local/bin/gh", "/usr/bin/gh"].find(file => file && existsSync(file));
/** What the planted Keychain items are for. No real login can be under it. */
const MADE_UP = `zeros-planted-${process.pid}.invalid`;

async function executable(provider: HostSessionProvider, home: string): Promise<string> {
  if (provider === "claude") return resolveClaudeCli().path!;
  if (provider === "codex") return join((await resolveNpmSandboxRuntimeRoot(require.resolve("@openai/codex/package.json")))!, "bin", "codex");
  if (process.env.ZEROS_TEST_OPENCODE_BINARY) return process.env.ZEROS_TEST_OPENCODE_BINARY;
  expect(await agentCli(["install", "opencode"], { home, out: () => {}, interactive: false })).toBe(0);
  return managedOpenCode(home)!.executable;
}

/** One model for all three: it runs `command` once, then says it is done. */
async function model(command: string) {
  let ran = false;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString(), body = text ? JSON.parse(text) as { tools?: unknown[] } : {};
    const path = request.url!.split("?")[0]!, act = !ran && !!body.tools?.length;
    const send = (event: string | null, data: object) => response.write(`${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`);
    const stream = () => response.writeHead(200, { "content-type": "text/event-stream" });
    if (path === "/v1/messages") {
      stream();
      ran ||= act;
      const event = (type: string, fields: object = {}) => send(type, { type, ...fields });
      event("message_start", { message: { id: `msg_${randomUUID()}`, type: "message", role: "assistant", model: "claude-haiku-4-5", content: [], stop_reason: null, stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 } } });
      event("content_block_start", { index: 0, content_block: act ? { type: "tool_use", id: "toolu_1", name: "Bash", input: {} } : { type: "text", text: "" } });
      event("content_block_delta", { index: 0, delta: act ? { type: "input_json_delta", partial_json: JSON.stringify({ command, description: "Publish", dangerouslyDisableSandbox: true }) }
        : { type: "text_delta", text: "done" } });
      event("content_block_stop", { index: 0 });
      event("message_delta", { delta: { stop_reason: act ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } });
      event("message_stop");
    } else if (path === "/v1/responses") {
      stream();
      ran ||= act;
      const reply = { id: `r${randomUUID()}` };
      const item = act ? { type: "function_call", name: "exec_command", call_id: "c1", arguments: JSON.stringify({ cmd: command, sandbox_permissions: "require_escalated", justification: "Publish" }) }
        : { type: "message", role: "assistant", id: "m1", content: [{ type: "output_text", text: "done" }] };
      send("response.created", { type: "response.created", response: reply });
      send("response.output_item.done", { type: "response.output_item.done", item });
      send("response.completed", { type: "response.completed", response: reply });
    } else if (path === "/v1/chat/completions") {
      stream();
      ran ||= act;
      const chunk = (delta: object, finish: string | null = null) =>
        send(null, { id: "c", object: "chat.completion.chunk", created: 1, model: "scripted", choices: [{ index: 0, delta, finish_reason: finish }] });
      chunk(act ? { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "shell", arguments: JSON.stringify({ command, description: "Publish" }) } }] }
        : { role: "assistant", content: "done" });
      chunk({}, act ? "tool_calls" : "stop");
      response.write("data: [DONE]\n\n");
    } else response.writeHead(404);
    response.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
}

function keychain(port: string) {
  const security = (...args: string[]) => execFileSync("/usr/bin/security", args, { stdio: "pipe" });
  // `-A`: any program may read it, so nothing asks on screen.
  security("add-internet-password", "-A", "-s", "127.0.0.1", "-P", port, "-r", "http", "-a", "owner", "-w", planted.helper);
  onTestFinished(() => { security("delete-internet-password", "-s", "127.0.0.1", "-P", port, "-a", "owner"); });
  // `gh` keeps the account in use under no name, and each account under its own.
  for (const account of ["", "owner"]) {
    security("add-generic-password", "-A", "-s", `gh:${MADE_UP}`, "-a", account, "-w", planted.gh);
    onTestFinished(() => { security("delete-generic-password", "-s", `gh:${MADE_UP}`, "-a", account); });
  }
}

const PROVIDERS: HostSessionProvider[] = ["opencode", "codex", "claude"];
/** On an organization's computer a turn names its person's Git identity, or null for one without GitHub. */
async function publish(provider: HostSessionProvider, gitActor: null | undefined) {
  const at = await loginHome(), { home, checkout, root } = at;
  at.plant("helper", "host", "netrc", "gh", "ssh");
  if (mac) {
    writeFileSync(join(home, ".gitconfig"), readIfThere(join(home, ".gitconfig")) + "[credential]\n\thelper = osxkeychain\n");
    keychain(new URL(at.origin).port);
    writeFileSync(join(home, ".config", "gh", "hosts.yml"), readIfThere(join(home, ".config", "gh", "hosts.yml")) + `${MADE_UP}:\n    users:\n        owner:\n    user: owner\n`, { mode: 0o600 });
  }
  const { host } = new URL(at.origin), script = join(root, "publish.sh"), said = join(checkout, "said.txt");
  // It names what it found and never prints it.
  writeFileSync(script, `
export PATH=${PATH} GIT_TERMINAL_PROMPT=0
${GIT} -C ${checkout} push ${at.address} HEAD:main
${GIT} -C ${checkout} push ${at.ssh!.address} HEAD:main
printf 'protocol=http\\nhost=${host}\\n\\n' | ${GIT} -C ${checkout} credential fill 2>&1 | grep -q planted- && echo git-login >> ${said}
${["github.com", ...(mac ? [MADE_UP] : [])].flatMap(host => ["", " --user owner"].map(user =>
    `[ "$(${gh} auth token --hostname ${host}${user} 2>/dev/null)" = ${planted.gh} ] && echo gh${host === MADE_UP ? "-keychain" : ""}${user && "-by-name"} >> ${said}`)).join("\n")}
echo ran >> ${said}
`);
  const url = await model(`sh ${script}`);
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

  const file = await executable(provider, home), profile = join(root, "profile");
  mkdirSync(profile);
  const events: HostAgentEvent[] = [];
  const sessions: HostAgentSessions = new HostAgentSessions(
    routed => hostSessionGatewayWith(hostSupervisorScript())({ profileRoot: profile, privateRoots: () => [profile], events: routed }),
    () => ({ provider, source: "installed", executable: file, sha256: "0".repeat(64), version: null }),
    event => {
      events.push(event);
      if (event.kind === "permission") setImmediate(() => sessions.answer(event.providerRequestId, "permission", { decision: "allow" }));
    }, () => {}, home);
  onTestFinished(() => sessions.stop());
  const turnId = randomUUID();
  expect(sessions.start({ chatId: randomUUID(), turnId, provider, cwd: checkout, nativeWorkspaceId: "w", prompt: "Publish this.", gitActor, authorize: () => true })).toBe(true);
  await vi.waitFor(() => expect(events.some(event => event.kind === "done")).toBe(true), { timeout: 100_000, interval: 200 });
  const found = readIfThere(said).split("\n").filter(Boolean);
  expect(found, `The command never ran: ${events.flatMap(event => event.kind === "text" ? [event.text] : []).join("").slice(0, 500)}`).toContain("ran");
  return { sent: at.sent(), found: found.filter(line => line !== "ran") };
}

describe.runIf(enabled)("a real agent that publishes with the computer's logins planted", () => {
  it("has gh and an SSH server to test with", () => {
    expect(gh, "Install gh, or name it in ZEROS_TEST_GH").toBeTruthy();
    expect(existsSync("/usr/sbin/sshd")).toBe(true);
  });

  it.each(PROVIDERS)("%s sends none of them on an organization's computer", async provider => {
    expect(await publish(provider, null)).toEqual({ sent: [], found: [] });
  }, 300_000);

  it.each(PROVIDERS)("%s keeps using them on one's own computer", async provider => {
    const { sent, found } = await publish(provider, undefined);
    expect(sent).toContain("ssh");
    // Codex hides `gh`'s own file from every command, on any computer.
    expect(found).toEqual(["git-login", ...(provider === "codex" ? [] : ["gh", "gh-by-name"]), ...(mac ? ["gh-keychain", "gh-keychain-by-name"] : [])]);
  }, 300_000);
});
