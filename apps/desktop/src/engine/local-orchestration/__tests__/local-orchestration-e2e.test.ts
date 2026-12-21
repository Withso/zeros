import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";

/**
 * Opt-in: ZEROS_TEST_LOCAL_E2E=1 serves the built engine in a disposable
 * sandbox and drives it over the loopback bridge a renderer uses. Both chats
 * run the pinned Claude Code through the real gateway and the `zeros_local`
 * provider tool, against a scripted loopback model. HOME and Claude's config
 * folder are empty and the API key is a placeholder, so no account,
 * credential or paid provider is involved, and a pass proves nothing about
 * one. ZEROS_TEST_LOCAL_E2E_EVIDENCE=<file> writes the checks as JSON.
 *
 * Turn grants stay in the agent's own processes. Shell steps print only a
 * fixed word or an error code, so no grant reaches a tool result, the
 * transcript, the model, a log or the evidence.
 */
const enabled = process.env.ZEROS_TEST_LOCAL_E2E === "1" && process.platform !== "win32";
const evidenceAt = process.env.ZEROS_TEST_LOCAL_E2E_EVIDENCE;
const ROOT = fileURLToPath(new URL("../../../../../../", import.meta.url));
const ENGINE = join(ROOT, "dist-engine", "cli.js");
const MODEL = "claude-haiku-4-5";
const TURN_MS = 120_000;

type Step = (result: any) => Promise<{ name: string; input: object } | null>;
type Bridge = Awaited<ReturnType<typeof connect>>;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/** The shape of a turn grant: 32 random bytes in base64url. */
const GRANT_SHAPE = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/;
const redact = (text: string) => text.replace(/[A-Za-z0-9_-]{32,}/g, "<redacted>");
const checks: Array<{ name: string; pass: boolean; detail?: string }> = [];
function check(name: string, pass: unknown, detail = "") {
  const safe = redact(detail);
  checks.push({ name, pass: !!pass, ...(safe ? { detail: safe } : {}) });
  expect.soft(!!pass, `${name}${safe ? ` (${safe})` : ""}`).toBe(true);
}

let sandbox = "";
let repo = "";
let dirs: Record<string, string> = {};
let model: http.Server | null = null;
let modelUrl = "";
let engine: { port: number; token: string; stop(): Promise<void> } | null = null;
let output = "";
let served = 0;
let grantShaped = 0;
let script: Step[] = [];
const markers = new Map<string, number>();
const held = new Set<http.ServerResponse>();
const asked: string[] = [];
const executions = new Map<string, string>();
const bridges = new Set<Bridge>();

function lastUserText(body: any): string {
  for (const message of [...body.messages].reverse()) {
    if (message.role !== "user") continue;
    const blocks: any[] = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
    const text = blocks.filter(block => block.type === "text").map(block => block.text).join("\n");
    if (text.trim()) return text;
  }
  return "";
}

function latestToolResult(body: any): unknown {
  const last = body.messages.at(-1);
  if (!last || !Array.isArray(last.content)) return null;
  const block = (last.content as any[]).find(item => item.type === "tool_result");
  if (!block) return null;
  const text: string = typeof block.content === "string" ? block.content
    : ((block.content ?? []) as any[]).filter(item => item.type === "text").map(item => item.text).join("");
  // Claude Code appends its own reminders after a tool's output.
  const result = text.split("\n\n<system-reminder>")[0]!;
  try { return JSON.parse(result); } catch { return result.trim(); }
}

function reply(res: http.ServerResponse, id: string, next: { name: string; input: object } | null, text: string) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const event = (type: string, fields: object = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  event("message_start", { message: { id, type: "message", role: "assistant", model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } });
  event("content_block_start", { index: 0, content_block: next ? { type: "tool_use", id: `toolu_${id}`, name: next.name, input: {} } : { type: "text", text: "" } });
  event("content_block_delta", { index: 0, delta: next ? { type: "input_json_delta", partial_json: JSON.stringify(next.input) } : { type: "text_delta", text } });
  event("content_block_stop", { index: 0 });
  event("message_delta", { delta: { stop_reason: next ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } });
  event("message_stop");
  res.end();
}

