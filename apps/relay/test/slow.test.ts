import { afterEach, expect, it } from "vitest";
import { inspect, setup } from "./client";
import { mf, start } from "./harness";
import { download, frame, hostCarrier, settled, stream, wires } from "./carriers";

const headers = { "x-relay-features": "slow, split-rates" };
afterEach(() => { for (const wire of wires.splice(0)) wire.destroy(); });

async function restart(slow: boolean) {
  await mf.dispose();
  await start("1", "dev", { SLOW_AFTER_DAILY: slow ? "1" : "0" });
}

it.each([[false, true], [true, false]])("keeps the old close with switch %s and host opt-in %s", async (enabled, asked) => {
  await restart(enabled);
  const s = await setup({ headers: asked ? headers : {} });
  const h = hostCarrier(s), a = await stream(s, h, { headers });
  await (await inspect(s.roomId)).impair("daily");
  a.hostWire.write(frame(80, 1));
  await expect.poll(() => a.notices[0]?.code).toBe("quota-daily");
});

it("slows one room across rollover and reconnect, preserving control and bulk traffic", async () => {
  await restart(true);
  const s = await setup({ headers });
  const h = hostCarrier(s), a = await stream(s, h, { headers }), old = await stream(s, h);
  const room = await inspect(s.roomId);
  await room.impair("daily");
  a.hostWire.write(frame(80, 1));
  await expect.poll(() => a.notices[0]?.kind).toBe("pace");
  expect(a.notices[0]).toMatchObject({ slow: true, resetIn: expect.any(Number) });
  expect(await s.host.json()).toMatchObject({ kind: "pace", slow: true });
  await settled(() => a.received.frames === 1, a.notices, h.notices);
  const added = await stream(s, h, { headers });
  expect(added.opened).toMatchObject({ slow: true });
  const bytes = 10 * 1024 * 1024;
  const file = download(a.hostWire, bytes, 1024 * 1024, h.notices, a.notices);
  const began = performance.now();
  a.hostWire.writeControl(frame(80, 2));
  a.controllerWire.writeControl(frame(80, 3));
  await settled(() => !!a.received.control.length && !!a.uploaded.control.length, a.notices, h.notices);
  expect(performance.now() - began).toBeLessThan(1000);
  await file;
  await settled(() => a.received.frames === 11, a.notices, h.notices);
  expect(a.received.bytes).toBe(bytes + 10 * 4 + 84);
  expect(old.notices).toEqual([]);
  expect(a.notices).toHaveLength(1);
  await room.impair("rollover");
  old.hostWire.write(frame(80, 4));
  await expect.poll(() => a.notices.length).toBe(2);
  expect(a.notices[1]).toEqual({ kind: "pace", slow: false });
  expect(old.notices).toEqual([]);
}, 40_000);

it("keeps counting over the allowance after a room restart and sends the pace on host reconnect", async () => {
  await restart(true);
  const s = await setup({ headers });
  const h = hostCarrier(s), a = await stream(s, h, { headers });
  const room = await inspect(s.roomId);
  await room.impair("daily");
  a.hostWire.write(frame(110, 1));
  await expect.poll(() => a.notices[0]?.kind).toBe("pace");
  await settled(() => a.received.frames === 1, a.notices, h.notices);
  const before = await room.inspect();
  expect(before.usage!.messages - before.usage!.reservedMessages + before.progress!.messages).toBeGreaterThan(1_000_000);
  await restart(true);
  const back = await s.connect();
  expect(back.ready).toMatchObject({ slow: true, resetIn: expect.any(Number) });
  // A replacement socket starts with empty rate buckets. Let the first publication fit.
  await new Promise(resolve => setTimeout(resolve, 200));
  const again = await stream({ ...s, ...back }, hostCarrier({ ...s, ...back }), { headers });
  expect(again.opened).toMatchObject({ slow: true });
  again.hostWire.write(frame(110, 2));
  await settled(() => again.received.frames === 1, again.notices);
});
