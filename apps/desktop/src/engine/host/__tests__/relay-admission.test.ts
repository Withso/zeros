import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { answerChallenge, introduce } from "@zeros/protocol/relay/admission";
import { randomToken, relayContext } from "@zeros/protocol/relay/credentials";
import { beginRelay } from "@zeros/protocol/relay/noise";
import { PassBook, type Pass } from "@zeros/protocol/relay/passes";
import { respondToOffer, verifyReply } from "@zeros/protocol/relay/replies";
import { RelayKeys } from "@zeros/protocol/relay/rotation";
import { HostControllers } from "../controllers";
import { generateDeviceKey } from "../device-keys";
import { openHostStateDb } from "../host-db";
import { HostRelayAdmission } from "../relay-admission";
import type { RelayBroker } from "../relay-routes";

const input = { repositories: { web: ["read" as const] } };
const minute = 60_000;
const device = () => generateDeviceKey().signer;

function fixture() {
  const folder = mkdtempSync(path.join(os.tmpdir(), "relay-"));
  const file = path.join(folder, "host.db");
  const clock = { time: Date.now() };
  const now = () => clock.time;
  const host = device();
  const room = { roomId: randomToken(16), environment: "dev" as const };
  const id = { hostId: randomUUID(), profileId: randomUUID() };
  const pin = { ...id, hostKey: host.publicKey };
  const keys = new RelayKeys(host, room);
  const cert = keys.current(now());
  const book = new PassBook(device(), room.roomId, 1);
  const invitationKey = randomBytes(32);
  const revoked: string[] = [];
  const broker: RelayBroker = {
    async issue(scope, until) { return book.issue(scope, now(), until); },
    async revoke(passId) { revoked.push(passId); book.revoke(passId); },
  };
  const start = () => {
    const bootId = randomUUID();
    const db = openHostStateDb(file, { bootId, now });
    const controllers = new HostControllers(db, id, { now });
    const auth = new HostRelayAdmission({
      enabled: true, db, controllers, signer: host, invitationKey, host: { ...pin, bootId }, broker, roomId: room.roomId, now,
    });
    return { db, controllers, auth };
  };
  const current = start();
  const restart = () => {
    current.db.close();
    Object.assign(current, start());
  };
  onTestFinished(() => {
    current.db.close();
    rmSync(folder, { recursive: true, force: true });
  });
  const promoted: string[] = [];
  function connect(pass: Pass, generation = 1) {
    const start = beginRelay(relayContext(cert), Buffer.from(cert.relayKey, "base64url"));
    const server = keys.accept(cert.generation, start.message, now());
    const client = start.finish(server.message);
    let closed = false;
    const exchange = current.auth.open(server.session, cert.generation, {
      info: { stream: randomBytes(8).toString("base64url"), generation, passId: pass.passId, scope: pass.scope },
      get closed() { return closed; },
      send() { throw new Error("unexpected bytes"); },
      close() { closed = true; },
      async promote(kind) { promoted.push(kind); },
    });
    const close = () => {
      closed = true;
      exchange.close();
      server.session.close();
      client.close();
    };
    const request = (key: ReturnType<typeof device>, identity: Parameters<typeof introduce>[2]) => {
      const intro = introduce(client, key, identity);
      const challenge = exchange.introduce(intro);
      if (!challenge) throw new Error("no-challenge");
      const answer = answerChallenge(client, room, cert.generation, pin, key, identity, intro, challenge);
      return {
        verify: (reply: unknown) => verifyReply(pin, answer.transcript, reply, now()),
        decision: (offer: unknown, action: "confirm" | "cancel" = "confirm") =>
          respondToOffer(pin, key, answer.transcript, offer, action, now()),
        authenticate: () => exchange.authenticate(answer.frame),
        close,
      };
    };
    return { client, exchange, request, close };
  }
  const invite = (mode: "pair" | "reentry" = "pair") => current.auth.invite(cert, mode);
  const requestPair = (inv: Awaited<ReturnType<typeof invite>>, key: ReturnType<typeof device>) =>
    connect(inv.pass).request(key, {
      mode: "pair", invitationId: inv.invitationId, secret: inv.secret, controllerName: "Fixture laptop",
    });
  const pair = async (inv: Awaited<ReturnType<typeof invite>>, key: ReturnType<typeof device>) => {
    const request = requestPair(inv, key);
    const result = await request.authenticate();
    if (result.kind !== "offer") throw new Error("expected offer");
    result.current();
    const confirm = request.decision(result.reply);
    const approve = () => current.auth.approve(confirm.frame.pairingId, confirm.code, input);
    return { ...request, ...result, confirm, approve };
  };
  const admit = (pass: Pass, key: ReturnType<typeof device>, controllerId: string) =>
    connect(pass).request(key, { mode: "admit", controllerId });
  return { current, requestPair, restart, invite, connect, pair, admit, broker, revoked, promoted, clock };
}

