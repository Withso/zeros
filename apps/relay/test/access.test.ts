import { it, expect } from "vitest";
import { ed25519 } from "@noble/curves/ed25519.js";
import { issueCertificate } from "../../../packages/protocol/src/relay/credentials";
import { id, key, mf, start, ticket, register } from "./harness";
import { signed, request, open, setup, inspect } from "./client";
it("accepts only a fresh host proof and a published signed pass, then revokes it across restart", async () => {
  const { host, book, publish, proof, roomId } = await setup();
  expect((await request("/host", proof)).status).toBe(401);
  // A host proof from a skewed clock is refused with the Relay's time, so the host can say why.
  const skewed = await request("/host", { ...proof, at: Date.now() - 60_000 });
  expect(skewed.status).toBe(401);
  expect(Math.abs(Date.parse(skewed.headers.get("Date") ?? "") - Date.now())).toBeLessThan(5000);
  const pass = book.issue("session", Date.now());
  expect((await request("/stream", pass)).status).toBe(403);
  await publish(pass);
  for (const altered of [
    { ...pass, exp: pass.exp + 1 },
    { ...pass, passId: id() },
    { ...pass, extra: true },
  ]) {
    expect((await request("/stream", altered)).status).toBe(401);
  }
  expect((await request("/stream", { ...pass, roomId: id() })).status).toBe(410);
  const cert = issueCertificate(
    signed(ed25519.keygen()),
    { roomId, environment: "dev" },
    1,
    key(),
    Date.now(),
  );
  host.send({ kind: "certificate", certificate: cert });
  expect(await host.json()).toEqual({ kind: "stored", generation: 1 });
  expect(await (await request("/certificate", pass)).json()).toEqual(cert);
  const controller = await open("/stream", pass);
  expect(await controller.json()).toMatchObject({ kind: "stream" });
  expect(await host.json()).toMatchObject({
    kind: "stream",
    passId: pass.passId,
  });
  host.send({ kind: "revoke", passId: pass.passId });
  expect(await controller.json()).toMatchObject({
    kind: "relay-notice",
    code: "pass-revoked",
  });
  expect(await host.json()).toMatchObject({ kind: "revoked" });
  expect((await request("/certificate", pass)).status).toBe(403);
  host.socket.close();
  await mf.dispose();
  await start();
  expect((await request("/stream", pass)).status).toBe(403);
});

const day = 86400000;
it("retains an idle room until its last live reentry expiry and then releases the owner slot", async () => {
  const { roomId, host, publish, book, owner, headers } = await setup();
  const room = await inspect(roomId);
  const live = await publish(
    book.issue("reentry", Date.now(), Date.now() + 50 * day),
  );
  const later = await publish(book.issue("reentry", Date.now()));
  await expect
    .poll(async () => (await room.inspect()).deadline)
    .toBe(later.exp);
  host.send({ kind: "revoke", passId: later.passId });
  await host.json();
  await expect.poll(async () => (await room.inspect()).deadline).toBe(live.exp);
  host.socket.close();
  await expect.poll(async () => (await room.inspect()).connections).toBe(0);
  await room.age(31 * day);
  await expect.poll(async () => (await room.inspect()).deadline).toBe(live.exp);
  expect(await register(headers)).toBe(204);
  const a = await ticket(owner);
  await register(a.headers);
  const idle = await inspect(a.roomId);
  await idle.age(31 * day);
  await expect.poll(async () => (await idle.inspect()).binding).toBeUndefined();
  expect(await register(a.headers)).toBe(401);
  await ticket(owner);
  await ticket(owner);
});

it("blocks an old host after replacement and removes all passes on owner deletion", async () => {
  const a = await setup();
  const pass = await a.publish(a.book.issue("session", Date.now()));
  const c = await open("/stream", pass);
  await c.json();
  await a.host.json();
  const next = await a.connect();
  expect(await c.json()).toMatchObject({ code: "replaced" });
  expect(await a.host.json()).toMatchObject({ code: "replaced" });
  expect(await a.ledger.remove(a.owner, a.roomId, a.slot)).toBe("removed");
  expect(await next.host.json()).toMatchObject({ code: "pass-revoked" });
  // A room that is gone says so, unlike a refused proof, so nobody keeps retrying it.
  for (const [path, proof] of [["/stream", pass], ["/certificate", pass], ["/host", a.proof]] as const) {
    const response = await request(path, proof);
    expect([path, response.status, response.headers.get("X-Relay-Notice")]).toEqual([path, 410, "room-unknown"]);
  }
  expect(await a.ledger.remove(a.owner, a.roomId, a.slot)).toBe("absent");
});

