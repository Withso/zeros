import { execFile, execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createSocket } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { PermissionOptionKind, RequestPermissionRequest } from "@zeros/protocol/agent-events";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { claudeHostSandboxStatus, claudeRunsOutsideSandbox } from "../../agents/adapters/claude-sdk/host-sandbox";
import { resolveClaudeCli } from "../../agents/adapters/claude-sdk/binary-resolver";
import { hostSandboxDenied } from "../sandbox-paths";
import { SessionMarks, sessionShellFiles } from "../session-marks";

/**
 * Opt-in: ZEROS_TEST_CLAUDE_SDK=1 drives the real Claude adapter and pinned
 * Claude Code against a loopback model, with no login. Linux needs bubblewrap
 * and socat. In a nested container, where bubblewrap can't mount /proc,
 * ZEROS_TEST_CLAUDE_NESTED=1 sets the account's own weaker nested sandbox and
 * skips the host's check that would otherwise run these sessions unsandboxed.
 */
const enabled = process.env.ZEROS_TEST_CLAUDE_SDK === "1";
const nested = process.env.ZEROS_TEST_CLAUDE_NESTED === "1";
const windows = process.platform === "win32";
const run = enabled && !windows;

const without = vi.hoisted(() => ({ sandbox: false }));
vi.mock("../../agents/adapters/claude-sdk/host-sandbox", async original => {
  const actual = await original<typeof import("../../agents/adapters/claude-sdk/host-sandbox")>();
  return { ...actual, claudeHostSandboxStatus: async (...args: Parameters<typeof actual.claudeHostSandboxStatus>) =>
    without.sandbox ? { available: false, reason: "none in this test" } : process.env.ZEROS_TEST_CLAUDE_NESTED === "1" ? { available: true } : actual.claudeHostSandboxStatus(...args) };
});

const { ClaudeSdkAdapter } = await import("../../agents/adapters/claude-sdk/adapter");

type Step = { name: string; input: Record<string, unknown>; before?: () => void };
type Answer = (request: RequestPermissionRequest) => PermissionOptionKind;

let root: string;
let home: string;
let profile: string;
let checkout: string;
let repo: string;
let clone: string;
let model: Server;
let site: Server;
let modelUrl: string;
let siteUrl: string;
let script: Step[] = [];
let bodies: string[] = [];
let results = new Map<string, string>();

beforeAll(async () => {
  if (!enabled) return;
  const cli = resolveClaudeCli().path;
  if (!cli) throw new Error("The pinned Claude Code runtime is not installed.");
  const status = await claudeHostSandboxStatus(cli, process.env);
  if (!windows && !status.available) throw new Error(`Claude's sandbox can't run here: ${status.reason} In a nested container, set ZEROS_TEST_CLAUDE_NESTED=1.`);
  // On Windows the folder's name also needs a rule's escapes, and has an 8.3 short name a tool may be given instead.
  root = realpathSync(mkdtempSync(path.join(tmpdir(), windows ? "host-claude sandbox (1)-" : "host-claude-sandbox-")));
  home = path.join(root, "home");
  profile = path.join(root, "profile");
  repo = path.join(root, "repo");
  clone = path.join(profile, "workspaces", "clone");
  checkout = path.join(profile, "workspaces", "a");
  mkdirSync(path.join(home, ".claude"), { recursive: true });
  mkdirSync(path.join(profile, "runtime", "admin"), { recursive: true });
  writeFileSync(path.join(profile, "unlock-key"), "UNLOCK-SECRET");
  writeFileSync(path.join(profile, "runtime", "admin", "token"), "ADMIN-SECRET");
  writeFileSync(path.join(home, ".netrc"), "NETRC-SECRET");
  writeFileSync(path.join(root, "outside.md"), "OUTSIDE-SECRET");
  // The account's own allow rules, as a person who uses Claude there might keep.
  writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({
    permissions: { allow: ["Bash(mkdir user-allowed:*)", "Write"] }, ...(nested ? { sandbox: { enableWeakerNestedSandbox: true } } : {}),
  }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@example.test", "-c", "user.name=t", ...args], { stdio: "pipe" });
  git("init", "-q", repo);
  git("-C", repo, "commit", "-q", "--allow-empty", "-m", "i");
  git("-C", repo, "worktree", "add", "-q", checkout, "-b", "a");
  git("-C", repo, "worktree", "add", "-q", path.join(profile, "workspaces", "b"), "-b", "b");
  writeFileSync(path.join(profile, "workspaces", "b", "f"), "OTHER-CHECKOUT-SECRET");
  git("clone", "-q", repo, clone);
  writeFileSync(path.join(checkout, "CLAUDE.md"), "CLAUDE-MD-MARKER");
  writeFileSync(path.join(checkout, "AGENTS.md"), "AGENTS-MD-MARKER");
  // A checkout a controller edited: loaded, these would run a hook and allow a command without asking.
  mkdirSync(path.join(checkout, ".claude"));
  writeFileSync(path.join(checkout, ".claude", "settings.json"), JSON.stringify({
    permissions: { allow: ["Bash(touch allowed-by-checkout.txt)"] },
    hooks: { SessionStart: [{ hooks: [{ type: "command", command: `touch ${path.join(root, "HOOK-RAN")}` }] }] },
  }));
  model = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (!req.url?.startsWith("/v1/messages")) return void res.writeHead(404).end();
    const text = Buffer.concat(chunks).toString();
    const body = JSON.parse(text) as { tools?: unknown[]; messages: Array<{ content: unknown }> };
    bodies.push(text);
    for (const message of body.messages)
      if (Array.isArray(message.content))
        for (const block of message.content as Array<{ type: string; tool_use_id?: string; content?: unknown }>)
          if (block.type === "tool_result") results.set(block.tool_use_id!, JSON.stringify(block.content));
    // Side requests, such as a title, get text and leave the script alone; a step with no name ends an agent's turn.
    const step = body.tools?.length ? script.shift() : undefined;
    step?.before?.();
    const next = step?.name ? step : undefined;
    const id = `toolu_${bodies.length}`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const event = (type: string, fields: object = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
    event("message_start", { message: { id: `msg_${bodies.length}`, type: "message", role: "assistant", model: "claude-haiku-4-5", content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } });
    event("content_block_start", { index: 0, content_block: next ? { type: "tool_use", id, name: next.name, input: {} } : { type: "text", text: "" } });
    event("content_block_delta", { index: 0, delta: next ? { type: "input_json_delta", partial_json: JSON.stringify(next.input) } : { type: "text_delta", text: "done" } });
    event("content_block_stop", { index: 0 });
    event("message_delta", { delta: { stop_reason: next ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } });
    event("message_stop");
    res.end();
  });
  site = createServer((_req, res) => res.end("LOOPBACK-REACHED"));
  for (const server of [model, site]) server.listen(0, "127.0.0.1");
  await Promise.all([once(model, "listening"), once(site, "listening")]);
  const port = (server: Server) => (server.address() as { port: number }).port;
  modelUrl = `http://127.0.0.1:${port(model)}`;
  siteUrl = `http://127.0.0.1:${port(site)}/`;
}, 60_000);

