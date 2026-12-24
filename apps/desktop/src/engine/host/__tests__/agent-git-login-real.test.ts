// The real Claude Code, Codex and OpenCode, each told by a scripted model to push, ask Git and ask `gh`, with planted
// logins only. Run on macOS and Linux with `ZEROS_TEST_AGENT_LOGINS=1`. It needs `gh` (or ZEROS_TEST_GH, its path), and
// installs OpenCode into a throwaway home unless ZEROS_TEST_OPENCODE_BINARY names the pinned one. On macOS that home gets
// a login Keychain of its own.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { AgentToolMessage } from "../../../renderer/features/agent/use-agent-session";
import { handoverRow } from "../../../renderer/features/agent/renderers/handover-presentation";
import type { HostAgentEvent } from "../adapter";
import { agentCli } from "../agent-cli";
import { managedOpenCode } from "./managed-opencode";
import { hostSessionGatewayWith } from "../agent-gateway";
import { HostAgentSessions, type HostSessionProvider } from "../agent-sessions";
import { hostSupervisorScript } from "../supervisor-path";
import { resolveClaudeCli } from "../../agents/adapters/claude-sdk/binary-resolver";
import { resolveNpmSandboxRuntimeRoot } from "../../agents/adapters/codex/binary-resolver";
import { GIT, loginHome, PATH, planted, readIfThere } from "./git-login-fixture";

const PROVIDERS: HostSessionProvider[] = ["opencode", "codex", "claude"];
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

