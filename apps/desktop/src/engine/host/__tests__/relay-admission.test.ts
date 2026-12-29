import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { answerChallenge, introduce } from "@zeros/protocol/relay/admission";
import { randomToken, relayContext } from "@zeros/protocol/relay/credentials";
import { beginRelay } from "@zeros/protocol/relay/noise";
import { PassBook, type Pass } from "@zeros/protocol/relay/passes";
import { respondToOffer, verifyReply } from "@zeros/protocol/relay/replies";
import { RelayKeys } from "@zeros/protocol/relay/rotation";
import { REMOTE_RELAY_RECOVERY_RENEW_MS } from "@zeros/protocol/remote-agents";
import { inspect, open, setup } from "../../../../../relay/test/client";
import { mf, start, ticket } from "../../../../../relay/test/harness";
import { frame, hostCarrier, settled, stream, wires } from "../../../../../relay/test/carriers";
import { HostControllers, OutdatedControllerError } from "../controllers";
import { generateDeviceKey } from "../device-keys";
import { openHostStateDb } from "../host-db";
import { HostRelayAdmission } from "../relay-admission";
import { RelayPassLimit } from "../../transport/relay-link";
import { RECOVERY_ISSUE_INTERVAL_MS, type RelayBroker } from "../relay-routes";

const input = { repositories: { web: ["read" as const] } };
const minute = 60_000;
const day = 24 * 60 * minute;
const device = () => generateDeviceKey().signer;
const passOf = (answer: { pass: Pass } | { current: true }) => {
  if (!("pass" in answer)) throw new Error("expected a new pass");
  return answer.pass;
};

function fixture(directory?: NonNullable<ConstructorParameters<typeof HostControllers>[2]>["directory"], roomId = randomToken(16)) {
  const folder = mkdtempSync(path.join(os.tmpdir(), "relay-"));
  const file = path.join(folder, "host.db");
  const clock = { time: Date.now() };
  const now = () => clock.time;
  const host = device();
  const room = { roomId, environment: "dev" as const };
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
    const controllers = new HostControllers(db, id, { now, directory });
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
  const roomSize: { live?: number } = {};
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
      async promote(kind) { promoted.push(kind); return roomSize.live; },
    });
    const close = () => {
      closed = true;
      exchange.close();
      server.session.close();
      client.close();
    };
    const request = (key: ReturnType<typeof device>, given: Parameters<typeof introduce>[2], older?: { versions: number[] }) => {
      const number = randomToken(32), identity = { ...given, number };
      const { commitment, ...made } = introduce(client, key, identity) as ReturnType<typeof introduce> & { commitment?: string };
      const intro = older ? { ...made, ...older } as typeof made : { ...made, ...(commitment && { commitment }) };
      const challenge = exchange.introduce(intro);
      if (!challenge) throw new Error("no-challenge");
      const answer = answerChallenge(client, room, cert.generation, pin, key, identity, intro, challenge);
      return {
        verify: (reply: unknown) => verifyReply(pin, answer.transcript, reply, now()),
        decision: (offer: unknown, action: "confirm" | "cancel" = "confirm") =>
          respondToOffer(pin, key, answer.transcript, offer, action, now(), commitment && !older ? number : undefined),
        authenticate: () => exchange.authenticate(answer.frame),
        close,
      };
    };
    return { client, exchange, request, close };
  }
  const invite = (mode: "pair" | "reentry" = "pair", code?: "offered" | "required") => current.auth.invite(cert, mode, code);
  const requestPair = (inv: Awaited<ReturnType<typeof invite>>, key: ReturnType<typeof device>, older?: { versions: number[] }) =>
    connect(inv.pass).request(key, {
      mode: "pair", invitationId: inv.invitationId, secret: inv.secret, controllerName: "Fixture laptop",
    }, older);
  const pair = async (inv: Awaited<ReturnType<typeof invite>>, key: ReturnType<typeof device>, older?: { versions: number[] }) => {
    const request = requestPair(inv, key, older);
    const result = await request.authenticate();
    if (result.kind !== "offer") throw new Error("expected offer");
    result.current();
    const confirm = request.decision(result.reply);
    const approve = () => current.auth.approve(confirm.frame.pairingId, confirm.code, input);
    return { ...request, ...result, confirm, approve };
  };
  const admit = (pass: Pass, key: ReturnType<typeof device>, controllerId: string) =>
    connect(pass).request(key, { mode: "admit", controllerId });
  return { roomSize, id, current, requestPair, restart, invite, connect, pair, admit, broker, revoked, promoted, clock, book };
}

