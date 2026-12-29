import { setTimeout as delay } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import type { Pass } from "@zeros/protocol/relay/passes";
import { mf, start } from "../../../../../apps/relay/test/harness";
import { inspect } from "../../../../../apps/relay/test/client";
import { generateDeviceKey } from "../../../src/engine/host/device-keys";
import { FULL } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { MAX_QUEUED } from "../../../src/engine/transport/relay-link";
import { encodeRemoteFrame } from "../../../src/engine/transport/remote-frames";
import { HostRelaySockets } from "../../../src/engine/transport/relay-sockets";
import { RelayOpenError } from "../relay-carrier";
import { relayFixture } from "./relay-fixture";

async function computer() {
  await mf.dispose();
  await start("1", "dev", { MANY_DEVICES: "1" });
  const { authority, open, h, connector, ingress } = await relayFixture();
  const devices: { signer: ReturnType<typeof generateDeviceKey>["signer"]; controllerId: string; session: Pass }[] = [];
  for (let number = 0; number < 32; number++) {
    const signer = generateDeviceKey().signer;
    const grant = h.controllers.register({ deviceKey: signer.publicKey, displayName: "Device " + number, repositories: { web: FULL } });
    const { session } = await authority.issueFor(grant, () => true);
    devices.push({ session, signer, controllerId: grant.controllerId });
  }
  async function admit({ session, signer, controllerId }: typeof devices[number]) {
    const connection = await open(session, signer);
    const proof = await connection.authenticate({ mode: "admit", controllerId });
    const reply = proof.verify(await Promise.race([connection.take("control", 10_000), connection.link.ended]));
    if (reply.type !== "welcome" || reply.session.passId === session.passId) throw Error("Expected a renewed session");
    connection.link.admit();
    return connection;
  }
  return { h, devices, admit, connector, ingress };
}

type Device = Awaited<ReturnType<Awaited<ReturnType<typeof computer>>["admit"]>>;
async function download(device: Device, bytes: number) {
  device.send({ id: "file", type: "read", request: { operation: "checkout.read", params: { maxBytes: bytes } } });
  const answer = await Promise.race([device.take("bulk", 25_000), device.link.ended]) as { result?: { result?: { data?: string } } };
  expect(answer.result?.result?.data?.length).toBe(bytes);
}

it("keeps 32 concurrent file reads open even when more than nine streams of data are buffered", async () => {
  const { devices, h, admit, connector } = await computer();
  const active = [...await Promise.all(devices.slice(0, 16).map(admit)), ...await Promise.all(devices.slice(16).map(admit))];
  const bytes = 512 * 1024;
  vi.spyOn(h.adapter, "read").mockResolvedValue({ ok: true, result: { data: "a".repeat(bytes) } });
  // Loopback drains immediately. Model the backlog at the shared network socket.
  const backlog = vi.spyOn(connector["ws"], "bufferedAmount", "get").mockReturnValue(9 * MAX_QUEUED + 1);
  onTestFinished(() => { backlog.mockRestore(); });
  await Promise.all(active.map(device => download(device, bytes)));
  expect(active.every(device => !device.link.closed)).toBe(true);
}, 60_000);

it("answers a working device during a file read and sixteen simultaneous admissions", async () => {
  const { devices, h, admit } = await computer();
  const active = await Promise.all(devices.slice(0, 16).map(admit));
  const bytes = 8 * 1024 * 1024;
  vi.spyOn(h.adapter, "read").mockResolvedValue({ ok: true, result: { data: "a".repeat(bytes) } });
  vi.spyOn(h.adapter, "operate").mockResolvedValue({ ok: true, result: {} });
  const [added] = await Promise.all([
    Promise.all(devices.slice(16).map(admit)), download(active[1]!, bytes), typing(active[0]!),
  ]);
  expect([...active, ...added].every(device => !device.link.closed)).toBe(true);
}, 50_000);

async function typing(viewer: Device) {
  const at = performance.now();
  let worst = 0;
  for (let i = 0; i < 8; i++) {
    await delay(Math.max(0, at + i * 1_000 - performance.now()));
    const sent = performance.now();
    viewer.send({ type: "operate", id: "key" + i, request: { operation: "PTY_WRITE" }, params: { data: "a" } });
    const reply = await viewer.take("bulk", 1_000);
    worst = Math.max(worst, performance.now() - sent);
    expect(reply).toMatchObject({ id: "key" + i, result: { ok: true } });
  }
  expect(worst).toBeLessThan(1_000);
}