it("emits no identity for an invitation pass alone, SSH hello or a proof from another tunnel", async () => {
  const { invite, connect, current, promoted } = fixture();
  const inv = await invite();
  const key = device();
  const identity = { mode: "pair" as const, controllerName: "Mac", secret: inv.secret, invitationId: inv.invitationId };
  const a = connect(inv.pass);
  const proof = introduce(a.client, key, identity);
  expect(connect(inv.pass).exchange.introduce(proof)).toBeNull();
  expect(connect(inv.pass).exchange.introduce({ ...proof, versions: [3] })).toBeNull();
  expect(a.exchange.introduce({ ...proof, proof: randomToken(32) })).toBeNull();
  expect(a.exchange.introduce(proof)).toBeNull();
  expect(promoted).toEqual([]);
  expect(current.auth.review()).toBeUndefined();
  const data = JSON.stringify(current.db.prepare("SELECT * FROM host_relay_routes").all());
  for (const value of [inv.secret, inv.pass.signature]) expect(data.includes(value)).toBe(false);
});

it("preserves only the claim and deadline across restart, requires a new confirmation and recovers the committed grant", async () => {
  const { invite, pair, restart, current, requestPair, revoked, admit, clock } = fixture();
  const inv = await invite();
  const key = device();
  const first = await pair(inv, key);
  expect(first.confirm.expiresAt).toBe(clock.time + 5 * minute);
  expect(first.approve).toThrow();
  first.decide(first.confirm.frame);
  first.close();
  expect(first.approve).toThrow();
  restart();
  clock.time += minute;
  expect(current.auth.review()).toMatchObject({ state: "suspended", deadline: first.confirm.expiresAt });
  expect(() => requestPair(inv, device())).toThrow("no-challenge");
  const second = await pair(inv, key);
  expect(second.confirm.expiresAt).toBe(first.confirm.expiresAt);
  expect(second.confirm.frame.pairingId).not.toBe(first.confirm.frame.pairingId);
  expect(() => second.decide(first.confirm.frame)).toThrow();
  expect(second.approve).toThrow();
  second.decide(second.confirm.frame);
  expect(() => current.auth.approve(second.confirm.frame.pairingId, "0000000", input)).toThrow();
  second.approve();
  second.close(); // The verdict was lost.
  restart();
  const recovery = requestPair(inv, key);
  const verdict = await recovery.authenticate();
  const body = recovery.verify(verdict.reply);
  if (body.type !== "pair-verdict") throw new Error("missing registration");
  expect(current.controllers.list()).toHaveLength(1);
  expect(current.controllers.deviceKey(body.controllerId)).toBe(key.publicKey);
  expect(() => admit(body.session, device(), body.controllerId)).toThrow("no-challenge");
  const conn = admit(body.session, key, body.controllerId);
  const admitted = await conn.authenticate();
  admitted.current();
  expect(conn.verify(admitted.reply)).toMatchObject({ type: "welcome", controllerId: body.controllerId, grant: body.grant });
  expect(admitted).toMatchObject({ session: { principal: { controllerId: body.controllerId, grantEpoch: 1 } } });
  expect(() => requestPair(inv, key)).toThrow("no-challenge");
  await current.auth.flush();
  expect(revoked).toContain(inv.pass.passId);
});