it.each(["pairing", "reentry", "recovery"] as const)(
  "counts %s uses through a restart and limits simultaneous attempts",
  async (scope) => {
    const a = await setup({ recovery: scope === "recovery" });
    const pass = await a.publish(a.book.issue(scope, Date.now()));
    const limit = scope === "pairing" ? 4 : 6;
    for (let i = 0; i < limit; i++) {
      const c = await open("/stream", pass);
      await c.json();
      if (i === 0) expect((await request("/stream", pass)).status).toBe(409);
      c.socket.close();
      const room = await inspect(a.roomId);
      await expect.poll(async () => (await room.inspect()).connections).toBe(1);
    }
    a.host.socket.close();
    await mf.dispose();
    await start();
    await a.connect();
    expect((await request("/stream", pass)).status).toBe(
      scope === "pairing" ? 403 : 429,
    );
  },
  15000,
);

it("reclaims revoked slots without allowing publication replay on either side of a host restart", async () => {
  const s = await setup();
  const pass = s.book.issue("session", Date.now());
  await s.publish(pass);
  s.host.send({ kind: "revoke", passId: pass.passId });
  expect(await s.host.json()).toMatchObject({ kind: "revoked" });
  const room = await inspect(s.roomId);
  expect((await room.inspect()).passCount).toBe(0);
  s.host.send(s.publication(pass));
  expect(await s.host.json()).toMatchObject({ code: "paused" });
  const next = await s.connect();
  next.host.send(s.publication(pass));
  expect(await next.host.json()).toMatchObject({ code: "paused" });
  const fresh = await s.connect();
  const newer = await fresh.publish(fresh.book.issue("session", Date.now()));
  fresh.host.send({ kind: "revoke", passId: newer.passId });
  expect(await fresh.host.json()).toMatchObject({ kind: "revoked" });
  fresh.host.send({ ...fresh.publication(newer), sequence: 2 });
  expect(await fresh.host.json()).toMatchObject({ code: "paused" });
  expect((await request("/stream", newer)).status).toBe(403);
  expect((await request("/stream", pass)).status).toBe(403);
});

it("retires a timed staging room even with a connected host and a long re-entry pass", async () => {
  const s = await setup();
  await s.publish(s.book.issue("reentry", Date.now()));
  const room = await inspect(s.roomId);
  await room.expireRun();
  expect(await s.host.json()).toMatchObject({ code: "pass-revoked" });
  await expect.poll(async () => (await room.inspect()).binding).toBeUndefined();
  expect(await register(s.headers)).toBe(401);
});

it("publishes within the room lifetime even with the maximum admitted host clock lead", async () => {
  const { book, publish, host } = await setup();
  for (const scope of ["pairing", "session", "reentry"] as const) {
    const now = Date.now();
    const pass = book.issue(scope, now + 5000);
    const limit = { pairing: 45 * 60000, session: 7 * day, reentry: 90 * day };
    expect(pass.exp).toBe(now + limit[scope]);
    await publish(pass);
    const earlier = now + 60000;
    expect(book.issue(scope, now + 5000, earlier).exp).toBe(earlier);
  }
  host.socket.close();
});

it.each(["a removed device", "a pass with another signature"])("counts the host and each accepted device apart from %s", async who => {
  const s = await setup();
  const removed = await s.publish(s.book.issue("session", Date.now())), other = await s.publish(s.book.issue("session", Date.now()));
  s.host.send({ kind: "revoke", passId: removed.passId });
  expect(await s.host.json()).toMatchObject({ kind: "revoked" });
  const proof = who === "a removed device" ? removed : { ...removed, signature: other.signature };
  const answers = new Set<number>();
  for (let i = 0; i < 60; i++) for (const path of ["/stream", "/certificate", "/host"]) answers.add((await request(path, proof)).status);
  expect(answers).not.toContain(101);
  expect.soft((await request("/stream", other)).status).toBe(101);
  expect.soft(await s.connect().then(() => "connected", (error: Error) => error.message.slice(0, 80))).toBe("connected");
});