it("emits no identity for an invitation pass alone, SSH hello or a proof from another tunnel", async () => {
  const { invite, connect, current, promoted } = fixture();
  const inv = await invite();
  const key = device();
  const identity = { mode: "pair" as const, controllerName: "Mac", secret: inv.secret, invitationId: inv.invitationId, number: randomToken(32) };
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
  current.auth.approve(second.confirm.frame.pairingId, second.confirm.code, { ...input, ownWorkspaces: true });
  second.close(); // The verdict was lost.
  restart();
  const recovery = requestPair(inv, key);
  const verdict = await recovery.authenticate();
  const body = recovery.verify(verdict.reply);
  if (body.type !== "pair-verdict") throw new Error("missing registration");
  expect(current.controllers.list()).toHaveLength(1);
  expect(current.controllers.deviceKey(body.controllerId)).toBe(key.publicKey);
  expect(current.controllers.workspaceScope(body.controllerId)).toBe("created");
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

it("does not deliver project names lost while a Relay reply was in flight in the same grant epoch", async () => {
  let listed = true;
  const machine = randomUUID();
  const { current, invite, requestPair, admit, broker } = fixture(() => ({
    acceptsOrganization: id => id === machine, organizationProjects: (): Record<string, "read"[]> => listed ? { web: ["read"] } : {}, offersFullTerminal: () => listed || undefined,
  }));
  const key = device();
  const grant = current.controllers.register({ repositories: {}, organizationMachine: machine, takesEmptyGrant: true,
    deviceKey: key.publicKey, displayName: "Mac" });
  const c = requestPair(await invite("reentry"), key);
  const issue = broker.issue;
  broker.issue = async (...args) => { listed = false; return issue(...args); };
  const result = await c.authenticate();
  result.current();
  const body = c.verify(result.reply);
  if (body.type !== "pair-verdict") throw Error("no verdict");
  expect(body.grant).toEqual({ grantEpoch: 1, repositories: {} });
  expect(current.controllers.list()[0]).toMatchObject({ organizationProjects: true });
  expect(current.controllers.list()[0]).not.toHaveProperty("offersFullTerminal");
  listed = true;
  // Its person's level includes a full terminal, which the owner of the computer is then asked about.
  expect(current.controllers.list()[0]).toMatchObject({ offersFullTerminal: true });
  broker.issue = issue;
  const next = await admit(body.session, key, grant.controllerId).authenticate();
  listed = false;
  expect(() => next.current()).toThrow();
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

it("keeps one live recovery pass per controller, which welcomes never revoke, and sends a missed revoke again before the next", async () => {
  const { current, admit, broker, revoked, clock, book } = fixture();
  const key = device();
  const grant = current.controllers.register({ ...input, deviceKey: key.publicKey, displayName: "Laptop" });
  const live = (pass: Pass) => book.live(pass.passId, clock.time);
  const recovery = async () => passOf(await current.auth.recoveryFor(current.controllers.grant(grant.controllerId)!, () => true));
  const first = await recovery();
  expect(first).toMatchObject({ scope: "recovery", epoch: 1 });
  expect(first.exp).toBe(clock.time + 365 * day);
  // One asked for too soon after the last is refused before the room publishes anything.
  const issue = broker.issue;
  let published = 0;
  broker.issue = async (scope, until) => { published++; return issue(scope, until); };
  await expect(recovery()).rejects.toThrow("relay-admission-refused");
  clock.time += RECOVERY_ISSUE_INTERVAL_MS - 1;
  await expect(recovery()).rejects.toThrow("relay-admission-refused");
  expect(published).toBe(0);
  broker.issue = issue;
  const later = () => {
    clock.time += RECOVERY_ISSUE_INTERVAL_MS;
    return recovery();
  };

  // A welcome retires older pairs, never the recovery pass.
  let passes = await current.auth.issueFor(grant, () => true);
  const original = passes;
  for (let i = 0; i < 3; i++) {
    const conn = admit(passes.session, key, grant.controllerId);
    const reply = conn.verify((await conn.authenticate()).reply);
    conn.close();
    if (reply.type !== "welcome") throw new Error("expected renewal");
    passes = reply;
    await current.auth.flush();
  }
  expect(revoked).toEqual(expect.arrayContaining([original.session.passId, original.reentry.passId]));
  expect(revoked).not.toContain(first.passId);
  expect(live(first)).toBe(true);

  // A new one replaces it, in the room too.
  const second = await later();
  await current.auth.flush();
  expect(revoked).toContain(first.passId);
  expect(live(first)).toBe(false);

  // A revoke the room misses leaves two live there, but the host admits only the newest.
  const revoke = broker.revoke;
  let missed = 0;
  broker.revoke = async passId => {
    if (!missed++) throw new Error("offline");
    return revoke(passId);
  };
  const third = await later();
  await expect.poll(() => missed).toBe(1);
  expect([live(second), live(third)]).toEqual([true, true]);
  expect(() => admit(second, key, grant.controllerId)).toThrow("no-challenge");
  // The next issue sends it again first, and then retires the one before.
  const fourth = await later();
  await current.auth.flush();
  expect([second, third, fourth].map(live)).toEqual([false, false, true]);

  // The pass admits its device after the room was registered again: a welcome with a new pair, and the pass kept.
  const back = admit(fourth, key, grant.controllerId);
  const welcomed = await back.authenticate();
  expect(welcomed).toHaveProperty("session", undefined);
  expect(back.verify(welcomed.reply)).toMatchObject({ type: "welcome", controllerId: grant.controllerId });
  back.close();
  await current.auth.flush();
  expect(live(fourth)).toBe(true);
  expect(revoked).not.toContain(fourth.passId);
});

it("admits a recovery pass only for its own device's key, never past the grant, and not once access ends", async () => {
  const { current, admit, broker, revoked, clock } = fixture();
  const key = device(), other = device();
  const grant = current.controllers.register({
    ...input, expiresAt: clock.time + 10 * day, deviceKey: key.publicKey, displayName: "Laptop",
  });
  const stranger = current.controllers.register({ ...input, deviceKey: other.publicKey, displayName: "Other" });
  // Bounded by the grant the host holds, even if a caller drops the expiry.
  const pass = passOf(await current.auth.recoveryFor({ ...grant, expiresAt: undefined }, () => true));
  expect(pass.exp).toBe(grant.expiresAt);
  // A copied pass proves nothing without the device key it was issued to.
  expect(() => admit(pass, other, grant.controllerId)).toThrow("no-challenge");
  expect(() => admit(pass, other, stranger.controllerId)).toThrow("no-challenge");
  expect(() => admit(pass, device(), grant.controllerId)).toThrow("no-challenge");
  // A session that ended, or a revocation during issuance, delivers nothing and leaves nothing live.
  await expect(current.auth.recoveryFor(grant, () => false)).rejects.toThrow();
  clock.time += RECOVERY_ISSUE_INTERVAL_MS;
  const issue = broker.issue;
  broker.issue = async (scope, until) => {
    const issued = await issue(scope, until);
    current.controllers.revoke(grant.controllerId);
    return issued;
  };
  await expect(current.auth.recoveryFor(grant, () => true)).rejects.toThrow();
  broker.issue = issue;
  await current.auth.flush();
  expect(revoked).toHaveLength(2);
  expect(revoked).toContain(pass.passId);
  expect(() => admit(pass, key, grant.controllerId)).toThrow("no-challenge");
  await expect(current.auth.recoveryFor(grant, () => true)).rejects.toThrow();
  // Removing a device's Relay carrier removes its recovery pass with its pairs.
  const kept = passOf(await current.auth.recoveryFor(stranger, () => true));
  current.auth.removeCarrier(stranger.controllerId);
  expect(() => admit(kept, other, stranger.controllerId)).toThrow("no-challenge");
  await current.auth.flush();
  expect(revoked).toContain(kept.passId);
});

it("answers current for the live recovery pass a controller holds, with no Relay write, and a new pass for any other", async () => {
  const { current, broker, revoked, clock, book } = fixture();
  const key = device(), other = device();
  const grant = current.controllers.register({ ...input, deviceKey: key.publicKey, displayName: "Laptop" });
  const stranger = current.controllers.register({ ...input, deviceKey: other.publicKey, displayName: "Other" });
  const issue = broker.issue;
  let published = 0;
  broker.issue = async (scope, until) => { published++; return issue(scope, until); };
  const ask = (held?: string, owner = grant) => current.auth.recoveryFor(current.controllers.grant(owner.controllerId)!, () => true, held);
  const first = passOf(await ask());
  expect(published).toBe(1);
  // Held and live: nothing is issued, revoked or published, and the limit is not used.
  clock.time += RECOVERY_ISSUE_INTERVAL_MS;
  expect(await ask(first.passId)).toEqual({ current: true });
  expect(published).toBe(1);
  clock.time += 1000;
  expect(await ask(first.passId)).toEqual({ current: true });
  const second = passOf(await ask());
  expect(published).toBe(2);
  await current.auth.flush();
  expect(revoked).toEqual([first.passId]);
  // The answer was lost: the controller still names the first, which is no longer live, and gets a new pass.
  clock.time += RECOVERY_ISSUE_INTERVAL_MS;
  const third = passOf(await ask(first.passId));
  await current.auth.flush();
  expect(revoked).toEqual([first.passId, second.passId]);
  expect(book.live(third.passId, clock.time)).toBe(true);
  // Another device's pass, or an unknown one, is no pass of this controller's.
  const theirs = passOf(await ask(undefined, stranger));
  clock.time += RECOVERY_ISSUE_INTERVAL_MS;
  const fourth = passOf(await ask(theirs.passId));
  clock.time += RECOVERY_ISSUE_INTERVAL_MS;
  const fifth = passOf(await ask(randomToken(16)));
  expect(await ask(fifth.passId)).toEqual({ current: true });
  expect(await ask(theirs.passId, stranger)).toEqual({ current: true });
  await current.auth.flush();
  expect(revoked).toContain(fourth.passId);
  expect(revoked).not.toContain(theirs.passId);
  // Within the renewal window it is replaced.
  clock.time = fifth.exp - REMOTE_RELAY_RECOVERY_RENEW_MS + 1;
  const renewed = passOf(await ask(fifth.passId));
  expect(renewed.exp).toBeGreaterThan(fifth.exp);
});

it("keeps a held recovery pass that lasts as long as the grant, even near its end", async () => {
  const { current, clock } = fixture();
  const grant = current.controllers.register({ ...input, expiresAt: clock.time + 10 * day, deviceKey: device().publicKey, displayName: "Laptop" });
  const pass = passOf(await current.auth.recoveryFor(grant, () => true));
  expect(pass.exp).toBe(grant.expiresAt);
  clock.time += RECOVERY_ISSUE_INTERVAL_MS;
  expect(await current.auth.recoveryFor(grant, () => true, pass.passId)).toEqual({ current: true });
});

it("registers a device with no repository only when it said it takes that, and leaves nothing of one that didn't", async () => {
  const { current, invite, connect } = fixture();
  const preparation = { sources: ["https://git.example/org"], capabilities: ["read" as const, "create-workspace" as const] };
  const offer = async (older?: { versions: number[] }) => {
    const inv = await invite();
    const key = device();
    const request = connect(inv.pass).request(key, {
      mode: "pair", invitationId: inv.invitationId, secret: inv.secret, controllerName: "Fixture laptop",
    }, older);
    const result = await request.authenticate();
    if (result.kind !== "offer") throw new Error("expected offer");
    const { frame, code } = request.decision(result.reply);
    result.decide(frame);
    return { request, result, inv, approve: () => current.auth.approve(frame.pairingId, code, { repositories: {}, preparation }) };
  };
  // An earlier controller's introduction, exactly as it sends it.
  const older = await offer({ versions: [4] });
  expect(older.approve).toThrow(OutdatedControllerError);
  expect(current.controllers.list()).toEqual([]);
  current.auth.cancel(older.inv.invitationId);

  const newer = await offer();
  const { controllerId } = newer.approve();
  const { reply } = await newer.result.verdict();
  expect(newer.request.verify(reply)).toMatchObject({ type: "pair-verdict", controllerId, grant: { grantEpoch: 1, repositories: {} } });
  expect(JSON.stringify(reply)).not.toContain("git.example");
  expect(current.controllers.grant(controllerId)).toMatchObject({ repositories: {}, preparation });
});

it.skipIf(process.platform === "win32")("selects the app explicitly alongside a separate host and takes only the signed code", async () => {
  const { claimProfile } = await import("../../profile-owner");
  const running = await import("../direct-registration");
  const services = await import("../service-inventory");
  const { HostAdminChannel } = await import("../admin-channel");
  const { inviteRelayDevice } = await import("../relay-host");
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "app-")));
  vi.stubEnv("HOME", home);
  const data = path.join(home, "Library", "Application Support", "com.zeros.dev._installed.zeros-installed-abcdef");
  const profile = path.join(data, "remote");
  const root = running.macAdminRoot(profile), runtimeDir = path.join(root, "runtime");
  expect(Buffer.byteLength(path.join(profile, "runtime", "admin", "admin.sock"))).toBeGreaterThan(103);
  expect(Buffer.byteLength(path.join(runtimeDir, "admin", "admin.sock"))).toBeLessThanOrEqual(103);
  const { current, invite, pair, id } = fixture();
  const owner = claimProfile(data, "service");
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  const cleanup = running.prepareMacAdmin(profile);
  const auth = current.auth;
  const status = vi.fn(() => { throw Error("No desktop access"); });
  const channel = new HostAdminChannel({ profileRoot: root, runtimeDir, macProjects: () => ["notes"], status,
    admin: { relay: { invite, inviting: auth.inviting.bind(auth), review: auth.review.bind(auth),
      approve: auth.approve.bind(auth), refuse: auth.cancel.bind(auth) } } as unknown as import("../admin").HostAdmin });
  onTestFinished(async () => {
    await channel.stop();
    cleanup();
    expect(existsSync(root)).toBe(false);
    owner.release();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  });
  await channel.start();
  const unregister = running.registerMacHost(data, id, path.join(data, "remote"));
  onTestFinished(unregister);
  vi.spyOn(services, "installedServices").mockReturnValue([]);
  const separate = vi.spyOn(running, "runningDirectHosts").mockReturnValue([
    { profileId: randomUUID(), profileRoot: path.join(home, "another"), writerBootId: randomUUID(), version: 1 },
  ]);
  const events: string[] = [];
  let pairing: Promise<Awaited<ReturnType<typeof pair>>> | undefined;
  const prompt = vi.fn(async () => (await pairing!).confirm.code);
  const io = { prompt, err: (line: string) => events.push(line), out: (line: string) => {
    events.push("invitation");
    pairing = pair(JSON.parse(line).invitation, device()).then(result => {
      result.decide(result.confirm.frame);
      return result;
    });
  } };
  expect(await inviteRelayDevice(["--app", "--profile", root], io)).toBe(2);
  events.length = 0;
  expect(await inviteRelayDevice([], io)).toBe(1);
  expect(events[0]).toContain("--app");
  expect(events).not.toContain("invitation");
  events.length = 0;
  const { runHostCli } = await import("../cli");
  const installed = await import("../../../../shared/installed-dev-profile");
  vi.spyOn(installed, "installedDevProfile").mockReturnValueOnce(false).mockReturnValue(true);
  expect(await runHostCli(["invite", "--app"], { io, prompt })).toBe(2);
  expect(events).not.toContain("invitation");
  events.length = 0;
  expect(await runHostCli(["invite", "--app"], { io, prompt })).toBe(0);
  expect(events[0]).toContain("Zeros app");
  expect(events[1]).toBe("invitation");
  expect(status).not.toHaveBeenCalled();
  expect(prompt).toHaveBeenCalledOnce();
  expect(current.controllers.list().map(grant => grant.repositories)).toEqual([{ notes: ["read", "run-agent"] }]);
  (await pairing!).close();
  separate.mockReturnValue([]);
  owner.release();
  expect(running.runningMacHosts()).toEqual([]);
  expect(await inviteRelayDevice(["--app"], io)).toBe(1);
  expect(events.filter(event => event === "invitation")).toHaveLength(1);
});

const EARLIER = { versions: [4, 5] };

it("makes a device's code of both numbers, and has none before the device's own is there", async () => {
  const { invite, pair, current } = fixture();
  const p = await pair(await invite(), device());
  expect(p.reply.body).toMatchObject({ type: "pair-offer", number: expect.stringMatching(/^[\w-]{43}$/) });
  expect(current.auth.review()).toMatchObject({ state: "connected", confirmed: false });
  expect(p.approve).toThrow("relay-admission-refused");
  expect(() => current.auth.approve(p.confirm.frame.pairingId, undefined as never, input)).toThrow("relay-admission-refused");
  p.decide(p.confirm.frame);
  expect(current.auth.review()).toMatchObject({ confirmed: true });
  const { pairingId } = p.confirm.frame, other = p.confirm.code === "000000" ? "000001" : "000000";
  expect(() => current.auth.approve(pairingId, other, input)).toThrow("relay-admission-refused");
  expect(p.approve()).toMatchObject({ grantEpoch: 1 });
});

it("gives an invitation three codes, counted before each leaves and kept over a restart", async () => {
  const { invite, pair, requestPair, restart, current } = fixture();
  const inv = await invite(), key = device();
  // Counted from the offer on, though nobody confirms it.
  const first = await pair(inv, key);
  first.close();
  const second = await pair(inv, key);
  expect(second.confirm.code).not.toBe(first.confirm.code);
  expect(() => current.db.exec("UPDATE host_relay_routes SET offers = 0")).toThrow("cannot give a code again");
  restart();
  const third = await pair(inv, key);
  restart();
  expect(current.auth.inviting(inv.invitationId)).toBe(true);
  await expect(requestPair(inv, key).authenticate()).rejects.toThrow("relay-admission-refused");
  expect(current.auth.inviting(inv.invitationId)).toBe(false);
  expect(() => third.decide(third.confirm.frame)).toThrow();
  expect(() => requestPair(inv, key)).toThrow("no-challenge");
});

it("ends quietly when this computer stops while a code waits, and keeps the count", async () => {
  const { invite, pair, requestPair, restart, current } = fixture();
  const inv = await invite(), key = device();
  for (let i = 0; i < 2; i++) (await pair(inv, key)).close();
  const last = await pair(inv, key);
  // Its database is closed before the line's end is heard.
  current.db.close();
  expect(() => last.close()).not.toThrow();
  restart();
  await expect(requestPair(inv, key).authenticate()).rejects.toThrow("relay-admission-refused");
  expect(current.auth.inviting(inv.invitationId)).toBe(false);
});

it("ends an invitation with its third code, but not while that one still waits for the person", async () => {
  const { invite, pair, requestPair, current } = fixture();
  const inv = await invite(), key = device();
  for (let i = 0; i < 2; i++) (await pair(inv, key)).close();
  const last = await pair(inv, key);
  const beside = requestPair(inv, key);
  await expect(beside.authenticate()).rejects.toThrow("relay-admission-refused");
  beside.close();
  expect(current.auth.review()).toMatchObject({ state: "connected", pairingId: last.confirm.frame.pairingId });
  last.decide(last.confirm.frame);
  expect(last.approve()).toMatchObject({ grantEpoch: 1 });
  last.close();
  expect((await requestPair(inv, key).authenticate()).kind).toBe("final");

  const lost = await invite(), other = device();
  for (let i = 0; i < 3; i++) (await pair(lost, other)).close();
  expect(current.auth.inviting(lost.invitationId)).toBe(false);
});

it("pairs an earlier app as before, and not at all with an invitation that asks for the committed code alone", async () => {
  const { invite, pair, requestPair, connect, current } = fixture();
  const inv = await invite(), key = device();
  for (let i = 0; i < 3; i++) (await pair(inv, key, EARLIER)).close();
  const p = await pair(inv, key, EARLIER);
  expect(p.reply.body).not.toHaveProperty("number");
  p.decide(p.confirm.frame);
  expect(p.approve()).toMatchObject({ grantEpoch: 1 });

  const sent = await invite("pair", "required");
  expect(() => requestPair(sent, device(), EARLIER)).toThrow("no-challenge");
  expect(connect(sent.pass)).toBeDefined();
  const newer = await pair(sent, device());
  newer.decide(newer.confirm.frame);
  expect(newer.approve()).toMatchObject({ grantEpoch: 1 });
  expect(current.auth.adding()).toBe(false);
});

it.each([undefined, 3499, 3500])("keeps renewals open and reserves the last 500 places for known devices at %s", async live => {
  const { roomSize, current, invite, requestPair, admit } = fixture();
  roomSize.live = live;
  const key = device();
  const grant = current.controllers.register({ ...input, deviceKey: key.publicKey, displayName: "Laptop" });
  const known = requestPair(await invite(), key);
  const body = known.verify((await known.authenticate()).reply);
  if (body.type !== "pair-verdict") throw new Error("missing grant");
  const again = admit(body.reentry, key, grant.controllerId);
  expect(again.verify((await again.authenticate()).reply).type).toBe("welcome");
  known.close();
  const next = requestPair(await invite(), device());
  const result = await next.authenticate();
  if (live === undefined || live < 3500) expect(result.kind).toBe("offer");
  else expect(next.verify(result.reply)).toMatchObject({ type: "pair-ended", reason: "device-limit" });
});

it("counts only devices with access at the 700-device boundary, and only on a larger room", async () => {
  const { current, invite, requestPair, roomSize, clock } = fixture();
  const { controllers } = current;
  const register = (expiresAt?: number) => controllers.register({ ...input, deviceKey: device().publicKey, displayName: "Laptop", expiresAt });
  for (let n = 0; n < 699; n++) register();
  controllers.issue(input); // A test controller has no device key.
  controllers.revoke(register().controllerId);
  register(clock.time + minute);
  clock.time += minute;
  roomSize.live = 702;
  const attempt = async () => {
    const invitation = await invite();
    const request = requestPair(invitation, device());
    const body = request.verify((await request.authenticate()).reply);
    request.close();
    current.auth.cancel(invitation.invitationId);
    return body;
  };
  expect((await attempt()).type).toBe("pair-offer");
  register();
  expect(await attempt()).toMatchObject({ type: "pair-ended", reason: "device-limit" });
  roomSize.live = undefined;
  expect((await attempt()).type).toBe("pair-offer");
});

it("drains pending revocations then tries exactly once more before keeping a valid pair", async () => {
  const { current, broker, admit } = fixture();
  const key = device();
  const grant = current.controllers.register({ ...input, deviceKey: key.publicKey, displayName: "Laptop" });
  const first = await current.auth.issueFor(grant, () => true);
  const issue = broker.issue;
  const order: string[] = [];
  let full = true;
  broker.issue = async (scope, until) => {
    order.push(scope);
    if (full && scope === "reentry") throw new RelayPassLimit();
    return issue(scope, until);
  };
  broker.revoke = async () => { order.push("revoke"); };
  broker.keep = async previous => {
    expect(previous).toEqual({ session: { passId: first.session.passId, exp: first.session.exp },
      reentry: { passId: first.reentry.passId, exp: first.reentry.exp } });
    return first;
  };
  const c = admit(first.session, key, grant.controllerId);
  const result = await c.authenticate();
  expect(c.verify(result.reply)).toMatchObject({ type: "welcome", ...first });
  expect(result).toHaveProperty("session.principal.controllerId", grant.controllerId);
  expect(order).toEqual(["session", "reentry", "revoke", "session", "reentry"]);
  c.close();
  full = false;
  const back = admit(first.session, key, grant.controllerId);
  const renewed = back.verify((await back.authenticate()).reply);
  expect(renewed.type).toBe("welcome");
  expect(renewed).not.toMatchObject(first);
});

it("refuses only the return attempt when a recovery pass needs two places, and accepts a later return", async () => {
  const { current, broker, admit } = fixture();
  const key = device();
  const grant = current.controllers.register({ ...input, deviceKey: key.publicKey, displayName: "Laptop" });
  const pass = passOf(await current.auth.recoveryFor(grant, () => true));
  const issue = broker.issue;
  const full = vi.fn(async () => { throw new RelayPassLimit(); });
  broker.issue = full;
  const c = admit(pass, key, grant.controllerId);
  await expect(c.authenticate()).rejects.toThrow(RelayPassLimit);
  expect(full).toHaveBeenCalledTimes(4);
  c.close();
  broker.issue = issue;
  const again = admit(pass, key, grant.controllerId);
  expect(again.verify((await again.authenticate()).reply).type).toBe("welcome");
});

it("refuses a removed device even after the room forgets its revocation, while another stream keeps working", async () => {
  await mf.dispose();
  await start("1", "dev", { MANY_PASSES: "1" });
  onTestFinished(() => { for (const wire of wires.splice(0)) wire.destroy(); });
  const earlier = await setup({ recovery: true }), room = await inspect(earlier.roomId);
  const { current, broker, admit, clock } = fixture(undefined, earlier.roomId);
  const key = device();
  const grant = current.controllers.register({
    ...input, deviceKey: key.publicKey, displayName: "Laptop", expiresAt: clock.time + day,
  });
  broker.issue = (scope, until) => earlier.publish(earlier.book.issue(scope, clock.time, until));
  const pass = passOf(await current.auth.recoveryFor(grant, () => true));
  earlier.host.socket.close();
  await expect.poll(async () => (await room.inspect()).connections).toBe(0);
  await room.age(31 * day);
  await expect.poll(async () => (await room.inspect()).binding).toBeUndefined();

  const s = await setup({ recovery: true, registration: await ticket(earlier.owner, earlier.roomId, earlier.pair) });
  const host = hostCarrier(s), other = await stream(s, host);
  s.host.send({ kind: "restore", pass });
  expect(await s.host.json()).toMatchObject({ kind: "restored" });
  broker.revoke = async passId => {
    s.host.send({ kind: "revoke", passId });
    expect(await s.host.json()).toEqual({ kind: "revoked", passId });
  };
  current.controllers.revoke(grant.controllerId);
  await current.auth.flush();
  expect((await room.passes())[pass.passId]).toBe(true);
  await room.fill(3999, true);
  const latest = await s.publish(s.book.issue("recovery", Date.now()));
  await broker.revoke(latest.passId);
  expect((await room.passes())[pass.passId]).toBeUndefined();
  // Even if a stale restore reaches the room now, it still takes a grant on the computer.
  s.host.send({ kind: "restore", pass });
  expect(await s.host.json()).toMatchObject({ kind: "restored" });
  const old = await open("/stream", pass);
  expect(await s.host.json()).toMatchObject({ kind: "stream", passId: pass.passId });
  expect(() => admit(pass, key, grant.controllerId)).toThrow("no-challenge");
  old.socket.close();
  other.hostWire.write(frame(120, 1));
  await settled(() => other.received.frames === 1, other.notices, host.notices);
});
