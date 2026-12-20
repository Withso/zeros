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
import { comparisonCode } from "../replies";

// Independent Python hashlib/hmac + Ed25519 outputs. Compare digests so that
// failures never print key material or bearer proofs.
it("pins the v4 certificate, transcript, both access proofs, request proof, signature and comparison code", () => {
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