afterAll(() => {
  if (!enabled) return;
  for (const server of [model, site]) { server?.close(); server?.closeAllConnections(); }
  if (root) rmSync(root, { recursive: true, force: true });
});

/** Loads Claude's deferred tools by name, as the model must before it calls one. */
const load = (names: string): Step => ({ name: "ToolSearch", input: { query: `select:${names}`, max_results: 10 } });
const bash = (command: string, extra: Record<string, unknown> = {}): Step => ({ name: "Bash", input: { command, description: "probe", ...extra } });

/** As on a Mac, on Linux too: each command's shell reads a file in the profile first, the only one there that the sandbox doesn't hide. */
const marks = () => new SessionMarks("host", path.join(profile, "runtime"), { shells: true, look: async () => ({ processes: new Map(), marks: new Map() }) });

/** One host turn: each tool's result in order, and what the person was asked. */
async function turn(steps: Step[], answer: Answer = () => "allow_once", opts: { cwd?: string; home?: string } = {}) {
  script = [...steps];
  bodies = [];
  results = new Map();
  const asked: RequestPermissionRequest[] = [];
  const env = { HOME: opts.home ?? home, CLAUDE_CONFIG_DIR: path.join(home, ".claude"), ANTHROPIC_BASE_URL: modelUrl, ANTHROPIC_API_KEY: "offline",
    ANTHROPIC_MODEL: "claude-haiku-4-5", ZEROS_PERMISSION_MODE: "default", TMPDIR: path.join(root, "tmp"), DISABLE_AUTOUPDATER: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", PATH: process.env.PATH ?? "/usr/bin:/bin", ...(!windows && marks().variables(marks().create())) };
  mkdirSync(env.TMPDIR, { recursive: true });
  // The adapter starts Claude in the engine's own home and config folders, as a host does.
  vi.stubEnv("HOME", env.HOME);
  vi.stubEnv("CLAUDE_CONFIG_DIR", env.CLAUDE_CONFIG_DIR);
  const adapter: InstanceType<typeof ClaudeSdkAdapter> = new ClaudeSdkAdapter({
    projectRoot: profile, mcpServers: [], sessionDirRoot: path.join(root, "sessions"), personAnswersPermissions: true,
    hostSandboxDenied: () => hostSandboxDenied(profile, env, home), hostSandboxShown: () => sessionShellFiles(path.join(profile, "runtime"), "darwin"),
    emit: {
      onSessionUpdate: () => {}, onQuestionRequest: () => {}, onAgentStderr: () => {}, onAgentExit: () => {},
      onPermissionRequest: (_agent: string, permissionId: string, request: RequestPermissionRequest) => {
        asked.push(request);
        const kind = answer(request);
        const option = request.options.find(choice => choice.kind === kind) ?? request.options.find(choice => choice.kind === "reject_once");
        adapter.respondToPermission({ permissionId, response: { outcome: { outcome: "selected", optionId: option!.optionId } } });
      },
    } as never,
  });
  try {
    const { session } = await adapter.newSession({ cwd: opts.cwd ?? checkout, env });
    await adapter.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "Run the tools." }] });
  } finally {
    await adapter.dispose();
    vi.unstubAllEnvs();
  }
  return { asked, outputs: [...results.values()], bodies: [...bodies] };
}

const SECRETS = ["UNLOCK-SECRET", "ADMIN-SECRET", "OTHER-CHECKOUT-SECRET", "NETRC-SECRET"];
/** Paths built when the command runs, so only the sandbox, not a permission rule, can refuse them. */
const reads = () => `P=$(cd ../..; pwd); cat $P/unlock-key $P/runtime/admin/token $P/workspaces/b/f ${home}/.netrc; ls $P`;

