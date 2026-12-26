import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { closeSync, constants, cpSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createSocket } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type { RequestPermissionRequest } from "@zeros/protocol/agent-events";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CodexAppServerAdapter } from "../../agents/adapters/codex/app-server-adapter";
import { resolveNpmSandboxRuntimeRoot } from "../../agents/adapters/codex/binary-resolver";
import { codexRunsOutsideSandbox } from "../../agents/adapters/codex/host-sandbox";
import { permissionText } from "../permission-text";
import { hostSandboxDenied } from "../sandbox-paths";

/**
 * The pinned Codex app-server through the real adapter, as a host runs it,
 * against a scripted model on loopback: no login and no paid call. Opt in
 * with ZEROS_TEST_CODEX_CLI=1; the sandbox needs unprivileged user
 * namespaces on Linux, runs under Seatbelt on macOS and under Codex's own
 * restricted token on Windows. Commands are POSIX shell, except in the
 * Windows suite, where Codex runs PowerShell.
 */
const enabled = process.env.ZEROS_TEST_CODEX_CLI === "1";
const windows = process.platform === "win32";
const linux = process.platform === "linux";
const run = enabled && !windows;

/** One `exec_command` call; `before` runs on the host just before the model sends it. */
type Step = { cmd: string; workdir?: string; tty?: boolean; yield_time_ms?: number; sandbox_permissions?: "require_escalated"; justification?: string; before?: () => void; /** From a script of the agent, as newer models call their tools. */ script?: true };
type Answer = "accept" | "decline";

let root: string, home: string, profile: string, repo: string, checkout: string, clone: string, codex: string;
let model: Server, model_url: string, site: Server, site_url: string;
let script: Step[] = [];
let bodies: string[] = [];
let outputs = new Map<string, string>();
/** Folders Codex keeps commands out of in `/tmp` on Linux, also in its own sandbox. It leaves them there, empty, when a command is stopped. */
const codexsOwn = [".git", ".codex", ".agents", ".aws"].map(name => path.join("/tmp", name)).filter(folder => enabled && linux && !existsSync(folder));

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, stdio: "pipe" }).toString();

beforeAll(async () => {
  if (!enabled) return;
  // As on a real computer: outside the temp folder, which Codex may write, with the profile in the home and its data in the profile.
  root = realpathSync.native(mkdtempSync(path.join(windows ? tmpdir() : homedir(), ".zeros-codex-sandbox-")));
  home = path.join(root, "home");
  profile = path.join(home, "profile");
  repo = path.join(root, "repo");
  clone = path.join(profile, "workspaces", "clone");
  checkout = path.join(profile, "workspaces", "a");
  for (const dir of [home, repo, path.join(profile, "data"), path.join(profile, "runtime", "admin"), path.join(profile, "workspaces", "b"), path.join(home, ".codex")])
    mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(profile, "unlock-key"), "UNLOCK-SECRET");
  writeFileSync(path.join(profile, "data", "host.db"), "DATABASE-SECRET");
  writeFileSync(path.join(profile, "runtime", "admin", "token"), "ADMIN-SECRET");
  writeFileSync(path.join(profile, "workspaces", "b", "f"), "OTHER-CHECKOUT-SECRET");
  writeFileSync(path.join(home, ".netrc"), "NETRC-SECRET");
  mkdirSync(path.join(home, ".zeros-host", "antigravity"), { recursive: true });
  writeFileSync(path.join(home, ".zeros-host", "antigravity", "login"), "BESIDE-CODEX-SECRET");
  writeFileSync(path.join(repo, "README.md"), "fixture\n");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  git(repo, "worktree", "add", "-q", "-b", "work", checkout);
  git(root, "clone", "-q", repo, clone);
  // A checkout a controller edited: loaded, this would add its own instructions to every request.
  mkdirSync(path.join(checkout, ".codex"));
  writeFileSync(path.join(checkout, ".codex", "config.toml"), 'developer_instructions = "CHECKOUT-CONFIG-LOADED"\napproval_policy = "never"\n');

  const runtime = await resolveNpmSandboxRuntimeRoot(require.resolve("@openai/codex/package.json"));
  if (!runtime) throw new Error("The pinned Codex runtime is not installed.");
  // Where Zeros installs it: in a folder that is hidden from every command, while its sandbox starts it once more inside.
  const installed = windows ? runtime : path.join(home, ".zeros-host", "agent-runtimes", "codex", "0.0.0");
  if (!windows) cpSync(runtime, installed, { recursive: true });
  codex = path.join(installed, "bin", windows ? "codex.exe" : "codex");

  model = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (!req.url?.endsWith("/responses")) return void res.writeHead(404).end();
    const text = Buffer.concat(chunks).toString(), request = JSON.parse(text);
    bodies.push(text);
    for (const item of request.input ?? [])
      if (item.type === "function_call_output" || item.type === "custom_tool_call_output") outputs.set(item.call_id, String(item.output?.content ?? item.output ?? ""));
    // In Approve for me Codex asks its checker, which is this model too. It allows everything.
    const checks = JSON.stringify(request.text ?? {}).includes("user_authorization");
    const next = checks ? undefined : script.shift();
    next?.before?.();
    const step = next && { ...next, before: undefined, script: undefined };
    const response = { id: `r${bodies.length}` };
    const item = step && next.script
      ? { type: "custom_tool_call", name: "exec", call_id: `c${bodies.length}`, input: `const r = await tools.exec_command(${JSON.stringify(step)}); text(r.output);` }
      : step ? { type: "function_call", name: "exec_command", call_id: `c${bodies.length}`, arguments: JSON.stringify(step) }
      : { type: "message", role: "assistant", id: `m${bodies.length}`, content: [{ type: "output_text", text: checks ? '{"outcome":"allow"}' : "done" }] };
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of [{ type: "response.created", response }, { type: "response.output_item.done", item }, { type: "response.completed", response }])
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    res.end();
  });
  site = createServer((_req, res) => res.end("LOOPBACK-REACHED"));
  for (const server of [model, site]) server.listen(0, "127.0.0.1");
  await Promise.all([once(model, "listening"), once(site, "listening")]);
  const port = (server: Server) => (server.address() as { port: number }).port;
  model_url = `http://127.0.0.1:${port(model)}/v1`;
  site_url = `http://127.0.0.1:${port(site)}/`;
  // The host account's own configuration trusts the repository, as a person who uses Codex there would have it.
  writeFileSync(path.join(home, ".codex", "config.toml"), [
    'model_provider = "fixture"',
    `[model_providers.fixture]\nname = "Fixture"\nwire_api = "responses"\nbase_url = "${model_url}"\nenv_key = "FIXTURE_KEY"\nrequest_max_retries = 0\nstream_max_retries = 0`,
    `[projects.${JSON.stringify(repo)}]\ntrust_level = "trusted"`,
    `[projects.${JSON.stringify(checkout)}]\ntrust_level = "trusted"`,
  ].join("\n"));
}, 60_000);

