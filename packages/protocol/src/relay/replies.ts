import { z } from "zod";
import { concatBytes, sha256Hash, utf8Encode } from "../crypto/primitives";
import {
  RemoteGrantSummarySchema,
  RemoteAccessEndedReasonSchema,
  type RemoteDeviceSigner,
  type RemotePinnedHost,
} from "../remote-pairing";
import {
  certificate,
  verifyCertificate,
  domain,
  encoded,
  signedBytes,
  uuid,
  validSignature,
} from "./credentials";
import { transcriptIdentity } from "./admission";
import { passSchema } from "./passes";
const grant = {
  controllerId: uuid,
  grant: RemoteGrantSummarySchema,
  session: passSchema,
  reentry: passSchema,
};
const reply = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("pair-verdict"),
    pairingId: uuid,
    ...grant,
  }),
  z.strictObject({ type: z.literal("welcome"), ...grant }),
  z.strictObject({
    type: z.literal("access-ended"),
    reason: RemoteAccessEndedReasonSchema,
  }),
  z.strictObject({
    type: z.literal("pair-offer"),
    pairingId: uuid,
    expiresAt: z.int().positive(),
  }),
  z.strictObject({
    type: z.literal("pair-ended"),
    pairingId: uuid,
    reason: z.enum(["cancelled", "expired", "refused"]),
  }),
]);
const contexts = {
  "pair-offer": "host-pair-offer",
  "pair-verdict": "host-pairing-verdict",
  "pair-ended": "host-pairing-verdict",
  welcome: "host-welcome",
  "access-ended": "host-access-ended",
} as const;
const envelope = z.strictObject({ body: reply, signature: encoded(64) });
export type SignedReply = z.infer<typeof envelope>;

export function signReply(
  signer: RemoteDeviceSigner,
  transcript: string,
  value: SignedReply["body"],
): SignedReply {
  const body = reply.parse(value);
  return {
    body,
    signature: signer.sign(signedBytes(contexts[body.type], body, transcript)),
  };
}

export function verifyReply(
  pin: RemotePinnedHost,
  transcript: string,
  input: unknown,
  now: number,
) {
  const { body, signature } = envelope.parse(input);
  if (
    !validSignature(
      pin.hostKey,
      signedBytes(contexts[body.type], body, transcript),
      signature,
    )
  )
    throw new Error("bad-signature");
  const identity = transcriptIdentity(transcript, pin);
  if (body.type === "welcome") {
    if (
      identity.mode !== "admit" ||
      body.controllerId !== identity.controllerId
    )
      throw new Error("identity-changed");
  } else if (body.type !== "access-ended" && identity.mode !== "pair")
    throw new Error("wrong-mode");
  if (body.type === "pair-offer" && !(now < body.expiresAt))
    throw new Error("expired");
  if (body.type === "welcome" || body.type === "pair-verdict") {
    const { session, reentry, grant } = body;
    if (
      session.scope !== "session" ||
      reentry.scope !== "reentry" ||
      session.roomId !== identity.roomId ||
      session.roomId !== reentry.roomId ||
      session.epoch !== reentry.epoch ||
      !(now < session.exp && now < reentry.exp) ||
      (grant.expiresAt !== undefined && reentry.exp > grant.expiresAt)
    )
      throw new Error("invalid-credentials");
  }
  return body;
}

export function comparisonCode(transcript: string, pairingId: string) {
  const digest = sha256Hash(
    concatBytes(
      domain("comparison-code"),
      sha256Hash(utf8Encode(transcript)),
      utf8Encode(pairingId),
    ),
  );
  const word = new DataView(digest.buffer, digest.byteOffset, 4).getUint32(0);
  return [27, 22, 17, 12, 7, 2]
    .map((shift) => "0123456789ABCDEFGHJKMNPQRSTVWXYZ"[(word >>> shift) & 31])
    .join("");
}
const decision = z.strictObject({
  type: z.enum(["confirm", "cancel"]),
  pairingId: uuid,
  signature: encoded(64),
});
export function respondToOffer(
  pin: RemotePinnedHost,
  device: RemoteDeviceSigner,
  transcript: string,
  offer: unknown,
  type: "confirm" | "cancel",
  now: number,
) {
  const verified = verifyReply(pin, transcript, offer, now);
  if (verified.type !== "pair-offer") throw new Error("invalid-offer");
  const { pairingId, expiresAt } = verified;
  const signature = device.sign(
    signedBytes("controller-pair-" + type, { pairingId }, transcript),
  );
  return {
    code: comparisonCode(transcript, pairingId),
    expiresAt,
    frame: { type, pairingId, signature },
  };
}
export function verifyDecision(
  controllerKey: string,
  transcript: string,
  id: string,
  frame: unknown,
) {
  const { type, pairingId, signature } = decision.parse(frame);
  if (
    pairingId !== id ||
    !validSignature(
      controllerKey,
      signedBytes("controller-pair-" + type, { pairingId }, transcript),
      signature,
    )
  )
    throw new Error("invalid-decision");
  return type;
}

// SSH handoff to an already enabled room. Neither direction is valid
// on another direct connection, even one admitted under the same grant.
const handoff = z.strictObject({
  controllerId: uuid,
  grantEpoch: z.int().positive(),
  nonce: encoded(16),
});
type Handoff = z.infer<typeof handoff>;
const offer = handoff.extend({
  certificate,
  session: passSchema,
  reentry: passSchema,
});

export function requestRelay(
  signer: RemoteDeviceSigner,
  transcript: string,
  input: Handoff,
) {
  const body = handoff.parse(input);
  return {
    nonce: body.nonce,
    signature: signer.sign(signedBytes("ssh-request", body, transcript)),
  };
}

export function verifyRelayRequest(
  key: string,
  transcript: string,
  request: Handoff,
  signature: string,
) {
  return validSignature(
    key,
    signedBytes("ssh-request", handoff.parse(request), transcript),
    signature,
  );
}

export function offerRelay(
  signer: RemoteDeviceSigner,
  transcript: string,
  input: z.infer<typeof offer>,
) {
  const body = offer.parse(input);
  return {
    body,
    signature: signer.sign(signedBytes("ssh-offer", body, transcript)),
  };
}

const signedOffer = z.strictObject({ body: offer, signature: encoded(64) });
export function verifyRelayOffer(
  host: RemotePinnedHost,
  transcript: string,
  expected: Handoff,
  input: unknown,
  now: number,
  grantExpiresAt = Infinity,
) {
  const { body, signature } = signedOffer.parse(input);
  const { session, reentry, certificate: cert } = body;
  if (
    body.controllerId !== expected.controllerId ||
    body.grantEpoch !== expected.grantEpoch ||
    body.nonce !== expected.nonce ||
    !validSignature(
      host.hostKey,
      signedBytes("ssh-offer", body, transcript),
      signature,
    ) ||
    session.scope !== "session" ||
    reentry.scope !== "reentry" ||
    session.passId === reentry.passId ||
    session.roomId !== cert.roomId ||
    reentry.roomId !== cert.roomId ||
    session.epoch !== reentry.epoch ||
    !(now < session.exp && session.exp <= grantExpiresAt) ||
    !(now < reentry.exp && reentry.exp <= grantExpiresAt)
  )
    throw new Error("invalid-relay-offer");
  verifyCertificate(host, cert, cert, now);
  return body;
}
