// Healthy traffic must stay inside the room's per-host-socket rates: the room
// closes a stream that misses them with "quota". The senders here are the
// carriers' own RelayPump and RelayWire over the real worker.
import { afterEach, expect, it } from "vitest";
import { setup } from "./client";
import { download, frame, hostCarrier, settled, stream, wires } from "./carriers";
import { RELAY_SOCKET_RATES } from "../../desktop/src/engine/transport/relay-wire";
import { rateLimits } from "../src/meter";

it("paces to the room's own rates", () => {
  expect(RELAY_SOCKET_RATES).toEqual(rateLimits);
});

afterEach(() => {
  for (const wire of wires.splice(0)) wire.destroy();
});

it("delivers a burst of 300 small frames on one stream without a quota close", async () => {
  const s = await setup();
  const host = hostCarrier(s);
  const a = await stream(s, host);
  for (let i = 0; i < 300; i++) a.hostWire.write(frame(120, i));
  await settled(() => a.received.frames === 300, host.notices, a.notices);
}, 70_000);

it("carries a 24 MiB download at full speed on one stream without a quota close", async () => {
  const s = await setup();
  const host = hostCarrier(s);
  const a = await stream(s, host);
  const total = 24 * 1024 * 1024;
  await download(a.hostWire, total, 4 * 1024 * 1024, host.notices, a.notices);
  await settled(() => a.received.bytes === total + 6 * 4, host.notices, a.notices);
}, 70_000);

it("carries two 12 MiB downloads at once on one host socket without a quota close", async () => {
  const s = await setup();
  const host = hostCarrier(s);
  const a = await stream(s, host), b = await stream(s, host);
  const each = 12 * 1024 * 1024;
  const notices = [host.notices, a.notices, b.notices];
  await Promise.all([download(a.hostWire, each, 4 * 1024 * 1024, ...notices), download(b.hostWire, each, 4 * 1024 * 1024, ...notices)]);
  await settled(() => a.received.bytes === each + 3 * 4 && b.received.bytes === each + 3 * 4, ...notices);
}, 70_000);

it("keeps control frames first and small events moving beside a download on the same host socket", async () => {
  const s = await setup();
  const host = hostCarrier(s);
  const a = await stream(s, host), b = await stream(s, host);
  const notices = [host.notices, a.notices, b.notices];
  const total = 8 * 1024 * 1024;
  const downloading = download(a.hostWire, total, 4 * 1024 * 1024, ...notices);
  await settled(() => a.received.bytes > 1024 * 1024, ...notices);
  const sent: number[] = [];
  for (let i = 0; i < 10; i++) {
    sent.push(performance.now());
    a.hostWire.writeControl(frame(64, i));
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  for (let i = 0; i < 60; i++) b.hostWire.write(frame(120, i));
  await settled(() => a.received.control.length === 10 && b.received.frames === 60, ...notices);
  // Each control frame overtakes the queued download records instead of waiting behind them.
  for (const [i, at] of a.received.control.entries()) expect(at - sent[i]).toBeLessThan(1000);
  await downloading;
  await settled(() => a.received.bytes === total + 2 * 4, ...notices);
  expect(b.received.doneAt).toBeLessThan(a.received.doneAt);
}, 70_000);
