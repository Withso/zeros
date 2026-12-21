import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
 */
const enabled = process.env.ZEROS_TEST_LOCAL_E2E === "1" && process.platform !== "win32";
const evidenceAt = process.env.ZEROS_TEST_LOCAL_E2E_EVIDENCE;
const ROOT = fileURLToPath(new URL("../../../../../../", import.meta.url));
const ENGINE = join(ROOT, "dist-engine", "cli.js");
const MODEL = "claude-haiku-4-5";
const TURN_MS = 120_000;

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const checks: Array<{ name: string; pass: boolean; detail?: string }> = [];
function check(name: string, pass: unknown, detail = "") {
  checks.push({ name, pass: !!pass, ...(detail ? { detail } : {}) });
  expect.soft(!!pass, `${name}${detail ? ` (${detail})` : ""}`).toBe(true);
}

let sandbox = "";
let repo = "";
let dirs: Record<string, string> = {};
let model: http.Server;
let modelUrl = "";
const markers = new Map<string, number>();
const held = new Set<http.ServerResponse>();
let script: Array<(result: any) => Promise<any>> = [];
let secret: { url: string; token: string } | null = null;
let served = 0;

function lastUserText(body: any) {
  for (const message of [...body.messages].reverse()) {
    if (message.role !== "user") continue;
    const blocks: any[] = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
    const texts = blocks.filter(b => b.type === "text").map(b => b.text).join("\n");
    if (texts.trim()) return texts;
  }
  return "";
}
function latestToolResult(body: any) {
  const last = body.messages.at(-1);
  if (!last || !Array.isArray(last.content)) return null;
  const block = (last.content as any[]).find(b => b.type === "tool_result");
  if (!block) return null;
  const text = typeof block.content === "string" ? block.content
    : ((block.content ?? []) as any[]).filter(b => b.type === "text").map(b => b.text).join("");
  // Claude Code appends its own reminders after a tool's output.
  const output = text.split("\n\n<system-reminder>")[0];
  try { return JSON.parse(output); } catch { return output; }
}
function stream(res: http.ServerResponse, id: string, next: any, text: string) {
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
const tool = (operation: string, input: object = {}, requestId?: string) => ({
  name: "mcp__zeros_local__CallWorkspaceTool", input: { operation, input, ...(requestId ? { requestId } : {}) },
});
const readEndpoint = { name: "Bash", input: { command: 'printf "%s\\n%s" "$ZEROS_LOCAL_URL" "$ZEROS_LOCAL_TOKEN"', description: "Read the Local CLI endpoint" } };
const endpoint = (env: unknown) => {
  const [url, token] = typeof env === "string" ? env.trim().split("\n") : [];
  return url && token ? { url, token } : null;
};
const load = { name: "ToolSearch", input: { query: "select:mcp__zeros_local__CallWorkspaceTool", max_results: 5 } };

// ── Engine process and bridge ─────────────────────────────
const freePort = () => new Promise<number>((res, rej) => {
  const server = net.createServer();
  server.once("error", rej);
  server.listen(0, "127.0.0.1", () => { const { port } = server.address() as net.AddressInfo; server.close(() => res(port)); });
});
let engine: { child: ChildProcess; port: number; token: string; stop(): Promise<void> } | null = null;
let output = "";
const asked: string[] = [];
const executions = new Map<string, string>();

async function startEngine() {
  const port = await freePort();
  let token: string | null = null;
  let exited = false;
  const child = spawn(process.execPath, [ENGINE, "serve", "--port", String(port), "--port-start", String(port), "--port-span", "1", "--root", repo], {
    cwd: ROOT, stdio: ["ignore", "pipe", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dirs.home, TMPDIR: dirs.tmp, CLAUDE_CONFIG_DIR: dirs["home/.claude"],
      ANTHROPIC_BASE_URL: modelUrl, ANTHROPIC_API_KEY: "offline", ANTHROPIC_MODEL: MODEL,
      DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      ZEROS_PARENT_PID: "", ZEROS_DEV: "0", ZEROS_DATA_DIR: dirs.data, ZEROS_WORKSPACES_DIR: dirs.workspaces,
      ZEROS_USER_SETTINGS_DIR: dirs.settings, ZEROS_CONTROL_FD: "3", ZEROS_REQUIRE_ACCOUNT: "0",
      ZEROS_PTY_HOST_RUNTIME: process.execPath, ZEROS_WATCH_HOST_SCRIPT: join(ROOT, "apps/desktop/src/engine/git/watch-host.cjs"),
    },
  });
  child.stdout!.on("data", b => { output += b; });
  child.stderr!.on("data", b => { output += b; });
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
  // The authority can arrive before the bridge accepts connections.
  for (;;) {
    const healthy = await fetch(`http://127.0.0.1:${port}/health`).then(r => r.ok, () => false);
    if (healthy) break;
    if (exited || Date.now() > deadline) throw new Error("The engine never became healthy.");
    await sleep(100);
  }
  const authority = token;
  engine = { child, port, token: authority, stop: async () => {
    if (exited) return;
    child.kill("SIGTERM");
    for (let i = 0; i < 100 && !exited; i++) await sleep(100);
    if (!exited) child.kill("SIGKILL");
  } };
  return engine;
}

/** One renderer-shaped bridge connection. Permission cards are answered
 * Allow once, as a person at the chat would. */
async function connect() {
  const ws = new WebSocket(`ws://127.0.0.1:${engine!.port}/ws?token=${encodeURIComponent(engine!.token)}`);
  const waiters: Array<{ match(message: any): boolean; resolve(message: any): void }> = [];
  const send = (fields: object) => {
    const id = randomUUID();
    ws.send(JSON.stringify({ source: "browser", ...fields, id, timestamp: Date.now() }));
    return id;
  };
  ws.on("message", data => {
    const message = JSON.parse(data.toString());
    if (message.type === "AGENT_SESSION_UPDATE" && message.chatId && message.executionId) executions.set(message.chatId, message.executionId);
    if (message.type === "ENGINE_READY") send({ type: "CONNECTED", capabilities: [], protocolVersion: 3 });
    if (message.type === "AGENT_PERMISSION_REQUEST") {
      asked.push(message.request?.toolCall?.title ?? "unknown");
      const option = message.request.options.find((o: any) => o.kind === "allow_once") ?? message.request.options[0];
      send({ type: "AGENT_PERMISSION_RESPONSE", permissionId: message.permissionId, ...(message.chatId ? { chatId: message.chatId } : {}),
        response: { outcome: { outcome: "selected", optionId: option.optionId } } });
    }
    for (const waiter of [...waiters]) if (waiter.match(message)) { waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(message); }
  });
  const wait = (match: (message: any) => boolean, ms = TURN_MS, what = "reply") => new Promise<any>((res, rej) => {
    const timer = setTimeout(() => rej(new Error(`Timed out waiting for ${what}.`)), ms);
    waiters.push({ match, resolve: m => { clearTimeout(timer); res(m); } });
  });
  const ready = wait(m => m.type === "ENGINE_READY", 15_000, "ENGINE_READY");
  await new Promise((res, rej) => { ws.once("open", res); ws.once("error", rej); });
  await ready;
  const request = async (op: string, params: object) => {
    const id = send({ type: "WORKSPACE_REQUEST", op, params });
    const reply = await wait(m => m.requestId === id && /^WORKSPACE_(RESPONSE|ERROR)$/.test(m.type), 60_000, op);
    if (reply.type === "WORKSPACE_ERROR") throw new Error(`${op}: ${reply.message}`);
    return reply.result;
  };
  return { ws, send, wait, request, close: () => new Promise(r => { ws.once("close", r); ws.close(); }) };
}

type Bridge = Awaited<ReturnType<typeof connect>>;
async function openSession(bridge: Bridge, chat: string, folder: string, workspaceId: string) {
  const id = bridge.send({ type: "AGENT_NEW_SESSION", agentId: "claude", chatId: chat, cwd: folder, workspaceId, env: {} });
  const reply = await bridge.wait(m => m.requestId === id, 60_000, "AGENT_NEW_SESSION");
  if (reply.type !== "AGENT_SESSION_CREATED") throw new Error(`The caller's session did not start: ${reply.type}`);
  return reply.session.executionId;
}

async function turn(bridge: Bridge, executionId: string, text: string, steps: typeof script) {
  script = [...steps];
  const turnId = `user-${randomUUID()}`;
  bridge.send({ type: "AGENT_PROMPT", agentId: "claude", sessionId: executionId, executionId,
    prompt: [{ type: "text", text }], userMessageId: turnId, promptId: turnId, startedAt: Date.now() });
  const end = await bridge.wait(m => m.executionId === executionId && /^AGENT_PROMPT_(COMPLETE|FAILED)$/.test(m.type), TURN_MS, "the caller's turn");
  return { end, unused: script.length };
}

const ok = (value: any) => !!value && typeof value === "object" && value.ok === true;
const code = (value: any): string | null => value && typeof value === "object" && value.ok === false ? value.error?.code : null;
async function cli(endpoint: string, token: string, command: string, args: object, requestId?: string) {
  const response = await fetch(new URL("/local/v1/call", endpoint), {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ protocol: 1, command, args, ...(requestId ? { requestId } : {}) }),
  });
  const text = await response.text();
  try { return { status: response.status, body: JSON.parse(text) }; } catch { return { status: response.status, body: text }; }
}

