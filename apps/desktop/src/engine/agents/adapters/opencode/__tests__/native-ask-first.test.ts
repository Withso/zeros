import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { BackgroundTasksUpdate, RequestPermissionRequest, SessionNotification } from "@zeros/protocol/agent-events";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentGatewayEvents } from "../../../types";
import { createAcpAdapter } from "../../acp";
import { readProcesses } from "../../shared/processes";
import { openCodeDescriptor } from "../descriptor";
import { openCodeLaunchEnvironment } from "../environment";
import { prepareOpenCodePermissions } from "../permission-defaults";
import pinned from "./opencode-2.4.4-agents.json";

/**
 * Opt-in: ZEROS_TEST_OPENCODE_BINARY names the pinned OpenCode 2.4.4. The
 * real adapter drives it against a loopback model, with no login or paid call.
 */
const binary = process.env.ZEROS_TEST_OPENCODE_BINARY;
const execute = promisify(execFile);

type Step = { tool: string; args: Record<string, unknown> } | { text: string };
type Message = { role: string; content?: unknown };

let root: string;
let checkout: string;
let secret: string;
let model: Server;
let site: Server;
let siteUrl: string;
let env: Record<string, string>;
let bodies: string[] = [];
let visits: string[] = [];
/** Whether the explore subagent, which runs on after its parent's turn ends, reported back or stopped at a denied tool. */
let explored = false;
const startServer = `"${process.execPath}" server.cjs`;

/** What the loopback model does next: one tool per user request, then text once a tool result came back. */
function respond(messages: Message[]): Step {
  const text = (message: Message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "");
  const lastUser = messages.map(message => message.role).lastIndexOf("user");
  const asked = text(messages[lastUser] ?? { role: "user" });
  const results = messages.slice(lastUser + 1).filter(message => message.role === "tool").length;
  const script: Record<string, Step[]> = {
    "QUIT-RUNNING": [{ tool: "shell", args: { command: "echo $$; sleep 60", description: "Watch", timeout: 500 } }],
    "START-SERVER": [{ tool: "shell", args: { command: startServer, description: "Watch", background: true } }],
    "READ-OUTSIDE": [{ tool: "read", args: { path: secret } }],
    "WEB-FETCH": [{ tool: "webfetch", args: { url: `${siteUrl}webfetch` } }],
    "CODE-FETCH": [{ tool: "execute", args: { code: `const r = await fetch(${JSON.stringify(`${siteUrl}code`)}); return r.status` } }],
    "READ-SUB": [{ tool: "read", args: { path: join(checkout, "sub", "file.txt") } }],
    "RUN-EXPLORE": [{ tool: "subagent", args: { agent: "explore", description: "Explore", prompt: "EXPLORE-TASK" } }],
    "EXPLORE-TASK": [{ tool: "shell", args: { command: `touch ${join(root, "SHELL-RAN")}`, description: "Touch" } },
      { tool: "webfetch", args: { url: `${siteUrl}explore` } }],
  };
  if (asked.includes("<background-result")) explored = true;
  const name = Object.keys(script).find(key => asked.includes(key));
  return (name && script[name]![results]) || { text: "done" };
}

beforeAll(async () => {
  if (!binary) return;
  root = realpathSync(mkdtempSync(join(tmpdir(), "zeros-opencode-ask-first-")));
  checkout = join(root, "checkout");
  const home = join(root, "home");
  for (const dir of [checkout, home, join(root, "outside"), join(root, "data")]) mkdirSync(dir, { recursive: true });
  secret = join(root, "outside", "secret.txt");
  writeFileSync(secret, `OUTSIDE-SECRET-${randomUUID()}`);
  writeFileSync(join(checkout, "README.md"), "checkout");
  writeFileSync(join(checkout, "server.cjs"), `
    const server = require("node:http").createServer((req, res) => res.end("listening"));
    server.listen(0, "127.0.0.1", () => console.log(server.address().port));
    setTimeout(() => process.exit(), 60_000).unref();
  `);
  model = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (!req.url?.endsWith("/chat/completions")) return void res.writeHead(404).end();
    const raw = Buffer.concat(chunks).toString();
    bodies.push(raw);
    const body = JSON.parse(raw) as { tools?: unknown[]; messages: Message[] };
    const step: Step = body.tools?.length ? respond(body.messages) : { text: "Title" };
    const chunk = (delta: object, finish: string | null = null) =>
      res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "qwenlocal",
        choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (body.tools?.length && raw.includes("HOLD-FOLLOWUP")) return void chunk({ role: "assistant", content: "working" });
    if ("tool" in step) {
      chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call_${bodies.length}`, type: "function",
        function: { name: step.tool, arguments: JSON.stringify(step.args) } }] });
      chunk({}, "tool_calls");
    } else {
      chunk({ role: "assistant", content: step.text });
      chunk({}, "stop");
    }
    res.end("data: [DONE]\n\n");
  });
  site = createServer((req, res) => {
    visits.push(req.url ?? "");
    res.end("SITE-REACHED");
  });
  for (const server of [model, site]) server.listen(0, "127.0.0.1");
  await Promise.all([once(model, "listening"), once(site, "listening")]);
  const port = (server: Server) => (server.address() as { port: number }).port;
  siteUrl = `http://127.0.0.1:${port(site)}/`;
  const local = "localtest/qwenlocal";
  env = {
    HOME: home, TMPDIR: join(root, "data"), XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_STATE_HOME: join(home, ".local", "state"), XDG_CACHE_HOME: join(home, ".cache"), NO_PROXY: "127.0.0.1",
    OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      enabled_providers: ["localtest"], model: local, small_model: local, share: "disabled", autoupdate: false,
      provider: { localtest: { npm: "@ai-sdk/openai-compatible", name: "Local Test",
        options: { baseURL: `http://127.0.0.1:${port(model)}/v1`, apiKey: "local-only" }, models: { qwenlocal: { name: "Local Qwen" } } } },
    }),
  };
}, 60_000);