it("resumes a registered SSH device, renews via reentry without a session and refuses a different key", async () => {
  const { current, invite, requestPair, admit, promoted } = fixture();
  const key = device();
  const grant = current.controllers.register({ ...input, deviceKey: key.publicKey, displayName: "SSH" });
  const inv = await invite("reentry");
  expect(() => requestPair(inv, device())).toThrow("no-challenge");
  const c = requestPair(inv, key);
  const body = c.verify((await c.authenticate()).reply);
  if (body.type !== "pair-verdict") throw new Error("missing grant");
  expect(body.controllerId).toBe(grant.controllerId);
  const recover = admit(body.reentry, key, grant.controllerId);
  const renewed = await recover.authenticate();
  expect(renewed).toHaveProperty("session", undefined);
  expect(recover.verify(renewed.reply)).toMatchObject({ type: "welcome", controllerId: grant.controllerId });
  expect(promoted).toEqual(["pairing-verified"]);
  expect(current.controllers.list()).toEqual([grant]);
  current.auth.removeCarrier(grant.controllerId);
  expect(() => admit(body.session, key, grant.controllerId)).toThrow("no-challenge");
  expect(current.controllers.grant(grant.controllerId)).toEqual(grant);
});

it("survives a failed offline revocation and never reactivates a route when the connector returns", async () => {
  const { current, restart, broker, revoked, admit } = fixture();
  const key = device();
  const grant = current.controllers.register({ ...input, deviceKey: key.publicKey, displayName: "SSH" });
  const { session, reentry } = await current.auth.issueFor(grant, () => true);
  current.controllers.revoke(grant.controllerId);
  const revoke = broker.revoke;
  broker.revoke = async () => { throw new Error("offline"); };
  await expect(current.auth.flush()).rejects.toThrow("offline");
  restart();
  expect(() => admit(session, key, grant.controllerId)).toThrow("no-challenge");
  broker.revoke = revoke;
  await current.auth.flush();
  expect(revoked.sort()).toEqual([session.passId, reentry.passId].sort());
});

it("does not release credentials when a revocation lands during issuance", async () => {
  const { current, broker, revoked, pair, invite } = fixture();
  const key = device();
  const attempt = await pair(await invite(), key);
  attempt.decide(attempt.confirm.frame);
  attempt.approve();
  const issue = broker.issue;
  broker.issue = async (scope, until) => {
    const pass = await issue(scope, until);
    if (scope === "reentry") current.controllers.revoke(current.controllers.list()[0]!.controllerId);
    return pass;
  };
  await expect(attempt.verdict()).rejects.toThrow();
  await current.auth.flush();
  expect(revoked).toHaveLength(3);
});

it("rolls back the grant and registration if committing the invitation fails", async () => {
  const { current, pair, invite } = fixture();
  const a = await pair(await invite(), device());
  a.decide(a.confirm.frame);
  current.db.exec("CREATE TEMP TRIGGER fail_claim BEFORE UPDATE ON host_relay_routes BEGIN SELECT RAISE(ABORT, 'injected'); END;");
  expect(a.approve).toThrow("injected");
  expect(current.controllers.list()).toEqual([]);
  current.db.exec("DROP TRIGGER fail_claim");
  a.approve();
  expect(a.verify((await a.verdict()).reply)).toMatchObject({ type: "pair-verdict" });
});