it("renews all 32 devices that return together within a minute", async () => {
  const { devices, admit } = await computer();
  const stats = trackCommands();
  const at = performance.now();
  const active = await Promise.all(devices.map(async device => {
    // The app's automatic reconnect schedule.
    for (const wait of [0, 2_000, 10_000, 30_000]) {
      if (wait) await delay(wait);
      try { return await admit(device); } catch (error) {
        // Only the sixteen pending places may be busy. Never retry a failed renewal.
        if (!(error instanceof RelayOpenError)) throw error;
      }
    }
    throw Error("A device never returned");
  }));
  const elapsed = Math.ceil(performance.now() - at);
  expect(stats.calls).toBeGreaterThanOrEqual(96);
  expect(stats.failures).toBe(0);
  expect(stats.longest).toBeLessThan(5_000);
  expect(active.every(device => !device.link.closed)).toBe(true);
  expect(elapsed).toBeLessThan(60_000);
}, 75_000);

function trackCommands() {
  const sockets = HostRelaySockets.prototype as unknown as { ask(command: object): Promise<unknown> };
  const stats = { calls: 0, failures: 0, longest: 0 };
  const original = sockets.ask;
  const commands = vi.spyOn(sockets, "ask").mockImplementation(async function (this: typeof sockets, command) {
    const at = performance.now();
    stats.calls++;
    try { return await original.call(this, command); }
    catch (error) { stats.failures++; throw error; }
    finally { stats.longest = Math.max(stats.longest, performance.now() - at); }
  });
  onTestFinished(() => { commands.mockRestore(); });
  return stats;
}

it("leaves room to renew while active devices continuously fill the control lane", async () => {
  const { devices, h, admit, connector, ingress } = await computer();
  const active = await Promise.all(devices.slice(0, 16).map(admit));
  const viewer = active[0]!;
  vi.spyOn(h.adapter, "operate").mockResolvedValue({ ok: true, result: {} });
  // Keep four admitted streams busy for over twenty seconds at the engine's control rate.
  const streams = [...ingress["admitted"]].filter(([, id]) => id !== devices[0]!.controllerId).slice(0, 4);
  for (const [stream] of streams) {
    for (let i = 0; i < 96; i++) stream.writeControl(encodeRemoteFrame({ type: "result", id: String(i), result: { ok: true } }));
  }
  await expect.poll(() => connector["waiting"].control.size).toBeGreaterThan(0);
  const stats = trackCommands();
  const at = performance.now();
  const join = admit(devices[16]!).then(device => {
    expect(performance.now() - at).toBeLessThan(20_000);
    return device;
  });
  const [added] = await Promise.all([join, typing(viewer)]);
  expect(stats.calls).toBeGreaterThanOrEqual(3);
  expect(stats.failures).toBe(0);
  expect([...active, added].every(device => !device.link.closed)).toBe(true);
}, 45_000);

it("keeps a working pair at capacity and frees another device's places when it is removed", async () => {
  await mf.dispose();
  await start("1", "dev", { MANY_DEVICES: "1", MANY_PASSES: "1" });
  const { authority, open, h } = await relayFixture();
  async function register(name: string) {
    const signer = generateDeviceKey().signer;
    const grant = h.controllers.register({ deviceKey: signer.publicKey, displayName: name, repositories: { web: FULL } });
    return { signer, controllerId: grant.controllerId, ...await authority.issueFor(grant, () => true) };
  }
  const kept = await register("Laptop"), removed = await register("Desktop");
  const room = await inspect(kept.session.roomId);
  await room.fill(3996, false);
  const device = await open(kept.session, kept.signer);
  const proof = await device.authenticate({ mode: "admit", controllerId: kept.controllerId });
  expect(proof.verify(await device.take())).toMatchObject({ type: "welcome", session: kept.session, reentry: kept.reentry });
  device.link.admit();
  expect(await room.ledger()).toMatchObject({ live: 4000 });

  h.controllers.revoke(removed.controllerId);
  await authority.flush();
  await expect.poll(async () => (await room.ledger()).live).toBe(3998);
  const passes = await room.passes();
  expect(passes[removed.session.passId]).toBeUndefined();
  expect(passes[removed.reentry.passId]).toBeUndefined();
  vi.spyOn(h.adapter, "read").mockResolvedValue({ ok: true, result: { data: "ok" } });
  await download(device, 2);
  expect(device.link.closed).toBe(false);
}, 20_000);
