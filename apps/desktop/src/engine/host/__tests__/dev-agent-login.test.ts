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

it("uses a host login only after explicit selection, with no credentials or identity in the provider input", async () => {
  const owner = scope();
  const selected = { ...owner };
  const generate = vi.fn(async function* () { yield "from the host"; });
  const emit = vi.fn();
  const agent = devAgentLogin({ source: "host", provider: "claude", scope: selected, generate }, emit);
  selected.controllerId = randomUUID();
  expect(agent.start({ ...request(), scope: selected })).toBe(false);
  expect(agent.start({ ...request(), scope: owner })).toBe(true);
  await vi.waitFor(() => expect(emit).toHaveBeenCalledWith(expect.objectContaining({ text: "from the host" })));
  expect(generate).toHaveBeenCalledExactlyOnceWith({ prompt: "hello", signal: expect.any(AbortSignal) });
  await agent.stop();
});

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
