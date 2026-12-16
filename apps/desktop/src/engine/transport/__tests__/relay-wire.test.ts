import { expect, it, onTestFinished } from "vitest";
import { randomToken, relayContext } from "@zeros/protocol/relay/credentials";
import { beginRelay } from "@zeros/protocol/relay/noise";
import { RelayKeys } from "@zeros/protocol/relay/rotation";
import { generateDeviceKey } from "../../host/device-keys";
import { decodeRelayFrame, RelayPump, RelayWire } from "../relay-wire";
import { encodeRemoteFrame } from "../remote-frames";

function setup(pump = new RelayPump(), streamId = 1n) {
  const keys = new RelayKeys(generateDeviceKey().signer, { environment: "dev", roomId: randomToken(16) });
  const cert = keys.current(Date.now());
  const a = beginRelay(relayContext(cert), Buffer.from(cert.relayKey, "base64url"));
  const b = keys.accept(cert.generation, a.message, Date.now());
  const id = { streamId, generation: 1 };
  const out: unknown[] = [];
  const back: unknown[] = [];
  const lanes: number[] = [];
  const sink = {
    bufferedAmount: 0,
    send(packet: Uint8Array) {
      lanes.push(packet[2]);
      controller.packet(packet);
    },
    close() {},
  };
  const host = new RelayWire(pump, id, b.session, sink, "host", bytes => back.push(decodeRelayFrame(bytes)));
  const controller = new RelayWire(new RelayPump(), id, a.finish(b.message), {
    send(packet) { host.packet(packet); }, close() {},
  }, "controller", bytes => out.push(decodeRelayFrame(bytes)));
  host.stream.admit();
  controller.stream.admit();
  onTestFinished(() => { host.destroy(); controller.destroy(); });
  return { host, controller, out, back, lanes, sink, pump };
}

const tick = () => new Promise<void>(resolve => setImmediate(resolve));

it("prioritizes answers on a stalled stream and keeps serving other devices", async () => {
  const a = setup();
  const b = setup(a.pump, 2n);
  a.controller.pauseBulk(true);
  const text = "x".repeat(4 * 1024 * 1024);
  a.host.write(encodeRemoteFrame(text));
  await expect.poll(() => a.lanes.length).toBe(3);
  a.controller.writeControl(encodeRemoteFrame("cancel"));
  a.host.writeControl(encodeRemoteFrame("answer"));
  b.host.write(encodeRemoteFrame("other"));
  await expect.poll(() => a.back).toEqual(["cancel"]);
  await expect.poll(() => a.out).toEqual(["answer"]);
  expect(b.out).toEqual(["other"]);
  expect(a.lanes).toEqual([0, 0, 0, 1]);
  a.controller.pauseBulk(false);
  await expect.poll(() => a.out.length).toBe(2);
  expect(a.out[1]).toBe(text);
});

it("drops unsent results including a partially sent one on access loss", async () => {
  const a = setup();
  a.host.write(encodeRemoteFrame("x".repeat(400_000)));
  await tick();
  expect(a.lanes).toEqual([0]);
  a.host.end(encodeRemoteFrame("revoked"));
  await expect.poll(() => a.host.destroyed).toBe(true);
  expect(a.out).toEqual(["revoked"]);
  expect(a.lanes.filter(l => l === 0)).toHaveLength(1);
});

it("closes without sending more bulk when a terminal frame cannot immediately get credit", async () => {
  const a = setup();
  a.host.writeControl(encodeRemoteFrame("y".repeat(24000)));
  await tick();
  a.sink.send = packet => { a.lanes.push(packet[2]); };
  a.host.writeControl(encodeRemoteFrame("y".repeat(24000)));
  await tick();
  a.host.write(encodeRemoteFrame("x".repeat(400_000)));
  await tick();
  const count = a.lanes.length;
  a.host.end(encodeRemoteFrame("z".repeat(24000)));
  await tick();
  await tick();
  expect(a.lanes.slice(count)).not.toContain(0);
});
