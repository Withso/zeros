import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { agentCli, managedOpenCode } from "../../../src/engine/host/agent-cli";
import { windowsProviderEnvironment } from "../../../src/engine/host/windows-provider-env";
import { openCodeHostRuntime as openCodeRuntime } from "../../../src/engine/agents/adapters/opencode/runtime";
import type { RemoteHostPrompt } from "../controller";
import type { RemoteHostsCaller, RemoteHostsEvent, RemoteHostsService } from "../service";
import { offlineOpenCode, type installedDirectHost } from "./installed-direct-host";

type Fixture = Pick<Awaited<ReturnType<typeof installedDirectHost>>, "folder" | "profile" | "repo">;

async function installArchive(home: string, archive: string) {
  const managed = managedOpenCode(home);
  if (!managed) throw new Error("Missing host target");
  const target = openCodeRuntime.targets[process.platform + "-" + process.arch]!;
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
    expect(String(input)).toBe(target.archiveUrl);
    return new Response(new Uint8Array(readFileSync(archive)));
  });
  try {
    for (let i = 0; i < 2; i++)
      expect(await agentCli(["install", "opencode"], { home, interactive: false, out() {} })).toBe(0);
    expect(fetch).toHaveBeenCalledOnce();
    return managed.executable;
  } finally {
    fetch.mockRestore();
  }
}

