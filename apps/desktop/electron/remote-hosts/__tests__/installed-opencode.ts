import { createHash, randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { managedOpenCode } from "../../../src/engine/host/__tests__/managed-opencode";
import { agentCli } from "../../../src/engine/host/agent-cli";
import { openCodeHostRuntime as openCodeRuntime } from "../../../src/engine/agents/adapters/opencode/runtime";
import type { RemoteHostPrompt } from "../controller";
import type { RemoteHostsCaller, RemoteHostsEvent, RemoteHostsService } from "../service";
import type { installedDirectHost } from "./installed-direct-host";
import { EDITED, MODEL_STEPS, promptFor, scriptedOpenCodeModel, type ModelStep } from "./scripted-opencode-model";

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

export async function installOpenCode(fixture: Fixture, binary: string | { archive: string }, commands?: Parameters<typeof scriptedOpenCodeModel>[1]) {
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

  const path = EDITED;
  const steps = MODEL_STEPS;
  const { seen, commandFor, resultOf, close } = await scriptedOpenCodeModel({ folder, profile, executable }, commands);
  const approved = resultOf(steps.indexOf("allow") + 1);

  const chatId = randomUUID();
  async function run(app: RemoteHostsService, context: {
    caller: RemoteHostsCaller; events: RemoteHostsEvent[]; hostId: string; workspaceId: string; edited: string; home: string; text: string;
    reopen: () => RemoteHostsService;
  }, decision: ModelStep) {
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
      seen.expectedModel = "qwenlocal";
    }
    const started = await app.operate(caller, hostId, "AGENT_PROMPT", dest, { chatId, prompt: promptFor(decision) });
    expect(started).toMatchObject({ ok: true });
    const { turnId } = started.result as { turnId: string };
    const activity = () => events.flatMap(e => e.kind === "event" && "turnId" in e.event && e.event.turnId === turnId ? [e.event] : []);
    await expect.poll(() => activity().some(e => e.kind === "permission" || e.kind === "done"), { timeout: 35_000 }).toBe(true);
    const permission = activity().find(e => e.kind === "permission");
    if (!permission || permission.kind !== "permission") throw new Error("OpenCode completed before permission");
    const ordinal = steps.indexOf(decision) + 1;
    expect(seen.modelSelected, "selected loopback model").toBe(true);
    expect(seen.accountSelected, "selected test account").toBe(true);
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
    expect(seen.context).toHaveLength(ordinal);
    expect(seen.context.at(-1)).toEqual(steps.slice(0, ordinal));
    if (decision === "revoke") {
      expect(readFileSync(join(edited, path), "utf8")).toBe(approved);
      return async (observer: RemoteHostsService) => {
        expect(await app.answer(caller, hostId, answer, { decision: "allow" })).toMatchObject({ ok: false });
        // Check through a different device before shutdown can cancel the turn itself.
        await expect.poll(async () => {
          const window = await observer.read(caller, hostId, "messages.window", dest, { chatId });
          const history = window.result as { entries: { kind: string; turnId: string; stopReason?: string }[] };
          return history.entries.find(entry => entry.kind === "done" && entry.turnId === turnId)?.stopReason;
        }, { timeout: 15_000, interval: 250 }).toBe("interrupted");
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
      expect.objectContaining({ kind: "user", text: promptFor("deny") }),
      expect.objectContaining({ kind: "user", turnId, text: promptFor(decision) }),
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
      seen.expectedModel = "qwenalt";
    }
  }
  function verifyFinal(edited: string, controller: string) {
    expect(readFileSync(join(edited, path), "utf8")).toBe(approved);
    expect(readFileSync(join(fixture.repo, path), "utf8")).toBe("original");
    expect(existsSync(join(controller, path))).toBe(false);
    expect(seen.context).toHaveLength(steps.length);
  }
  return { run, close, verifyFinal, seen };
}