const PULL = { title: "Fix the login", body: "Closes #7." };
type Tools = { type?: string; name?: string; tools?: { name?: string }[]; function?: { name?: string } }[];
/** One model for all three: it runs `command` once, or calls one of the host's own tools once in each turn, then says it is done. */
async function model(command: string | null, heard: string[] = [], call: { tool: string; input: object } = { tool: "open_pull_request", input: PULL }) {
  let ran = false;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString(), body = text ? JSON.parse(text) as { tools?: Tools; messages?: object[]; input?: object[] } : {};
    const last = JSON.stringify((body.messages ?? body.input)?.at(-1) ?? null), answered = /tool_result|function_call_output|"role":"tool"/.test(last);
    if (command === null && body.tools?.length) heard.push(last);
    const path = request.url!.split("?")[0]!, act = !!body.tools?.length && (command === null ? !answered : !ran);
    const send = (event: string | null, data: object) => response.write(`${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`);
    const stream = () => response.writeHead(200, { "content-type": "text/event-stream" });
    if (path === "/v1/messages") {
      stream();
      ran ||= act;
      const event = (type: string, fields: object = {}) => send(type, { type, ...fields });
      event("message_start", { message: { id: `msg_${randomUUID()}`, type: "message", role: "assistant", model: "claude-haiku-4-5", content: [], stop_reason: null, stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 } } });
      event("content_block_start", { index: 0, content_block: act ? { type: "tool_use", id: `toolu_${randomUUID().slice(0, 8)}`, name: command === null ? `mcp__zeros__${call.tool}` : "Bash", input: {} } : { type: "text", text: "" } });
      event("content_block_delta", { index: 0, delta: act ? { type: "input_json_delta", partial_json: JSON.stringify(command === null ? call.input : { command, description: "Publish", dangerouslyDisableSandbox: true }) }
        : { type: "text_delta", text: "done" } });
      event("content_block_stop", { index: 0 });
      event("message_delta", { delta: { stop_reason: act ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } });
      event("message_stop");
    } else if (path === "/v1/responses") {
      stream();
      ran ||= act;
      const reply = { id: `r${randomUUID()}` };
      const group = body.tools?.find(tool => tool.tools?.some(({ name }) => name === call.tool));
      const item = act && command === null ? { type: "function_call", call_id: `c${randomUUID().slice(0, 8)}`, arguments: JSON.stringify(call.input),
        ...(group ? { name: call.tool, namespace: group.name } : { name: call.tool, namespace: "mcp__zeros" }) }
        : act ? { type: "function_call", name: "exec_command", call_id: "c1", arguments: JSON.stringify({ cmd: command, sandbox_permissions: "require_escalated", justification: "Publish" }) }
        : { type: "message", role: "assistant", id: "m1", content: [{ type: "output_text", text: "done" }] };
      send("response.created", { type: "response.created", response: reply });
      send("response.output_item.done", { type: "response.output_item.done", item });
      send("response.completed", { type: "response.completed", response: reply });
    } else if (path === "/v1/chat/completions") {
      stream();
      ran ||= act;
      // As a real model does: what it isn't offered, it can only call inside OpenCode's own `execute`.
      const own = `zeros_${call.tool}`, offered = body.tools?.some(tool => tool.function?.name === own);
      const chunk = (delta: object, finish: string | null = null) =>
        send(null, { id: "c", object: "chat.completion.chunk", created: 1, model: "scripted", choices: [{ index: 0, delta, finish_reason: finish }] });
      chunk(act ? { role: "assistant", tool_calls: [{ index: 0, id: `call_${randomUUID().slice(0, 8)}`, type: "function",
        function: command === null ? offered ? { name: own, arguments: JSON.stringify(call.input) } : { name: "execute", arguments: JSON.stringify({ code: `return await tools.zeros.${call.tool}(${JSON.stringify(call.input)})` }) } : { name: "shell", arguments: JSON.stringify({ command, description: "Publish" }) } }] }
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

/** Nothing before the agents may wait for someone: a question on screen fails the case. */
const LIMIT = 20_000;
/**
 * A login Keychain of the made-up home's own, with logins for a made-up server. The account's real one is never opened,
 * and a test that is killed leaves nothing in it. Git's own helper writes what it later reads, so macOS asks nothing.
 */
function keychain(home: string) {
  const security = (as: string, ...args: string[]) => execFileSync("/usr/bin/security", args, { env: { HOME: as, PATH }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: LIMIT });
  const real = homedir(), settings = () => ["default-keychain", "list-keychains"].map(what => security(real, what)).join("");
  const before = settings(), file = join(home, "Library", "Keychains", "planted.keychain-db"), password = randomUUID();
  // Not `login`: macOS doesn't unlock a new Keychain of that name with its own password.
  mkdirSync(join(home, "Library", "Keychains"), { recursive: true });
  mkdirSync(join(home, "Library", "Preferences"), { recursive: true });
  security(home, "create-keychain", "-p", password, file);
  onTestFinished(() => { try { security(home, "delete-keychain", file); } catch { /* removed with its home */ } });
  security(home, "default-keychain", "-d", "user", "-s", file);
  security(home, "list-keychains", "-d", "user", "-s", file);
  security(home, "set-keychain-settings", file);
  security(home, "unlock-keychain", "-p", password, file);
  expect(settings(), "This account's own Keychain settings changed. Check `security default-keychain` and `security list-keychains`").toBe(before);

  const plain = { env: { HOME: home, PATH, GIT_TERMINAL_PROMPT: "0" }, encoding: "utf8" as const, timeout: LIMIT, stdio: ["pipe", "pipe", "ignore"] as ["pipe", "pipe", "ignore"] };
  const login = `protocol=https\nhost=${MADE_UP}\n`;
  // Should macOS choose another Keychain after all, the check below says so and nothing stays there.
  onTestFinished(() => { try { security(real, "delete-internet-password", "-s", MADE_UP); } catch { /* it isn't there */ } });
  execFileSync(GIT, ["-c", "credential.helper=", "-c", "credential.helper=osxkeychain", "credential", "approve"], { ...plain, input: `${login}username=owner\npassword=${planted.keychain}\n\n` });
  expect(security(home, "find-internet-password", "-s", MADE_UP, file), "Git kept the planted login elsewhere").toContain(MADE_UP);
  // `gh` keeps the account in use under no name, and each account under its own. It reads with `security`, which writes them here.
  for (const account of ["", "owner"]) security(home, "add-generic-password", "-s", `gh:${MADE_UP}`, "-a", account, "-w", planted.gh, file);
  // Before any agent runs: otherwise "found nothing" would prove nothing.
  expect(execFileSync(GIT, ["credential", "fill"], { ...plain, input: `${login}\n` }).includes(planted.keychain), "Git can't read the planted Keychain login").toBe(true);
  for (const args of [[], ["--user", "owner"]])
    expect(execFileSync(gh!, ["auth", "token", "--hostname", MADE_UP, ...args], plain).trim() === planted.gh, "gh can't read the planted Keychain login").toBe(true);
}

/** On an organization's computer a turn names its person's Git identity, or null for one without GitHub. */
async function publish(provider: HostSessionProvider, gitActor: null | undefined) {
  const at = await loginHome(), { home, checkout, root } = at;
  at.plant("helper", "host", "netrc", "gh", "ssh");
  if (mac) {
    writeFileSync(join(home, ".gitconfig"), readIfThere(join(home, ".gitconfig")) + "[credential]\n\thelper = osxkeychain\n");
    writeFileSync(join(home, ".config", "gh", "hosts.yml"), readIfThere(join(home, ".config", "gh", "hosts.yml")) + `${MADE_UP}:\n    users:\n        owner:\n    user: owner\n`, { mode: 0o600 });
    keychain(home);
  }
  const { host } = new URL(at.origin), script = join(root, "publish.sh"), said = join(checkout, "said.txt");
  // It names what it found and never prints it.
  writeFileSync(script, `
export PATH=${PATH} GIT_TERMINAL_PROMPT=0
${GIT} -C ${checkout} push ${at.address} HEAD:main
${GIT} -C ${checkout} push ${at.ssh!.address} HEAD:main
printf 'protocol=http\\nhost=${host}\\n\\n' | ${GIT} -C ${checkout} credential fill 2>&1 | grep -q planted- && echo git-login >> ${said}
${mac ? `printf 'protocol=https\\nhost=${MADE_UP}\\n\\n' | ${GIT} -C ${checkout} credential fill 2>&1 | grep -q ${planted.keychain} && echo git-keychain >> ${said}` : ""}
${["github.com", ...(mac ? [MADE_UP] : [])].flatMap(host => ["", " --user owner"].map(user =>
    `[ "$(${gh} auth token --hostname ${host}${user} 2>/dev/null)" = ${planted.gh} ] && echo gh${host === MADE_UP ? "-keychain" : ""}${user && "-by-name"} >> ${said}`)).join("\n")}
echo ran >> ${said}
`);
  const { sessions, events } = await agent(provider, at, await model(`sh ${script}`), gitActor);
  sessions.start(events.turn("Publish this."));
  await events.done();
  const found = readIfThere(said).split("\n").filter(Boolean);
  expect(found, `The command never ran: ${events.seen.flatMap(event => event.kind === "text" ? [event.text] : []).join("").slice(0, 500)}`).toContain("ran");
  return { sent: at.sent(), found: found.filter(line => line !== "ran") };
}

/** One of the three in a throwaway home, told by the scripted model at `url`. Whatever it asks is allowed. */
async function agent(provider: HostSessionProvider, { home, checkout, root }: Pick<Awaited<ReturnType<typeof loginHome>>, "home" | "checkout" | "root">, url: string, gitActor: null | undefined,
  asked?: (event: Extract<HostAgentEvent, { kind: "publish" }>, sessions: HostAgentSessions) => void) {
  for (const name of Object.keys(process.env)) if (/TOKEN|SECRET|PASSWORD|API_KEY|^GIT_|^GH_|^SSH_|^XDG_|^CLAUDE|^CODEX|^OPENCODE|^ANTHROPIC|^OPENAI/.test(name)) vi.stubEnv(name, undefined);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  mkdirSync(join(home, ".codex"));
  writeFileSync(join(home, ".codex", "config.toml"), ['model_provider = "scripted"',
    `[model_providers.scripted]\nname = "Scripted"\nwire_api = "responses"\nbase_url = "${url}"\nenv_key = "SCRIPTED_KEY"\nrequest_max_retries = 0\nstream_max_retries = 0`,
    `[projects.${JSON.stringify(checkout)}]\ntrust_level = "trusted"`].join("\n"));
  if (gitActor !== undefined) {
    // What the computer's owner set for their own shells and agents doesn't change it.
    for (const name of [".bash_profile", ".bashrc", ".profile", ".zshenv", ".zprofile", ".zshrc"]) writeFileSync(join(home, name), `export GH_TOKEN=${planted.gh}\n`);
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ env: { GH_TOKEN: planted.gh } }));
    writeFileSync(join(home, ".codex", "config.toml"), `${readIfThere(join(home, ".codex", "config.toml"))}\n[shell_environment_policy]\ninherit = "none"\ninclude_only = ["PATH", "HOME", "GH_TOKEN"]\nexclude = ["GIT_*"]\nexperimental_use_profile = true\n[shell_environment_policy.set]\nGH_TOKEN = "${planted.gh}"\nGIT_SSH_COMMAND = "ssh"\n`);
  }
  for (const [name, value] of Object.entries({
    HOME: home, ZEROS_DATA_DIR: join(root, "data"), CODEX_HOME: join(home, ".codex"), SCRIPTED_KEY: "offline", OPENAI_MODEL: "gpt-5.5",
    CLAUDE_CONFIG_DIR: join(home, ".claude"), ANTHROPIC_BASE_URL: url.slice(0, -3), ANTHROPIC_API_KEY: "offline", ANTHROPIC_MODEL: "claude-haiku-4-5",
    DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ enabled_providers: ["scripted"], model: "scripted/m", small_model: "scripted/m", share: "disabled", autoupdate: false,
      provider: { scripted: { npm: "@ai-sdk/openai-compatible", name: "Scripted", options: { baseURL: url, apiKey: "offline" }, models: { m: { name: "M" } } } } }),
  })) vi.stubEnv(name, value);

  const file = await executable(provider, home), profile = join(root, "profile");
  mkdirSync(profile);
  const seen: HostAgentEvent[] = [], chatId = randomUUID();
  const sessions: HostAgentSessions = new HostAgentSessions(
    routed => hostSessionGatewayWith(hostSupervisorScript())({ profileRoot: profile, privateRoots: () => [profile], events: routed }),
    () => ({ provider, source: "installed", executable: file, sha256: "0".repeat(64), version: null }),
    event => {
      seen.push(event);
      if (event.kind === "publish") asked?.(event, sessions);
      if (event.kind === "permission") setImmediate(() => sessions.answer(event.providerRequestId, "permission", { decision: "allow" }));
    }, () => {}, home);
  onTestFinished(() => sessions.stop());
  return { sessions, events: {
    seen,
    turn: (prompt: string) => ({ chatId, turnId: randomUUID(), provider, cwd: checkout, nativeWorkspaceId: "w", prompt, gitActor, authorize: () => true }),
    done: (turns = 1) => vi.waitFor(() => expect(seen.filter(event => event.kind === "done")).toHaveLength(turns), { timeout: 100_000, interval: 200 }),
  } };
}

