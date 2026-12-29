import { expect, it } from "vitest";
import { inspect, open, setup } from "./client";
import { mf, start } from "./harness";

const headers = { "x-relay-features": "recovery, many-passes" };
async function restart(on = true) {
  await mf.dispose();
  await start("1", "dev", { MANY_PASSES: on ? "1" : "0" });
}

it("keeps the original close at 257 with the switch off, including for a new computer", async () => {
  await restart(false);
  const s = await setup({ headers });
  expect(s.ready.features).toEqual(["recovery"]);
  const room = await inspect(s.roomId);
  await room.fill(255, false);
  await s.publish(s.book.issue("session", Date.now()));
  s.host.send(s.publication(s.book.issue("session", Date.now())));
  await expect.poll(async () => (await room.inspect()).connections).toBe(0);
});

it("counts without a scan until expiry, checks again at 4000 and refuses just the publication", async () => {
  await restart();
  const s = await setup({ headers });
  expect(s.ready.features).toEqual(["recovery", "many-passes"]);
  const room = await inspect(s.roomId);
  await room.fill(3998, false);
  const first = await s.publish(s.book.issue("session", Date.now(), Date.now() + 60_000));
  const { scans } = await room.ledger();
  const kept = await s.publish(s.book.issue("session", Date.now()));
  expect(await room.ledger()).toMatchObject({ scans, live: 4000 });
  const client = await open("/stream", kept);
  expect(await s.host.json()).toMatchObject({ kind: "stream" });
  const extra = s.book.issue("session", Date.now());
  s.host.send(s.publication(extra));
  expect(await s.host.json()).toEqual({ kind: "publish-refused", passId: extra.passId });
  expect((await room.ledger()).scans).toBeGreaterThan(scans);
  expect(client.socket.readyState).toBe(1);
  await room.later(61_000);
  await s.publish(s.book.issue("session", Date.now() + 61_000));
  expect((await room.passes())[first.passId]).toBeUndefined();
  expect((await room.ledger()).live).toBe(4000);
  s.host.send({ kind: "revoke", passId: extra.passId });
  expect(await s.host.json()).toMatchObject({ kind: "revoked" });
  expect((await room.ledger()).live).toBe(4000);
});

it("leaves room for revocation on an old connection, closing once at sixteen missing answers", async () => {
  await restart();
  const s = await setup({ recovery: true });
  expect(s.ready.features).toEqual(["recovery"]);
  const room = await inspect(s.roomId);
  await room.fill(3999, false);
  const older = await s.publish(s.book.issue("session", Date.now()));
  const tryAgain = () => s.host.send(s.publication(s.book.issue("session", Date.now())));
  for (let i = 0; i < 15; i++) tryAgain();
  s.host.send({ kind: "revoke", passId: older.passId });
  expect(await s.host.json()).toEqual({ kind: "revoked", passId: older.passId });
  await s.publish(s.book.issue("session", Date.now()));
  tryAgain();
  await expect.poll(async () => (await room.inspect()).connections).toBe(0);
});

it("keeps recovery revocations separately even if the same revoke is retried", async () => {
  await restart();
  const s = await setup({ headers });
  const room = await inspect(s.roomId);
  await room.fill(4000, true);
  const pass = await s.publish(s.book.issue("recovery", Date.now()));
  for (let i = 0; i < 2; i++) {
    s.host.send({ kind: "revoke", passId: pass.passId });
    expect(await s.host.json()).toMatchObject({ kind: "revoked" });
  }
  const stored = await room.passes();
  expect(stored[pass.passId]).toBe(true);
  expect(stored["fillR000" + "A".repeat(14)]).toBeUndefined();
  expect(Object.keys(stored)).toHaveLength(4000);
  expect(await room.ledger()).toMatchObject({ live: 0, revoked: 4000 });
});

it("rolls the count back together with the pass and recounts a seemingly full room", async () => {
  await restart();
  const s = await setup({ headers }), room = await inspect(s.roomId);
  const pass = await s.publish(s.book.issue("session", Date.now()));
  await room.rollback(pass.passId);
  expect((await room.passes())[pass.passId]).toBe(false);
  expect((await room.ledger()).live).toBe(1);
  await room.miscount();
  await s.publish(s.book.issue("session", Date.now()));
  expect((await room.ledger()).live).toBe(2);
});

it("keeps another device's pass through 4001 replacements ten minutes apart", async () => {
  await restart();
  const s = await setup({ headers }), room = await inspect(s.roomId);
  const first = await s.publish(s.book.issue("recovery", Date.now()));
  const other = await s.publish(s.book.issue("recovery", Date.now()));
  const { scans } = await room.ledger();
  const latest = await room.replaceRecovery(first.passId, 4001, 10 * 60_000);
  const stored = await room.passes();
  expect(stored[first.passId]).toBeUndefined();
  expect(stored[latest]).toBe(false);
  expect(stored[other.passId]).toBe(false);
  expect(Object.keys(stored)).toHaveLength(4002);
  expect(await room.ledger()).toMatchObject({ live: 2, revoked: 4000 });
  expect((await room.ledger()).scans - scans).toBeLessThan(4);
}, 30_000);

it.each([false, true])("lets an older computer revoke on reconnect and renew all four devices without a second close (%s)", async expanded => {
  await restart(expanded);
  const s = await setup({ recovery: true }), room = await inspect(s.roomId);
  // Four pairs plus four recovery passes. At capacity the original room closes on the first extra publication.
  await room.fill((expanded ? 4000 : 256) - 12, false);
  const scopes = Array.from({ length: 4 }, () => ["session", "reentry", "recovery"] as const).flat();
  const prior = [];
  for (const scope of scopes) prior.push(await s.publish(s.book.issue(scope, Date.now())));
  for (let i = 0; i < (expanded ? 16 : 1); i++)
    s.host.send(s.publication(s.book.issue("session", Date.now())));
  await expect.poll(async () => (await room.inspect()).connections).toBe(0);
  await room.later(3000);
  const back = await s.connect();
  for (const pass of prior) {
    back.host.send({ kind: "revoke", passId: pass.passId });
    expect(await back.host.json()).toEqual({ kind: "revoked", passId: pass.passId });
  }
  for (const scope of scopes) await back.publish(back.book.issue(scope, Date.now()));
  expect(back.host.socket.readyState).toBe(1);
});
