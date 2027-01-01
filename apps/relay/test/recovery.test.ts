import { afterEach, expect, it } from "vitest";
import { ed25519 } from "@noble/curves/ed25519.js";
import { inspect, open, request, setup } from "./client";
import { frame, hostCarrier, settled, stream, wires } from "./carriers";
import { register, ticket } from "./harness";
import type { Pass } from "../../../packages/protocol/src/relay/passes";

const day = 86_400_000;
/** The ID of a pass the harness stored with `fill`. */
const fill = (kind: "L" | "R", i: number) => "fill" + kind + String(i).padStart(3, "0") + "A".repeat(14);

afterEach(() => {
  for (const wire of wires.splice(0)) wire.destroy();
});

/** A pass of another registration, signed with the room key as the host's PassBook does. */
async function earlier(recovery = true) {
  const s = await setup({ recovery });
  const passes = [s.book.issue("recovery", Date.now()), s.book.issue("recovery", Date.now())];
  for (const pass of passes) await s.publish(pass);
  s.host.socket.close();
  const room = await inspect(s.roomId);
  await expect.poll(async () => (await room.inspect()).connections).toBe(0);
  await room.age(31 * day);
  await expect.poll(async () => (await room.inspect()).binding).toBeUndefined();
  const again = await setup({ recovery, registration: await ticket(s.owner, s.roomId, s.pair) });
  const sign = (pass: Omit<Pass, "signature">): Pass => {
    const { epoch, exp, passId, roomId, scope } = pass;
    const body = JSON.stringify({ epoch, exp, passId, roomId, scope });
    return { ...pass, signature: again.signer.sign(new TextEncoder().encode("zeros.remote.v4/room-pass\0" + body)) };
  };
  return { s, again, passes, room, sign };
}

it("names recovery only to a host that asks for it", async () => {
  const old = await setup();
  expect(Object.keys(old.ready).sort()).toEqual(["challenge", "epoch", "kind"]);
  const current = await setup({ recovery: true });
  expect(current.ready).toMatchObject({ kind: "ready", features: ["recovery"] });
  // Its streams reach only a host that can read them.
  const pass = await old.publish(old.book.issue("recovery", Date.now()));
  expect((await request("/stream", pass)).status).toBe(403);
  old.host.socket.close();
  current.host.socket.close();
});

it("carries a recovery pass across the room's expiry and registration again, through its host's restore only", async () => {
  const s = await setup({ recovery: true });
  const pass = await s.publish(s.book.issue("recovery", Date.now()));
  const room = await inspect(s.roomId);
  s.host.socket.close();
  await expect.poll(async () => (await room.inspect()).connections).toBe(0);
  // A 365-day recovery pass does not keep an idle room: it still expires after 30 days.
  await room.age(31 * day);
  await expect.poll(async () => (await room.inspect()).binding).toBeUndefined();
  expect((await request("/stream", pass)).status).toBe(410);

  const again = await setup({ recovery: true, registration: await ticket(s.owner, s.roomId, s.pair) });
  expect(again.ready.epoch).not.toBe(s.ready.epoch);
  expect((await request("/stream", pass)).status).toBe(403);
  for (let i = 0; i < 2; i++) {
    again.host.send({ kind: "restore", pass });
    expect(await again.host.json()).toEqual({ kind: "restored", passId: pass.passId });
  }
  // The certificate and a stream accept it under its own epoch, as an introduction only.
  expect((await request("/certificate", pass)).status).toBe(404);
  const c = await open("/stream", pass);
  const { stream, generation } = await c.json();
  expect(await again.host.json()).toEqual({ kind: "stream", stream, generation, passId: pass.passId, scope: "recovery" });
  c.socket.close();
  expect(await again.host.json()).toMatchObject({ kind: "ended", stream, generation });
  again.host.send({ kind: "revoke", passId: pass.passId });
  expect(await again.host.json()).toMatchObject({ kind: "revoked" });
  expect((await request("/stream", pass)).status).toBe(403);
  // Revocation sticks until the pass expires: a host restoring from an older list can't bring it back.
  again.host.send({ kind: "restore", pass });
  expect(await again.host.json()).toEqual({ kind: "restore-refused", passId: pass.passId, reason: "revoked" });
  expect((await request("/stream", pass)).status).toBe(403);
  expect(await room.passes()).toEqual({ [pass.passId]: true });
  again.host.socket.close();
});