/** Requests that offer tools come from an agent's main loop: the caller's
 * consume the next scripted step, and the target answers each delivered
 * prompt once. The SLOW prompt is held open until its turn is stopped. */
async function answer(req: http.IncomingMessage, res: http.ServerResponse) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (req.method !== "POST" || !req.url?.startsWith("/v1/messages")) return void res.writeHead(404).end();
  const raw = Buffer.concat(chunks).toString();
  if (GRANT_SHAPE.test(raw)) grantShaped++;
  const body = JSON.parse(raw);
  const id = `msg_${++served}`;
  if (!body.tools?.length) return reply(res, id, null, "Local e2e");
  const prompt = lastUserText(body);
  // After an aborted turn Claude Code merges the next prompt into the same user message.
  const marker = [...prompt.matchAll(/E2E-TARGET-[A-Z0-9]+/g)].at(-1)?.[0];
  if (marker && !prompt.includes("E2E-CALLER")) {
    if (latestToolResult(body) === null) markers.set(marker, (markers.get(marker) ?? 0) + 1);
    if (marker !== "E2E-TARGET-SLOW") return reply(res, id, null, `RESULT-${marker}`);
    held.add(res);
    res.on("close", () => held.delete(res));
    return;
  }
  const step = script.shift();
  const next = step ? await step(latestToolResult(body)).catch((error: unknown) => {
    check("scripted caller step", false, error instanceof Error ? error.message : "failed");
    return null;
  }) : null;
  return reply(res, id, next, "CALLER-DONE");
}

const load = { name: "ToolSearch", input: { query: "select:mcp__zeros_local__CallWorkspaceTool", max_results: 5 } };
const tool = (operation: string, input: object = {}, requestId?: string) => ({
  name: "mcp__zeros_local__CallWorkspaceTool", input: { operation, input, ...(requestId ? { requestId } : {}) },
});
const shell = (command: string) => ({ name: "Bash", input: { command, description: "Check the Zeros Local CLI" } });
/** The agent's own CLI, with the grant only in its environment. */
const cliRead = (chat: string) => shell(`zeros local chat status ${chat} >/dev/null 2>&1 && echo CLI-READ-OK || echo CLI-READ-REFUSED`);
/** A process the agent leaves behind after a read of its own, which tries to
 * send once the turn has ended and records only the outcome. */
const LATE_PROBE = `sleep 8
out=$(zeros local message send "$1" --message "E2E-TARGET-LATE Should not arrive." --request-id late-1 --json 2>/dev/null)
if printf '%s' "$out" | grep -q '"ok":true'; then echo SENT
elif printf '%s' "$out" | grep -q '"code":"NO_CAPABILITY"' && printf '%s' "$out" | grep -q 'own turn is running'; then echo TURN-ENDED
else printf '%s' "$out" | grep -o '"code":"[A-Z_]*"' | head -n 1; fi > "$2"
`;
const leftover = (chat: string, probe: string, file: string) => shell(
  `zeros local chat status ${chat} >/dev/null 2>&1 && printf CLI-READ-OK || printf CLI-READ-REFUSED; ` +
  `nohup sh ${probe} ${chat} ${file} >/dev/null 2>&1 & echo " STARTED"`,
);

const freePort = () => new Promise<number>((resolve, reject) => {
  const server = net.createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const { port } = server.address() as net.AddressInfo;
    server.close(() => resolve(port));
  });
});