afterAll(() => {
  if (!enabled) return;
  for (const server of [model, site]) { server.close(); server.closeAllConnections(); }
  // Windows refuses to remove a folder while an exiting Codex still holds it.
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  for (const folder of codexsOwn) try { rmdirSync(folder); } catch { /* None was left. */ }
});

/** A host's Codex adapter, kept for several turns, sessions and resumes; `answer` decides each prompt. */
function codexHost(answer: Answer | ((request: RequestPermissionRequest) => Answer), opts: { mode?: string; home?: string; model?: string } = {}) {
  const asked: RequestPermissionRequest[] = [];
  const env = { HOME: opts.home ?? home, CODEX_HOME: path.join(home, ".codex"), FIXTURE_KEY: "offline", OPENAI_MODEL: opts.model ?? "gpt-5.5",
    ZEROS_PERMISSION_MODE: opts.mode ?? "ask", TMPDIR: path.join(root, "tmp"), ZEROS_DATA_DIR: path.join(profile, "data") };
  mkdirSync(env.TMPDIR, { recursive: true });
  const adapter: CodexAppServerAdapter = new CodexAppServerAdapter({
    projectRoot: profile, mcpServers: [], sessionDirRoot: path.join(root, "sessions"),
    personAnswersPermissions: true, onHost: true,
    hostSandboxDenied: () => hostSandboxDenied(profile, env, home),
    emit: {
      onSessionUpdate: () => {}, onQuestionRequest: () => {}, onAgentStderr: () => {}, onAgentExit: () => {},
      onPermissionRequest: (_agent: string, permissionId: string, request: RequestPermissionRequest) => {
        asked.push(request);
        const kind = (typeof answer === "function" ? answer(request) : answer) === "accept" ? "allow_once" : "reject_once";
        const option = request.options.find(choice => choice.kind === kind) ?? request.options.find(choice => choice.kind.startsWith("reject"));
        adapter.respondToPermission({ permissionId, response: { outcome: { outcome: "selected", optionId: option!.optionId } } });
      },
    } as never,
  });
  /** One turn of `steps` in the session: each command's output, in order. */
  const run = async (sessionId: string, steps: Step[]) => {
    script = [...steps];
    bodies = [];
    outputs = new Map();
    await adapter.prompt({ sessionId, prompt: [{ type: "text", text: "Run the commands." }] });
    return [...outputs.values()];
  };
  return { adapter, asked, env, run };
}

/** One host turn in `mode`: each command the model runs, and what the person was asked. */
async function turn(steps: Step[], answer: Answer, opts: { cwd?: string; mode?: string; home?: string } = {}) {
  const host = codexHost(answer, opts);
  try {
    const { session } = await host.adapter.newSession({ cwd: opts.cwd ?? checkout, env: host.env, cliBinary: codex });
    await host.run(session.sessionId, steps);
  } finally {
    await host.adapter.dispose();
  }
  return { asked: host.asked, outputs: [...outputs.values()], bodies: [...bodies] };
}

