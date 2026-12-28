import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query, type SDKSystemMessage, type SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import { expect, it, onTestFinished } from "vitest";
import { BotParentTools, prepareBotHome, type BotReply } from "../bot-parent";
import { botParentRole, PROJECT_TOOLS } from "../drivers/bot-parent";
import { ClaudeDriver } from "../drivers/claude/driver";
import { WorkspaceToolsMcp } from "../mcp/workspace-tools";
import { repositoryFixture } from "../workspace/__tests__/repository-fixture";

const message = "Remember Juniper. Invent one eight-letter word. Put it only in a Markdown file named leaf.md. Reply with only Juniper.";
const reply = { text: "Juniper", file: { name: "leaf.md", markdown: "Lunafold" } };
const reminder = "The owner hasn't received an answer. Send it now with ReplyToOwner.";
const prefix = "mcp__zeros_workspace__";
type Request = { tools: { name: string }[]; messages: unknown[]; model: string };

function respond(res: ServerResponse, model: string, id: number, tool: boolean) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const event = (type: string, data = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  event("message_start", { message: { id: "msg_" + id, role: "assistant", type: "message", model, content: [],
    stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
  event("content_block_start", { index: 0, content_block: tool
    ? { type: "tool_use", id: "toolu_" + id, name: prefix + "ReplyToOwner", input: {} }
    : { type: "text", text: "" } });
  event("content_block_delta", { index: 0, delta: tool
    ? { type: "input_json_delta", partial_json: JSON.stringify(reply) }
    : { type: "text_delta", text: "private text" } });
  event("content_block_stop", { index: 0 });
  event("message_delta", { delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } });
  event("message_stop");
  res.end();
}

// Real pinned CLI, driver, Stop hook and worker MCP grant. Only the provider is simulated.
async function fixture(login: "key" | "token", project = false) {
  const root = await mkdtemp(join(tmpdir(), "bot-native-")), cwd = join(root, "parent-provider");
  const home = join(root, "bot"), mcp = new WorkspaceToolsMcp();
  const requests: Request[] = [], deliveries: BotReply[] = [], unexpected: string[] = [], auth: boolean[] = [];
  const starts: SDKSystemMessage[] = [];
  const responses: ("text" | "reply" | "refuse")[] = [];
  const api = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url?.split("?")[0] !== "/v1/messages") {
      unexpected.push("other"); res.writeHead(404).end(); return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body: Request = JSON.parse(raw);
    requests.push(body);
    auth.push(login === "key" ? req.headers["x-api-key"] === "offline-key" : req.headers.authorization === "Bearer offline-token");
    const next = responses[0] === "refuse" ? "refuse" : responses.shift();
    if (next === "refuse") {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid login" } })); return;
    }
    respond(res, body.model, requests.length, next === "reply");
  });
  api.on("connect", (_, socket) => { unexpected.push("proxy"); socket.destroy(); });
  onTestFinished(async () => {
    api.closeAllConnections(); api.close();
    await mcp.dispose();
    await rm(root, { force: true, recursive: true, maxRetries: 5 });
  });
  await new Promise<void>(resolve => api.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + (api.address() as AddressInfo).port;
  await prepareBotHome(home);
  await mkdir(cwd);
  const scope = project ? (await repositoryFixture()).scope : undefined;
  const chatId = randomUUID();
  // Keep both the provider and the proxy local. Any unexpected proxy traffic fails the test.
  const loopback = { ANTHROPIC_BASE_URL: base, HTTP_PROXY: base, HTTPS_PROXY: base, NO_PROXY: "127.0.0.1" };
  // SDK close() returns before the CLI finishes flushing the session and its logs.
  let exited: Promise<void>;
  function spawnClaudeCodeProcess({ command, args, cwd, env, signal }: SpawnOptions) {
    const child = spawn(command, args, { cwd, env, signal, stdio: "pipe" });
    child.stderr.resume();
    onTestFinished(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
    exited = new Promise(resolve => child.once("close", () => resolve()));
    return child;
  }
  async function run(nativeSessionId?: string) {
    const turn = { chatId, userMessageId: randomUUID(), deliveryId: randomUUID() };
    const tools = new BotParentTools({ directory: cwd, mcp, send: async body => { deliveries.push(body); },
      ...(scope ? { scope } : { source: async () => [] }) }, turn, () => {}, () => {});
    const grant = await mcp.admit(randomUUID(), tools);
    const driver = new ClaudeDriver({ checkNativeSessions: true, query: ({ prompt, options }) => {
      // Bound native auth retries for the permanent 401 fixture only.
      const cli = query({ prompt, options: { ...options, spawnClaudeCodeProcess, env: { ...options.env, ...loopback,
        ...(responses[0] === "refuse" ? { CLAUDE_CODE_MAX_RETRIES: "1" } : {}) } } });
      const frames = cli[Symbol.asyncIterator]();
      cli[Symbol.asyncIterator] = async function* () {
        for await (const frame of frames) {
          if (frame.type === "system" && frame.subtype === "init") starts.push(frame);
          yield frame;
        }
      };
      return cli;
    } });
    try {
      const session = await driver.open({ sessionId: chatId, nativeSessionId, cwd, model: "claude-haiku-4-5", modeId: "plan",
        ...(login === "key" ? { apiKey: "offline-key" } : { oauthToken: "offline-token" }),
        botParent: project ? true : "projectless", mcpServers: grant.servers, botReplyReminder: () => tools.takeReminder() });
      if (nativeSessionId) expect(session.nativeSessionId).toBe(nativeSessionId);
      const result = await driver.prompt([{ type: "text", text: JSON.stringify({ instructions: null, message: nativeSessionId ? "Again" : message }) }]);
      return { id: session.nativeSessionId, result, log: BotParentTools.missingReplyLog(tools) };
    } finally { await driver.dispose(); await grant.dispose(); await exited; }
  }
  async function oldSession() {
    const sessionId = randomUUID();
    const tools = new BotParentTools({ directory: cwd, mcp, send: async () => {}, source: async () => [] },
      { chatId, userMessageId: randomUUID(), deliveryId: randomUUID() }, () => {}, () => {});
    const grant = await mcp.admit(randomUUID(), tools);
    const cli = query({ prompt: JSON.stringify({ instructions: null, message }), options: {
      cwd, sessionId, spawnClaudeCodeProcess, model: "claude-haiku-4-5", permissionMode: "plan", systemPrompt: botParentRole("projectless"),
      tools: [], settingSources: [], strictMcpConfig: true, mcpServers: grant.servers,
      allowedTools: PROJECT_TOOLS.map(name => prefix + name),
      env: { HOME: cwd, PATH: "/usr/bin:/bin", ANTHROPIC_API_KEY: "offline-key", CLAUDE_CODE_SIMPLE: "1",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ...loopback },
    } });
    try {
      for await (const frame of cli) {
        if (frame.type === "system" && frame.subtype === "init") starts.push(frame);
        if (frame.type === "result") expect(frame.is_error).toBe(false);
      }
      return sessionId;
    } finally { cli.close(); await grant.dispose(); await exited; }
  }
  return { requests, responses, deliveries, auth, unexpected, run, oldSession, cwd, root, home, starts };
}

it.each(["key", "token"] as const)("reminds once with a %s and delivers the next turn once in the same native chat", async login => {
  const f = await fixture(login);
  f.responses.push("text", "text");
  const first = await f.run();
  expect(f.requests).toHaveLength(2);
  expect(JSON.stringify(f.requests[0].messages)).not.toContain(reminder);
  expect(JSON.stringify(f.requests[1].messages)).toContain(reminder);
  expect(first.log).toContain("reminder=used");
  expect(f.deliveries).toHaveLength(0);
  f.responses.push("reply", "text");
  await prepareBotHome(f.home);
  const second = await f.run(first.id);
  expect(second.log).toBeUndefined();
  expect(second.result.stopReason).toBe("end_turn");
  expect(f.requests).toHaveLength(4);
  expect(JSON.stringify(f.requests[2].messages)).toContain(message);
  expect(JSON.stringify(f.requests[3].messages.at(-1))).toContain("tool_result");
  expect(f.deliveries).toEqual([expect.objectContaining(reply)]);
  expect(f.auth).toEqual([true, true, true, true]);
  expect(f.unexpected).toEqual([]);
  await prepareBotHome(f.home);
  expect((await readdir(f.root)).sort()).toEqual(["bot", "parent-provider"]);
}, 30000);

it("resumes an old simple session with the same transcript and a working reminder", async () => {
  const f = await fixture("key");
  f.responses.push("text");
  const id = await f.oldSession();
  expect(f.requests).toHaveLength(1);
  expect(JSON.stringify(f.requests)).not.toContain(reminder);
  f.responses.push("text", "reply", "text");
  await f.run(id);
  // The CLI reports its own built-ins under either launch mode.
  expect(f.starts).toHaveLength(2);
  expect(f.starts[1].plugins).toEqual(f.starts[0].plugins);
  expect(f.requests).toHaveLength(4);
  expect(JSON.stringify(f.requests[2].messages)).toContain(message);
  expect(JSON.stringify(f.requests[2].messages)).toContain(reminder);
  expect(f.deliveries).toEqual([expect.objectContaining(reply)]);
  expect(f.unexpected).toEqual([]);
}, 30000);

it.each([true, false])("loads only the Bot grant and ignores local instructions, memory and settings (project %s)", async project => {
  const f = await fixture("key", project);
  const config = join(f.cwd, ".claude"), memory = join(config, "projects", f.cwd.replace(/[^a-zA-Z0-9]/g, "-"), "memory");
  const skill = join(config, "skills", "disk-skill");
  await mkdir(skill, { recursive: true });
  await mkdir(memory, { recursive: true });
  await mkdir(join(config, "rules"));
  for (const file of [join(f.root, "CLAUDE.md"), join(f.cwd, "CLAUDE.md"), join(f.cwd, "AGENTS.md"),
    join(config, "CLAUDE.md"), join(config, "rules/test.md"), join(memory, "MEMORY.md")])
    await writeFile(file, "DISK_SENTINEL");
  await writeFile(join(skill, "SKILL.md"), "---\ndescription: DISK_SENTINEL\n---\nDISK_SENTINEL");
  await writeFile(join(config, "settings.json"), JSON.stringify({ language: "DISK_SENTINEL", enabledPlugins: { "disk-plugin@fixture": true } }));
  f.responses.push("reply", "text");
  await f.run();
  expect(f.requests).toHaveLength(2);
  expect(f.deliveries).toEqual([expect.objectContaining(reply)]);
  expect(JSON.stringify(f.requests)).not.toContain(reminder);
  const names = ["ListProjectFiles", "ReadProjectFile", "ReplyToOwner"];
  if (!project) names.push("ListProjects");
  expect(f.starts).toMatchObject([{ permissionMode: "dontAsk", skills: [] }]);
  expect(f.starts[0].plugins.filter(plugin => plugin.path !== "builtin")).toEqual([]);
  for (const body of f.requests) {
    expect(body.tools.map(tool => tool.name).sort()).toEqual(names.map(name => prefix + name).sort());
    expect(JSON.stringify(body)).not.toMatch(/DISK_SENTINEL|disk-skill|disk-plugin|plan mode is active|non-readonly tools/i);
  }
  expect(f.unexpected).toEqual([]);
}, 30000);

it.each(["key", "token"] as const)("classifies a refused %s without reminding or sending a reply", async login => {
  const f = await fixture(login);
  f.responses.push("refuse");
  await expect(f.run()).rejects.toMatchObject({ cloud: { reason: "auth-required" } });
  expect(f.requests.length).toBeGreaterThan(0);
  expect(JSON.stringify(f.requests)).not.toContain(reminder);
  expect(f.deliveries).toEqual([]);
  expect(f.unexpected).toEqual([]);
}, 30000);