it("refuses a pass it won't restore by name, and keeps the host and its admitted streams", async () => {
  const { again, passes: [pass], sign } = await earlier();
  const host = hostCarrier(again);
  const a = await stream(again, host);
  const session = again.book.issue("session", Date.now());
  const current = again.book.issue("recovery", Date.now());
  const expired = sign({ ...pass, exp: Date.now() - 1 });
  const refused = [
    [session, "invalid"],
    [current, "invalid"],
    [{ ...pass, exp: pass.exp - 1 }, "invalid"],
    [expired, "expired"],
  ] as const;
  for (const [candidate, reason] of refused) {
    again.host.send({ kind: "restore", pass: candidate });
    expect(await again.host.json()).toEqual({ kind: "restore-refused", passId: candidate.passId, reason });
  }
  again.host.send({ kind: "restore", pass });
  expect(await again.host.json()).toEqual({ kind: "restored", passId: pass.passId });
  // The same ID under another expiry, even signed, is not the pass the room holds.
  const other = sign({ ...pass, exp: pass.exp - 1000 });
  again.host.send({ kind: "restore", pass: other });
  expect(await again.host.json()).toEqual({ kind: "restore-refused", passId: pass.passId, reason: "conflict" });
  // Nothing above closed the host or the admitted stream.
  a.hostWire.write(frame(120, 1));
  await settled(() => a.received.frames === 1, a.notices, host.notices.filter((n) => n.kind === "relay-notice"));
  expect(a.notices).toEqual([]);
});

it("refuses a restore past the room's pass limit without closing the host", async () => {
  const { again, passes: [pass], room } = await earlier();
  await room.fill(4000, false);
  again.host.send({ kind: "restore", pass });
  expect(await again.host.json()).toEqual({ kind: "restore-refused", passId: pass.passId, reason: "limit" });
  // Still connected: once a pass is revoked there is room for it.
  again.host.send({ kind: "revoke", passId: fill("L", 0) });
  expect(await again.host.json()).toEqual({ kind: "revoked", passId: fill("L", 0) });
  again.host.send({ kind: "restore", pass });
  expect(await again.host.json()).toEqual({ kind: "restored", passId: pass.passId });
});

it("ends a host that restores faster than its control rate", async () => {
  const { again, passes: [pass], room } = await earlier();
  await room.freeze();
  // A new host socket starts with a full control bucket: 40 messages, then 20 a second.
  for (let i = 0; i < 41; i++) again.host.send({ kind: "restore", pass });
  for (let i = 0; i < 40; i++) expect(await again.host.json()).toEqual({ kind: "restored", passId: pass.passId });
  expect(await again.host.json()).toMatchObject({ kind: "relay-notice", code: "quota" });
});

it("keeps revoked recovery passes apart, evicting the earliest to expire", async () => {
  const { again, passes: [pass], room } = await earlier();
  again.host.send({ kind: "restore", pass });
  expect(await again.host.json()).toMatchObject({ kind: "restored" });
  await room.fill(4000, true);
  again.host.send({ kind: "revoke", passId: pass.passId });
  expect(await again.host.json()).toMatchObject({ kind: "revoked" });
  const stored = await room.passes();
  // Count inside the room instead of reading 4,000 values over the test connection.
  expect((await room.inspect()).passCount).toBe(4000);
  expect(await room.ledger()).toMatchObject({ live: 0, revoked: 4000 });
  expect(stored[pass.passId]).toBe(true);
  expect(stored[fill("R", 0)]).toBeUndefined();
  expect(stored[fill("R", 1)]).toBe(true);
  // Revoked passes don't count against the live limit: the host still publishes.
  await again.publish(again.book.issue("session", Date.now()));
});

it("closes a host that restores without asking for recovery, or sends a malformed pass", async () => {
  const { again, passes: [pass] } = await earlier(false);
  again.host.send({ kind: "restore", pass });
  expect(await again.host.json()).toMatchObject({ kind: "relay-notice", code: "paused" });
  const host = (await again.connect(true)).host;
  host.send({ kind: "restore", pass: { ...pass, passId: "short" } });
  expect(await host.json()).toMatchObject({ kind: "relay-notice", code: "paused" });
});

it("keeps a removed room's ID for its own room key", async () => {
  const s = await setup();
  s.host.socket.close();
  expect(await s.ledger.remove(s.owner, s.roomId, s.slot)).toBe("removed");
  // Another key, under another account, cannot take the ID while devices may still hold its recovery passes.
  const other = await ticket(undefined, s.roomId, ed25519.keygen());
  expect(await register(other.headers)).toBe(409);
  // The same key binds it again, which ends the reservation.
  const same = await ticket(s.owner, s.roomId, s.pair);
  expect(await register(same.headers)).toBe(201);
});
