import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { expect, it, vi } from "vitest";
import { forwardCloudText } from "../cloud-text";
import { generateDeviceKey } from "../device-keys";

const channel = "host-cloud-text";

function harness() {
  const child = Object.assign(new EventEmitter(), { connected: true, send: vi.fn() });
  const { signer } = generateDeviceKey();
  const scope = { hostId: randomUUID(), profileId: randomUUID(), controllerId: randomUUID(), grantEpoch: 1, repositoryId: "web" };
  const grant = { scope, hostKey: signer.publicKey, grantId: randomUUID(), provider: "claude" as const,
    model: "claude-haiku-4-5", expiresAt: Date.now() + 60_000 };
  type Reply = { ok: true; text: string };
  let resolve!: (value: Reply) => void;
  const promise = new Promise<Reply>(done => { resolve = done; });
  const pending = { promise, resolve };
  const turn = vi.fn(() => pending.promise);
  const stop = forwardCloudText(child as unknown as ChildProcess, { grant, turn, revoke: async () => {} });
  function request() {
    const id = randomUUID();
    child.emit("message", { channel, id, request: { ...scope, grantId: grant.grantId, provider: grant.provider,
      model: grant.model, turnId: randomUUID(), prompt: "test", signature: signer.sign(Buffer.from("test")) } });
    return id;
  }
  return { child, request, turn, stop, pending };
}

it("answers an excess concurrent turn without invoking the provider or displacing admitted turns", async () => {
  const { child, request, turn, stop, pending } = harness();
  const first = Array.from({ length: 4 }, request);
  const extra = request();
  expect(turn).toHaveBeenCalledTimes(4);
  expect(child.send.mock.calls.map(([frame]) => frame)).toEqual([{ channel, id: extra, reply: { ok: false } }]);
  pending.resolve({ ok: true, text: "ok" });
  await pending.promise;
  expect(child.send.mock.calls.slice(1).map(([frame]) => frame.id)).toEqual(first);
  stop();
});

it("ends pending turns when the parent stops forwarding with IPC still open", async () => {
  const { child, request, stop, pending } = harness();
  const id = request();
  stop();
  stop();
  pending.resolve({ ok: true, text: "late" });
  await pending.promise;
  expect(child.send.mock.calls.map(([frame]) => frame)).toEqual([{ channel, id, reply: { ok: false } }]);
});

it("suppresses a reply to a cancelled request when forwarding stops", async () => {
  const { child, request, stop, pending } = harness();
  child.emit("message", { channel, id: request(), cancel: true });
  stop();
  pending.resolve({ ok: true, text: "late" });
  await pending.promise;
  expect(child.send).not.toHaveBeenCalled();
});
