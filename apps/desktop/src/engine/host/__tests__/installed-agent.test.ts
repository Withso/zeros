import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { installedAgent, installedTurns, localCodingTool, selectedAgent, singleCommandTurn } from "../installed-agent";
import type { GenerateText } from "../text-turns";

const scope = { controllerId: randomUUID(), profileId: randomUUID(), hostId: randomUUID(), grantEpoch: 2, repositoryId: "web" };
const input = { turnId: randomUUID(), chatId: randomUUID(), prompt: "Inspect the file", authorize: () => true, mayRunCommand: () => true, scope };

it("bounds a local agent to the approved controller, grant and repo and uses the isolated command result", async () => {
  const execute = vi.fn(async () => ({ exitCode: 0, output: "from the workspace" }));
  const emit = vi.fn();
  const model: GenerateText = async function* ({ prompt, runCommand }) {
    expect(runCommand).toBeUndefined();
    yield prompt.includes("from the workspace") ? '{"reply":"complete"}' : '{"command":"cat sample.txt"}';
  };
  const agent = selectedAgent("opencode", model, emit, scope, true);
  for (const field of Object.keys(scope)) {
    expect(agent.start({ ...input, scope: { ...scope, [field]: field === "grantEpoch" ? 3 : randomUUID() }, command: execute })).toBe(false);
  }
  expect(agent.start({ ...input, command: execute })).toBe(true);
  await vi.waitFor(() => expect(emit).toHaveBeenCalledWith({ kind: "done", stopReason: "end_turn", turnId: input.turnId }));
  expect(emit).toHaveBeenCalledWith({ kind: "text", text: "complete", turnId: input.turnId });
  expect(execute).toHaveBeenCalledTimes(1);
});

it.each([false, true])("requires both command opt-in and live authority, opt-in %s", async optIn => {
  const execute = vi.fn();
  const emit = vi.fn();
  const agent = selectedAgent("opencode", async function* () { yield '{"command":"pwd"}'; }, emit, scope, optIn);
  expect(agent.start({ ...input, command: execute, mayRunCommand: () => !optIn })).toBe(true);
  await vi.waitFor(() => expect(emit).toHaveBeenCalledWith(expect.objectContaining({ kind: "done" })));
  expect(execute).not.toHaveBeenCalled();
});

it("never executes an ambiguous or repeated model command", async () => {
  for (const value of ['{"reply":"ok","command":"whoami"}', '{"command":"pwd"}', "not-json"]) {
    const execute = vi.fn(async () => ({ exitCode: 0, output: "cwd" }));
    const run = localCodingTool(async function* () { yield value; });
    const drain = async () => {
      for await (const text of run({ signal: new AbortController().signal, runCommand: execute, prompt: "test" })) expect.fail(text);
    };
    await expect(drain()).rejects.toThrow();
    expect(execute).toHaveBeenCalledTimes(value === '{"command":"pwd"}' ? 1 : 0);
  }
});

it("consumes the installed provider approval once, with one live command and no command after the reply", async () => {
  const credential = Buffer.from("offline");
  const runCommand = vi.fn(async () => ({ exitCode: 0, output: "ok" }));
  const signal = new AbortController().signal;
  let late: (() => Promise<unknown>) | undefined;
  const run = singleCommandTurn(credential, secret => async function* (request) {
    expect(secret).toEqual("offline");
    expect(credential.every(b => b === 0)).toBe(true);
    late = async () => request.runCommand!("second");
    yield (await request.runCommand!("first")).output;
    await expect(late()).rejects.toThrow("Command unavailable");
  });
  const invoke = async (allowed: boolean) => {
    const text = [];
    for await (const item of run({ prompt: "test", signal, ...(allowed && { runCommand }) })) text.push(item);
    return text;
  };
  await expect(invoke(false)).rejects.toThrow("Agent unavailable");
  expect(await invoke(true)).toEqual(["ok"]);
  await expect(late!()).rejects.toThrow("Command unavailable");
  await expect(invoke(true)).rejects.toThrow("Agent unavailable");
  expect(runCommand).toHaveBeenCalledExactlyOnceWith("first");
});

it("preserves the fatal provider shutdown signal when scratch cleanup also fails", async () => {
  const { finishProvider, ProviderShutdownError } = await import("../text-turns");
  const clean = vi.fn(() => { throw Error("scratch"); });
  await expect(finishProvider(() => { throw Error("shutdown"); }, clean)).rejects.toBeInstanceOf(ProviderShutdownError);
  expect(clean).toHaveBeenCalledOnce();
  await expect(finishProvider(async () => {}, clean)).rejects.toThrow("scratch");
});

it.skipIf(process.platform === "win32")("runs Antigravity only from a pinned executable with the owner's key", () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "agy-pin-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const executable = join(dir, "antigravity");
  writeFileSync(executable, "binary", { mode: 0o755 });
  const sha256 = createHash("sha256").update("binary").digest("hex");
  const config = { provider: "antigravity", scope, commands: true, credential: Buffer.from("key"), executable, sha256 };
  expect(installedAgent.parse(config)).toEqual(config);
  for (const changed of [{ commands: false }, { sha256: undefined }, { credential: Buffer.alloc(0) }, { port: 4000 }])
    expect(installedAgent.safeParse({ ...config, ...changed }).success).toBe(false);
  expect(installedTurns(installedAgent.parse(config), vi.fn()).agentId).toBe("antigravity");
  expect(() => installedTurns(installedAgent.parse({ ...config, sha256: "0".repeat(64) }), vi.fn())).toThrow("Changed agent executable");
});