async function startEngine() {
  const port = await freePort();
  let token: string | null = null;
  let exited = false;
  // Its own process group, so teardown also ends Claude Code and leftovers.
  const child: ChildProcess = spawn(process.execPath, [ENGINE, "serve", "--port", String(port), "--port-start", String(port), "--port-span", "1", "--root", repo], {
    cwd: ROOT, detached: true, stdio: ["ignore", "pipe", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dirs.home, TMPDIR: dirs.tmp, CLAUDE_CONFIG_DIR: dirs["home/.claude"],
      ANTHROPIC_BASE_URL: modelUrl, ANTHROPIC_API_KEY: "offline", ANTHROPIC_MODEL: MODEL,
      DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      ZEROS_PARENT_PID: "", ZEROS_DEV: "0", ZEROS_DATA_DIR: dirs.data, ZEROS_WORKSPACES_DIR: dirs.workspaces,
      ZEROS_USER_SETTINGS_DIR: dirs.settings, ZEROS_CONTROL_FD: "3", ZEROS_REQUIRE_ACCOUNT: "0",
      ZEROS_PTY_HOST_RUNTIME: process.execPath, ZEROS_WATCH_HOST_SCRIPT: join(ROOT, "apps/desktop/src/engine/git/watch-host.cjs"),
    },
  });
  const signal = (name: NodeJS.Signals) => { try { process.kill(-child.pid!, name); } catch { /* already gone */ } };
  const stop = async () => {
    signal("SIGTERM");
    for (let i = 0; i < 100 && !exited; i++) await sleep(100);
    signal("SIGKILL");
  };
  engine = { port, token: "", stop };
  child.stdout!.on("data", chunk => { output += chunk; });
  child.stderr!.on("data", chunk => { output += chunk; });
  child.on("exit", () => { exited = true; });
  let control = "";
  const pipe = child.stdio[3] as NodeJS.ReadableStream;
  pipe.setEncoding("utf8");
  pipe.on("data", chunk => {
    control += chunk;
    for (let at = control.indexOf("\n"); at >= 0; at = control.indexOf("\n")) {
      const line = control.slice(0, at);
      control = control.slice(at + 1);
      try {
        const message = JSON.parse(line);
        if (message?.type === "engine.localAuthority" && /^[a-f0-9]{64}$/.test(message.token)) token = message.token;
      } catch { /* other control messages */ }
    }
  });
  const deadline = Date.now() + 60_000;
  while (!token && !exited && Date.now() < deadline) await sleep(100);
  if (!token) throw new Error("The engine never published its loopback authority.");
  engine.token = token;
  // The authority can arrive before the bridge accepts connections.
  while (!(await fetch(`http://127.0.0.1:${port}/health`).then(r => r.ok, () => false))) {
    if (exited || Date.now() > deadline) throw new Error("The engine never became healthy.");
    await sleep(100);
  }
}

/** One renderer-shaped bridge connection. Permission cards are answered
 * Allow once, as a person at the chat would. */
async function connect() {
  const ws = new WebSocket(`ws://127.0.0.1:${engine!.port}/ws?token=${encodeURIComponent(engine!.token)}`);
  const waiters = new Set<{ match(message: any): boolean; resolve(message: any): void; timer: NodeJS.Timeout }>();
  const send = (fields: object) => {
    const id = randomUUID();
    ws.send(JSON.stringify({ source: "browser", ...fields, id, timestamp: Date.now() }));
    return id;
  };
  const wait = (match: (message: any) => boolean, ms = TURN_MS, what = "a reply") => new Promise<any>((resolve, reject) => {
    const waiter = { match, resolve, timer: setTimeout(() => { waiters.delete(waiter); reject(new Error(`Timed out waiting for ${what}.`)); }, ms) };
    waiters.add(waiter);
  });
  ws.on("message", data => {
    const message = JSON.parse(data.toString());
    if (message.type === "AGENT_SESSION_UPDATE" && message.chatId && message.executionId) executions.set(message.chatId, message.executionId);
    if (message.type === "ENGINE_READY") send({ type: "CONNECTED", capabilities: [], protocolVersion: 3 });
    if (message.type === "AGENT_PERMISSION_REQUEST") {
      asked.push(String(message.request?.toolCall?.title ?? "unknown"));
      const option = message.request.options.find((choice: any) => choice.kind === "allow_once") ?? message.request.options[0];
      send({ type: "AGENT_PERMISSION_RESPONSE", permissionId: message.permissionId, ...(message.chatId ? { chatId: message.chatId } : {}),
        response: { outcome: { outcome: "selected", optionId: option.optionId } } });
    }
    for (const waiter of [...waiters]) {
      if (!waiter.match(message)) continue;
      waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    }
  });
  const ready = wait(message => message.type === "ENGINE_READY", 15_000, "ENGINE_READY");
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.on("error", () => reject(new Error("The bridge connection failed.")));
  });
  await ready;
  const request = async (op: string, params: object) => {
    const id = send({ type: "WORKSPACE_REQUEST", op, params });
    const response = await wait(message => message.requestId === id && /^WORKSPACE_(RESPONSE|ERROR)$/.test(message.type), 60_000, op);
    if (response.type === "WORKSPACE_ERROR") throw new Error(`${op} failed.`);
    return response.result;
  };
  const bridge = {
    send, wait, request,
    close: () => {
      bridges.delete(bridge);
      for (const waiter of waiters) clearTimeout(waiter.timer);
      waiters.clear();
      ws.terminate();
    },
  };
  bridges.add(bridge);
  return bridge;
}

