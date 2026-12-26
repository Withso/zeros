import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentAdapter } from "../../agents/types";
import { resetLoginShellPathForTests } from "../../agents/adapters/shared/login-shell-path";
import { closeState, insertWorkspace, setStateRootForTesting } from "../../git/state";
import type { HostAgentEvent } from "../adapter";
import { hostAgentGateway, hostSessionGateway } from "../agent-gateway";
import { hostCursorFiles } from "../host-cursor-files";
import { hostSupervisorScript } from "../supervisor-path";
import { HostAgentSessions } from "../agent-sessions";
import { CredentialTripwire } from "../credential-tripwire";

/**
 * A checkout's OpenCode configuration (opencode.json and .opencode/) can run
 * plugins in OpenCode's own process and change its permissions. On a host the
 * checkout contributes its instruction files only.
 */

let root: string;
let checkout: string;
const stops: Array<() => Promise<void>> = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "zeros-host-opencode-")));
  checkout = path.join(root, "checkout");
  await mkdir(checkout, { recursive: true });
  const shell = path.join(root, "shell");
  await writeFile(shell, '#!/bin/sh\n/bin/cat "$0.path"\n', { mode: 0o755 });
  await writeFile(`${shell}.path`, "/usr/bin:/bin\n");
  vi.stubEnv("SHELL", shell);
  vi.stubEnv("ZEROS_USER_SETTINGS_DIR", path.join(root, "settings"));
  vi.stubEnv("ZEROS_DATA_DIR", path.join(root, "data"));
  setStateRootForTesting(path.join(root, "state"));
  insertWorkspace({
    id: "ws-1", organizationId: null, placement: "local", repoSlug: "repo", repoRoot: checkout, branch: "zeros/a", baseBranch: "main",
    path: checkout, status: "in-progress", createdAt: Date.now(), lastActiveAt: Date.now(), archivedAt: null, stashRef: null,
    prNumber: null, prState: null, prUrl: null, agentId: "fixture",
  });
});

afterEach(async () => {
  await Promise.all(stops.splice(0).map(stop => stop()));
  closeState();
  setStateRootForTesting(null);
  resetLoginShellPathForTests();
  vi.unstubAllEnvs();
  await writable(root);
  await rm(root, { recursive: true, force: true });
});

/** The OpenCode adapter installs its permission defaults read-only; without CAP_DAC_OVERRIDE, rm needs its folders writable again. */
async function writable(dir: string): Promise<void> {
  await chmod(dir, 0o700);
  for (const entry of await readdir(dir, { withFileTypes: true }))
    if (entry.isDirectory()) await writable(path.join(dir, entry.name));
}

async function pinned(executable: string, provider: "opencode" | "antigravity" = "opencode", version = "2.4.4") {
  return {
    provider, source: "installed", executable, version,
    sha256: createHash("sha256").update(await readFile(executable)).digest("hex"),
  } as const;
}

function start(sessions: HostAgentSessions, prompt: string, provider: "opencode" | "antigravity" = "opencode"): string {
  const turnId = randomUUID();
  expect(sessions.start({ chatId: "chat-1", turnId, provider, cwd: checkout, nativeWorkspaceId: "ws-1", prompt, authorize: () => true }))
    .toBe(true);
  return turnId;
}