export async function installOpenCode(fixture: Fixture, binary: string | { archive: string }) {
  const { folder, profile } = fixture;
  const bin = join(folder, ".local", "bin");
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  const executable = typeof binary === "string" ? join(bin, "opencode") : await installArchive(folder, binary.archive);
  if (typeof binary === "string") {
    copyFileSync(binary, executable);
    chmodSync(executable, 0o700);
  }
  const hash = createHash("sha256").update(readFileSync(executable)).digest("hex");
  expect(hash).toBe(openCodeRuntime.targets[`${process.platform}-${process.arch}`]?.executableSha256);
  for (const name of ["claude", "codex", "cursor-agent", "agy"])
    writeFileSync(join(bin, name), "#!/bin/sh\nexit 1\n", { flag: "wx", mode: 0o700 });

  const marker = randomUUID();
  const path = "README.md";
  const steps = ["deny", "cancel", "allow", "revoke"] as const;
  const contextSeen: string[][] = [];
  const windows = process.platform === "win32";
  const commandFor = (n: number) => windows
    ? `cmd.exe /d /c ">${path} echo ${marker}-${n}"`
    : `printf %s ${marker}-${n} > ${path}`;
  const approved = `${marker}-${steps.indexOf("allow") + 1}${windows ? "\r\n" : ""}`;
  let modelSelected = true;
  // The model each agent request must name; titles always use the small model.
  let expectedModel = "qwenlocal";
  let accountSelected = true;
  const model = createServer(async (req, res) => {
    if (!req.url?.endsWith("/chat/completions")) return void res.writeHead(404).end();
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString()) as { model?: string; tools?: unknown[]; messages: Array<{ role: string }> };
    modelSelected &&= body.model === (body.tools?.length ? expectedModel : "qwenlocal");
    accountSelected &&= req.headers.authorization === "Bearer local-only";
    const send = (delta: object, finish: string | null = null) =>
      res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "qwenlocal",
        choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (body.tools?.length && body.messages.at(-1)?.role !== "tool") {
      const messages = JSON.stringify(body.messages.filter(message => message.role === "user"));
      contextSeen.push(steps.filter(step => messages.includes(`Run local check ${step}`)));
      const command = commandFor(contextSeen.length);
      send({ role: "assistant", tool_calls: [{ index: 0, id: `call_${contextSeen.length}`, type: "function",
        function: { name: "shell", arguments: JSON.stringify({ command, description: "Write local proof" }) } }] });
      send({}, "tool_calls");
    } else {
      send({ role: "assistant", content: body.tools?.length ? "Finished" : "Title" });
      send({}, "stop");
    }
    res.end("data: [DONE]\n\n");
  });
  const close = () => {
    model.close();
    model.closeAllConnections();
    const plugins = join(profile, "data", "agent-runtimes", "opencode", "permission-defaults");
    if (existsSync(plugins)) {
      for (const entry of readdirSync(plugins, { withFileTypes: true })) {
        if (entry.isDirectory() && /^[0-9a-f]{64}$/.test(entry.name)) chmodSync(join(plugins, entry.name), 0o700);
      }
    }
  };
  try {
    model.listen(0, "127.0.0.1");
    await once(model, "listening");
    const address = model.address();
    if (!address || typeof address === "string") throw new Error("Missing loopback model port");
    const config = join(folder, ".config", "opencode");
    mkdirSync(config, { recursive: true, mode: 0o700 });
    const id = "localtest/qwenlocal";
    writeFileSync(join(config, "opencode.json"), JSON.stringify({
      enabled_providers: ["localtest"], model: id, small_model: id, share: "disabled", autoupdate: false,
      provider: { localtest: { npm: "@ai-sdk/openai-compatible", name: "Local Test",
        options: { baseURL: `http://127.0.0.1:${address.port}/v1` },
        models: { qwenlocal: { name: "Local Qwen" }, qwenalt: { name: "Local Qwen Alt" } } } },
    }), { flag: "wx", mode: 0o600 });
    const paths = windows ? windowsProviderEnvironment(folder, folder, process.env.SystemRoot) : { PATH: "/usr/bin:/bin" };
    if (!paths) throw new Error("Missing private provider environment");
    execFileSync(executable, ["auth", "import", "--standalone"], {
      cwd: folder, env: { ...paths, HOME: folder, CLAUDE_CONFIG_DIR: join(folder, ".claude"), ...offlineOpenCode },
      timeout: 15_000, windowsHide: true, stdio: ["pipe", "ignore", "ignore"],
      input: JSON.stringify([{ integrationID: "localtest", id: "local-fixture", label: "test", active: true, value: { type: "key", key: "local-only" } }]),
    });
  } catch (error) {
    close();
    throw error;
  }

  const chatId = randomUUID();
  async function run(app: RemoteHostsService, context: {
    caller: RemoteHostsCaller; events: RemoteHostsEvent[]; hostId: string; workspaceId: string; edited: string; home: string; text: string;
    reopen: () => RemoteHostsService;
  }, decision: typeof steps[number]) {
    const { caller, events, hostId, workspaceId, edited, home, text } = context;
    const dest = { kind: "workspace" as const, hostId, workspaceId };
    const inventory = await app.read(caller, hostId, "agents.list", undefined, { refresh: true });
    const agents = (inventory.result as { agents: { provider: string }[] }).agents;
    expect(agents.find(row => row.provider === "opencode")).toMatchObject({
      ...(typeof binary === "string" && { installed: { version: openCodeRuntime.version, supported: true } }),
      runtime: { version: openCodeRuntime.version, source: typeof binary === "string" ? "installed" : "managed", supported: true },
      signIn: "configured", allowed: true, unavailable: [],
    });
    if (decision === "deny") {
      expect(await app.operate(caller, hostId, "chats.upsert", dest, { chat: { chatId, title: "Local test", agentId: "opencode" } }))
        .toMatchObject({ ok: true });
      for (const [operation, params] of [
        ["AGENT_SET_MODE", { chatId, modeId: "plan" }],
        ["AGENT_SET_MODEL", { chatId, modelId: "localtest/qwenlocal" }],
      ] as const) {
        expect(await app.operate(caller, hostId, operation, dest, params))
          .toMatchObject({ ok: false, error: { code: "agent-choice-unavailable" } });
      }
    }
    const choose = (modelId: string | null) => app.operate(caller, hostId, "AGENT_SET_MODEL", dest, { chatId, modelId });
    if (decision === "cancel") {
      // Restarted: no session of OpenCode has listed its models since, so none can be confirmed yet.
      expect(await choose("localtest/qwenlocal")).toMatchObject({ ok: false, error: { code: "agent-choice-unavailable" } });
    }
    if (decision === "allow") {
      // Back to the default after the restart: the model this chat's session started on.
      expect(await choose(null)).toMatchObject({ ok: true, result: { modelId: null, appliesTo: "next-turn" } });
      expectedModel = "qwenlocal";
    }
    const started = await app.operate(caller, hostId, "AGENT_PROMPT", dest, { chatId, prompt: `Run local check ${decision}` });
    expect(started).toMatchObject({ ok: true });
    const { turnId } = started.result as { turnId: string };
    const activity = () => events.flatMap(e => e.kind === "event" && "turnId" in e.event && e.event.turnId === turnId ? [e.event] : []);
    await expect.poll(() => activity().some(e => e.kind === "permission" || e.kind === "done"), { timeout: 35_000 }).toBe(true);
    const permission = activity().find(e => e.kind === "permission");
    if (!permission || permission.kind !== "permission") throw new Error("OpenCode completed before permission");
    const ordinal = steps.indexOf(decision) + 1;
    expect(modelSelected, "selected loopback model").toBe(true);
    expect(accountSelected, "selected test account").toBe(true);
    expect(permission.title.includes(commandFor(ordinal)), "command shown for approval").toBe(true);
    const answer = { destination: { hostId, workspaceId }, requestId: permission.requestId, resolverEpoch: permission.resolverEpoch, turnId, kind: "permission" };
    if (decision === "deny") {
      app.contentsEnded(caller.contents);
      expect(await app.answer(caller, hostId, answer, { decision: "allow" })).toMatchObject({ ok: false, reason: "feature-off" });
      app = context.reopen();
      expect(await app.connect(caller, hostId)).toMatchObject({ ok: true });
    }
    const pending = await app.pending(caller, hostId);
    const requests = (pending.result as { requests: RemoteHostPrompt[] }).requests;
    expect(requests).toMatchObject([{ kind: "permission", requestId: permission.requestId, turnId, chatId, workspaceId,
      title: permission.title, resolverEpoch: permission.resolverEpoch }]);
    expect(contextSeen).toHaveLength(ordinal);
    expect(contextSeen.at(-1)).toEqual(steps.slice(0, ordinal));
    if (decision === "revoke") {
      expect(readFileSync(join(edited, path), "utf8")).toBe(approved);
      return async (observer: RemoteHostsService) => {
        expect(await app.answer(caller, hostId, answer, { decision: "allow" })).toMatchObject({ ok: false });
        // Check through a different device before shutdown can cancel the turn itself.
        await expect.poll(async () => {
          const window = await observer.read(caller, hostId, "messages.window", dest, { chatId });
          const history = window.result as { entries: { kind: string; turnId: string; stopReason?: string }[] };
          return history.entries.find(entry => entry.kind === "done" && entry.turnId === turnId)?.stopReason;
        }, { timeout: 15_000, interval: 250 }).toBe("cancelled");
      };
    }
    expect(readFileSync(join(edited, path), "utf8")).toBe(text);
    if (decision === "cancel") {
      expect(await app.operate(caller, hostId, "AGENT_CANCEL", dest, { chatId, turnId }))
        .toMatchObject({ ok: true, result: { cancelled: true } });
    } else {
      expect(await app.answer(caller, hostId, answer, { decision })).toMatchObject({ ok: true, result: { answered: true } });
    }
    const stopReason = decision === "allow" ? "end_turn" : "cancelled";
    await expect.poll(() => activity().find(e => e.kind === "done"), { timeout: 25_000 }).toMatchObject({ stopReason });
    expect(await app.answer(caller, hostId, answer, { decision: "allow" })).toMatchObject({ ok: false });
    const expected = decision === "allow" ? approved : text;
    expect(readFileSync(join(edited, path), "utf8")).toBe(expected);
    expect(await app.read(caller, hostId, "git.diff", dest, {}))
      .toMatchObject({ ok: true, result: { patch: expect.stringContaining("+" + expected.replace(/\r\n$/, "")) } });
    expect(existsSync(join(home, path))).toBe(false);
    expect(readFileSync(join(fixture.repo, path), "utf8")).toBe("original");
    const history = await app.read(caller, hostId, "messages.window", dest, { chatId });
    expect(history.result).toMatchObject({ entries: expect.arrayContaining([
      expect.objectContaining({ kind: "user", text: "Run local check deny" }),
      expect.objectContaining({ kind: "user", turnId, text: `Run local check ${decision}` }),
      expect.objectContaining({ kind: "done", turnId, stopReason }),
    ]) });
    if (decision === "deny") {
      // After its first session: the models it offers are listed and choosable; one it doesn't offer is refused.
      const listed = await app.read(caller, hostId, "agents.list", undefined, { models: true });
      expect((listed.result as { agents: { provider: string; models?: unknown }[] }).agents.find(row => row.provider === "opencode")?.models)
        .toEqual(expect.arrayContaining([expect.objectContaining({ id: "localtest/qwenlocal" }), expect.objectContaining({ id: "localtest/qwenalt" })]));
      expect(await choose("localtest/missing")).toMatchObject({ ok: false, error: { code: "agent-choice-invalid" } });
      expect(await app.operate(caller, hostId, "AGENT_SET_MODE", dest, { chatId, modeId: "plan" }))
        .toMatchObject({ ok: false, error: { code: "agent-choice-unavailable" } });
      expect(await choose("localtest/qwenalt")).toMatchObject({ ok: true, result: { modelId: "localtest/qwenalt", appliesTo: "next-turn" } });
      // The next turn, after the host restarts, runs on it.
      expectedModel = "qwenalt";
    }
  }
  function verifyFinal(edited: string, controller: string) {
    expect(readFileSync(join(edited, path), "utf8")).toBe(approved);
    expect(readFileSync(join(fixture.repo, path), "utf8")).toBe("original");
    expect(existsSync(join(controller, path))).toBe(false);
    expect(contextSeen).toHaveLength(steps.length);
  }
  return { run, close, verifyFinal };
}
