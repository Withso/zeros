import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { generateDeviceKey, nodeRemoteCrypto } from "../device-keys";
import { devAgentLogin } from "../dev-agent-login";
import type { HostAgentEvent } from "../adapter";

const scope = () => ({
  hostId: randomUUID(), profileId: randomUUID(), controllerId: randomUUID(), grantEpoch: 1, repositoryId: "web",
});
const request = () => ({ turnId: randomUUID(), chatId: randomUUID(), authorize: () => true, prompt: "hello" });

it("signs only for the host-selected agent and exact approved device, grant and repository", async () => {
  const expected = scope();
  const { signer } = generateDeviceKey();
  const sign = vi.spyOn(signer, "sign");
  const grantId = randomUUID();
  const execute = vi.fn(async () => ({ ok: true, text: "answer" }));
  const emit = vi.fn();
  const agent = devAgentLogin({ source: "cloud", provider: "codex", model: "gpt-6-luna",
    scope: expected, signer, grantId, expiresAt: Date.now() + 10_000, execute }, emit);
  const turn = request();
  expect(agent.start(turn)).toBe(false);
  for (const field of Object.keys(expected)) {
    expect(agent.start({ ...turn, scope: { ...expected, [field]: field === "grantEpoch" ? 2 : randomUUID() } })).toBe(false);
  }
  expect(sign).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
  expect(agent.start({ ...turn, scope: expected })).toBe(true);
  await vi.waitFor(() => expect(emit).toHaveBeenCalledWith({ kind: "text", turnId: turn.turnId, text: "answer" }));
  expect(execute).toHaveBeenCalledExactlyOnceWith({
    ...expected, turnId: turn.turnId, grantId, prompt: "hello", provider: "codex", model: "gpt-6-luna", signature: expect.any(String),
  }, expect.any(AbortSignal));
  const bytes = JSON.stringify(["zeros.remote.agent-text.v1", grantId, expected.hostId, expected.profileId,
    expected.controllerId, 1, "web", "codex", "gpt-6-luna", turn.turnId, "hello"]);
  expect(nodeRemoteCrypto.verify(signer.publicKey, Buffer.from(bytes), sign.mock.results[0]!.value)).toBe(true);
  await agent.stop();
});

it.each(["cursor", "antigravity"] as const)(
  "uses the selected host %s login without exposing credentials or controller identity", async provider => {
    const owner = scope();
    const selected = { ...owner };
    const generate = vi.fn(async function* () { yield "from the host"; });
    const emit = vi.fn();
    const agent = devAgentLogin({ source: "host", provider, scope: selected, generate }, emit);
    expect(agent.agentId).toBe(provider);
    selected.controllerId = randomUUID();
    expect(agent.start({ ...request(), scope: selected })).toBe(false);
    expect(agent.start({ ...request(), scope: owner })).toBe(true);
    await vi.waitFor(() => expect(emit).toHaveBeenCalledWith(expect.objectContaining({ text: "from the host" })));
    expect(generate).toHaveBeenCalledExactlyOnceWith({ prompt: "hello", signal: expect.any(AbortSignal) });
    await agent.stop();
  },
);

it("blocks expired access and never falls back or exposes a broker failure", async () => {
  const owner = scope();
  const events: HostAgentEvent[] = [];
  const execute = vi.fn(async () => ({ ok: false, details: "private details" }));
  let now = 1;
  const agent = devAgentLogin({ source: "cloud", provider: "cursor", scope: owner, signer: generateDeviceKey().signer,
    model: "default", grantId: randomUUID(), expiresAt: 10, execute }, event => events.push(event), () => now);
  expect(agent.start({ ...request(), scope: owner })).toBe(true);
  await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ kind: "done", stopReason: "cancelled" }));
  expect(JSON.stringify(events)).not.toContain("private details");
  now = 10;
  expect(agent.start({ ...request(), scope: owner })).toBe(false);
  expect(execute).toHaveBeenCalledTimes(1);
  await agent.stop();
});

