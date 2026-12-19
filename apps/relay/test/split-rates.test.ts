// Each socket spends its own buckets, so several clients and the host can
// each use most of a socket's rates at once. Only a peer that asks with
// `x-relay-features: split-rates` is told so, and told `quota-daily`; older
// peers parse room messages strictly and see exactly what they always did.
import { afterEach, expect, it } from "vitest";
import { inspect, open, request, setup } from "./client";
import { download, frame, hostCarrier, quotaIn, settled, stream, wires, type Notice } from "./carriers";
import { RelayPace } from "../../desktop/src/engine/transport/relay-wire";
import { untilReset } from "../src/meter";

const SPLIT = { "x-relay-features": "split-rates" };

afterEach(() => {
  for (const wire of wires.splice(0)) wire.destroy();
});

it("sends a peer that doesn't ask exactly today's messages", async () => {
  const s = await setup();
  expect(Object.keys(s.ready).sort()).toEqual(["challenge", "epoch", "kind"]);
  const a = await stream(s, hostCarrier(s));
  expect(Object.keys(a.opened).sort()).toEqual(["generation", "kind", "stream"]);
  expect(Object.keys(a.announced).sort()).toEqual(["generation", "kind", "passId", "scope", "stream"]);
  const other = await setup({ "x-relay-features": "split-rates, more" });
  expect(other.ready.rates).toBeUndefined();
});

it("names split rates, through the Worker, to a host and a client that ask", async () => {
  const s = await setup(SPLIT);
  expect(s.ready).toMatchObject({ kind: "ready", rates: "split" });
  const a = await stream(s, hostCarrier(s), { headers: SPLIT });
  expect(a.opened).toMatchObject({ kind: "stream", rates: "split" });
  // The host's own stream announcement is unchanged.
  expect(Object.keys(a.announced).sort()).toEqual(["generation", "kind", "passId", "scope", "stream"]);
});

it("carries two clients' uploads at the split share while the host replies, without a quota close", async () => {
  const s = await setup(SPLIT);
  const host = hostCarrier(s, new RelayPace(0.8));
  const a = await stream(s, host, { headers: SPLIT, pace: new RelayPace(0.8) });
  const b = await stream(s, host, { headers: SPLIT, pace: new RelayPace(0.8) });
  const notices = [host.notices, a.notices, b.notices];
  const each = 12 * 1024 * 1024;
  const replies = (async () => {
    for (let i = 0; i < 40; i++) {
      a.hostWire.write(frame(120, i));
      b.hostWire.write(frame(120, i));
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  })();
  await Promise.all([
    download(a.controllerWire, each, 4 * 1024 * 1024, ...notices),
    download(b.controllerWire, each, 4 * 1024 * 1024, ...notices),
    replies,
  ]);
  await settled(() => a.uploaded.bytes === each + 3 * 4 && b.uploaded.bytes === each + 3 * 4 &&
    a.received.frames === 40 && b.received.frames === 40, ...notices);
}, 70_000);

async function daily(headers: Record<string, string>) {
  const s = await setup(SPLIT);
  const host = hostCarrier(s);
  const a = await stream(s, host, { headers });
  const room = await inspect(s.roomId);
  await room.impair("daily");
  a.hostWire.write(frame(120, 1));
  await expect.poll(() => a.notices.length).toBeGreaterThan(0);
  expect(await s.host.json()).toMatchObject({ kind: "ended" });
  return { s, host, a, room };
}

it("closes only the stream with quota-daily when the day's allowance is used, and the host stays connected", async () => {
  const before = Date.now();
  const { s, host, a, room } = await daily(SPLIT);
  // The room says how long until its own reset, so a client with a skewed clock waits for the room's day.
  expect(a.notices).toEqual([{ kind: "relay-notice", code: "quota-daily", resetIn: expect.any(Number) }]);
  const { resetIn } = a.notices[0] as { resetIn: number };
  expect(resetIn).toBeGreaterThanOrEqual(untilReset(Date.now()));
  expect(resetIn).toBeLessThanOrEqual(untilReset(before));
  expect(host.notices.find((notice) => notice.kind === "ended")).toMatchObject({ code: "quota-daily" });
  // The host socket still serves: it publishes, and once the day turns over a new stream carries records.
  await room.impair("rollover");
  const b = await stream(s, host, { headers: SPLIT });
  b.hostWire.write(frame(120, 2));
  await settled(() => b.received.frames === 1, b.notices, host.notices.filter((notice: Notice) => notice.code !== "quota-daily"));
});

it("tells a client that doesn't ask plain quota for the day's allowance, and the host quota-daily", async () => {
  const { host, a } = await daily({});
  expect(a.notices).toEqual([{ kind: "relay-notice", code: "quota" }]);
  expect(host.notices.find((notice) => notice.kind === "ended")).toMatchObject({ code: "quota-daily" });
  expect(quotaIn([a.notices])).toBeDefined();
});

it("never passes an unknown feature to the room", async () => {
  const s = await setup({ "x-relay-features": "anything" });
  expect(s.ready.rates).toBeUndefined();
  const pass = await s.publish(s.book.issue("session", Date.now()));
  const c = await open("/stream", pass, { "x-relay-features": "split" });
  expect(Object.keys(await c.json()).sort()).toEqual(["generation", "kind", "stream"]);
  // `/certificate` never carries features to the room, even the one it knows.
  await request("/certificate", pass, SPLIT);
  expect((await (await inspect(s.roomId)).inspect()).features).toEqual({ "/host": "none", "/stream": "none", "/certificate": "none" });
  await open("/stream", pass, SPLIT);
  expect((await (await inspect(s.roomId)).inspect()).features["/stream"]).toBe("split-rates");
});
