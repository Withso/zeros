import { it, expect } from "vitest";
import {
  identityPublicKey,
  sha256Hash,
  sign,
  utf8Encode,
  toBase64,
  fromBase64,
} from "../../crypto/primitives";
import { canonicalRemoteJson, REMOTE_PROTOCOL } from "../../remote-host";
import { issueCertificate } from "../credentials";
import { introduce, answerChallenge } from "../admission";
import { comparisonCode, respondToOffer, signReply } from "../replies";

// Independent Python hashlib/hmac + Ed25519 outputs. Compare digests so that
// failures never print key material or bearer proofs.
function fixture() {
  const hash = (s: string) => sha256Hash(utf8Encode(s));
  function signer(label: string) {
    const seed = hash(label);
    return {
      publicKey: toBase64(identityPublicKey(seed)),
      sign: (message: Uint8Array) => toBase64(sign(message, seed)),
    };
  }
  const uid = (n: number) =>
    "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
  const now = 1_800_000_000_000;
  const host = signer("host-vector"),
    controller = signer("controller-vector");
  const binding = Uint8Array.from({ length: 32 }, (_, i) => i);
  const room = {
    environment: "dev" as const,
    roomId: toBase64(binding.slice(0, 16)),
  };
  const cert = issueCertificate(
    host,
    room,
    7,
    toBase64(hash("relay-vector")),
    now,
  );
  const unused = (): never => {
    throw new Error("unexpected I/O");
  };
  const channel = {
    binding,
    active: true,
    open: unused,
    seal: unused,
    close: unused,
  };
  return { hash, uid, now, host, controller, binding, room, channel, cert };
}

it("pins the v4 certificate, transcript, both access proofs, request proof, signature and comparison code", () => {
  const { hash, uid, now, host, controller, binding, room, channel, cert } =
    fixture();
  const identity = {
    mode: "pair" as const,
    controllerName: "Mac",
    invitationId: toBase64(binding.slice(16)),
    secret: toBase64(hash("invitation-vector")),
  };
  const intro = {
    ...introduce(channel, controller, identity),
    nonce: toBase64(hash("nonce")),
  };
  const device = introduce(channel, controller, {
    mode: "admit",
    controllerId: uid(5),
  });
  const pin = { hostId: uid(1), profileId: uid(2), hostKey: host.publicKey };
  const challenge = {
    type: "challenge",
    protocol: REMOTE_PROTOCOL,
    version: 4,
    hostVersions: [4],
    ...pin,
    bootId: uid(3),
    nonce: toBase64(hash("challenge")),
    expiresAt: now + 30000,
  };
  const { transcript, frame } = answerChallenge(
    channel,
    room,
    7,
    pin,
    controller,
    identity,
    intro,
    challenge,
  );
  if (frame.type !== "pair-request") throw new Error("expected pair request");
  const parts = [
    utf8Encode(canonicalRemoteJson(cert)),
    utf8Encode(transcript),
    fromBase64(intro.proof),
    fromBase64(device.proof),
    fromBase64(frame.invitationProof),
    fromBase64(frame.signature),
    utf8Encode(comparisonCode(transcript, uid(4))),
  ];
  expect(
    parts.map((part) => Buffer.from(sha256Hash(part)).toString("hex")),
  ).toEqual([
    "6402be9425e6a9a31cb2207d5c54886e5b38d0d536136e50608c2ab3458d890f",
    "b47f73be8959a9aeb3f84086b04c088b54f8f463cf8ac677711fbbe1c89d891c",
    "6494d398d396b8ec49a7217ca7d800c3ecba1f8e5e50ac426de63ff291a1e787",
    "79ae5af29c0536c008e03f6dd3be9fa937f5cc663f86e39a991dff0971e14709",
    "9033255c674f224b0f865a1083ad1ce76c232a30b93dfc8040f58624563468ef",
    "bf164f0c6fbfc955646955a31b653b432607bdb4e4af305b87b1b84bb101985e",
    "56900f1d43639d50a3360d67a7d53215f5a3e1c053b9b075c4c371a5a4199017",
  ]);
});

// For another app that speaks this code: each value from the same labels, in
// hashlib and an RFC 8032 Ed25519 of its own.
it("pins the committed code: invitation id, commitment, v5 transcript, offer, code and confirmation", () => {
  const { hash, uid, now, host, controller, binding, room, channel } =
    fixture();
  const invitationId = "EBESE55ff08mPHqGE1iztg";
  const number = toBase64(hash("controller-number"));
  const identity = {
    mode: "pair" as const,
    controllerName: "Mac",
    invitationId,
    secret: toBase64(hash("invitation-vector")),
    number,
  };
  const intro = {
    ...introduce(channel, controller, identity),
    nonce: toBase64(hash("nonce")),
  };
  const pin = { hostId: uid(1), profileId: uid(2), hostKey: host.publicKey };
  const { transcript } = answerChallenge(
    channel,
    room,
    7,
    pin,
    controller,
    identity,
    intro,
    {
      type: "challenge",
      protocol: REMOTE_PROTOCOL,
      version: 4,
      hostVersions: [4],
      ...pin,
      bootId: uid(3),
      nonce: toBase64(hash("challenge")),
      expiresAt: now + 30000,
    },
  );
  const offer = signReply(host, transcript, {
    type: "pair-offer",
    pairingId: uid(4),
    expiresAt: now + 60000,
    number: toBase64(hash("host-number")),
  });
  const { code, frame } = respondToOffer(
    pin,
    controller,
    transcript,
    offer,
    "confirm",
    now,
    number,
  );
  if (intro.mode !== "pair") throw new Error("expected a pairing");
  expect(
    [
      utf8Encode(invitationId),
      utf8Encode(intro.commitment!),
      utf8Encode(transcript),
      fromBase64(offer.signature),
      utf8Encode(code),
      fromBase64(frame.signature),
    ].map((part) => Buffer.from(sha256Hash(part)).toString("hex")),
  ).toEqual([
    "8c7665e201d9cb59dc25f9533199446efbe22a6c9695b9b8c01b260903eebec3",
    "3078bb2a9c70a072cd5e1748f234e0d662ea3c2c29a3c697ce48929ea9d02426",
    "1e6bb5c6001e1d6ef5dca7b4362ab0d360a3fda14d0194aebf98a76bc9f73f76",
    "d8cf621ccc20c1ee89d4528fb94b23c9a7cbca9b54d8691cfb95d96d2efb2f3e",
    "793737edd773d8afcc0c63b1da5720641203b1782587cb150da5f91c8df9ad8c",
    "ef9e78f4b715c40325fa6590746777dc897e014a85a9c3b82fd9bdeb937b9f35",
  ]);
});