it("uses only an explicit HTTPS service origin and refuses redirects, extra fields and oversized responses", async () => {
  const { remoteAgentClient } = await import("../dev-agent-login");
  const send = vi.fn(async (_request: Request) => Response.json({ ok: true, text: "result" }));
  for (const url of ["http://unsafe.test", "https://user@example.test", "https://example.test/other", "https://example.test?query"]) {
    expect(() => remoteAgentClient(url, send)).toThrow();
  }
  const execute = remoteAgentClient("https://control.example.test", send);
  const signal = new AbortController().signal;
  expect(await execute({}, AbortSignal.abort())).toEqual({ ok: false });
  expect(send).not.toHaveBeenCalled();
  for (const response of [
    Response.redirect("https://foreign.test"), Response.json({ ok: true, text: "x", secret: "not allowed" }),
    Response.json({ ok: true, text: "中".repeat(50_000) }), new Response("x".repeat(650_000)),
  ]) {
    send.mockResolvedValueOnce(response);
    expect(await execute({}, signal)).toEqual({ ok: false });
  }
  expect(await execute({}, signal)).toEqual({ ok: true, text: "result" });
  const [request] = send.mock.calls[0]!;
  expect(request.url).toBe("https://control.example.test/v1/remote-agent/turn");
  expect(request.credentials).toBe("omit");
  expect(request.redirect).toBe("error");
});

it.each(["antigravity", "opencode"] as const)("rejects %s as a Cloud login before signing", provider => {
  const { signer } = generateDeviceKey();
  const execute = vi.fn();
  const sign = vi.spyOn(signer, "sign");
  const stale = {
    source: "cloud", provider, scope: scope(), signer, grantId: randomUUID(), expiresAt: Date.now() + 1000,
    model: "invalid", execute,
  } as unknown as Parameters<typeof devAgentLogin>[0];
  expect(() => devAgentLogin(stale, vi.fn())).toThrow();
  expect(sign).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
});

// Claude Code, Codex and OpenCode run on a host only as real sessions.
it.each(["claude", "codex", "opencode"] as const)("has no one-turn host %s login", provider => {
  const generate = vi.fn();
  const stale = { source: "host", provider, scope: scope(), generate } as unknown as Parameters<typeof devAgentLogin>[0];
  expect(() => devAgentLogin(stale, vi.fn())).toThrow();
  expect(generate).not.toHaveBeenCalled();
});

it("never guesses a login source or an unknown host provider", () => {
  const { signer } = generateDeviceKey();
  const sign = vi.spyOn(signer, "sign");
  const generate = vi.fn();
  const execute = vi.fn();
  for (const selection of [{ source: "other", provider: "claude" }, { source: "host", provider: "other" }]) {
    const stale = { ...selection, signer, generate, execute, scope: scope() } as unknown as Parameters<typeof devAgentLogin>[0];
    expect(() => devAgentLogin(stale, vi.fn())).toThrow();
  }
  expect(sign).not.toHaveBeenCalled();
  expect(generate).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
});

it("only an explicitly allowed agent can run commands, and only while its turn and grant are current", async () => {
  const owner = scope();
  const emit = vi.fn();
  let allowed = true;
  let again: ((command: string) => Promise<unknown>) | undefined;
  const command = vi.fn(async () => ({ output: "verified", exitCode: 0 }));
  const turn = { ...request(), scope: owner, command, mayRunCommand: () => allowed };
  const attempt = async (agentCommands: boolean) => {
    const agent = devAgentLogin({ source: "host", provider: "antigravity", scope: owner, agentCommands,
      generate: async function* ({ runCommand }) {
        if (!runCommand) { yield "no command"; return; }
        again = runCommand;
        const first = await runCommand("pwd");
        allowed = false;
        await expect(runCommand("pwd")).rejects.toThrow();
        yield first.output;
      } }, emit);
    expect(agent.start({ ...turn, turnId: randomUUID() })).toBe(true);
    await vi.waitFor(() => expect(emit).toHaveBeenCalledWith(expect.objectContaining({ kind: "done" })));
    await agent.stop();
  };
  await attempt(false);
  expect(command).not.toHaveBeenCalled();
  expect(emit).toHaveBeenCalledWith(expect.objectContaining({ text: "no command" }));
  emit.mockClear();
  await attempt(true);
  expect(command).toHaveBeenCalledTimes(1);
  expect(emit).toHaveBeenCalledWith(expect.objectContaining({ text: "verified" }));
  allowed = true;
  await expect(again!("pwd")).rejects.toThrow();
  expect(command).toHaveBeenCalledTimes(1);
});