async function openSession(bridge: Bridge, chat: string, folder: string, workspaceId: string): Promise<string> {
  const id = bridge.send({ type: "AGENT_NEW_SESSION", agentId: "claude", chatId: chat, cwd: folder, workspaceId, env: {} });
  const created = await bridge.wait(message => message.requestId === id, 60_000, "AGENT_NEW_SESSION");
  if (created.type !== "AGENT_SESSION_CREATED") throw new Error(`The caller's session did not start: ${created.type}`);
  return created.session.executionId;
}

async function turn(bridge: Bridge, executionId: string, text: string, steps: Step[]) {
  script = [...steps];
  const turnId = `user-${randomUUID()}`;
  bridge.send({ type: "AGENT_PROMPT", agentId: "claude", sessionId: executionId, executionId,
    prompt: [{ type: "text", text }], userMessageId: turnId, promptId: turnId, startedAt: Date.now() });
  const end = await bridge.wait(message => message.executionId === executionId && /^AGENT_PROMPT_(COMPLETE|FAILED)$/.test(message.type), TURN_MS, "the caller's turn");
  return { end: String(end.type), unused: script.length };
}

const ok = (value: any) => !!value && typeof value === "object" && value.ok === true;
const code = (value: any): string => value && typeof value === "object" && value.ok === false ? String(value.error?.code) : "";
const sameReceipt = (value: any, sent: any) => ok(value) && !!sent?.data?.messageId && value.data.messageId === sent.data.messageId;