it("cannot extend either deadline by reconnecting and honors a controller cancellation", async () => {
  const { clock, invite, pair, current, requestPair } = fixture();
  const key = device();
  const unused = await invite();
  clock.time += 10 * minute;
  expect(() => requestPair(unused, key)).toThrow("no-challenge");
  const inv = await invite();
  const a = await pair(inv, key);
  clock.time = a.confirm.expiresAt;
  await current.auth.flush();
  expect(a.verify((await a.verdict()).reply)).toMatchObject({ type: "pair-ended", reason: "expired" });
  expect(() => requestPair(inv, key)).toThrow("no-challenge");
  const b = await pair(await invite(), key);
  b.decide(b.decision(b.reply, "cancel").frame);
  expect(b.verify((await b.verdict()).reply)).toMatchObject({ type: "pair-ended", reason: "cancelled" });
  expect(b.approve).toThrow();
  const last = await invite();
  const c = await pair(last, key);
  c.decide(c.confirm.frame);
  c.approve();
  clock.time += 30 * minute;
  expect(() => requestPair(last, key)).toThrow("no-challenge");
});

it("releases a suspended claim immediately when its fourth pairing stream ends without approval", async () => {
  const { invite, connect, current, pair } = fixture();
  const inv = await invite();
  const a = connect(inv.pass, 4).request(device(), {
    mode: "pair", controllerName: "Last", invitationId: inv.invitationId, secret: inv.secret,
  });
  await a.authenticate();
  expect(current.auth.review()?.state).toBe("connected");
  a.close();
  expect(current.auth.review()).toBeUndefined();
  await pair(await invite(), device());
});

it("bounds both SSH-issued passes by the actual grant even if a caller drops the expiry", async () => {
  const { current, clock } = fixture();
  const grant = current.controllers.register({
    ...input, expiresAt: clock.time + minute, deviceKey: device().publicKey, displayName: "SSH",
  });
  const passes = await current.auth.issueFor({ ...grant, expiresAt: undefined }, () => true);
  expect(passes.session.exp).toBe(grant.expiresAt);
  expect(passes.reentry.exp).toBe(grant.expiresAt);
});

it("rejects credentials after a grant epoch changes between return and delivery", async () => {
  const { current, invite, pair } = fixture();
  const attempt = await pair(await invite(), device());
  attempt.decide(attempt.confirm.frame);
  attempt.approve();
  const output = await attempt.verdict();
  output.current();
  const [grant] = current.controllers.list();
  current.controllers.regrant(grant.controllerId, input);
  expect(output.current).toThrow();
});

it("rotates credentials over 130 reconnects while preserving active connections and the last delivered pair", async () => {
  const { current, admit, restart, revoked } = fixture();
  const key = device();
  const { controllerId } = current.controllers.register({ ...input, deviceKey: key.publicKey, displayName: "Laptop" });
  const original = await current.auth.issueFor(current.controllers.grant(controllerId)!, () => true);
  const older = admit(original.session, key, controllerId);
  const admitted = await older.authenticate();
  let passes = older.verify(admitted.reply);
  const active = () => (current.db.prepare(
    "SELECT count(*) AS n FROM host_relay_routes WHERE revoked = 0",
  ).get() as { n: number }).n;
  for (let i = 0; i < 130; i++) {
    if (passes.type !== "welcome") throw new Error("expected renewal");
    const conn = admit(passes.session, key, controllerId);
    const next = conn.verify((await conn.authenticate()).reply);
    conn.close();
    if (i === 1) {
      admitted.current();
      older.close();
    }
    if (i !== 2) passes = next; // One lost welcome, including the restart.
    await current.auth.flush();
    if (i === 2) restart();
    expect(active()).toBeLessThanOrEqual(6);
  }
  expect(revoked).toContain(original.session.passId);
  expect(revoked).toContain(original.reentry.passId);
  expect(() => admit(original.session, key, controllerId)).toThrow("no-challenge");
  if (passes.type !== "welcome") throw new Error("expected renewal");
  const last = admit(passes.reentry, key, controllerId);
  expect(last.verify((await last.authenticate()).reply).type).toBe("welcome");
  last.close();
}, 20_000);
