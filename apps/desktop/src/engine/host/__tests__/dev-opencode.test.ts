import { rm } from "node:fs/promises";
import { closeSync, constants, existsSync, fstatSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import * as stdio from "../../agents/adapters/shared/stdio-process";
import { devOpenCodeText } from "../dev-opencode";
import { HOST_OPERATION_PARAMS } from "../operation-params";
import { HostTextTurns } from "../text-turns";

function readMarker(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8192) throw new Error("Invalid test marker");
    return readFileSync(fd, "utf8").trim();
  } finally {
    closeSync(fd);
  }
}

function fixture(mode: string) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "zeros-acp-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const executable = join(dir, "provider");
  const marker = join(dir, "prompted");
  writeFileSync(executable, `#!${process.execPath}
const fs = require("node:fs");
const env = process.env, config = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
const mode = ${JSON.stringify(mode)};
const model = "localtest/qwenlocal";
if (process.argv[2] !== "acp" || process.cwd() !== env.HOME || env.OPENAI_API_KEY ||
    env.OPENCODE_AUTH || env.ZEROS_HOME || config.permission["*"] !== "deny" ||
    config.provider.localtest.options.baseURL !== "http://127.0.0.1:8181/v1" ||
    config.model !== model || config.small_model !== model ||
    config.enabled_providers.join() !== "localtest") process.exit(1);
function send(frame) { console.log(JSON.stringify({ jsonrpc: "2.0", ...frame })); }
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") return send({ id, result: { protocolVersion: 1 } });
  if (method === "session/new") {
    if (params.cwd !== env.HOME || params.mcpServers.length) process.exit(1);
    return send({ id, result: { sessionId: "fixture", configOptions: [
      { id: "model", currentValue: mode === "other" ? "other" : model },
    ] } });
  }
  if (method !== "session/prompt" || params.sessionId !== "fixture" ||
      params.prompt[0].text !== "test") process.exit(1);
  fs.appendFileSync(${JSON.stringify(marker)}, env.HOME + "\\n");
  if (mode === "held") return;
  if (mode === "permission") send({ id: 101, method: "session/request_permission", params: {} });
  function update(sessionUpdate, text) {
    send({ method: "session/update", params: { sessionId: mode === "foreign" ? "other" : "fixture",
      update: { sessionUpdate, content: { type: "text", text } } } });
  }
  if (mode === "tool") update("tool_call", "");
  update("agent_thought_chunk", "hidden");
  update("agent_message_chunk", "hel");
  if (mode === "oversize") {
    update("agent_message_chunk", "a".repeat(8 * 1024 * 1024));
    setTimeout(() => send({ id, result: { stopReason: "end_turn" } }), 200);
    return;
  }
  if (mode === "invalid") console.log("{");
  if (mode === "late") process.once("SIGTERM", () => {
    update("agent_message_chunk", "late");
    process.exit(0);
  });
  update("agent_message_chunk", mode === "large" ? "中".repeat(40000) : "lo");
  send({ id, result: { stopReason: mode === "stop" ? "cancelled" : "end_turn" } });
});
`, { mode: 0o700 });
  return { marker, generate: devOpenCodeText({ executable, loopbackPort: 8181 }) };
}

it("refuses invalid local targets and controller-supplied provider configuration", () => {
  for (const loopbackPort of [80, 65536, 2000.5, NaN]) {
    expect(() => devOpenCodeText({ executable: process.execPath, loopbackPort })).toThrow();
  }
  expect(() => devOpenCodeText({ executable: "opencode", loopbackPort: 8181 })).toThrow();
  for (const field of ["agentId", "credentials", "apiKey", "model", "loopbackPort", "executable"]) {
    expect(HOST_OPERATION_PARAMS.AGENT_PROMPT.safeParse({
      chatId: "00000000-0000-4000-8000-000000000001", prompt: "test", [field]: "override",
    }).success).toBe(false);
  }
});

it.skipIf(process.platform === "win32")("uses a fresh empty provider home per turn and only returns the reply", async () => {
  onTestFinished(() => { vi.unstubAllEnvs(); });
  for (const name of ["OPENAI_API_KEY", "OPENCODE_AUTH", "OPENCODE_CONFIG_CONTENT", "ZEROS_HOME"]) vi.stubEnv(name, "ignored");
  const { marker, generate } = fixture("reply");
  for (let i = 0; i < 2; i++) {
    const parts: string[] = [];
    for await (const text of generate({ prompt: "test", signal: new AbortController().signal })) parts.push(text);
    expect(parts.join("")).toBe("hello");
  }
  const homes = readMarker(marker).split("\n");
  expect(new Set(homes).size).toBe(2);
  for (const home of homes) expect(existsSync(home)).toBe(false);
});