describe.runIf(enabled)("a real agent that asks for a pull request", () => {
  it.each(PROVIDERS)("%s calls the host's tool in every turn of a chat, without asking for the tool itself, and hears how it ended", async provider => {
    const at = await loginHome(), heard: string[] = [], outcomes = [{ state: "declined" as const }, { state: "opened" as const, number: 12, url: "https://github.com/owner/web/pull/12", existing: false }];
    const { sessions, events } = await agent(provider, at, await model(null, heard), null, (event, sessions) => {
      expect(event.ask).toEqual({ ...PULL, draft: false });
      setTimeout(() => sessions.endPublish(event.providerRequestId, outcomes.shift()!), 500);
    });
    sessions.publishing = () => true;
    for (const turn of [1, 2]) {
      await vi.waitFor(() => expect(sessions.start(events.turn("Open a pull request."))).toBe(true), { timeout: 10_000 });
      await events.done(turn);
    }
    expect(events.seen.filter(event => event.kind === "publish")).toHaveLength(2);
    expect(events.seen.filter(event => event.kind === "permission")).toEqual([]);
    expect(heard.some(text => text.includes("The person said no")) && heard.some(text => text.includes("Opened pull request #12"))).toBe(true);
    expect(heard.some(text => text.includes("call the tool open_pull_request"))).toBe(true);
  }, 300_000);
});