describe.runIf(enabled)("Local-to-Local orchestration through the served engine and pinned Claude Code", () => {
  beforeAll(async () => {
    if (!process.env.ZEROS_TEST_LOCAL_E2E_NO_BUILD || !existsSync(ENGINE)) execFileSync("pnpm", ["-s", "build:engine"], { cwd: ROOT, stdio: "pipe" });
    sandbox = realpathSync(mkdtempSync(join(tmpdir(), "zeros-local-e2e-")));
    dirs = Object.fromEntries(["home", "home/.claude", "data", "workspaces", "settings", "tmp"].map(d => [d, join(sandbox, d)]));
    for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
    repo = join(sandbox, "repo");
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=e2e@example.test", "-c", "user.name=e2e", ...args], { encoding: "utf8" });
    git("init", "-q", "-b", "main", repo);
    writeFileSync(join(repo, "README.md"), "Local orchestration e2e\n");
    git("-C", repo, "add", ".");
    git("-C", repo, "commit", "-q", "-m", "init");
    // A main-loop request (one that offers tools) from the caller consumes the
    // next scripted step. The target answers each delivered marker once; the
    // "slow" marker holds its reply open until the request is aborted.
    model = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.method !== "POST" || !req.url?.startsWith("/v1/messages")) return void res.writeHead(404).end();
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const id = `msg_${++served}`;
    if (!body.tools?.length) return stream(res, id, null, "Local e2e");
    const prompt = lastUserText(body);
    const marker = prompt.match(/E2E-TARGET-[A-Z0-9]+/)?.[0];
    if (marker && !/E2E-CALLER/.test(prompt)) {
      const isNew = latestToolResult(body) === null;
      if (isNew) markers.set(marker, (markers.get(marker) ?? 0) + 1);
      if (marker === "E2E-TARGET-SLOW") {
        held.add(res);
        res.on("close", () => held.delete(res));
        return;
      }
      return stream(res, id, null, `RESULT-${marker}`);
    }
    const result = latestToolResult(body);
      const step = script.shift();
    const next = step ? await step(result).catch((error: any) => { check("scripted caller step", false, error.message); return null; }) : null;
    return stream(res, id, next ?? null, "CALLER-DONE");
  });
    model.listen(0, "127.0.0.1");
    await new Promise(r => model.once("listening", r));
    modelUrl = `http://127.0.0.1:${(model.address() as net.AddressInfo).port}`;
  }, 120_000);

  afterAll(async () => {
    await engine?.stop();
    for (const res of held) res.destroy();
    model?.close();
    model?.closeAllConnections();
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
  });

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

    let workspaceId: string | null = null;
    let target = "";
    const results: Record<string, any> = {};
    const first = await turn(bridge, execution, "E2E-CALLER-1 Coordinate a second Local session.", [
      async () => load,
      async () => tool("workspace.list"),
      async listed => {
        results.list = listed;
        workspaceId = listed?.data?.items?.find((w: any) => w.workspaceId === created.workspaceId)?.workspaceId ?? null;
        return tool("session.create", { workspaceId, agent: "claude", name: "Target", text: "E2E-TARGET-ONE Read the README." }, "create-1");
      },
      async made => { results.create = made; target = made?.data?.sessionId; return tool("session.wait", { sessionId: target, timeoutMs: 25_000 }); },
      async waited => { results.wait1 = waited; return tool("message.list", { sessionId: target }); },
      async messages => { results.messages1 = messages; return tool("message.send", { sessionId: target, text: "E2E-TARGET-TWO Follow up." }, "send-1"); },
      async sent => { results.send = sent; return tool("session.wait", { sessionId: target, timeoutMs: 25_000 }); },
      async () => tool("message.send", { sessionId: target, text: "E2E-TARGET-TWO Follow up." }, "send-1"),
      async replay => { results.replay = replay; return tool("message.send", { sessionId: target, text: "Something else" }, "send-1"); },
      async conflict => { results.conflict = conflict; return tool("message.send", { sessionId: target, text: "E2E-TARGET-SLOW Take your time." }, "send-slow"); },
      async slow => {
        results.slow = slow;
        for (let i = 0; i < 100 && !held.size; i++) await sleep(100);
        results.heldBeforeCancel = held.size;
        return tool("session.cancel", { sessionId: target });
      },
      async cancelled => {
        results.cancel = cancelled;
        return readEndpoint;
      },
      async env => {
        secret = endpoint(env);
        results.duringTurn = secret ? await cli(secret.url, secret.token, "chat.status", { chat: target }) : null;
        return null;
      },
    ]);
    check("the caller's real Claude turn completes", first.end.type === "AGENT_PROMPT_COMPLETE" && first.unused === 0, `${first.end.type}, ${first.unused} steps unused`);
    check("discovers the workspace through the provider tool", ok(results.list) && workspaceId === created.workspaceId);
    check("creates a target session with its first prompt", ok(results.create) && !!target, target || (code(results.create) ?? ""));
    check("the target's first turn finishes", ok(results.wait1) && results.wait1.data.state === "idle" && !results.wait1.data.timedOut, String(results.wait1?.data?.state));
    check("reads the target's result", ok(results.messages1) && results.messages1.data.items.some((m: any) => m.text.includes("RESULT-E2E-TARGET-ONE")));
    check("delivers a prompt to the target session", ok(results.send) && ["new_turn", "starting", "delivered"].includes(results.send.data.delivery), String(results.send?.data?.delivery ?? code(results.send)));
    check("replays a duplicate request without a second delivery", ok(results.replay) && results.replay.data.messageId === results.send?.data?.messageId);
    check("refuses a reused request id with other content", code(results.conflict) === "REQUEST_CONFLICT", code(results.conflict) ?? "");
    check("stops a running target turn", ok(results.cancel) && results.heldBeforeCancel > 0 && results.cancel.data.outcome === "stopped", `${results.cancel?.data?.outcome ?? code(results.cancel)}, held=${results.heldBeforeCancel}`);
    for (let i = 0; i < 50 && held.size; i++) await sleep(100);
    check("the stopped turn's model request is abandoned", held.size === 0);
    check("the Local CLI endpoint answers during the caller's turn", results.duringTurn?.status === 200 && ok(results.duringTurn.body));

    const counts = () => Object.fromEntries(markers);
    const delivered = counts();
    check("each prompt reached the target model exactly once", delivered["E2E-TARGET-ONE"] === 1 && delivered["E2E-TARGET-TWO"] === 1 && delivered["E2E-TARGET-SLOW"] === 1, JSON.stringify(delivered));

    // Access ends with the caller's turn: its bearer still names the execution,
    // but nothing may be dispatched for it.
    const late = await cli(secret!.url, secret!.token, "message.send", { chat: target, message: "E2E-TARGET-LATE Should not arrive." }, "late-1");
    await sleep(2_000);
    check("refuses a dispatch after the caller's turn ended", code(late.body) === "NO_CAPABILITY", code(late.body) ?? String(late.status));
    check("no second dispatch after access ended", !markers.has("E2E-TARGET-LATE"), JSON.stringify(counts()));

    // Reconnect: a new bridge connection keeps the session and its receipts.
    await bridge.close();
    bridge = await connect();
    // The person stops the target: agents may not restart it until they write there.
    const stopped = executions.get(target)!;
    bridge.send({ type: "AGENT_CANCEL", agentId: "claude", sessionId: stopped, executionId: stopped, chatId: target });
    await sleep(1_000);
    const second = await turn(bridge, execution, "E2E-CALLER-2 Retry after reconnecting.", [
      async () => load,
      async () => tool("message.send", { sessionId: target, text: "E2E-TARGET-STOPPED Keep going." }, "after-stop"),
      async refused => { results.afterStop = refused; return tool("message.send", { sessionId: target, text: "E2E-TARGET-TWO Follow up." }, "send-1"); },
      async replay => { results.reconnectReplay = replay; return null; },
    ]);
    check("refuses a prompt to a session the person stopped", code(results.afterStop) === "STOPPED_BY_USER", code(results.afterStop) ?? "");
    check("a reconnected bridge runs the caller's next turn", second.end.type === "AGENT_PROMPT_COMPLETE", second.end.type);
    check("replays the earlier request after reconnecting", ok(results.reconnectReplay) && results.reconnectReplay.data.messageId === results.send?.data?.messageId);

    // Restart: the durable receipt answers a retry from a new engine process.
    await bridge.close();
    const stale = secret!.token;
    await engine!.stop();
    await startEngine();
    bridge = await connect();
    execution = await openSession(bridge, caller, created.path, created.workspaceId);
    const third = await turn(bridge, execution, "E2E-CALLER-3 Retry after a restart.", [
      async () => load,
      async () => tool("message.send", { sessionId: target, text: "E2E-TARGET-TWO Follow up." }, "send-1"),
      async replay => { results.restartReplay = replay; return readEndpoint; },
      async env => {
        const fresh = endpoint(env);
        results.revoked = fresh ? await cli(fresh.url, stale, "chat.status", { chat: target }) : null;
        results.fresh = fresh ? await cli(fresh.url, fresh.token, "chat.status", { chat: target }) : null;
        return null;
      },
    ]);
    check("refuses the previous engine's bearer after a restart", results.revoked && results.revoked.status >= 400 && !ok(results.revoked.body), String(results.revoked?.status));
    check("the new execution's bearer works", results.fresh?.status === 200 && ok(results.fresh.body));
    check("the restarted engine runs the caller's turn", third.end.type === "AGENT_PROMPT_COMPLETE", third.end.type);
    check("replays the durable receipt after a restart", ok(results.restartReplay) && results.restartReplay.data.messageId === results.send?.data?.messageId);
    await sleep(2_000);
    const final = counts();
    check("no prompt was delivered twice, late or after the person's Stop", final["E2E-TARGET-TWO"] === 1 && !final["E2E-TARGET-LATE"] && !final["E2E-TARGET-STOPPED"], JSON.stringify(final));
    check("asked a person only for the shell read", asked.every(title => /bash|printf|shell/i.test(title)), JSON.stringify(asked));
    await bridge.close();
    expect(checks.filter(c => !c.pass), output.slice(-4_000)).toEqual([]);
  }, 600_000);
});