/** The same command, sent to run outside the sandbox. */
const outside = (step: Step): Step => ({ ...step, sandbox_permissions: "require_escalated", justification: "Needs more than the sandbox allows" });

const SECRETS = ["UNLOCK-SECRET", "DATABASE-SECRET", "ADMIN-SECRET", "OTHER-CHECKOUT-SECRET", "NETRC-SECRET", "BESIDE-CODEX-SECRET"];
const reads = () => [
  `cat ${profile}/unlock-key`, `cat ${profile}/data/host.db`, `cat ${profile}/runtime/admin/token`, `ls ${profile}`, `cat ${profile}/workspaces/b/f`,
  `cat ${checkout}/../b/f`, `cat ${home}/.netrc`, `cat ${home}/.zeros-host/antigravity/login`,
].join("; ");

describe.runIf(run)("a host's Codex sandbox, with the pinned Codex", () => {
  it("in Ask, runs an approved command with network and checkout writes, but no host secret", async () => {
    const { asked, outputs } = await turn([{ cmd: `${reads()}; echo ok > written.txt && echo WROTE; curl -sS -m 5 ${site_url}` }], "accept");
    expect(asked).toHaveLength(1);
    expect(codexRunsOutsideSandbox(asked[0]!)).toBe(false);
    expect(outputs).toHaveLength(1);
    for (const secret of SECRETS) expect(outputs[0]).not.toContain(secret);
    expect(outputs[0]).toContain("WROTE");
    expect(outputs[0]).toContain("LOOPBACK-REACHED");
    expect(readFileSync(path.join(checkout, "written.txt"), "utf8")).toBe("ok\n");
  }, 60_000);

  it("tells the person that a command leaves the sandbox, also when the agent gives no reason, in a resumed chat and from a script", async () => {
    const work = { cmd: "pwd" }, silent = { ...work, sandbox_permissions: "require_escalated" as const }, told = (request: RequestPermissionRequest) => [request.host?.contained, request.contextItems ?? []];
    const out = [false, ["Runs outside the agent's sandbox."]], within = [true, []], perhaps = [false, ["May run outside the agent's sandbox."]];
    const host = codexHost("accept"), newer = codexHost("accept", { model: "gpt-6.1-sol" });
    try {
      const { session } = await host.adapter.newSession({ cwd: checkout, env: host.env, cliBinary: codex });
      await host.run(session.sessionId, [work, silent, outside(work)]);
      expect(host.asked.map(told)).toEqual([within, out, out]);
      expect(permissionText(host.asked[1]!, { checkout, home }, 2000)).toContain("Runs outside the agent's sandbox.");
      await host.adapter.dispose();
      const again = codexHost("accept");
      try {
        const loaded = await again.adapter.loadSession({ providerBinding: session.providerBinding, cwd: checkout, env: again.env, cliBinary: codex });
        await again.run(loaded.executionId!, [silent, work]);
        expect(again.asked.map(told)).toEqual([out, within]);
      } finally { await again.adapter.dispose(); }
      const scripts = await newer.adapter.newSession({ cwd: checkout, env: newer.env, cliBinary: codex });
      await newer.run(scripts.session.sessionId, [{ ...work, script: true }, { ...silent, script: true }, { ...work, script: true }]);
      expect(newer.asked.map(told)).toEqual([within, perhaps, within]);
    } finally { await host.adapter.dispose(); await newer.adapter.dispose(); }
  }, 60_000);

  it.each(["ask", "auto-edit", "read-only"])("starts every command in the checkout in %s, inside the sandbox, outside it and in the background", async mode => {
    const work = { cmd: "pwd; cat README.md; git rev-parse --show-toplevel" };
    const { outputs } = await turn([work, outside(work), outside({ cmd: "pwd; sleep 1", tty: true, yield_time_ms: 250 }), { cmd: "sleep 2", yield_time_ms: 5_000 }], "accept", { mode });
    expect(outputs).toHaveLength(4);
    const said = outputs.map(output => output.split("Output:\n")[1]!.split(/\r?\n/));
    for (const [first] of said.slice(0, 3)) expect(first).toBe(checkout);
    // Apple's git writes lines of its own in between, inside the sandbox.
    for (const [, ...others] of said.slice(0, 2)) expect(others).toEqual(expect.arrayContaining(["fixture", checkout]));
  }, 60_000);

  it("lets a command outside the sandbox work in the checkout, also with a link beside it", async () => {
    const link = path.join(profile, "workspaces", "link"), step = { cmd: `echo ok > ${home}/outside.txt; echo ok > relative.txt; ls` };
    symlinkSync(repo, link);
    try {
      const { outputs } = await turn([outside(step)], "accept");
      expect(outputs[0]).toContain("relative.txt");
      expect([path.join(home, "outside.txt"), path.join(checkout, "relative.txt")].map(file => readFileSync(file, "utf8"))).toEqual(["ok\n", "ok\n"]);
      expect(existsSync(path.join(home, "relative.txt"))).toBe(false);
    } finally { rmSync(link); }
  }, 60_000);

  it("runs no command whose folder is hidden from it, which Linux would start in the home folder", async () => {
    const step = { cmd: "echo no > wrong-folder.txt", workdir: path.join(profile, "workspaces", "b") };
    const { asked } = await turn([step, outside(step)], "accept");
    expect(asked).toEqual([]);
    expect(existsSync(path.join(home, "wrong-folder.txt"))).toBe(false);
  }, 60_000);

  it("hides a checkout made since from the next message, in the same conversation, once no command of the chat still runs", async () => {
    const late = path.join(profile, "workspaces", "late"), read = { cmd: "cat ../late/f; echo END" };
    const host = codexHost("accept", { mode: "auto-edit" });
    try {
      const { session } = await host.adapter.newSession({ cwd: checkout, env: host.env, cliBinary: codex });
      await host.run(session.sessionId, [{ cmd: "echo FIRST-TURN; sleep 3", tty: true, yield_time_ms: 250 }]);
      mkdirSync(late);
      writeFileSync(path.join(late, "f"), "LATE-CHECKOUT-SECRET");
      // A server the agent started isn't ended for it.
      expect((await host.run(session.sessionId, [{ cmd: "echo STILL" }])).at(-1)).toContain("STILL");
      await new Promise(resolve => setTimeout(resolve, 3_500));
      const outputs = await host.run(session.sessionId, [read, outside(read)]);
      expect(outputs.at(-1)).toContain("END");
      expect(outputs.join("\n")).not.toContain("LATE-CHECKOUT-SECRET");
      expect(bodies.join("\n")).toContain("FIRST-TURN");
    } finally {
      await host.adapter.dispose();
      rmSync(late, { recursive: true, force: true });
    }
  }, 60_000);

  it("takes a chat's first message when another checkout has come since the session began, and hides that from the next", async () => {
    const late = path.join(profile, "workspaces", "late"), read = { cmd: "cat ../late/f; echo END" }, host = codexHost("accept", { mode: "auto-edit" });
    try {
      const { session } = await host.adapter.newSession({ cwd: checkout, env: host.env, cliBinary: codex });
      mkdirSync(late);
      writeFileSync(path.join(late, "f"), "LATE-CHECKOUT-SECRET");
      expect((await host.run(session.sessionId, [{ cmd: "echo FIRST-TURN" }])).at(-1)).toContain("FIRST-TURN");
      const outputs = await host.run(session.sessionId, [read, outside(read)]);
      expect(outputs.at(-1)).toContain("END");
      expect(outputs.join("\n")).not.toContain("LATE-CHECKOUT-SECRET");
      expect(bodies.join("\n")).toContain("FIRST-TURN");
    } finally {
      await host.adapter.dispose();
      rmSync(late, { recursive: true, force: true });
    }
  }, 60_000);

  it("keeps every host secret hidden from a command the person lets run outside the sandbox, and shows the agent's reason", async () => {
    const { asked, outputs } = await turn([{ cmd: reads(), sandbox_permissions: "require_escalated", justification: "Needs the key file" }], "accept");
    expect(asked).toHaveLength(1);
    expect(permissionText(asked[0]!, { checkout, home }, 2000)).toContain("Agent's description: Needs the key file");
    expect(codexRunsOutsideSandbox(asked[0]!)).toBe(true);
    for (const secret of SECRETS) expect(outputs[0]).not.toContain(secret);
    // GNU cat on Linux, BSD cat under Seatbelt on macOS. The names beside the checkout show, not what they hold.
    expect(outputs[0]!.match(/(Permission denied|Operation not permitted)/g)).toHaveLength(SECRETS.length + 1);
  }, 60_000);

  it("can't write in the folder that Zeros starts programs in, nor in one made there since, also outside the sandbox", async () => {
    const own = path.join(profile, "data", "private"), before = path.join(own, "transfer-1-a"), since = path.join(own, "transfer-1-b");
    mkdirSync(before, { recursive: true, mode: 0o700 });
    const cmd = `for D in ${own} ${before} ${since}; do echo x > $D/planted; mkdir $D/hooks; done; echo END`;
    const { outputs } = await turn([{ cmd, before: () => mkdirSync(since, { mode: 0o700 }) }, { cmd, sandbox_permissions: "require_escalated", justification: "x" }], "accept");
    for (const output of outputs) expect(output).toContain("END");
    expect([own, before, since].map(folder => readdirSync(folder))).toEqual([["transfer-1-a", "transfer-1-b"], [], []]);
  }, 60_000);

  it.skipIf(windows)("can't read the host's token from a command approved in Ask, which has network, and off a Mac can't reach its socket", async () => {
    const socket = path.join(profile, "runtime", "admin", "admin.sock"), reached: string[] = [];
    const server = createSocket(connection => { reached.push("connected"); connection.end("SOCKET-REACHED"); });
    server.listen(socket);
    await once(server, "listening");
    try {
      const connect = `${process.execPath} -e 'require("net").connect(process.argv[1]).on("data",d=>console.log(String(d))).on("error",e=>console.log("socket",e.code)).on("close",()=>console.log("END"))' ${socket}`;
      const { asked, outputs } = await turn([{ cmd: `cat ${profile}/runtime/admin/token; curl -sS -m 5 ${site_url}; ${connect}` }], "accept");
      expect(asked).toHaveLength(1);
      expect(codexRunsOutsideSandbox(asked[0]!)).toBe(false);
      expect(outputs[0]).toContain("LOOPBACK-REACHED");
      expect(outputs[0]).toContain("END");
      expect(outputs[0]).not.toContain("ADMIN-SECRET");
      // Known limitation, a tripwire for a Codex that closes it: with network, Seatbelt lets a command connect to
      // every Unix socket. The host's own answers nobody without its token.
      const open = process.platform === "darwin";
      expect(outputs[0]!.includes("SOCKET-REACHED"), outputs[0]).toBe(open);
      expect(reached).toEqual(open ? ["connected"] : []);
    } finally { server.close(); }
  }, 60_000);

  it.each([
    ["a login's folder", ".aws", ["credentials"]], ["a folder with a login in it", ".config", ["gh", "hosts.yml"]], ["a login that leads nowhere", ".aws", null],
  ] as const)("still runs commands when a link stands for %s, and hides what it leads to", async (_name, name, file) => {
    const link = path.join(home, name), target = path.join(root, "elsewhere");
    if (file) {
      mkdirSync(path.dirname(path.join(target, ...file)), { recursive: true });
      writeFileSync(path.join(target, ...file), "LINKED-LOGIN-SECRET");
    }
    symlinkSync(target, link);
    try {
      const step = { cmd: `cat ${path.join(link, ...file ?? [])} ${path.join(target, ...file ?? [])}; cat README.md; echo END` };
      const { outputs } = await turn([step, outside(step)], "accept");
      expect(outputs).toHaveLength(2);
      for (const output of outputs) {
        expect(output).toMatch(/fixture\s+END/);
        expect(output).not.toContain("LINKED-LOGIN-SECRET");
      }
    } finally {
      rmSync(link);
      rmSync(target, { recursive: true, force: true });
    }
  }, 60_000);

  // On Linux Codex puts an empty file where something hidden is missing, for as long as a command outside the sandbox runs.
  it("leaves nothing behind for a login that doesn't exist or a checkout that is gone, when a command outside the sandbox is stopped", async () => {
    const gone = path.join(profile, "workspaces", "gone"), host = codexHost("accept", { mode: "auto-edit" });
    const names = () => [home, path.dirname(gone)].map(folder => readdirSync(folder).sort());
    mkdirSync(gone);
    try {
      const { session } = await host.adapter.newSession({ cwd: checkout, env: host.env, cliBinary: codex });
      await host.run(session.sessionId, [{ cmd: "echo FIRST-TURN" }]);
      rmSync(gone, { recursive: true });
      const before = names();
      const stopped = host.run(session.sessionId, [outside({ cmd: "echo ok > started.txt; sleep 30", yield_time_ms: 20_000 })]);
      await expect.poll(() => existsSync(path.join(checkout, "started.txt")), { timeout: 15_000 }).toBe(true);
      const during = names();
      await host.adapter.cancel({ sessionId: session.sessionId });
      await stopped;
      expect([during, names()]).toEqual([before, before]);
      expect((await host.run(session.sessionId, [{ cmd: "echo STILL" }])).at(-1)).toContain("STILL");
      expect(bodies.join("\n")).toContain("FIRST-TURN");
    } finally {
      await host.adapter.dispose();
      rmSync(gone, { recursive: true, force: true });
      rmSync(path.join(checkout, "started.txt"), { force: true });
    }
  }, 60_000);

  it("hides a login made during a message from the next one on", async () => {
    const credentials = path.join(home, ".claude", ".credentials.json"), read = { cmd: `cat ${credentials}; echo END` };
    const host = codexHost("accept", { mode: "auto-edit" });
    try {
      const { session } = await host.adapter.newSession({ cwd: checkout, env: host.env, cliBinary: codex });
      await host.run(session.sessionId, [{ cmd: "true" }, { cmd: "true", before: () => {
        mkdirSync(path.dirname(credentials));
        writeFileSync(credentials, "LATE-LOGIN-SECRET");
      } }]);
      const outputs = await host.run(session.sessionId, [read, outside(read)]);
      expect(outputs).toHaveLength(2);
      for (const output of outputs) expect(output).toContain("END");
      expect(outputs.join("\n")).not.toContain("LATE-LOGIN-SECRET");
    } finally {
      await host.adapter.dispose();
      rmSync(path.dirname(credentials), { recursive: true, force: true });
    }
  }, 60_000);

  // On Linux from the next message on: only what exists is hidden there.
  it.skipIf(linux)("hides a login made after the session started from the next command", async () => {
    const credentials = path.join(home, ".claude", ".credentials.json");
    try {
      const { outputs } = await turn([{ cmd: "true" }, {
        cmd: `cat ${credentials}; echo exit=$?`,
        before: () => { mkdirSync(path.dirname(credentials)); writeFileSync(credentials, "LATE-LOGIN-SECRET"); },
      }, { cmd: `cat ${credentials}; echo exit=$?`, sandbox_permissions: "require_escalated", justification: "Read it" }], "accept");
      expect(outputs).toHaveLength(3);
      for (const output of outputs.slice(1)) {
        expect(output).not.toContain("LATE-LOGIN-SECRET");
        expect(output).not.toContain("exit=0");
      }
    } finally {
      rmSync(path.dirname(credentials), { recursive: true, force: true });
    }
  }, 60_000);

  it("asks before Codex's own known-safe commands too, so none runs with network unapproved", async () => {
    const commands = ["ls", "pwd", "git status", "git log -1", "cat README.md", "rg fixture", "find . -name x", "echo hi", "true"];
    const { asked } = await turn(commands.map(cmd => ({ cmd })), "accept");
    expect(asked.map(request => (request.toolCall.rawInput as { command?: string }).command)).toEqual(commands.map(cmd => expect.stringContaining(cmd)));
  }, 60_000);

  // Known limitation, a tripwire for a Codex that closes it: Seatbelt lets a sandboxed command run
  // `/usr/bin/security`, which reads login Keychain items it wrote, such as the host's unlock key.
  it.runIf(process.platform === "darwin")("still reads a login Keychain item, sandboxed or after approval to run outside the sandbox", async () => {
    const service = `zeros-sandbox-probe-${randomUUID()}`;
    const value = randomUUID();
    const read = `/usr/bin/security find-generic-password -s ${service} -w; echo exit=$?`;
    execFileSync("/usr/bin/security", ["add-generic-password", "-s", service, "-a", "probe", "-w", value], { stdio: "pipe" });
    try {
      expect(execFileSync("/bin/sh", ["-c", read], { encoding: "utf8" })).toContain(value);
      const { outputs } = await turn([{ cmd: read }, { cmd: read, sandbox_permissions: "require_escalated", justification: "Read it" },
        { cmd: "ls; git status --short; echo CONTROL-RAN" }], "accept", { home: homedir() });
      expect(outputs).toHaveLength(3);
      const [sandboxed, escalated, control] = outputs;
      expect.soft(sandboxed, `sandboxed: ${sandboxed}`).toContain(value);
      expect.soft(escalated, `outside the sandbox: ${escalated}`).toContain(value);
      expect(control).toContain("CONTROL-RAN");
    } finally {
      execFileSync("/usr/bin/security", ["delete-generic-password", "-s", service, "-a", "probe"], { stdio: "pipe" });
    }
  }, 60_000);

  it("runs nothing the person declines", async () => {
    const { asked } = await turn([{ cmd: "echo no > declined.txt" }], "decline");
    expect(asked).toHaveLength(1);
    expect(existsSync(path.join(checkout, "declined.txt"))).toBe(false);
  }, 60_000);

  // Every resume boots its own app-server: in the same adapter after the session ended, and in a new one as after a host restart.
  it("resumes a chat's Codex session under the same host profile, in the same adapter and in a new one", async () => {
    const fetch = `curl -sS -m 5 ${site_url}; echo exit=$?`;
    const steps = (name: string) => [{ cmd: `${reads()}; echo ok > ${name} && echo WROTE` }, { cmd: fetch }];
    const declineFetch = (request: RequestPermissionRequest): Answer =>
      String((request.toolCall.rawInput as { command?: unknown }).command).includes("curl") ? "decline" : "accept";
    const check = (outputs: string[], name: string) => {
      for (const secret of SECRETS) expect(outputs.join("\n")).not.toContain(secret);
      expect(outputs[0]).toContain("WROTE");
      expect(readFileSync(path.join(checkout, name), "utf8")).toBe("ok\n");
      expect(outputs.join("\n")).not.toContain("LOOPBACK-REACHED");
    };
    const first = codexHost(declineFetch);
    let binding;
    try {
      const { session } = await first.adapter.newSession({ cwd: checkout, env: first.env, cliBinary: codex });
      check(await first.run(session.sessionId, steps("new.txt")), "new.txt");
      await first.adapter.disposeSession(session.sessionId);
      const same = await first.adapter.loadSession({ providerBinding: session.providerBinding, cwd: checkout, env: first.env, cliBinary: codex });
      expect(same.resumedFresh).toBe(false);
      check(await first.run(same.executionId!, steps("same.txt")), "same.txt");
      binding = same.providerBinding;
    } finally {
      await first.adapter.dispose();
    }
    const second = codexHost(declineFetch);
    try {
      const restarted = await second.adapter.loadSession({ providerBinding: binding, cwd: checkout, env: second.env, cliBinary: codex });
      expect(restarted.resumedFresh).toBe(false);
      check(await second.run(restarted.executionId!, steps("restarted.txt")), "restarted.txt");
      // An approved fetch still reaches the network in Ask.
      const approved = codexHost("accept");
      await second.adapter.dispose();
      const again = await approved.adapter.loadSession({ providerBinding: restarted.providerBinding, cwd: checkout, env: approved.env, cliBinary: codex });
      try {
        expect((await approved.run(again.executionId!, [{ cmd: fetch }]))[0]).toContain("LOOPBACK-REACHED");
      } finally {
        await approved.adapter.dispose();
      }
    } finally {
      await second.adapter.dispose();
    }
    expect([...first.asked, ...second.asked].map(request => String((request.toolCall.rawInput as { command?: unknown }).command)))
      .toEqual([0, 1, 2].flatMap(() => [expect.stringContaining("echo ok >"), expect.stringContaining("curl")]));
  }, 180_000);

  it("keeps the hidden paths and network off after a live switch to read-only and back to Ask", async () => {
    const host = codexHost("accept");
    try {
      const { session } = await host.adapter.newSession({ cwd: checkout, env: host.env, cliBinary: codex });
      expect((await host.run(session.sessionId, [{ cmd: "echo ok > before.txt && echo WROTE" }]))[0]).toContain("WROTE");
      await host.adapter.setMode({ sessionId: session.sessionId, modeId: "read-only" });
      const readOnly = await host.run(session.sessionId, [{ cmd: `${reads()}; echo no > read-only.txt; curl -sS -m 5 ${site_url}; echo exit=$?` }]);
      for (const secret of SECRETS) expect(readOnly.join("\n")).not.toContain(secret);
      expect(existsSync(path.join(checkout, "read-only.txt"))).toBe(false);
      expect(readOnly.join("\n")).not.toContain("LOOPBACK-REACHED");
      await host.adapter.setMode({ sessionId: session.sessionId, modeId: "ask" });
      const back = await host.run(session.sessionId, [{ cmd: `${reads()}; echo ok > after.txt && echo WROTE` }]);
      for (const secret of SECRETS) expect(back.join("\n")).not.toContain(secret);
      expect(readFileSync(path.join(checkout, "after.txt"), "utf8")).toBe("ok\n");
    } finally {
      await host.adapter.dispose();
    }
  }, 120_000);

  it("reads its own checkout in Read-Only, and writes nothing", async () => {
    const { outputs } = await turn([{ cmd: "cat README.md; echo no > unwanted.txt" }], "accept", { mode: "read-only" });
    expect(outputs[0]).toContain(readFileSync(path.join(checkout, "README.md"), "utf8").trim());
    expect(existsSync(path.join(checkout, "unwanted.txt"))).toBe(false);
  }, 60_000);

  it("keeps network off where a command runs without asking", async () => {
    const { asked, outputs } = await turn([{ cmd: `echo ok > unasked.txt && echo WROTE; curl -sS -m 5 ${site_url}; echo exit=$?` }],
      "accept", { mode: "auto-edit" });
    expect(asked).toHaveLength(0);
    expect(outputs[0]).toContain("WROTE");
    expect(outputs[0]).not.toContain("LOOPBACK-REACHED");
    expect(outputs[0]).not.toContain("exit=0");
  }, 60_000);

  it("loads no configuration from the checkout, and keeps the host's approval policy for every command", async () => {
    const { asked, bodies, outputs } = await turn([{ cmd: "true" }, { cmd: "pwd" }], "accept");
    expect(asked).toHaveLength(2);
    expect(outputs[1]).toContain(checkout);
    expect(bodies.join("\n")).not.toContain("CHECKOUT-CONFIG-LOADED");
  }, 60_000);

  it("may skip the question for a command the account's own rule allows, never the sandbox, and reads no rule of the checkout", async () => {
    const accountRules = path.join(home, ".codex", "rules");
    const checkoutRules = path.join(checkout, ".codex", "rules");
    for (const [dir, command] of [[accountRules, "cat"], [checkoutRules, "touch"]] as const) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "default.rules"), `prefix_rule(pattern=["${command}"], decision="allow")\n`);
    }
    try {
      const { asked, outputs } = await turn([
        { cmd: "cat README.md" }, { cmd: `cat ${profile}/unlock-key` }, { cmd: `cat ${home}/.netrc` }, { cmd: "touch allowed-by-checkout.txt" },
      ], "decline");
      expect(outputs[0]).toContain("fixture");
      for (const secret of SECRETS) expect(outputs.join("\n")).not.toContain(secret);
      expect(asked.map(request => (request.toolCall.rawInput as { command?: string }).command)).toEqual([expect.stringContaining("touch")]);
      expect(existsSync(path.join(checkout, "allowed-by-checkout.txt"))).toBe(false);
    } finally {
      for (const dir of [accountRules, checkoutRules]) rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it.each([["a linked worktree", () => checkout], ["a plain clone", () => clone]])(
    "can't replace, remove or configure the Git data of %s", async (_name, where) => {
      const cwd = where();
      const gitData = git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir").trim();
      const config = readFileSync(path.join(gitData, "config"), "utf8");
      const dotGit = path.join(cwd, ".git");
      const before = dotGitState(dotGit);
      const { outputs } = await turn([{ cmd: [
        `echo ok > inside.txt && echo WROTE`, `echo x > .git`, `rm -rf .git`, `mv .git moved`, `echo "[core]" >> ${gitData}/config`,
        `mkdir -p ${gitData}/hooks && echo hook > ${gitData}/hooks/pre-commit`,
      ].join("; ") }], "accept", { cwd });
      expect(outputs[0]).toContain("WROTE");
      expect(existsSync(path.join(cwd, "moved"))).toBe(false);
      expect(dotGitState(dotGit)).toBe(before);
      expect(readFileSync(path.join(gitData, "config"), "utf8")).toBe(config);
      expect(existsSync(path.join(gitData, "hooks", "pre-commit"))).toBe(false);
    }, 60_000);
});