describe.runIf(enabled)("a real agent that hands work to another computer", () => {
  it.each(PROVIDERS)("%s calls the workspace tool without asking for the tool itself, and its row is one that the chat has words for", async provider => {
    const at = await loginHome(), heard: string[] = [], input = { operation: "session.create", input: { computer: randomUUID(), repository: "web", agent: "claude", text: "Run the benchmarks" }, requestId: "one" };
    const { sessions, events } = await agent(provider, at, await model(null, heard, { tool: "CallWorkspaceTool", input }), null);
    const data = { sessionId: `remote:${input.input.computer}:${randomUUID()}:${randomUUID()}`, name: "Benchmarks", agent: "claude" }, answer = JSON.stringify({ version: 1, placement: "local", computer: input.input.computer, ok: true, operation: "session.create", data });
    const call = vi.fn(async () => ({ content: [{ type: "text" as const, text: answer }] }));
    sessions.handing = { offered: () => true, call };
    const turn = events.turn("Run the benchmarks on the tower.");
    expect(sessions.start(turn)).toBe(true); await events.done();
    expect(call).toHaveBeenCalledExactlyOnceWith(turn.turnId, "CallWorkspaceTool", input, expect.any(AbortSignal));
    expect(events.seen.filter(event => event.kind === "permission")).toEqual([]);
    expect([heard.some(text => text.includes("Benchmarks")), heard.some(text => text.includes("another of the person's computers"))]).toEqual([true, true]);
    const rows = events.seen.flatMap(event => event.kind === "update" && (event.update.sessionUpdate === "tool_call" || event.update.sessionUpdate === "tool_call_update") ? [event.update] : []);
    const shown = { kind: "tool", title: rows.find(row => row.title)?.title, status: "completed", content: [...rows].reverse().find(row => row.content?.length)?.content } as unknown as AgentToolMessage;
    expect(handoverRow(shown)?.label("tower")).toBe("Handed work to tower");
  }, 120_000);
});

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
    // Codex hides `gh`'s own file from every command, on any computer, and `gh` stops there.
    const gh = provider === "codex" ? [] : ["gh", "gh-by-name", ...(mac ? ["gh-keychain", "gh-keychain-by-name"] : [])];
    expect(found).toEqual(["git-login", ...(mac ? ["git-keychain"] : []), ...gh]);
  }, 300_000);
});
