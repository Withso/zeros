import { it, expect } from "vitest";
import {
  generateIdentityKeyPair,
  generateEphemeralKeyPair,
  sign,
  toBase64,
} from "../../crypto/primitives";
import { beginRelay, acceptRelay } from "../../crypto/noise/relay-noise";
import {
  randomToken,
  issueCertificate,
  relayContext,
  day,
} from "../credentials";
import { introduce, answerChallenge } from "../admission";
import { PassBook } from "../passes";
import {
  Pairings,
  openInvitation,
  verifyReply,
  respondToOffer,
} from "../pairing";
function signer() {
  const key = generateIdentityKeyPair();
  return {
    publicKey: toBase64(key.publicKey),
    sign: (bytes: Uint8Array) => toBase64(sign(bytes, key.secretKey)),
  };
}
const start = 1_800_000_000_000;
const grant = { grantEpoch: 1, repositories: { web: ["read" as const] } };
function setup() {
  const host = signer(),
    device = signer(),
    relay = generateEphemeralKeyPair();
  const room = { environment: "dev" as const, roomId: randomToken(16) };
  const pin = {
    hostKey: host.publicKey,
    hostId: crypto.randomUUID(),
    profileId: crypto.randomUUID(),
  };
  const cert = issueCertificate(
    host,
    room,
    1,
    toBase64(relay.publicKey),
    start,
  );
  const passes = new PassBook(signer(), room.roomId, 1);
  const registry = new Pairings(
    { ...pin, bootId: crypto.randomUUID() },
    host,
    room,
    passes,
  );
  const invite = registry.issue(cert, "pair", start);
  function connect(inv = invite, now = start, key = device) {
    const { secret, invitationId, pass } = openInvitation(
      inv,
      room,
      cert,
      now,
      pin,
    );
    const identity = {
      mode: "pair" as const,
      secret,
      invitationId,
      controllerName: "Mac",
    };
    const context = relayContext(cert);
    const init = beginRelay(context, relay.publicKey);
    const peer = acceptRelay(context, relay.secretKey, init.message);
    const client = init.finish(peer.message);
    const link = registry.open(peer.session, 1, pass, now);
    const intro = introduce(client, key, identity);
    const c = link.challenge(intro, now);
    if (!c) throw new Error("closed");
    const { frame, transcript } = answerChallenge(
      client,
      room,
      1,
      pin,
      key,
      identity,
      intro,
      c,
    );
    const offered = link.answer(frame, now);
    return { link, offered, transcript, channel: peer.session };
  }
  return {
    host,
    device,
    passes,
    registry,
    connect,
    invite,
    pin,
    cert,
    room,
    relay,
  };
}
it("suspends without extending the deadline and recovers one committed approval", () => {
  const { device, registry, connect, pin } = setup();
  const a = connect();
  const first = respondToOffer(
    pin,
    device,
    a.transcript,
    a.offered,
    "confirm",
    start,
  );
  a.link.decide(first.frame, start);
  a.link.disconnect();
  expect(() =>
    registry.approve(first.frame.pairingId, first.code, grant, start),
  ).toThrow();
  const b = connect(undefined, start + 1000);
  const second = respondToOffer(
    pin,
    device,
    b.transcript,
    b.offered,
    "confirm",
    start + 1000,
  );
  expect(second.expiresAt).toBe(first.expiresAt);
  expect(second.frame.pairingId).not.toBe(first.frame.pairingId);
  expect(() => b.link.decide(first.frame, start + 1000)).toThrow();
  b.link.decide(second.frame, start + 1000);
  const approved = registry.approve(
    second.frame.pairingId,
    second.code,
    grant,
    start + 1000,
  );
  b.link.disconnect();
  const recovered = connect(undefined, start + 2000);
  const original = verifyReply(pin, b.transcript, approved, start + 1000);
  const current = verifyReply(
    pin,
    recovered.transcript,
    recovered.offered,
    start + 2000,
  );
  if (current.type !== "pair-verdict" || original.type !== "pair-verdict")
    throw new Error("wrong reply");
  expect(current.controllerId).toBe(original.controllerId);
  expect(current.grant).toEqual(grant);
  expect(current.session.passId).not.toBe(original.session.passId);
});

const minute = 60_000;
function approve(f = setup(), expiresAt?: number) {
  const { device, registry, connect, pin } = f;
  const a = connect();
  const d = respondToOffer(
    pin,
    device,
    a.transcript,
    a.offered,
    "confirm",
    start,
  );
  a.link.decide(d.frame, start);
  const signed = registry.approve(
    d.frame.pairingId,
    d.code,
    { ...grant, expiresAt },
    start,
  );
  const credentials = verifyReply(pin, a.transcript, signed, start);
  if (credentials.type !== "pair-verdict") throw new Error("expected approval");
  a.link.disconnect();
  const { session, reentry, controllerId } = credentials;
  function admit(pass = session, now = start + 1000) {
    const init = beginRelay(relayContext(f.cert), f.relay.publicKey);
    const peer = acceptRelay(
      relayContext(f.cert),
      f.relay.secretKey,
      init.message,
    );
    const client = init.finish(peer.message);
    const link = registry.open(peer.session, 1, pass, now);
    const identity = { mode: "admit" as const, controllerId };
    try {
      const i = introduce(client, device, identity);
      const c = link.challenge(i, now);
      const { frame, transcript } = answerChallenge(
        client,
        f.room,
        1,
        pin,
        device,
        identity,
        i,
        c,
      );
      const body = verifyReply(pin, transcript, link.answer(frame, now), now);
      if (body.type !== "welcome") throw new Error("no-welcome");
      return body;
    } finally {
      link.disconnect();
    }
  }
  return { ...f, admit, session, reentry, controllerId };
}

