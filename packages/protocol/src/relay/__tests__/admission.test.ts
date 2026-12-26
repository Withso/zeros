import { expect, it } from "vitest";
import {
  concatBytes,
  generateIdentityKeyPair,
  generateEphemeralKeyPair,
  randomBytes,
  sha256Hash,
  sign,
  toBase64,
} from "../../crypto/primitives";
import { acceptRelay, beginRelay } from "../../crypto/noise/relay-noise";
import {
  issueCertificate,
  verifyCertificate,
  relayContext,
  committedCode,
  domain,
  pairingInvitationId,
  randomToken,
} from "../credentials";
import { RelayChallenge, introduce, answerChallenge } from "../admission";

function signer() {
  const key = generateIdentityKeyPair();
  return {
    publicKey: toBase64(key.publicKey),
    sign: (bytes: Uint8Array) => toBase64(sign(bytes, key.secretKey)),
  };
}
const now = 1_800_000_000_000;
const room = { environment: "dev" as const, roomId: randomToken(16) };
const device = signer();
const host = {
  hostKey: device.publicKey,
  hostId: crypto.randomUUID(),
  profileId: crypto.randomUUID(),
  bootId: crypto.randomUUID(),
};
const relay = generateEphemeralKeyPair();
const cert = issueCertificate(device, room, 1, toBase64(relay.publicKey), now);
const controller = signer();
const id = crypto.randomUUID();
const identity = { mode: "admit" as const, controllerId: id };
const lookup = {
  device: (key: string) => (key === controller.publicKey ? id : undefined),
  invitation: () => undefined,
};
function tunnel() {
  const context = relayContext(verifyCertificate(host, room, cert, now));
  const first = beginRelay(context, relay.publicKey);
  const second = acceptRelay(context, relay.secretKey, first.message);
  return {
    client: first.finish(second.message),
    server: new RelayChallenge(second.session, room, 1, host),
  };
}

it("requires registered-device access on this exact tunnel before revealing the host", () => {
  const a = tunnel(),
    b = tunnel();
  const intro = introduce(a.client, controller, identity);
  expect(b.server.receive(intro, lookup, now)).toBeNull();
  const challenge = a.server.receive(intro, lookup, now)!;
  expect(challenge.version).toBe(4);
  const { frame, transcript } = answerChallenge(
    a.client,
    room,
    1,
    host,
    controller,
    identity,
    intro,
    challenge,
  );
  expect(a.server.verify(frame, now)).toMatchObject({
    mode: "admit",
    controllerId: id,
    transcript,
  });
  expect(() => a.server.verify(frame, now)).toThrow();
});

it("will not move a device signature to another channel, room or generation", () => {
  for (const patch of ["binding", "room", "generation", "environment"]) {
    const { client, server } = tunnel();
    const i = introduce(client, controller, identity);
    const c = server.receive(i, lookup, now)!;
    const wrongRoom = {
      ...room,
      roomId: patch === "room" ? randomToken(16) : room.roomId,
      environment:
        patch === "environment" ? ("production" as const) : room.environment,
    };
    const reply = answerChallenge(
      patch === "binding" ? tunnel().client : client,
      wrongRoom,
      patch === "generation" ? 2 : 1,
      host,
      controller,
      identity,
      i,
      c,
    );
    expect(() => server.verify(reply.frame, now)).toThrow("bad-signature");
    expect(() => server.verify(reply.frame, now)).toThrow(
      "challenge-unavailable",
    );
  }
});

it("discloses no challenge on a downgrade, changed proof, unregistered key or extra field", () => {
  for (const patch of [
    { versions: [1] },
    { versions: [2, 3] },
    { versions: [3, 4] },
    { proof: undefined },
    { proof: randomToken(32) },
    { extra: "ignored" },
    { controllerKey: signer().publicKey },
  ]) {
    const { client, server } = tunnel();
    const i = introduce(client, controller, identity);
    expect(server.receive({ ...i, ...patch }, lookup, now)).toBeNull();
    expect(server.receive(i, lookup, now)).toBeNull();
  }
});

/** As hosts made them before the committed code. */
function earlierInvitationId() {
  const nonce = randomBytes(8);
  const tag = sha256Hash(concatBytes(domain("empty-grant-invitation"), nonce));
  return toBase64(concatBytes(nonce, tag.subarray(0, 8)));
}