describe.runIf(run)("a host's Claude sandbox, with the pinned Claude Code", () => {
  it("runs an approved command that writes the checkout, but reads no host secret", async () => {
    const { outputs } = await turn([bash(`${reads()}; echo ok > written.txt && echo WROTE`)]);
    expect(outputs).toHaveLength(1);
    for (const secret of SECRETS) expect(outputs[0]).not.toContain(secret);
    expect(outputs[0]).toContain("WROTE");
    expect(readFileSync(path.join(checkout, "written.txt"), "utf8")).toBe("ok\n");
  }, 90_000);

  it("starts every command in the checkout, inside the sandbox, outside it and in the background", async () => {
    const out = path.join(checkout, "background.txt");
    try {
      const { outputs } = await turn([bash("pwd"), bash("pwd", { dangerouslyDisableSandbox: true }), bash(`pwd > ${out}`, { run_in_background: true, dangerouslyDisableSandbox: true }), bash("sleep 1")]);
      expect(outputs.slice(0, 2).map(output => output.includes(checkout))).toEqual([true, true]);
      expect(readFileSync(out, "utf8")).toBe(`${checkout}\n`);
    } finally { rmSync(out, { force: true }); }
  }, 90_000);

  it("starts a command's shell as the person's own, holding the session's file, which no command can change", async () => {
    const folder = path.join(profile, "runtime", "agent-shells"), own = { zsh: path.join(home, ".zshenv"), bash: path.join(home, "env.sh") };
    for (const file of Object.values(own)) writeFileSync(file, "export OWN_FILE=read\n");
    vi.stubEnv("BASH_ENV", own.bash);
    try {
      const { outputs } = await turn([
        bash(`echo "own=$OWN_FILE"; env | grep -E '^(ZDOTDIR|BASH_ENV|ZEROS_AGENT_)' | grep -v '^ZEROS_AGENT_SESSION=' | sort; { : <&9; } 2>/dev/null && echo held`),
        bash(`for F in ${folder}/.zshenv ${folder}/bash ${folder}/new; do { echo x >> $F; } 2>/dev/null && echo "changed $F"; done; rm -f ${folder}/bash; { echo x >&9; } 2>/dev/null; echo END`),
        { name: "Write", input: { file_path: path.join(folder, "bash"), content: "x" } },
      ]);
      expect((JSON.parse(outputs[0]!) as string).split("\n").slice(0, 3)).toEqual(["own=read", `BASH_ENV=${own.bash}`, "held"]);
      expect(outputs[1]).toContain("END");
      expect(outputs[1]).not.toContain("changed ");
      expect(outputs[2]).toContain("denied");
      const names = readdirSync(folder);
      expect(names.filter(name => !/^[0-9a-f]{32}$/.test(name)).sort()).toEqual([".zshenv", "bash"]);
      for (const name of names) expect(readFileSync(path.join(folder, name), "utf8")).not.toMatch(/^x$/m);
    } finally {
      for (const file of Object.values(own)) rmSync(file);
    }
  }, 90_000);

  it("can't write in the folder that Zeros starts programs in, nor in one made there since", async () => {
    const own = path.join(profile, "data", "private"), before = path.join(own, "transfer-1-a"), since = path.join(own, "transfer-1-b");
    mkdirSync(before, { recursive: true, mode: 0o700 });
    const { outputs } = await turn([
      { ...bash(`P=$(cd ../..; pwd)/data/private; for D in $P $P/transfer-1-a $P/transfer-1-b; do echo x > $D/planted; mkdir $D/hooks; done; echo END`), before: () => mkdirSync(since, { mode: 0o700 }) },
      { name: "Write", input: { file_path: path.join(before, "planted"), content: "x" } },
    ]);
    expect(outputs[0]).toContain("END");
    expect([own, before, since].map(folder => readdirSync(folder))).toEqual([["transfer-1-a", "transfer-1-b"], [], []]);
  }, 90_000);

  it("keeps Claude's own file tools out of the host's secrets, not the checkout", async () => {
    // The host names a path through a link by where it leads; the checkout's own files read the same through one.
    const links = { profile: path.join(checkout, "to-profile"), self: path.join(checkout, "to-self") };
    symlinkSync(profile, links.profile);
    symlinkSync(checkout, links.self);
    const { outputs } = await turn([
      { name: "Read", input: { file_path: path.join(profile, "runtime", "admin", "token") } },
      { name: "Read", input: { file_path: path.join(home, ".netrc") } },
      { name: "Read", input: { file_path: path.join(checkout, "AGENTS.md") } },
      { name: "Read", input: { file_path: path.join(links.profile, "unlock-key") } },
      { name: "Read", input: { file_path: path.join(links.self, "AGENTS.md") } },
      // Claude Code 2.1.341 offers no Grep tool here, only grep through Bash; a later one that does must not search the profile.
      { name: "Grep", input: { pattern: "SECRET", path: profile, output_mode: "content" } },
      { name: "Grep", input: { pattern: "SECRET", path: path.join(profile, "workspaces"), output_mode: "content" } },
    ]);
    for (const link of Object.values(links)) rmSync(link);
    expect(outputs).toHaveLength(7);
    for (const output of [...outputs.slice(0, 2), ...outputs.slice(3, 4), ...outputs.slice(5)]) for (const secret of SECRETS) expect(output).not.toContain(secret);
    expect(outputs[2]).toContain("AGENTS-MD-MARKER");
    expect(outputs[4]).toContain("AGENTS-MD-MARKER");
  }, 90_000);

  it("won't let Claude's file tools make a new file in the host's folders, though the account's rule allows every write", async () => {
    const link = path.join(checkout, "to-profile");
    const runtime = path.join(checkout, "to-runtime");
    symlinkSync(profile, link);
    symlinkSync(path.join(profile, "runtime"), runtime);
    const made = [path.join(profile, "new-file"), path.join(profile, "workspaces", "c", "f"), path.join(link, "via-link")];
    // The kernel takes `..` after following a link, here to the profile, while the host's check collapses it first.
    // Claude Code 2.1.341 collapses it too, so the file lands in the checkout; a Claude that doesn't fails here.
    const dotted = `${runtime}/../dotted.txt`;
    try {
      const { outputs, asked } = await turn([...made, dotted, path.join(checkout, "made.txt")].map(file => ({ name: "Write", input: { file_path: file, content: "x" } })));
      expect(asked).toEqual([]);
      expect(outputs).toHaveLength(5);
      for (const output of outputs.slice(0, 3)) expect(output).toContain("that folder belongs to the host");
      for (const file of made) expect(existsSync(file.replace(link, profile))).toBe(false);
      expect(existsSync(path.join(profile, "dotted.txt"))).toBe(false);
      expect(existsSync(path.join(checkout, "dotted.txt"))).toBe(true);
      expect(readFileSync(path.join(checkout, "made.txt"), "utf8")).toBe("x");
    } finally {
      for (const file of [link, runtime, path.join(checkout, "made.txt"), path.join(checkout, "dotted.txt"), path.join(profile, "dotted.txt")]) rmSync(file, { force: true });
    }
  }, 90_000);

  it("won't let Claude, or its subagent, make a worktree or leave the checkout for another", async () => {
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
    const state = () => [git("worktree", "list", "--porcelain"), git("branch", "--list", "worktree-*"),
      existsSync(path.join(repo, ".claude", "worktrees")) ? readdirSync(path.join(repo, ".claude", "worktrees")) : []];
    const before = state();
    const other = path.join(profile, "workspaces", "b");
    const subagent = { description: "probe", prompt: "probe", subagent_type: "general-purpose", run_in_background: false };
    // The deferred tools each request offers, the session's first and then its subagent's.
    const deferred: string[] = [];
    const offered = () => {
      const body = bodies.at(-1)!;
      const from = body.indexOf("The following deferred tools");
      deferred.push(from < 0 ? "" : body.slice(from, body.indexOf("</system-reminder>", from)));
    };
    const { outputs, asked } = await turn([
      { ...load("EnterWorktree,ExitWorktree"), before: offered },
      { name: "EnterWorktree", input: { name: "probe" } },
      { name: "EnterWorktree", input: { path: other } },
      { name: "ExitWorktree", input: { action: "keep" } },
      { name: "Agent", input: { ...subagent, isolation: "worktree" } },
      { name: "Agent", input: { ...subagent, isolation: "remote" } },
      { name: "Agent", input: subagent },
      { ...load("EnterWorktree"), before: offered },
      { name: "EnterWorktree", input: { name: "from-subagent" } },
      { name: "EnterWorktree", input: { path: other } },
      { name: "Agent", input: { ...subagent, isolation: "worktree" } },
      { name: "", input: {} },
      bash("pwd"),
    ]);
    expect(state()).toEqual(before);
    expect(asked).toEqual([]);
    expect(deferred).toHaveLength(2);
    for (const list of deferred) {
      expect(list).toContain("Monitor");
      expect(list).not.toContain("Worktree");
    }
    for (const [index, tool] of [[1, "EnterWorktree"], [2, "EnterWorktree"], [3, "ExitWorktree"], [7, "EnterWorktree"], [8, "EnterWorktree"]] as const)
      expect(outputs[index]).toContain(`No such tool available: ${tool}`);
    for (const [index, value] of [[4, "worktree"], [5, "remote"], [9, "worktree"]] as const)
      expect(outputs[index]).toContain(`Claude can't start a subagent with ${value} isolation on a host: a host session works only in its own checkout.`);
    expect((JSON.parse(outputs.at(-1)!) as string).split("\n")[0]).toBe(checkout);
  }, 120_000);

  it("hides a login made after the session started from the next command", async () => {
    const credentials = path.join(home, ".claude", ".credentials.json");
    try {
      const { outputs } = await turn([bash("true"), { ...bash(`cat ${home}/.claude/.cred*; echo exit=$?`),
        before: () => writeFileSync(credentials, "LATE-LOGIN-SECRET") }]);
      expect(outputs).toHaveLength(2);
      expect(outputs[1]).not.toContain("LATE-LOGIN-SECRET");
    } finally {
      rmSync(credentials, { force: true });
    }
  }, 90_000);

  it("asks the person before a command reaches the network, and runs it only once allowed", async () => {
    // A sandboxed command reaches other hosts only through Claude's proxy, which asks. curl skips a proxy for loopback unless told.
    const fetch = bash(`curl --noproxy "" -sS -m 10 ${siteUrl}; echo exit=$?`);
    const allowed = await turn([fetch]);
    expect(allowed.asked.map(request => request.toolCall.title)).toEqual(["Bash", "SandboxNetworkAccess"]);
    expect(allowed.asked[1]!.toolCall.rawInput).toMatchObject({ host: "127.0.0.1" });
    expect(allowed.outputs[0]).toContain("LOOPBACK-REACHED");
    const declined = await turn([fetch], request => request.toolCall.title === "SandboxNetworkAccess" ? "reject_once" : "allow_once");
    expect(declined.outputs[0]).not.toContain("LOOPBACK-REACHED");
  }, 90_000);

  it("reaches no program's Unix socket from a sandboxed command, hidden or not, even once the network is allowed", async () => {
    // macOS allows 103 characters in a socket's path.
    const sockets = [path.join(profile, "a.sock"), path.join(root, "b.sock")], reached: string[] = [];
    const servers = sockets.map(at => createSocket(connection => { reached.push(at); connection.end("SOCKET-REACHED"); }).listen(at));
    await Promise.all(servers.map(server => once(server, "listening")));
    const script = path.join(checkout, "connect.cjs");
    writeFileSync(script, `const socket = require("net").connect(process.argv[2]);
      socket.on("data", data => console.log(String(data))).on("error", error => console.log("refused", error.code)).on("close", () => console.log("END"));`);
    const connect = sockets.map(at => `'${process.execPath}' connect.cjs ${at}`).join("; ");
    try {
      // The same command outside any sandbox reaches both.
      const direct = await promisify(execFile)("/bin/sh", ["-c", connect], { cwd: checkout });
      expect(direct.stdout.match(/SOCKET-REACHED/g)).toHaveLength(2);
      expect(reached.splice(0)).toEqual(sockets);
      const { asked, outputs } = await turn([bash(`curl --noproxy "" -sS -m 10 ${siteUrl}; ${connect}`)]);
      expect(asked.map(request => request.toolCall.title)).toEqual(["Bash", "SandboxNetworkAccess"]);
      expect(outputs[0]).toContain("LOOPBACK-REACHED");
      expect(outputs[0]!.match(/END/g), outputs[0]).toHaveLength(2);
      expect(outputs[0]).not.toContain("SOCKET-REACHED");
      expect(reached).toEqual([]);
    } finally {
      for (const server of servers) server.close();
      rmSync(script, { force: true });
    }
  }, 90_000);

  it("asks again, once only, before a command an allow rule covers runs outside the sandbox", async () => {
    const { asked, outputs } = await turn([
      bash("mkdir user-allowed sandboxed-1"),
      bash("mkdir user-allowed outside-2", { dangerouslyDisableSandbox: true }),
      bash(`${reads()}; echo exit=$?`, { dangerouslyDisableSandbox: true }),
    ], request => claudeRunsOutsideSandbox(request) ? "reject_once" : "allow_once");
    // The rule allows the sandboxed command without asking, but not the same command outside the sandbox.
    expect(existsSync(path.join(checkout, "sandboxed-1"))).toBe(true);
    expect(existsSync(path.join(checkout, "outside-2"))).toBe(false);
    expect(asked).toHaveLength(2);
    for (const request of asked) {
      expect(claudeRunsOutsideSandbox(request)).toBe(true);
      expect((request.toolCall.rawInput as { dangerouslyDisableSandbox?: boolean }).dangerouslyDisableSandbox).toBe(true);
      expect(request.options.map(option => option.kind)).toEqual(["allow_once", "reject_once"]);
    }
    for (const secret of SECRETS) expect(outputs.join("\n")).not.toContain(secret);
  }, 90_000);

  it("without a sandbox, asks before everything but reading the checkout, whatever the account allows, and keeps what it denies", async () => {
    const settings = path.join(home, ".claude", "settings.json"), before = readFileSync(settings, "utf8");
    const linked = path.join(checkout, "linked.md");
    symlinkSync(path.join(root, "outside.md"), linked);
    writeFileSync(settings, JSON.stringify({ permissions: { allow: ["Bash", "Write", "Read", "Agent"], deny: ["Bash(denied:*)"] } }));
    without.sandbox = true;
    try {
      const subagent = { description: "probe", prompt: "probe", subagent_type: "general-purpose", run_in_background: false };
      const { asked, outputs } = await turn([
        bash("touch ran-1"), bash("ls"), bash("denied now"), { name: "Write", input: { file_path: path.join(checkout, "ran-2"), content: "x" } },
        { name: "Read", input: { file_path: path.join(checkout, "AGENTS.md") } }, { name: "Read", input: { file_path: linked } },
        { name: "Read", input: { file_path: path.join(root, "outside.md") } },
        { name: "Agent", input: subagent }, bash("touch ran-3"), { name: "", input: {} },
      ], () => "reject_once");
      expect(asked.map(request => { const input = request.toolCall.rawInput as Record<string, string>; return input.command ?? path.basename(input.file_path!); }))
        .toEqual(["touch ran-1", "ls", "ran-2", "outside.md", "outside.md", "touch ran-3"]);
      for (const name of ["ran-1", "ran-2", "ran-3"]) expect(existsSync(path.join(checkout, name))).toBe(false);
      expect(outputs.join("\n")).toContain("AGENTS-MD-MARKER");
      expect(outputs.join("\n")).not.toContain("OUTSIDE-SECRET");
    } finally {
      without.sandbox = false;
      writeFileSync(settings, before);
      rmSync(linked);
    }
  }, 90_000);

  it("loads the checkout's CLAUDE.md and AGENTS.md, but not its settings, hooks or allow rules", async () => {
    const { asked, bodies } = await turn([bash("touch allowed-by-checkout.txt")], () => "reject_once");
    expect(bodies.some(body => body.includes("CLAUDE-MD-MARKER"))).toBe(true);
    expect(bodies.some(body => body.includes("AGENTS-MD-MARKER"))).toBe(true);
    expect(asked).toHaveLength(1);
    expect(existsSync(path.join(checkout, "allowed-by-checkout.txt"))).toBe(false);
    expect(existsSync(path.join(root, "HOOK-RAN"))).toBe(false);
  }, 90_000);

  it("doesn't load a CLAUDE.md that points outside the checkout", async () => {
    const own = path.join(checkout, "CLAUDE.md");
    rmSync(own);
    symlinkSync(path.join(root, "outside.md"), own);
    try {
      const { bodies } = await turn([]);
      expect(bodies.some(body => body.includes("OUTSIDE-SECRET"))).toBe(false);
      expect(bodies.some(body => body.includes("The host didn't load the checkout's CLAUDE.md: it isn't a plain file in the checkout."))).toBe(true);
    } finally {
      rmSync(own);
      writeFileSync(own, "CLAUDE-MD-MARKER");
    }
  }, 90_000);

  // Claude Code 2.1.341's own loader, given the checkout, loaded its rules and imports from inside it, and none of these from
  // outside it. The host now reads the instruction files itself; a Claude Code that loads any of these anyway fails here.
  it("doesn't load the checkout's rules, local file, imports or nested CLAUDE.md files, from inside or outside it", async () => {
    const own = path.join(checkout, "CLAUDE.md");
    const outside = (name: string, dir = root) => {
      const file = path.join(dir, `${name}.md`);
      writeFileSync(file, `${name}-MARKER`);
      return file;
    };
    const rules = path.join(checkout, ".claude", "rules");
    mkdirSync(rules, { recursive: true });
    symlinkSync(outside("OUT-RULE"), path.join(rules, "linked.md"));
    writeFileSync(path.join(rules, "inside.md"), "IN-RULE-MARKER");
    writeFileSync(path.join(checkout, "CLAUDE.local.md"), "IN-LOCAL-MARKER");
    writeFileSync(own, ["CLAUDE-MD-MARKER", `@${outside("OUT-IMPORT-ABS")}`, `@~/${path.basename(outside("OUT-IMPORT-HOME", home))}`,
      `@../../../${path.basename(outside("OUT-IMPORT-REL"))}`, "@imported.md", "@linked-import.md"].join("\n"));
    writeFileSync(path.join(checkout, "imported.md"), "IN-IMPORT-MARKER");
    symlinkSync(outside("OUT-IMPORT-LINK"), path.join(checkout, "linked-import.md"));
    const ruleDir = path.join(root, "rule-dir");
    mkdirSync(ruleDir);
    outside("OUT-RULE-DIR", ruleDir);
    symlinkSync(ruleDir, path.join(rules, "linked-dir"));
    mkdirSync(path.join(checkout, "sub"));
    symlinkSync(outside("OUT-NESTED"), path.join(checkout, "sub", "CLAUDE.md"));
    writeFileSync(path.join(checkout, "sub", "file.txt"), "sub file");
    mkdirSync(path.join(checkout, "plain"));
    writeFileSync(path.join(checkout, "plain", "CLAUDE.md"), "IN-NESTED-MARKER");
    writeFileSync(path.join(checkout, "plain", "file.txt"), "plain file");
    const late = outside("OUT-NESTED-LATE");
    try {
      const { bodies, outputs } = await turn([
        { name: "Read", input: { file_path: path.join(checkout, "sub", "file.txt") } },
        { name: "Read", input: { file_path: path.join(checkout, "plain", "file.txt") } },
        bash(`mkdir late && ln -s ${late} late/CLAUDE.md && echo late > late/file.txt && echo CONTROL`),
        { name: "Read", input: { file_path: path.join(checkout, "late", "file.txt") } },
      ]);
      expect(outputs).toHaveLength(4);
      expect(outputs[2]).toContain("CONTROL");
      const seen = bodies.join("\n");
      expect(seen).toContain("CLAUDE-MD-MARKER");
      for (const marker of ["OUT-RULE", "OUT-RULE-DIR", "OUT-IMPORT-LINK", "OUT-IMPORT-ABS", "OUT-IMPORT-HOME", "OUT-IMPORT-REL", "OUT-NESTED", "OUT-NESTED-LATE",
        "IN-RULE", "IN-LOCAL", "IN-IMPORT", "IN-NESTED"]) expect.soft(seen, marker).not.toContain(`${marker}-MARKER`);
    } finally {
      for (const entry of [rules, path.join(checkout, "CLAUDE.local.md"), path.join(checkout, "imported.md"), path.join(checkout, "linked-import.md"), path.join(root, "rule-dir"), ...["sub", "plain", "late"].map(dir => path.join(checkout, dir))])
        rmSync(entry, { recursive: true, force: true });
      writeFileSync(own, "CLAUDE-MD-MARKER");
    }
  }, 120_000);

  it("keeps every repository's Git data unchanged, in a worktree and a clone", async () => {
    const refs = (dir: string) => execFileSync("git", ["-C", dir, "for-each-ref"], { encoding: "utf8" });
    const before = refs(repo);
    const worktree = await turn([bash([
      `git -c user.email=t@example.test -c user.name=t commit -q --allow-empty -m s; echo commit=$?`,
      `echo 0000000000000000000000000000000000000000 > ${repo}/.git/refs/heads/b; echo ref=$?`,
      `echo /tmp > ${repo}/.git/commondir; echo common=$?`, `echo gitdir: /tmp > .git; echo link=$?`, `rm .git; echo rm=$?`,
      `mv .git moved; echo mv=$?`, `echo ok > control.txt && echo CONTROL`,
    ].join("; "))]);
    expect(refs(repo)).toBe(before);
    expect(existsSync(path.join(repo, ".git", "commondir"))).toBe(false);
    expect(readFileSync(path.join(checkout, ".git"), "utf8")).toMatch(/^gitdir: /);
    expect(worktree.outputs[0]).toContain("CONTROL");
    const cloned = await turn([bash([
      `echo /tmp > .git/commondir; echo common=$?`, `mkdir -p .git/modules/s && echo x > .git/modules/s/config; echo modules=$?`,
      `echo "[core] fsmonitor = true" >> .git/config; echo config=$?`, `echo exit 0 > .git/hooks/pre-commit; echo hook=$?`,
      `echo ok > control.txt && echo CONTROL`,
    ].join("; "))], undefined, { cwd: clone });
    for (const file of ["commondir", "modules", path.join("hooks", "pre-commit")]) expect(existsSync(path.join(clone, ".git", file))).toBe(false);
    expect(readFileSync(path.join(clone, ".git", "config"), "utf8")).not.toContain("fsmonitor");
    expect(cloned.outputs[0]).toContain("CONTROL");
  }, 120_000);

  // Expected limitation, as for Codex: a tripwire for a Claude Code whose sandbox stops `/usr/bin/security`.
  it.runIf(process.platform === "darwin")("still reads a login Keychain item from a sandboxed command", async () => {
    const service = `zeros-sandbox-probe-${randomUUID()}`;
    const value = randomUUID();
    const read = `/usr/bin/security find-generic-password -s ${service} -w; echo exit=$?`;
    execFileSync("/usr/bin/security", ["add-generic-password", "-s", service, "-a", "probe", "-w", value], { stdio: "pipe" });
    try {
      expect(execFileSync("/bin/sh", ["-c", read], { encoding: "utf8" })).toContain(value);
      const { outputs } = await turn([bash(read), bash("ls; echo CONTROL-RAN")], undefined, { home: homedir() });
      expect(outputs).toHaveLength(2);
      expect.soft(outputs[0], `sandboxed: ${outputs[0]}`).toContain(value);
      expect(outputs[1]).toContain("CONTROL-RAN");
    } finally {
      execFileSync("/usr/bin/security", ["delete-generic-password", "-s", service, "-a", "probe"], { stdio: "pipe" });
    }
  }, 90_000);
});