it("requires confirmation, the exact attempt, the matching code and a live encrypted connection", () => {
  const { connect, pin, device, registry } = setup();
  const a = connect();
  const { frame, code } = respondToOffer(
    pin,
    device,
    a.transcript,
    a.offered,
    "confirm",
    start,
  );
  const accept = () => registry.approve(frame.pairingId, code, grant, start);
  expect(accept).toThrow("approval-refused");
  a.link.decide(frame, start);
  expect(() => registry.approve(frame.pairingId, "!", grant, start)).toThrow(
    "approval-refused",
  );
  a.channel.close();
  expect(accept).toThrow();
  expect(registry.review(start)?.state).toBe("suspended");
});
it("holds an invitation for one key even if the first connection dies before confirmation", () => {
  const { connect, registry } = setup();
  const link = connect().link;
  link.disconnect();
  expect(() => connect(undefined, start + 1, signer())).toThrow("closed");
  const b = connect();
  expect(registry.review(start)?.state).toBe("connected");
  b.link.disconnect();
  expect(() => connect(undefined, start + 5 * minute)).toThrow();
  expect(registry.review(start)).toBeNull();
});
it("separates the initial claim deadline from approval and recovery", () => {
  const { connect, pin, device, registry } = setup();
  const time = start + 10 * minute - 1;
  const a = connect(undefined, time);
  a.link.disconnect();
  const b = connect(undefined, time + minute);
  const d = respondToOffer(
    pin,
    device,
    b.transcript,
    b.offered,
    "confirm",
    time + minute,
  );
  expect(d.expiresAt).toBe(time + 5 * minute);
  b.link.decide(d.frame, time + minute);
  registry.approve(d.frame.pairingId, d.code, grant, time + minute);
  b.link.disconnect();
  expect(connect(undefined, time + 30 * minute).offered.body.type).toBe(
    "pair-verdict",
  );
  expect(() => connect(undefined, time + 31 * minute)).toThrow();
  expect(() => setup().connect(undefined, start + 10 * minute)).toThrow();
});
it("retires pairing on first session admission and rotates credentials on re-entry", () => {
  const { connect, session, reentry, controllerId, admit } = approve();
  const welcome = admit();
  expect(welcome.controllerId).toBe(controllerId);
  expect(() => connect()).toThrow("invalid-pass");
  expect(() => admit(session, start + 7 * day)).toThrow("invalid-pass");
  const renewed = admit(reentry, start + 7 * day);
  expect(renewed.controllerId).toBe(controllerId);
  expect(renewed.grant).toEqual(grant);
  expect(renewed.session.exp).toBe(start + 14 * day);
  expect(renewed.reentry.exp).toBe(start + 97 * day);
});
it("uses a fresh re-entry invitation after both passes expire without granting again", () => {
  const f = approve();
  const later = start + 91 * day;
  expect(() => f.admit(f.reentry, later)).toThrow();
  const inv = f.registry.issue(f.cert, "reentry", later);
  expect(() => f.connect(inv, later, signer())).toThrow("closed");
  const a = f.connect(inv, later);
  const v = verifyReply(f.pin, a.transcript, a.offered, later);
  if (v.type !== "pair-verdict") throw new Error("expected approved verdict");
  expect(v.controllerId).toBe(f.controllerId);
  expect(f.registry.review(later)).toBeNull();
});
it("refuses expired and revoked grants on lost-verdict recovery", () => {
  const f = approve(setup(), start + minute);
  expect(f.reentry.exp).toBe(start + minute);
  const result = f.connect(undefined, start + minute);
  expect(
    verifyReply(f.pin, result.transcript, result.offered, start + minute),
  ).toEqual({ type: "access-ended", reason: "expired" });
  const g = approve();
  g.registry.revoke(g.device.publicKey);
  expect(() => g.admit()).toThrow("invalid-pass");
  expect(() => g.admit(g.reentry)).toThrow("invalid-pass");
  const inv = g.registry.issue(g.cert, "pair", start);
  const a = g.connect(inv);
  expect(verifyReply(g.pin, a.transcript, a.offered, start)).toEqual({
    type: "access-ended",
    reason: "revoked",
  });
});
it("refuses stale and forged host replies and a modified invitation certificate", () => {
  const { connect, invite, pin, room } = setup();
  const a = connect();
  expect(() => verifyReply(pin, a.transcript + "x", a.offered, start)).toThrow(
    "bad-signature",
  );
  const bad = {
    ...invite,
    certificate: { ...invite.certificate, generation: 2 },
  };
  expect(() => openInvitation(bad, room, undefined, start)).toThrow(
    "invalid-relay-certificate",
  );
  expect(() =>
    openInvitation(invite, room, undefined, start, {
      ...pin,
      hostKey: signer().publicKey,
    }),
  ).toThrow("invalid-invitation");
});
it.each(["owner", "device"] as const)(
  "voids a declined attempt on the %s side",
  (by) => {
    const f = setup();
    const a = f.connect();
    const d = respondToOffer(
      f.pin,
      f.device,
      a.transcript,
      a.offered,
      "cancel",
      start,
    );
    const result =
      by === "owner"
        ? f.registry.deny(d.frame.pairingId, start)
        : a.link.decide(d.frame, start);
    expect(verifyReply(f.pin, a.transcript, result, start).type).toBe(
      "pair-ended",
    );
    expect(() => f.connect()).toThrow("invalid-pass");
  },
);
it("limits pairing and re-entry streams and rejects changed scope, expiry and epoch", () => {
  const f = setup();
  for (let i = 0; i < 4; i++) f.connect().link.disconnect();
  expect(() => f.connect()).toThrow("pairing-exhausted");
  const g = approve();
  for (const patch of [
    { epoch: 2 },
    { scope: "session" },
    { exp: g.reentry.exp + 1 },
    { roomId: randomToken(16) },
  ]) {
    expect(() => g.passes.acquire({ ...g.reentry, ...patch }, start)).toThrow(
      "invalid-pass",
    );
  }
  const hold = g.passes.acquire(g.reentry, start);
  expect(() => g.passes.acquire(g.reentry, start)).toThrow("reentry-limited");
  hold.release();
  for (let i = 0; i < 5; i++) g.passes.acquire(g.reentry, start).release();
  expect(() => g.passes.acquire(g.reentry, start)).toThrow("reentry-limited");
  g.passes.acquire(g.reentry, start + 60 * minute).release();
});