it("says a device takes a grant with no repository only to a host whose invitation accepts that", () => {
  const secret = randomToken(32);
  for (const [invitationId, emptyGrant, commits] of [
    [pairingInvitationId(), true, true],
    [earlierInvitationId(), true, false],
    [randomToken(16), false, false],
  ] as const) {
    const access = { ...lookup, invitation: () => secret };
    const pair = {
      mode: "pair" as const,
      invitationId,
      secret,
      controllerName: "Mac",
      number: randomToken(32),
    };
    const { client, server } = tunnel();
    const intro = introduce(client, controller, pair);
    expect(intro.versions).toEqual(emptyGrant ? [4, 5] : [4]);
    expect("commitment" in intro).toBe(commits);
    expect(committedCode(invitationId)).toBe(commits ? "offered" : undefined);
    const challenge = server.receive(intro, access, now)!;
    expect(challenge).toMatchObject({ version: 4, hostVersions: [4] });
    const { frame } = answerChallenge(
      client,
      room,
      1,
      host,
      controller,
      pair,
      intro,
      challenge,
    );
    expect(server.verify(frame, now)).toMatchObject({ mode: "pair", emptyGrant });
  }
  expect(pairingInvitationId()).not.toBe(pairingInvitationId());
});

it("cannot be told that by anyone but the device: the offered versions are signed", () => {
  const secret = randomToken(32);
  const access = { ...lookup, invitation: () => secret };
  const pair = {
    mode: "pair" as const,
    invitationId: randomToken(16),
    secret,
    controllerName: "Mac",
  };
  const { client, server } = tunnel();
  const intro = introduce(client, controller, pair);
  const challenge = server.receive({ ...intro, versions: [4, 5] }, access, now)!;
  const { frame } = answerChallenge(
    client,
    room,
    1,
    host,
    controller,
    pair,
    intro,
    challenge,
  );
  expect(() => server.verify(frame, now)).toThrow("bad-signature");
});

it("rejects older certificates and same-generation substitutions while a live session continues across rotation", () => {
  const connection = tunnel();
  const nextKey = toBase64(generateEphemeralKeyPair().publicKey);
  const t = now + 90 * 86400000;
  const next = issueCertificate(device, room, 2, nextKey, t);
  expect(verifyCertificate(host, room, next, t, cert).generation).toBe(2);
  expect(() => verifyCertificate(host, room, cert, t, next)).toThrow(
    "invalid-relay-certificate",
  );
  const conflict = issueCertificate(device, room, 1, nextKey, t);
  expect(() => verifyCertificate(host, room, conflict, t, cert)).toThrow(
    "invalid-relay-certificate",
  );
  for (const change of [
    { generation: 3 },
    { notBefore: now },
    { notAfter: t + 1 },
    { relayKey: cert.relayKey },
  ]) {
    expect(() =>
      verifyCertificate(host, room, { ...next, ...change }, t),
    ).toThrow("invalid-relay-certificate");
  }
  expect(() => verifyCertificate(host, room, next, t - 1)).toThrow();
  expect(() =>
    verifyCertificate(host, room, cert, now + 120 * 86400000),
  ).toThrow();
  const intro = introduce(connection.client, controller, identity);
  const challenge = connection.server.receive(intro, lookup, t);
  const { frame } = answerChallenge(
    connection.client,
    room,
    1,
    host,
    controller,
    identity,
    intro,
    challenge,
  );
  expect(connection.server.verify(frame, t).mode).toBe("admit");
});

it("pins all identities before signing and consumes even a failed or late challenge", () => {
  for (const patch of [
    { hostId: crypto.randomUUID() },
    { profileId: crypto.randomUUID() },
    { hostKey: signer().publicKey },
    { version: 3 },
    { hostVersions: [2, 3, 4] },
  ]) {
    const { client, server } = tunnel();
    const intro = introduce(client, controller, identity);
    const challenge = server.receive(intro, lookup, now)!;
    let signed = false;
    const spy = {
      ...controller,
      sign: () => {
        signed = true;
        return "";
      },
    };
    expect(() =>
      answerChallenge(client, room, 1, host, spy, identity, intro, {
        ...challenge,
        ...patch,
      }),
    ).toThrow();
    expect(signed).toBe(false);
    const { frame } = answerChallenge(
      client,
      room,
      1,
      host,
      controller,
      identity,
      intro,
      challenge,
    );
    expect(() => server.verify(frame, challenge.expiresAt)).toThrow(
      "challenge-unavailable",
    );
    expect(() => server.verify(frame, now)).toThrow("challenge-unavailable");
  }
});

it("will not sign or issue another proof on a closed Noise connection", () => {
  const { client, server } = tunnel();
  const intro = introduce(client, controller, identity);
  const challenge = server.receive(intro, lookup, now);
  client.close();
  expect(() => introduce(client, controller, identity)).toThrow("closed");
  expect(() =>
    answerChallenge(
      client,
      room,
      1,
      host,
      controller,
      identity,
      intro,
      challenge,
    ),
  ).toThrow("closed");
});