describe.runIf(enabled)("Local-to-Local orchestration through the served engine and pinned Claude Code", () => {
  beforeAll(async () => {
    if (!process.env.ZEROS_TEST_LOCAL_E2E_NO_BUILD || !existsSync(ENGINE)) execFileSync("pnpm", ["-s", "build:engine"], { cwd: ROOT, stdio: "pipe" });
    sandbox = realpathSync(mkdtempSync(join(tmpdir(), "zeros-local-e2e-")));
    dirs = Object.fromEntries(["home", "home/.claude", "data", "workspaces", "settings", "tmp"].map(dir => [dir, join(sandbox, dir)]));
    for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
    repo = join(sandbox, "repo");
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=e2e@example.test", "-c", "user.name=e2e", ...args], { encoding: "utf8" });
    git("init", "-q", "-b", "main", repo);
    writeFileSync(join(repo, "README.md"), "Local orchestration e2e\n");
    git("-C", repo, "add", ".");
    git("-C", repo, "commit", "-q", "-m", "init");
    const server = http.createServer((req, res) => void answer(req, res));
    model = server;
    server.listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    modelUrl = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  }, 120_000);

  afterAll(async () => {
    for (const bridge of [...bridges]) bridge.close();
    await engine?.stop();
    for (const res of held) res.destroy();
    model?.closeAllConnections();
    model?.close();
    const [, cli, source] = output.match(/claude CLI: (\S+) \(source=([a-z]+)\)/) ?? [];
    let version: string | null = null;
    try { version = cli ? execFileSync(cli, ["--version"], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: dirs.home } }).trim() : null; }
    catch { /* reported as unknown */ }
    if (evidenceAt) writeFileSync(evidenceAt, `${JSON.stringify({
      provider: "Claude Code against a scripted loopback model; no account, credential or paid provider",
      claude: { version, source: source ?? null }, platform: `${process.platform}-${process.arch}`, node: process.version,
      passed: checks.filter(c => c.pass).length, failed: checks.filter(c => !c.pass).length, checks,
      targetDeliveries: Object.fromEntries(markers),
    }, null, 2)}\n`);
    if (sandbox) rmSync(sandbox, { recursive: true, force: true });
  }, 30_000);

  it("discovers, creates, prompts, reads, stops, reconnects and replays without a second dispatch", async () => {
    await startEngine();
    let bridge = await connect();
    const created = await bridge.request("workspace.create", { repoRoot: repo, repoSlug: "local-e2e", baseBranch: "main" });
    check("creates a disposable Local workspace through the bridge", existsSync(created.path), created.workspaceId);
    const caller = `chat-${Date.now().toString(36)}-e2e0c411`;
    const now = Date.now();
    await bridge.request("chats.upsert", { chat: {
      id: caller, folder: created.path, agentId: "claude", agentName: "Claude Code", model: MODEL, effort: "low",
      permissionMode: "default", lastModeId: null, prePlanModeId: null, fast: false, additionalDirectories: [], title: "Caller",
      createdAt: now, updatedAt: now, sessionId: null, pinned: false, archived: false, sourceChatId: null, kind: null,
    } });
    let execution = await openSession(bridge, caller, created.path, created.workspaceId);
    const lateProbe = join(dirs.tmp, "late.sh");
    const lateFile = join(dirs.tmp, "late.out");
    writeFileSync(lateProbe, LATE_PROBE);
    let workspaceId: string | null = null;
    let target = "";
    const results: Record<string, any> = {};

    const first = await turn(bridge, execution, "E2E-CALLER-1 Coordinate a second Local session.", [
      async () => load,
      async () => tool("workspace.list"),
      async listed => {
        results.list = listed;
        workspaceId = listed?.data?.items?.find((row: any) => row.workspaceId === created.workspaceId)?.workspaceId ?? null;
        return tool("session.create", { workspaceId, agent: "claude", name: "Target", text: "E2E-TARGET-ONE Read the README." }, "create-1");
      },
      async made => {
        results.create = made;
        target = made?.data?.sessionId ?? "";
        return tool("session.wait", { sessionId: target, timeoutMs: 25_000 });
      },
      async waited => { results.wait = waited; return tool("message.list", { sessionId: target }); },
      async messages => { results.messages = messages; return tool("message.send", { sessionId: target, text: "E2E-TARGET-TWO Follow up." }, "send-1"); },
      async sent => { results.send = sent; return tool("session.wait", { sessionId: target, timeoutMs: 25_000 }); },
      async () => tool("message.send", { sessionId: target, text: "E2E-TARGET-TWO Follow up." }, "send-1"),
      async replay => { results.replay = replay; return tool("message.send", { sessionId: target, text: "Something else" }, "send-1"); },
      async conflict => { results.conflict = conflict; return tool("message.send", { sessionId: target, text: "E2E-TARGET-SLOW Take your time." }, "send-slow"); },
      async () => {
        for (let i = 0; i < 100 && !held.size; i++) await sleep(100);
        results.heldBeforeCancel = held.size;
        return tool("session.cancel", { sessionId: target });
      },
      async cancelled => { results.cancel = cancelled; return leftover(target, lateProbe, lateFile); },
      async started => { results.leftover = started; return null; },
    ]);
    check("the caller's real Claude turn completes", first.end === "AGENT_PROMPT_COMPLETE" && first.unused === 0, `${first.end}, ${first.unused} steps unused`);
    check("discovers the workspace through the provider tool", ok(results.list) && workspaceId === created.workspaceId);
    check("creates a target session with its first prompt", ok(results.create) && !!target, target || code(results.create));
    check("the target's first turn finishes", ok(results.wait) && results.wait.data.state === "idle" && !results.wait.data.timedOut, String(results.wait?.data?.state));
    check("reads the target's result", ok(results.messages) && results.messages.data.items.some((m: any) => m.text.includes("RESULT-E2E-TARGET-ONE")));
    check("delivers a prompt to the target session", ok(results.send) && ["new_turn", "starting", "delivered"].includes(results.send.data.delivery), String(results.send?.data?.delivery ?? code(results.send)));
    check("replays a duplicate request without a second delivery", sameReceipt(results.replay, results.send));
    check("refuses a reused request id with other content", code(results.conflict) === "REQUEST_CONFLICT", code(results.conflict));
    check("stops a running target turn", ok(results.cancel) && results.heldBeforeCancel > 0 && results.cancel.data.outcome === "stopped", `${results.cancel?.data?.outcome ?? code(results.cancel)}, held=${results.heldBeforeCancel}`);
    for (let i = 0; i < 50 && held.size; i++) await sleep(100);
    check("the stopped turn's model request is abandoned", held.size === 0);
    check("the agent's own CLI reads during its turn and leaves a process behind", results.leftover === "CLI-READ-OK STARTED", String(results.leftover));
    const delivered = Object.fromEntries(markers);
    check("each prompt reached the target model exactly once", delivered["E2E-TARGET-ONE"] === 1 && delivered["E2E-TARGET-TWO"] === 1 && delivered["E2E-TARGET-SLOW"] === 1, JSON.stringify(delivered));

    // Access ends with the caller's turn, though its execution and grant remain.
    let late = "";
    for (let i = 0; i < 300 && !late; i++) {
      await sleep(100);
      late = existsSync(lateFile) ? readFileSync(lateFile, "utf8").trim() : "";
    }
    await sleep(2_000);
    check("refuses the leftover process's send after the caller's turn ended", late === "TURN-ENDED", late || "no result");
    check("no dispatch after access ended", !markers.has("E2E-TARGET-LATE"), JSON.stringify(Object.fromEntries(markers)));

    bridge.close();
    bridge = await connect();
    const stopped = executions.get(target) ?? "";
    bridge.send({ type: "AGENT_CANCEL", agentId: "claude", sessionId: stopped, executionId: stopped, chatId: target });
    await sleep(1_000);
    const second = await turn(bridge, execution, "E2E-CALLER-2 Retry after reconnecting.", [
      async () => load,
      async () => tool("message.send", { sessionId: target, text: "E2E-TARGET-STOPPED Keep going." }, "after-stop"),
      async refused => { results.afterStop = refused; return tool("message.send", { sessionId: target, text: "E2E-TARGET-TWO Follow up." }, "send-1"); },
      async replay => { results.reconnectReplay = replay; return null; },
    ]);
    check("a reconnected bridge runs the caller's next turn", second.end === "AGENT_PROMPT_COMPLETE", second.end);
    check("refuses a prompt to a session the person stopped", code(results.afterStop) === "STOPPED_BY_USER", code(results.afterStop));
    check("replays the earlier request after reconnecting", sameReceipt(results.reconnectReplay, results.send));

    bridge.close();
    await engine!.stop();
    await startEngine();
    bridge = await connect();
    execution = await openSession(bridge, caller, created.path, created.workspaceId);
    const third = await turn(bridge, execution, "E2E-CALLER-3 Retry after a restart.", [
      async () => load,
      async () => tool("message.send", { sessionId: target, text: "E2E-TARGET-TWO Follow up." }, "send-1"),
      async replay => { results.restartReplay = replay; return cliRead(target); },
      async read => { results.cliAfterRestart = read; return null; },
    ]);
    check("the restarted engine runs the caller's turn", third.end === "AGENT_PROMPT_COMPLETE", third.end);
    check("replays the durable receipt after a restart", sameReceipt(results.restartReplay, results.send));
    check("the new execution's own CLI reads", results.cliAfterRestart === "CLI-READ-OK", String(results.cliAfterRestart));
    await sleep(2_000);
    const final = Object.fromEntries(markers);
    check("no prompt was delivered twice, late or after the person's Stop", final["E2E-TARGET-TWO"] === 1 && !final["E2E-TARGET-LATE"] && !final["E2E-TARGET-STOPPED"], JSON.stringify(final));
    check("asked a person only for the CLI shell steps", asked.length > 0 && asked.every(title => /bash|zeros local|shell/i.test(title)), JSON.stringify(asked));
    check("no grant-shaped value reached the model or the engine log", grantShaped === 0 && !GRANT_SHAPE.test(output), `${grantShaped} model requests`);
    bridge.close();
    expect(checks.filter(c => !c.pass), redact(output.slice(-4_000))).toEqual([]);
  }, 600_000);
});