it("rejects an approval too large to deliver, leaving the owner free to narrow it", () => {
  const f = setup();
  const a = f.connect();
  const { frame, code } = respondToOffer(
    f.pin,
    f.device,
    a.transcript,
    a.offered,
    "confirm",
    start,
  );
  a.link.decide(frame, start);
  const repositories = Object.fromEntries(
    Array.from({ length: 300 }, (_, i) => [
      i + "x".repeat(150),
      ["read" as const],
    ]),
  );
  expect(() =>
    f.registry.approve(
      frame.pairingId,
      code,
      { ...grant, repositories },
      start,
    ),
  ).toThrow("grant-too-large");
  expect(
    f.registry.approve(frame.pairingId, code, grant, start).body.type,
  ).toBe("pair-verdict");
});

it("keeps the host anonymous for a pairing pass without its secret", () => {
  const f = setup();
  expect(() => f.connect({ ...f.invite, secret: randomToken(32) })).toThrow(
    "closed",
  );
  expect(f.registry.review(start)).toBeNull();
  expect(f.connect().offered.body.type).toBe("pair-offer");
});

it("rejects a relay access attempt with a registered key from a different pairing's pass", () => {
  const f = approve();
  const extra = f.passes.issue("session", start);
  expect(() => f.admit(extra)).toThrow("wrong-pass");
});

it("does not accept a fresh claim from a different key after a competing challenge", () => {
  const f = setup();
  const identity = {
    mode: "pair" as const,
    controllerName: "Mac",
    invitationId: f.invite.invitationId,
    secret: f.invite.secret,
  };
  const context = relayContext(f.cert);
  const init = beginRelay(context, f.relay.publicKey);
  const peer = acceptRelay(context, f.relay.secretKey, init.message);
  const client = init.finish(peer.message);
  const link = f.registry.open(peer.session, 1, f.invite.pass, start);
  const other = signer();
  const intro = introduce(client, other, identity);
  const challenge = link.challenge(intro, start);
  const first = f.connect();
  const { frame } = answerChallenge(
    client,
    f.room,
    1,
    f.pin,
    other,
    identity,
    intro,
    challenge,
  );
  expect(() => link.answer(frame, start)).toThrow();
  expect(f.registry.review(start)).toMatchObject({ state: "connected" });
  first.link.disconnect();
});

it("binds the current host and profile to an offer even if the device key was retained", () => {
  const f = setup();
  const a = f.connect();
  for (const change of [
    { hostId: crypto.randomUUID() },
    { profileId: crypto.randomUUID() },
  ]) {
    expect(() =>
      respondToOffer(
        { ...f.pin, ...change },
        f.device,
        a.transcript,
        a.offered,
        "confirm",
        start,
      ),
    ).toThrow("identity-changed");
  }
});