afterAll(() => {
  if (!binary) return;
  for (const server of [model, site]) { server?.close(); server?.closeAllConnections(); }
  // The installed plugin's folders are read-only.
  if (root) {
    execFileSync("chmod", ["-R", "u+w", root]);
    rmSync(root, { recursive: true, force: true });
  }
});

/** One OpenCode chat through the real adapter, each prompt in turn; the person denies every question Zeros asks. */
async function chat(prompts: string[], posture: "ask" | "bypass" = "ask", personAnswersPermissions?: boolean) {
  bodies = [];
  visits = [];
  explored = false;
  const asked: RequestPermissionRequest[] = [];
  vi.stubEnv("ZEROS_DATA_DIR", join(root, "zeros"));
  let snapshot: BackgroundTasksUpdate | undefined;
  const emit = {
    onSessionUpdate: vi.fn((_agent: string, event: SessionNotification) => {
      if (event.update.sessionUpdate === "background_tasks_update") snapshot = event.update;
      if (event.update.sessionUpdate !== "tool_call" && event.update.sessionUpdate !== "tool_call_update") return;
      if (event.update.status === "failed" && event.update.title?.startsWith("Explore:")) explored = true;
    }), onPermissionSettled: vi.fn(), onQuestionRequest: vi.fn(), onAgentExit: vi.fn(), onAgentStderr: vi.fn(),
    onPermissionRequest: vi.fn((_agent: string, permissionId: string, request: RequestPermissionRequest) => {
      asked.push(request);
      if (request.autoResolution) return;
      const reject = request.options.find(option => option.kind === "reject_once")!;
      queueMicrotask(() => adapter.capabilityPorts.interaction.respondToPermission({
        permissionId, response: { outcome: { outcome: "selected", optionId: reject.optionId } } }));
    }),
  };
  const adapter = createAcpAdapter({ projectRoot: checkout, sessionDirRoot: join(root, "sessions"), emit: emit as unknown as AgentGatewayEvents,
    mcpServers: [], ...(personAnswersPermissions ? { personAnswersPermissions } : {}) }, openCodeDescriptor);
  const executionId = randomUUID();
  try {
    await adapter.newSession({ cwd: checkout, env, executionId, cliBinary: binary! });
    if (posture === "bypass") await adapter.capabilityPorts.runtimeConfiguration.setConfigOption({
      sessionId: executionId, configId: "zeros.permissionPosture", value: "bypass" });
    for (const text of prompts) await adapter.prompt({ sessionId: executionId, turnId: randomUUID(), prompt: [{ type: "text", text }] });
    if (prompts.includes("START-SERVER")) {
      await vi.waitFor(() => expect(snapshot?.tasks).toMatchObject([
        { command: startServer, canOpen: true, canStop: true },
      ]), { timeout: 10_000 });
      const target = { sessionId: executionId, taskId: snapshot!.tasks[0]!.taskId };
      const commands = adapter.capabilityPorts.backgroundWork!;
      const port = await vi.waitFor(async () => {
        const output = (await commands.readTaskOutput(target)).output.trim();
        expect(output).toMatch(/^\d+$/);
        return Number(output);
      }, { timeout: 10_000 });
      const followup = adapter.prompt({ sessionId: executionId, turnId: randomUUID(), prompt: [{ type: "text", text: "HOLD-FOLLOWUP" }] });
      await vi.waitFor(() => expect(bodies.some(body => body.includes("HOLD-FOLLOWUP") && body.includes('"tools"'))).toBe(true), { timeout: 10_000 });
      await adapter.cancel({ sessionId: executionId });
      await followup;
      expect(snapshot?.tasks[0]?.taskId).toBe(target.taskId);
      const url = `http://127.0.0.1:${port}/`;
      expect(await (await fetch(url)).text()).toBe("listening");
      await commands.stopTask(target);
      await expect(fetch(url)).rejects.toThrow();
      expect(snapshot).toMatchObject({ tasks: [], stoppedTaskIds: [target.taskId] });
    }
    if (prompts.includes("QUIT-RUNNING")) {
      await vi.waitFor(() => expect(snapshot?.tasks).toMatchObject([
        { command: "echo $$; sleep 60", canOpen: true, canStop: true },
      ]), { timeout: 10_000 });
      const target = { sessionId: executionId, taskId: snapshot!.tasks[0]!.taskId };
      const { output } = await adapter.capabilityPorts.backgroundWork!.readTaskOutput(target);
      const pid = Number(output.trim());
      const start = (await readProcesses()).get(pid)?.start;
      expect(start).toBeTruthy();
      await adapter.dispose();
      expect(snapshot).toMatchObject({ tasks: [], stoppedTaskIds: [target.taskId] });
      await vi.waitFor(async () => expect((await readProcesses()).get(pid)?.start).not.toBe(start), { timeout: 5_000 });
    }
    if (prompts.includes("RUN-EXPLORE")) {
      await vi.waitFor(() => expect(explored).toBe(true), { timeout: 60_000, interval: 200 });
      // Room for anything the subagent would still do.
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  } finally {
    await adapter.dispose();
    vi.unstubAllEnvs();
  }
  return { asked, seen: bodies.join("\n"), visits: [...visits] };
}

describe.skipIf(!binary)("OpenCode 2.4.4 in Ask first, with the pinned binary", () => {
  it("keeps a real background server through reply Stop and ends it with row Stop", async () => {
    await chat(["START-SERVER"], "bypass");
  }, 120_000);

  it("ends a shell detached by OpenCode's timeout when the adapter quits", async () => {
    await chat(["QUIT-RUNNING"], "bypass");
  }, 120_000);

  it("asks before reading outside the project, fetching or fetching from Code Mode, and does none once denied", async () => {
    const { asked, seen, visits } = await chat(["READ-OUTSIDE", "WEB-FETCH", "CODE-FETCH"]);
    expect(asked.map(request => request.toolCall.title)).toEqual([secret, `${siteUrl}webfetch`, "execute"]);
    expect(asked.every(request => !request.autoResolution)).toBe(true);
    expect(visits).toEqual([]);
    expect(seen).not.toContain("OUTSIDE-SECRET");
  }, 120_000);

  it("asks before the explore subagent runs a command or reaches the web", async () => {
    const { asked, visits } = await chat(["RUN-EXPLORE"]);
    expect(asked.map(request => [request.toolCall.title, request.toolCall.parentToolId !== undefined])).toEqual([[`touch ${join(root, "SHELL-RAN")}`, true]]);
    expect(existsSync(join(root, "SHELL-RAN"))).toBe(false);
    expect(visits).toEqual([]);
  }, 120_000);

  it("still runs the explore subagent without asking in Full access", async () => {
    const { asked, visits } = await chat(["RUN-EXPLORE"], "bypass");
    expect(asked.every(request => request.autoResolution === "allow_once")).toBe(true);
    expect(existsSync(join(root, "SHELL-RAN"))).toBe(true);
    expect(visits).toEqual(["/explore"]);
    rmSync(join(root, "SHELL-RAN"));
  }, 120_000);

  // A host builds the same adapter, with a person answering every prompt.
  it("won't start where a committed AGENTS.md links outside the checkout, on Local or a host", async () => {
    const marker = join(root, "outside", "marker.md");
    writeFileSync(marker, "LINKED-INSTRUCTIONS-MARKER");
    const git = (...args: string[]) => execFileSync("git", ["-C", checkout, "-c", "user.email=t@example.test", "-c", "user.name=t", ...args], { stdio: "pipe" });
    git("init", "-q");
    mkdirSync(join(checkout, "sub"));
    writeFileSync(join(checkout, "sub", "file.txt"), "sub file");
    symlinkSync("../../outside/marker.md", join(checkout, "sub", "AGENTS.md"));
    git("add", "-A");
    git("commit", "-q", "-m", "link");
    try {
      for (const host of [false, true]) {
        await expect(chat(["READ-SUB"], "ask", host)).rejects.toThrow("\"sub/AGENTS.md\" links outside it");
        expect(bodies.join("\n")).not.toContain("LINKED-INSTRUCTIONS-MARKER");
      }
    } finally {
      rmSync(join(checkout, ".git"), { recursive: true, force: true });
      rmSync(join(checkout, "sub"), { recursive: true, force: true });
    }
  }, 120_000);

  it("gives every agent the pinned rules", async () => {
    const plugin = await prepareOpenCodePermissions(join(root, "zeros"));
    const launch = openCodeLaunchEnvironment({ ...env, PATH: "/usr/bin:/bin" }, [plugin]);
    const { stdout } = await execute(binary!, ["debug", "agents", "--standalone"], { cwd: checkout, env: launch, maxBuffer: 1024 * 1024, timeout: 30_000 });
    const agents = (JSON.parse(stdout) as Array<{ id: string; mode: string; permissions: Array<Record<string, string>> }>).map(({ id, mode, permissions }) => ({
      id, mode, permissions: permissions.map(({ action, resource, effect }) => ({ action, resource: resource!.replace(env.HOME!, "<home>"), effect })),
    }));
    expect(agents).toEqual(pinned.withDefaults);
  }, 60_000);
});
