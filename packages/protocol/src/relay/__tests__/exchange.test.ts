import { it, expect } from "vitest";
import {
  generateIdentityKeyPair,
  generateEphemeralKeyPair,
  sign,
  toBase64,
  utf8Encode,
  utf8Decode,
} from "../../crypto/primitives";
import { beginRelay, acceptRelay } from "../../crypto/noise/relay-noise";
import { randomToken, issueCertificate, relayContext } from "../credentials";
import { introduce, answerChallenge } from "../admission";
import { PassBook } from "../passes";
import {
  Pairings,
  openInvitation,
  verifyReply,
  respondToOffer,
} from "../pairing";
import { RelayStream, ReassemblyBudget } from "../stream";
import {
  parseRemoteIntroduction,
  REMOTE_DEVICE_KEY_VERSIONS,
  negotiateDeviceKeyVersion,
} from "../../remote-pairing";

function signer() {
  const key = generateIdentityKeyPair();
  return {
    publicKey: toBase64(key.publicKey),
    sign: (bytes: Uint8Array) => toBase64(sign(bytes, key.secretKey)),
  };
}

function send(sender: RelayStream, receiver: RelayStream, data: unknown) {
  const bytes = utf8Encode(JSON.stringify(data));
  const frame = new Uint8Array(bytes.length + 4);
  new DataView(frame.buffer).setUint32(0, bytes.length);
  frame.set(bytes, 4);
  sender.queue("control", frame);
  const record = sender.next()!;
  const received = receiver.receive(record)!;
  return JSON.parse(utf8Decode(received.subarray(4))) as unknown;
}

it("pairs and admits over two encrypted pipes, including a host grant larger than the incoming limit", () => {
  const now = 1_800_000_000_000;
  const host = signer(),
    device = signer(),
    relay = generateEphemeralKeyPair();
  const room = { environment: "dev" as const, roomId: randomToken(16) };
  const pin = {
    hostKey: host.publicKey,
    hostId: crypto.randomUUID(),
    profileId: crypto.randomUUID(),
  };
  const cert = issueCertificate(host, room, 1, toBase64(relay.publicKey), now);
  const passes = new PassBook(signer(), room.roomId, 1);
  const registry = new Pairings(
    { ...pin, bootId: crypto.randomUUID() },
    host,
    room,
    passes,
  );
  const inv = openInvitation(
    registry.issue(cert, "pair", now),
    room,
    undefined,
    now,
  );
  function pipe(pass: unknown) {
    const context = relayContext(inv.certificate);
    const init = beginRelay(context, relay.publicKey);
    const peer = acceptRelay(context, relay.secretKey, init.message);
    const client = init.finish(peer.message);
    const link = registry.open(peer.session, 1, pass, now);
    const id = { streamId: 1n, generation: 1 };
    const controller = new RelayStream(
      id,
      client,
      "controller",
      new ReassemblyBudget(),
    );
    const server = new RelayStream(
      id,
      peer.session,
      "host",
      new ReassemblyBudget(),
    );
    return {
      link,
      client,
      toHost: (data: unknown) => send(controller, server, data),
      toController: (data: unknown) => send(server, controller, data),
    };
  }
  const a = pipe(inv.pass);
  const identity = {
    mode: "pair" as const,
    secret: inv.secret,
    invitationId: inv.invitationId,
    controllerName: "Mac",
  };
  const hello = introduce(a.client, device, identity);
  expect(
    parseRemoteIntroduction(hello, utf8Encode(JSON.stringify(hello)).length),
  ).toBeNull();
  expect(negotiateDeviceKeyVersion([4], REMOTE_DEVICE_KEY_VERSIONS)).toBeNull();
  const challenge = a.toController(a.link.challenge(a.toHost(hello), now));
  const pair = answerChallenge(
    a.client,
    room,
    1,
    pin,
    device,
    identity,
    hello,
    challenge,
  );
  const offer = a.toController(a.link.answer(a.toHost(pair.frame), now));
  const decision = respondToOffer(
    pin,
    device,
    pair.transcript,
    offer,
    "confirm",
    now,
  );
  a.link.decide(a.toHost(decision.frame), now);
  const grant = {
    grantEpoch: 1,
    repositories: Object.fromEntries(
      Array.from({ length: 120 }, (_, i) => ["repo-" + i, ["read" as const]]),
    ),
  };
  const approval = registry.approve(
    decision.frame.pairingId,
    decision.code,
    grant,
    now,
  );
  expect(utf8Encode(JSON.stringify(approval)).length).toBeGreaterThan(1024);
  const verdict = verifyReply(
    pin,
    pair.transcript,
    a.toController(approval),
    now,
  );
  if (verdict.type !== "pair-verdict") throw new Error("expected approval");
  a.link.disconnect();
  const b = pipe(verdict.session);
  const returning = {
    mode: "admit" as const,
    controllerId: verdict.controllerId,
  };
  const intro = introduce(b.client, device, returning);
  const second = b.toController(b.link.challenge(b.toHost(intro), now));
  const auth = answerChallenge(
    b.client,
    room,
    1,
    pin,
    device,
    returning,
    intro,
    second,
  );
  const response = b.toController(b.link.answer(b.toHost(auth.frame), now));
  expect(verifyReply(pin, auth.transcript, response, now)).toMatchObject({
    type: "welcome",
    grant,
    controllerId: verdict.controllerId,
  });
  expect(() => verifyReply(pin, pair.transcript, response, now)).toThrow(
    "bad-signature",
  );
  b.link.disconnect();
});
