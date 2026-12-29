import { expect, it, onTestFinished, vi } from "vitest";
import { randomToken, relayContext } from "@zeros/protocol/relay/credentials";
import { beginRelay } from "@zeros/protocol/relay/noise";
import { RelayKeys } from "@zeros/protocol/relay/rotation";
import { generateDeviceKey } from "../../host/device-keys";
import { decodeRelayFrame, RelayPace, RelayPump, RelayWire } from "../relay-wire";
import { encodeRemoteFrame } from "../remote-frames";

// Scheduling and access-loss behaviour, without the room's pacing; the pacing tests below cover that.
function setup(pump = new RelayPump(null), streamId = 1n) {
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
    close(why?: string) { ended.push(why); },
  };
  const ended: (string | undefined)[] = [], refuses = { on: false };
  const host = new RelayWire(pump, id, b.session, sink, "host", bytes => back.push(decodeRelayFrame(bytes)));
  const controller = new RelayWire(new RelayPump(null), id, a.finish(b.message), {
    send(packet) { host.packet(packet); }, close(why) { ended.push(why); },
  }, "controller", bytes => { if (refuses.on) throw new Error("refused"); out.push(decodeRelayFrame(bytes)); });
  host.stream.admit();
  controller.stream.admit();
  onTestFinished(() => { host.destroy(); controller.destroy(); });
  return { host, controller, out, back, lanes, sink, pump, ended, refuses };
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

it("paces each lane to its share of the room's rates, starting empty, and says how long to wait", () => {
  let now = 0;
  const pace = new RelayPace(0.5, () => now);
  expect(pace.wait("bulk", 296)).toBe(40);
  now = 40;
  expect(pace.wait("bulk", 296)).toBe(0);
  pace.spend("bulk", 296);
  expect(pace.wait("bulk", 296)).toBe(40);
  now = 10_000;
  // Bursts and capacity refill to their share and no further: 100 messages, 4 MiB.
  for (let i = 0; i < 100; i++) {
    expect(pace.wait("bulk", 1)).toBe(0);
    pace.spend("bulk", 1);
  }
  expect(pace.wait("bulk", 1)).toBe(40);
  now = 1_000_000;
  pace.spend("bulk", 4 * 1024 * 1024);
  expect(pace.wait("bulk", 1024 * 1024)).toBe(1000);
  // The largest control record fits even though a share of the room's 64 KiB is smaller.
  expect(pace.wait("control", 32_808)).toBe(0);
});

it("wakes a paced pump after the refill instead of dropping or spinning", async () => {
  const a = setup(new RelayPump(new RelayPace()));
  for (let i = 0; i < 3; i++) a.host.write(encodeRemoteFrame("event " + i));
  await tick();
  expect(a.out).toEqual([]);
  await expect.poll(() => a.out, { timeout: 2000 }).toEqual(["event 0", "event 1", "event 2"]);
});

it("paces at a new share from then on, keeping what was already spent", () => {
  let now = 0;
  const pace = new RelayPace(0.45, () => now);
  now = 10_000;
  for (let i = 0; i < 90; i++) pace.spend("bulk", 1);
  expect(pace.wait("bulk", 1)).toBeGreaterThan(0);
  pace.setShare(0.8);
  // 40 records a second now refill the empty bucket.
  expect(pace.wait("bulk", 1)).toBe(25);
  now += 10_000;
  for (let i = 0; i < 160; i++) {
    expect(pace.wait("bulk", 1)).toBe(0);
    pace.spend("bulk", 1);
  }
  expect(pace.wait("bulk", 1)).toBe(25);
});

it("tells its carrier why it ended the stream by itself, and nothing when the reader or the other side did", async () => {
  const damaged = setup();
  damaged.controller.packet(new Uint8Array(64)); expect(damaged.ended).toEqual(["damaged-record"]);
  const full = setup();
  for (let i = 0; i <= 2048; i++) full.controller.write(encodeRemoteFrame(i));
  expect([full.controller.destroyed, full.ended]).toEqual([true, ["too-much-waiting"]]);
  // The reader names the message that it refuses.
  const refused = setup(); refused.refuses.on = true; refused.host.writeControl(encodeRemoteFrame("later"));
  await expect.poll(() => refused.controller.destroyed).toBe(true); expect(refused.ended).toEqual([undefined]);
  const closed = setup(); closed.host.end(encodeRemoteFrame("last"));
  await expect.poll(() => [closed.host.destroyed, closed.controller.destroyed]).toEqual([true, true]); expect(closed.ended).toEqual([undefined, undefined]);
});

it("ends a stream after a day, and says that", () => {
  vi.useFakeTimers(); onTestFinished(() => { vi.useRealTimers(); });
  const { ended } = setup(); vi.advanceTimersByTime(86_400_000 - 1); expect(ended).toEqual([]);
  vi.advanceTimersByTime(1); expect(ended).toEqual(["lasted-a-day", "lasted-a-day"]);
});

it("paces at four bulk records per admitted device and keeps byte and control rates fixed", () => {
  let now = 0;
  const pace = new RelayPace(0.8, () => now);
  pace.setShare(0.8, 32);
  expect(pace.wait("bulk", 1)).toBe(8);
  now = 1000;
  for (let i = 0; i < 128; i++) {
    expect(pace.wait("bulk", 1)).toBe(0);
    pace.spend("bulk", 1);
  }
  expect(pace.wait("bulk", 1)).toBe(8);
  pace.setShare(0.8, 4);
  expect(pace.wait("bulk", 1)).toBe(25);
  const ordinary = new RelayPace(0.8, () => now);
  const many = new RelayPace(0.8, () => now);
  many.setShare(0.8, 32);
  for (const lane of ["control", "bulk"] as const)
    expect(many.wait(lane, 65536)).toBe(ordinary.wait(lane, 65536));
});