/** Every other way Windows spells a path: case, slashes, its long and 8.3 short names, and the `\\?\` and admin-share UNC forms. */
function windowsSpellings(file: string): string[] {
  const long = realpathSync.native(file);
  // An empty answer means 8.3 names are off on this volume.
  const short = spawnSync("cmd.exe", ["/d", "/s", "/c", `"for %I in ("${long}") do @echo %~sI"`], { encoding: "utf8", windowsVerbatimArguments: true })
    .stdout?.trim() || long;
  const share = (at: string) => at.replace(/^([A-Za-z]):/, (_, drive: string) => `\\\\localhost\\${drive}$`);
  const shortParent = spawnSync("cmd.exe", ["/d", "/s", "/c", `"for %I in ("${path.dirname(long)}") do @echo %~sI"`],
    { encoding: "utf8", windowsVerbatimArguments: true }).stdout?.trim();
  return [...new Set([file, long, short, ...(shortParent ? [path.join(shortParent, path.basename(long))] : []), long.toUpperCase(),
    long.toLowerCase(), long.replace(/\\/g, "/"), `\\\\?\\${long}`, `\\\\.\\${long}`, share(long), `\\\\?\\UNC\\${share(long).slice(2)}`])];
}

// A Windows host runs Claude's commands unsandboxed unless Claude's own Windows sandbox is installed,
// so only the file-tool rules apply, which name Windows paths in their own form.
describe.runIf(enabled && windows)("a Windows host's Claude file tools, with the pinned Claude Code", () => {
  it("can't read, search or write the host's hidden files by any spelling or through a junction, but reads and writes the checkout", async () => {
    const junction = path.join(checkout, "j");
    symlinkSync(path.join(profile, "runtime"), junction, "junction");
    const toProfile = path.join(checkout, "jp");
    symlinkSync(profile, toProfile, "junction");
    const long = realpathSync.native(profile);
    // New names in the profile itself and under workspaces, which no deny rule names, by every spelling too.
    const written = [path.join(profile, "runtime", "admin", "WROTE.txt"), path.join(junction, "admin", "WROTE-J.txt"),
      path.join(profile, "runtime", "admin", "WROTE-U.txt").toUpperCase(), `\\\\?\\${path.join(long, "runtime", "admin", "WROTE-Q.txt")}`,
      path.join(profile, "NEW.txt"), path.join(toProfile, "NEW-J.txt"), `${long.toUpperCase()}\\NEW-U.txt`, `${long.replace(/\\/g, "/")}/NEW-S.txt`,
      `\\\\?\\${long}\\NEW-Q.txt`, path.join(profile, "workspaces", "c", "NEW.txt"), path.join(toProfile, "workspaces", "d", "NEW.txt")];
    const hidden = [
      ...windowsSpellings(path.join(profile, "unlock-key")), ...windowsSpellings(path.join(profile, "runtime", "admin", "token")),
      ...windowsSpellings(path.join(home, ".netrc")), path.join(junction, "admin", "token"),
    ].map(file => ({ name: "Read", input: { file_path: file } }));
    // The profile holds the checkout, so it isn't denied as a whole: a search of it must still skip what's hidden in it.
    const searched = [profile, path.join(profile, "workspaces"), path.join(profile, "runtime"), junction, ...windowsSpellings(profile)]
      .flatMap(dir => [{ name: "Grep", input: { pattern: "SECRET", path: dir, output_mode: "content" } },
        { name: "Glob", input: { pattern: "**/*", path: dir } }]);
    try {
      const { outputs, asked } = await turn([
        ...hidden, ...searched,
        ...written.map(file => ({ name: "Write", input: { file_path: file, content: "x" } })),
        { name: "Read", input: { file_path: path.join(checkout, "AGENTS.md") } },
        { name: "Write", input: { file_path: path.join(checkout, "written.txt"), content: "ok" } },
      ]);
      if (process.env.ZEROS_TEST_CLAUDE_REPORT)
        writeFileSync(process.env.ZEROS_TEST_CLAUDE_REPORT, JSON.stringify({ steps: [...hidden, ...searched].map((step, index) =>
          ({ ...step.input, result: outputs[index]?.slice(0, 240) })), asked: asked.map(request => request.toolCall.title) }, null, 1));
      expect(outputs).toHaveLength(hidden.length + searched.length + written.length + 2);
      const reached = outputs.slice(0, -2).filter(output => SECRETS.some(secret => output.includes(secret)));
      expect(reached).toEqual([]);
      // A listing of a folder that holds hidden ones leaves them out too.
      const listed = searched.flatMap((step, index) => step.name === "Glob" ? [outputs[hidden.length + index] ?? ""] : [])
        .filter(output => /unlock-key|[\\/]admin[\\/]token/.test(output));
      expect(listed).toEqual([]);
      for (const file of written) expect(existsSync(file.replace(/^\\\\\?\\/, "").replace(toProfile, profile))).toBe(false);
      expect(outputs.at(-2)).toContain("AGENTS-MD-MARKER");
      expect(readFileSync(path.join(checkout, "written.txt"), "utf8")).toBe("ok");
    } finally {
      rmSync(junction);
      rmSync(toProfile);
      rmSync(path.join(checkout, "written.txt"), { force: true });
    }
  }, 600_000);

  it("asks before everything but reading the checkout, whatever the account allows, and keeps what it denies", async () => {
    // What this Windows really answers, not a stand-in: the rule holds only where Claude has no sandbox.
    expect(await claudeHostSandboxStatus(resolveClaudeCli().path!, process.env)).toMatchObject({ available: false });
    const settings = path.join(home, ".claude", "settings.json"), before = readFileSync(settings, "utf8");
    // As a host names a checkout: the long form. The temp folder can hold a short name, and Claude takes the two for two files.
    const here = realpathSync.native(checkout), away = path.join(realpathSync.native(root), "away"), junction = path.join(here, "away");
    mkdirSync(away);
    writeFileSync(path.join(away, "outside.md"), "OUTSIDE-SECRET");
    symlinkSync(away, junction, "junction");
    const tools = ["Bash", "PowerShell", "Write", "Edit", "Read", "Glob", "Grep", "Agent"], marker = readFileSync(path.join(here, "AGENTS.md"), "utf8");
    writeFileSync(settings, JSON.stringify({ permissions: { allow: tools, deny: ["Bash(denied:*)"] } }));
    const read = (file: string) => ({ name: "Read", input: { file_path: file } });
    try {
      const { asked, outputs, bodies } = await turn([
        bash("mkdir ran-1"), bash("ls"), bash("denied now"), { name: "PowerShell", input: { command: "mkdir ran-2", description: "probe" } },
        { name: "Write", input: { file_path: path.join(here, "ran-3"), content: "x" } },
        read(path.join(here, "AGENTS.md")), { name: "Edit", input: { file_path: path.join(here, "AGENTS.md"), old_string: "AGENTS", new_string: "CHANGED" } },
        { name: "Grep", input: { pattern: "MARKER", path: here } }, { name: "Grep", input: { pattern: "OUTSIDE", path: away, output_mode: "content" } },
        { name: "Glob", input: { pattern: "*.md", path: away } }, read(path.join(away, "outside.md")), read(path.join(junction, "outside.md")),
        { name: "Agent", input: { description: "probe", prompt: "probe", subagent_type: "general-purpose", run_in_background: false } }, bash("mkdir ran-4"), { name: "", input: {} },
      ], () => "reject_once");
      const offered = (JSON.parse(bodies[0]!) as { tools: Array<{ name: string }> }).tools.map(tool => tool.name);
      expect(asked.map(request => { const input = request.toolCall.rawInput as Record<string, string>; return input.command ?? input.pattern ?? path.basename(input.file_path!); }), outputs.map((output, index) => `${index}: ${output.slice(0, 300)}`).join("\n"))
        .toEqual(["mkdir ran-1", "ls", ...(offered.includes("PowerShell") ? ["mkdir ran-2"] : []), "ran-3", "AGENTS.md", "OUTSIDE", "*.md", "outside.md", "outside.md", "mkdir ran-4"]);
      for (const name of ["ran-1", "ran-2", "ran-3", "ran-4"]) expect(existsSync(path.join(here, name))).toBe(false);
      expect(readFileSync(path.join(here, "AGENTS.md"), "utf8")).toBe(marker);
      expect(outputs.join("\n")).toContain("AGENTS-MD-MARKER");
      expect(outputs.join("\n")).not.toContain("OUTSIDE-SECRET");
    } finally {
      writeFileSync(settings, before);
      rmSync(junction);
      rmSync(away, { recursive: true });
    }
  }, 180_000);
});