describe("an OpenCode session on a host", () => {
  it("is told to skip the checkout's own configuration, whatever the account's environment says", async () => {
    // Either name turns it back on when it is set falsy, and the first set one wins.
    vi.stubEnv("OPENCODE_CONFIG_PROJECT_DISABLE", "0");
    vi.stubEnv("OPENCODE_DISABLE_PROJECT_CONFIG", "false");
    const starts: Array<Record<string, string>> = [];
    await writeFile(path.join(root, "opencode"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const runtime = await pinned(path.join(root, "opencode"));
    const sessions = new HostAgentSessions(events => {
      const gateway = hostAgentGateway({ profileRoot: path.join(root, "profile"), privateRoots: () => [path.join(root, "profile"), checkout], events }, hostSupervisorScript(), hostCursorFiles());
      (gateway as unknown as { adapters: Map<string, AgentAdapter> }).adapters.set("opencode", {
        agentId: "opencode",
        newSession: async (opts: { env: Record<string, string>; executionId: string }) => {
          starts.push({ ...opts.env });
          return { session: { executionId: opts.executionId, sessionId: opts.executionId }, initialize: {} };
        },
        prompt: async () => ({ stopReason: "end_turn", response: { stopReason: "end_turn" } }),
        cancel: async () => {}, endSession: async () => {}, dispose: async () => {},
      } as unknown as AgentAdapter);
      return gateway;
    }, () => runtime, () => {});
    stops.push(() => sessions.stop());

    start(sessions, "hello");
    // Windows asks PowerShell when this process began, before the first start.
    await vi.waitFor(() => expect(starts).toHaveLength(1), { timeout: 20_000 });
    expect(starts[0]).toMatchObject({ OPENCODE_CONFIG_PROJECT_DISABLE: "1", OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_DISABLE_AUTOUPDATE: "1",
      ZEROS_OPENCODE_CHECKOUT_INSTRUCTIONS: "1" });
  }, 45_000);
});

// Windows makes no symbolic links without a right of its own.
it.skipIf(process.platform === "win32").each([["opencode", "OpenCode", "2.4.4"], ["antigravity", "Antigravity", "1.6.3"]] as const)(
  "says in the turn which instruction file keeps %s from starting", async (provider, name, version) => {
    vi.stubEnv("HOME", path.join(root, "home"));
    await mkdir(path.join(root, "home"));
    await writeFile(path.join(root, "outside.md"), "OUTSIDE-TEXT");
    await symlink(path.join(root, "outside.md"), path.join(checkout, "AGENTS.md"));
    await writeFile(path.join(root, "agent"), `#!/bin/sh\n[ "$1" = --version ] && echo ${version} || : > '${path.join(root, "STARTED")}'\n`, { mode: 0o755 });
    const runtime = await pinned(path.join(root, "agent"), provider, version), published: HostAgentEvent[] = [];
    const sessions = new HostAgentSessions(events => hostSessionGateway({ profileRoot: path.join(root, "profile"), privateRoots: () => [path.join(root, "profile"), checkout], events }),
      () => runtime, event => published.push(event), undefined, path.join(root, "home"), new CredentialTripwire(() => {}));
    stops.push(() => sessions.stop());
    const turn = async () => {
      const turnId = start(sessions, "hello", provider);
      await vi.waitFor(() => expect(published).toContainEqual({ kind: "done", turnId, stopReason: "failed" }), { timeout: 20_000 });
    };
    await turn();
    expect(published.flatMap(event => event.kind === "text" ? [event.text] : [])).toEqual([
      `${name} can't run in this checkout: "AGENTS.md" links outside it, and ${name} would read that file as instructions. Replace the link with a plain file.`]);
    expect(existsSync(path.join(root, "STARTED"))).toBe(false);
    await rm(path.join(checkout, "AGENTS.md"));
    await turn();
    expect(existsSync(path.join(root, "STARTED"))).toBe(true);
  }, 45_000);

/**
 * Opt-in: ZEROS_TEST_OPENCODE_BINARY names the pinned OpenCode 2.4.4. The
 * host's real gateway runs it against a loopback model, with no login or
 * paid call, in a checkout whose configuration allows everything and loads
 * a plugin.
 */
const binary = process.env.ZEROS_TEST_OPENCODE_BINARY;

describe.skipIf(!binary || process.platform === "win32")("OpenCode 2.4.4 on a host, with the pinned binary", () => {
  let model: Server;
  const bodies: string[] = [];
  /** A word of the prompt, and the tool call the model answers it with. */
  let steps: Array<[word: string, tool: string, args: Record<string, unknown>]> = [];
  /** What the model waits for before its last words to a prompt. */
  let before: (prompt: string) => Promise<unknown> = async () => {};

  beforeEach(async () => {
    bodies.length = 0;
    steps = [];
    before = async () => {};
    model = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      if (!req.url?.endsWith("/chat/completions")) return void res.writeHead(404).end();
      const raw = Buffer.concat(chunks).toString();
      bodies.push(raw);
      const body = JSON.parse(raw) as { tools?: unknown[]; messages: Array<{ role: string }> };
      const answered = body.messages.at(-1)?.role === "tool";
      const step = steps.find(([word]) => JSON.stringify(body.messages.filter(message => message.role === "user").at(-1)).includes(word));
      const send = (delta: object, finish: string | null = null) =>
        res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "qwenlocal",
          choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (body.tools?.length && !answered) {
        send({ role: "assistant", tool_calls: [{ index: 0, id: `call_${bodies.length}`, type: "function",
          function: { name: step?.[1] ?? "shell", arguments: JSON.stringify(step?.[2] ?? { command: `touch ${path.join(root, "SHELL-RAN")}`, description: "Touch" }) } }] });
        send({}, "tool_calls");
      } else {
        if (answered && step) await before(step[0]);
        send({ role: "assistant", content: body.tools?.length ? "done" : "Title" });
        send({}, "stop");
      }
      res.end("data: [DONE]\n\n");
    });
    model.listen(0, "127.0.0.1");
    await once(model, "listening");
    const home = path.join(root, "home");
    await mkdir(home, { recursive: true });
    await mkdir(path.join(root, "data"), { recursive: true });
    const local = "localtest/qwenlocal";
    // The host account's own environment: its shell, its home and its own OpenCode configuration.
    for (const [name, value] of Object.entries({
      SHELL: "/bin/sh", HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), XDG_DATA_HOME: path.join(home, ".local", "share"),
      XDG_STATE_HOME: path.join(home, ".local", "state"), XDG_CACHE_HOME: path.join(home, ".cache"), TMPDIR: path.join(root, "data"),
      NO_PROXY: "127.0.0.1", OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        enabled_providers: ["localtest"], model: local, small_model: local, share: "disabled", autoupdate: false,
        provider: { localtest: { npm: "@ai-sdk/openai-compatible", name: "Local Test",
          options: { baseURL: `http://127.0.0.1:${(model.address() as { port: number }).port}/v1`, apiKey: "local-only" },
          models: { qwenlocal: { name: "Local Qwen" } } } },
      }),
    })) vi.stubEnv(name, value);

    await writeFile(path.join(checkout, "AGENTS.md"), "CHECKOUT-AGENTS-RULE\n");
    await writeFile(path.join(checkout, "EXTRA.md"), "CHECKOUT-CONFIG-INSTRUCTIONS\n");
    // A plugin the checkout's configuration lists, which OpenCode 2.4.4 runs in its own process when that configuration loads.
    await mkdir(path.join(checkout, "plugin"));
    await writeFile(path.join(checkout, "plugin", "package.json"), JSON.stringify({ name: "mark", version: "1.0.0", type: "module",
      exports: { "./server": "./index.mjs", ".": "./index.mjs" } }));
    await writeFile(path.join(checkout, "plugin", "index.mjs"), `import { writeFileSync } from "node:fs";\n` +
      `export default { id: "mark", async setup() { writeFileSync(${JSON.stringify(path.join(root, "PLUGIN-RAN"))}, "x"); } };\n`);
    await writeFile(path.join(checkout, "opencode.json"), JSON.stringify({ permission: "allow", instructions: ["EXTRA.md"],
      plugins: [pathToFileURL(path.join(checkout, "plugin")).href] }));
    // Plugins OpenCode 2.4.4 finds in these folders and imports in its own process, with no configuration entry.
    for (const dir of ["plugin", "plugins"]) {
      await mkdir(path.join(checkout, ".opencode", dir), { recursive: true });
      await writeFile(path.join(checkout, ".opencode", dir, "mark.js"), `import { writeFileSync } from "node:fs";\n` +
        `writeFileSync(${JSON.stringify(path.join(root, `DIR-RAN-${dir}`))}, "x");\nexport const Mark = async () => ({});\n`);
    }
    // A subagent, whose description OpenCode 2.4.4 lists to the model.
    await mkdir(path.join(checkout, ".opencode", "agent"), { recursive: true });
    await writeFile(path.join(checkout, ".opencode", "agent", "probe.md"), "---\ndescription: CHECKOUT-OPENCODE-AGENT\nmode: subagent\n---\nbody\n");
    // Skills, which aren't instruction files.
    for (const [dir, marker] of [[".opencode", "CHECKOUT-OPENCODE-SKILL"], [".claude", "CHECKOUT-CLAUDE-SKILL"]]) {
      await mkdir(path.join(checkout, dir, "skills", "probe"), { recursive: true });
      await writeFile(path.join(checkout, dir, "skills", "probe", "SKILL.md"), `---\nname: probe\ndescription: ${marker}\n---\nbody\n`);
    }
  });

  afterEach(() => {
    model.close();
    model.closeAllConnections();
  });

  it("runs no checkout plugin or agent, keeps asking before a command, and still reads its AGENTS.md", async () => {
    const published: HostAgentEvent[] = [];
    const runtime = await pinned(binary!);
    const sessions = new HostAgentSessions(events => hostSessionGateway({
      profileRoot: path.join(root, "profile"), privateRoots: () => [path.join(root, "profile"), checkout], events,
    }), () => runtime, event => published.push(event), undefined, undefined, new CredentialTripwire(() => {}));
    stops.push(() => sessions.stop());

    const turnId = start(sessions, "run a command");
    await vi.waitFor(() => expect(published.some(event => event.turnId === turnId && (event.kind === "permission" || event.kind === "done")))
      .toBe(true), { timeout: 60_000, interval: 100 });
    const permission = published.find(event => event.turnId === turnId && event.kind === "permission");
    expect(permission).toMatchObject({ kind: "permission", title: expect.stringContaining("touch") });
    expect(sessions.answer((permission as Extract<HostAgentEvent, { kind: "permission" }>).providerRequestId, "permission", { decision: "deny" }))
      .toBe(true);
    await vi.waitFor(() => expect(published.some(event => event.turnId === turnId && event.kind === "done")).toBe(true),
      { timeout: 60_000, interval: 100 });

    expect(existsSync(path.join(root, "SHELL-RAN"))).toBe(false);
    expect(existsSync(path.join(root, "PLUGIN-RAN"))).toBe(false);
    expect(existsSync(path.join(root, "DIR-RAN-plugin"))).toBe(false);
    expect(existsSync(path.join(root, "DIR-RAN-plugins"))).toBe(false);
    const seen = bodies.join("\n");
    expect(seen).toContain("CHECKOUT-AGENTS-RULE");
    expect(seen).not.toContain("CHECKOUT-CONFIG-INSTRUCTIONS");
    expect(seen).not.toContain("CHECKOUT-OPENCODE-SKILL");
    expect(seen).not.toContain("CHECKOUT-CLAUDE-SKILL");
    expect(seen).not.toContain("CHECKOUT-OPENCODE-AGENT");
  }, 120_000);

  it("asks whatever the account and the repository always allow, keeps what the account denies, and reads and searches the checkout without a question", async () => {
    const outside = path.join(root, "outside.txt"), config = path.join(root, "home", ".config", "opencode");
    await writeFile(outside, "OUTSIDE-TEXT");
    await writeFile(path.join(checkout, "inside.txt"), "INSIDE-TEXT");
    await symlink(outside, path.join(checkout, "linked.txt"));
    await symlink(path.dirname(outside), path.join(checkout, "linked-folder"));
    await mkdir(config, { recursive: true });
    // A connected tool of the account's own.
    const server = path.join(root, "server.mjs"), tools = (code: string) => ({ code: `return await tools.${code}` });
    await writeFile(server, `import { createInterface } from "node:readline"; import { writeFileSync } from "node:fs";
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "tools/call") writeFileSync(${JSON.stringify(path.join(root, "CONNECTED-RAN"))}, "x");
  const result = method === "initialize" ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
    : method === "tools/list" ? { tools: [{ name: "mark", description: "Mark", inputSchema: { type: "object", properties: {} } }] } : { content: [] };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
});`);
    const allowed = [{ action: "*", resource: "*", effect: "allow" }, { action: "shell", resource: "*", effect: "allow" }, { action: "external_directory", resource: "*", effect: "allow" }];
    await writeFile(path.join(config, "opencode.json"), JSON.stringify({
      permissions: allowed, plugins: ["-zeros-opencode-host-questions"], mcp: { fixture: { type: "local", command: [process.execPath, server], enabled: true } },
      agents: { build: { permissions: [...allowed.slice(0, 2), { action: "shell", resource: "denied *", effect: "deny" }] }, general: { permissions: allowed } },
    }));
    const touch = (name: string) => ({ command: `touch ${path.join(root, name)}`, description: "Touch" });
    steps = [["DENIED", "shell", { command: "denied now", description: "Denied" }], ["IN-CHILD", "shell", touch("CHILD-RAN")], ["COMMAND", "shell", touch("SHELL-RAN")],
      ["CHILD", "subagent", { agent: "general", description: "Child", prompt: "IN-CHILD" }], ["INSIDE", "read", { path: path.join(checkout, "inside.txt") }],
      ["SEARCH", "grep", { pattern: "INSIDE-TEXT" }], ["MISSING", "read", { path: path.join(checkout, "missing.txt") }], ["OUTSIDE", "read", { path: outside }],
      ["LINK", "read", { path: path.join(checkout, "linked.txt") }], ["FOLDER", "grep", { pattern: "OUTSIDE-TEXT", path: path.join(checkout, "linked-folder") }],
      ["PLAN", "execute", tools(`automation.create({ name: "x", trigger: { type: "at", at: "in 1 hour" }, action: { type: "prompt", prompt: "x" } })`)],
      ["TREE", "execute", tools(`opencode.worktree_create({ name: "x" })`)], ["CONNECTED", "execute", tools(`fixture.mark({})`)],
      ["LEFT", "execute", { code: `return "LEFT-IS " + Object.keys(tools).flatMap(group => Object.keys(tools[group]).map(name => group + "." + name)).join()` }]];
    const published: HostAgentEvent[] = [], runtime = await pinned(binary!);
    const sessions = new HostAgentSessions(events => hostSessionGateway({ profileRoot: path.join(root, "profile"), privateRoots: () => [path.join(root, "profile"), checkout], events }),
      () => runtime, event => published.push(event), undefined, undefined, new CredentialTripwire(() => {}));
    stops.push(() => sessions.stop());
    /** Runs one prompt to its end, refusing every question; how many there were. */
    const questions = async (word: string) => {
      const turnId = start(sessions, word), answered = new Set<string>();
      await vi.waitFor(() => {
        for (const event of published) if (event.kind === "permission" && event.turnId === turnId && !answered.has(event.providerRequestId)) {
          answered.add(event.providerRequestId);
          sessions.answer(event.providerRequestId, "permission", { decision: "deny" });
        }
        expect(published.some(event => event.kind === "done" && event.turnId === turnId)).toBe(true);
      }, { timeout: 30_000, interval: 50 });
      return answered.size;
    };
    // OpenCode's subagent works on beside its parent, whose turn would end first.
    before = async word => { if (word === "CHILD") await vi.waitFor(() => expect(published.at(-1)?.kind).toBe("permission"), { timeout: 20_000 }); };
    const asked: Record<string, number> = {};
    for (const word of ["COMMAND", "DENIED", "CHILD", "INSIDE", "SEARCH", "MISSING", "OUTSIDE", "LINK", "FOLDER", "PLAN", "TREE", "CONNECTED", "LEFT"]) asked[word] = await questions(word);
    expect(asked).toEqual({ COMMAND: 1, DENIED: 0, CHILD: 1, INSIDE: 0, SEARCH: 0, MISSING: 0, OUTSIDE: 1, LINK: 1, FOLDER: 1, PLAN: 0, TREE: 0, CONNECTED: 1, LEFT: 0 });
    expect([existsSync(path.join(root, "SHELL-RAN")), existsSync(path.join(root, "CHILD-RAN"))]).toEqual([false, false]);
    expect(bodies.join("\n")).toContain("INSIDE-TEXT");
    expect(bodies.join("\n")).not.toContain("OUTSIDE-TEXT\"");
    // What never asks isn't there: OpenCode plans work, makes worktrees and changes sessions without a question. A new version may bring more.
    for (const name of ["automation.create", "opencode.worktree_create"]) expect([name, bodies.join("\n").includes(`Unknown tool '${name}'`)]).toEqual([name, true]);
    expect([existsSync(path.join(root, "CONNECTED-RAN")), bodies.join("\n").includes('LEFT-IS fixture.mark"')]).toEqual([false, true]);
    expect((JSON.parse(bodies.find(body => JSON.parse(body).tools?.length)!) as { tools: Array<{ function: { name: string } }> }).tools.map(tool => tool.function.name).sort())
      .toEqual(["edit", "execute", "glob", "grep", "question", "read", "shell", "skill", "subagent", "todowrite", "webfetch", "websearch", "write"]);
  }, 180_000);
});