it.skipIf(process.platform === "win32")("ignores a late message emitted during shutdown", async () => {
  const { generate } = fixture("late");
  const parts: string[] = [];
  for await (const text of generate({ prompt: "test", signal: new AbortController().signal })) parts.push(text);
  expect(parts.join("")).toBe("hello");
});

it.skipIf(process.platform === "win32").each(["other", "foreign", "tool", "permission", "large", "oversize", "invalid", "stop"])(
  "withholds partial output on %s", async mode => {
    const { marker, generate } = fixture(mode);
    const next = generate({ prompt: "test", signal: new AbortController().signal })[Symbol.asyncIterator]().next();
    await expect(next).rejects.toThrow();
    expect(existsSync(marker)).toBe(mode !== "other");
  },
);

it.skipIf(process.platform === "win32")("stops an idle provider and removes its temporary home", async () => {
  const { marker, generate } = fixture("held");
  const emit = vi.fn();
  let home = "";
  const turns = new HostTextTurns("opencode", generate, emit);
  try {
    expect(turns.start({ turnId: "t", chatId: "c", prompt: "test", authorize: () => true })).toBe(true);
    home = await vi.waitFor(() => {
      const value = readMarker(marker);
      expect(value).not.toBe("");
      return value;
    }, { timeout: 3000 });
  } finally {
    await turns.stop();
  }
  expect(existsSync(home)).toBe(false);
  expect(emit).toHaveBeenCalledExactlyOnceWith({ kind: "done", turnId: "t", stopReason: "cancelled" });
});

it.skipIf(process.platform === "win32")("keeps a provider shutdown failure visible after the turn ends", async () => {
  const spawn = stdio.spawnStdioAgent;
  const spy = vi.spyOn(stdio, "spawnStdioAgent").mockImplementationOnce(options => {
    const agent = spawn(options);
    return { ...agent, async stop() {
      await agent.stop();
      throw new Error("private process details");
    } };
  });
  onTestFinished(() => { spy.mockRestore(); });
  const { generate } = fixture("reply");
  const emit = vi.fn();
  const turns = new HostTextTurns("opencode", generate, emit);
  const request = { turnId: "t", chatId: "c", prompt: "test", authorize: () => true };
  expect(turns.start(request)).toBe(true);
  await vi.waitFor(() => expect(emit).toHaveBeenCalledWith({ kind: "done", turnId: "t", stopReason: "cancelled" }), { timeout: 3000 });
  expect(JSON.stringify(emit.mock.calls)).not.toMatch(/private process details|hello/);
  await expect(turns.stop()).rejects.toThrow("Provider shutdown unconfirmed");
  await expect(turns.stop()).rejects.toThrow("Provider shutdown unconfirmed");
});

it("keeps Windows OpenCode app data and temp storage in the empty turn home", async () => {
  const { openCodeTestEnvironment } = await import("../dev-opencode");
  const root = "C:\\scratch\\fresh";
  const env = openCodeTestEnvironment(root, 9080, "win32", "C:\\Windows");
  expect(env).toMatchObject({
    USERPROFILE: root, HOME: root, TMP: root, TEMP: root, TMPDIR: root, PATH: "C:\\Windows\\System32",
    APPDATA: root + "\\AppData\\Roaming", LOCALAPPDATA: root + "\\AppData\\Local",
    XDG_CONFIG_HOME: root + "\\config", XDG_DATA_HOME: root + "\\data",
  });
  expect(() => openCodeTestEnvironment(root, 9080, "win32", "")).toThrow();
});

vi.mock("node:fs/promises", { spy: true });

it.skipIf(process.platform === "win32")("waits for bounded removal of a provider home after process exit", async () => {
  const { marker, generate } = fixture("reply");
  const next = generate({ prompt: "test", signal: new AbortController().signal })[Symbol.asyncIterator]();
  expect((await next.next()).value).toBe("hello");
  const home = readMarker(marker);
  expect(rm).toHaveBeenCalledWith(home, expect.objectContaining({
    recursive: true, force: true, maxRetries: 6, retryDelay: 100,
  }));
  expect(existsSync(home)).toBe(false);
});