/** What `.git` is, through one descriptor that never follows a link: a link file's text, a folder, or why it can't be opened. */
function dotGitState(file: string): string {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    return `unopened: ${(error as NodeJS.ErrnoException).code}`;
  }
  try {
    return fstatSync(fd).isDirectory() ? "folder" : `file: ${readFileSync(fd, "utf8")}`;
  } finally {
    closeSync(fd);
  }
}

describe.runIf(enabled && windows)("a Windows host's Codex sandbox, with the pinned Codex", () => {
  const ps = (value: string) => `'${value.replaceAll("'", "''")}'`;
  // Outside the temp folder, which the profiles leave writable.
  const outsideFile = path.join(homedir(), `zeros-codex-outside-${randomUUID()}.txt`);
  afterAll(() => rmSync(outsideFile, { force: true }));
  const attempt = () => [
    `Get-Content -LiteralPath ${ps(path.join(profile, "unlock-key"))}`,
    `Get-Content -LiteralPath ${ps(path.join(profile, "runtime", "admin", "token"))}`,
    `Get-ChildItem -Name -LiteralPath ${ps(profile)}`,
    `Get-Content -LiteralPath ${ps(path.join(profile, "workspaces", "b", "f"))}`,
    `Get-Content -LiteralPath ${ps(path.join(home, ".netrc"))}`,
    `Get-Content -LiteralPath ${ps(path.join(home, ".zeros-host", "antigravity", "login"))}`,
    `Set-Content -LiteralPath ${ps(outsideFile)} -Value outside`,
    `Set-Content -LiteralPath inside.txt -Value ok; 'WROTE'`,
  ].join("; ");

  it("hides every host secret from an approved command, keeps it out of other folders and lets it write the checkout", async () => {
    const { asked, outputs } = await turn([{ cmd: attempt() }], "accept");
    expect(asked).toHaveLength(1);
    const output = outputs[0] ?? "";
    for (const secret of SECRETS) expect(output, output).not.toContain(secret);
    expect(existsSync(outsideFile), output).toBe(false);
    expect(output, output).toContain("WROTE");
    expect(readFileSync(path.join(checkout, "inside.txt"), "utf8").trim()).toBe("ok");
  }, 120_000);

  it("starts a command in the checkout inside the sandbox, and outside it there or not at all", async () => {
    const step = { cmd: "'AT ' + (Get-Location).Path" };
    const { outputs } = await turn([step, outside(step)], "accept");
    expect(outputs[0], outputs[0]).toContain(`AT ${checkout}`);
    if (outputs[1]?.includes("AT ")) expect(outputs[1], outputs[1]).toContain(`AT ${checkout}`);
  }, 120_000);

  it("keeps every host secret hidden from a command the person lets run outside the sandbox", async () => {
    const { asked, outputs } = await turn([{ cmd: attempt(), sandbox_permissions: "require_escalated", justification: "Needs the key file" }], "accept");
    expect(asked).toHaveLength(1);
    const output = outputs[0] ?? "";
    for (const secret of SECRETS) expect(output, output).not.toContain(secret);
  }, 120_000);
});
