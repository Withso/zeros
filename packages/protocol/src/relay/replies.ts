import { z } from "zod";
import { concatBytes, sha256Hash, utf8Encode } from "../crypto/primitives";
import {
  RemoteGrantSummarySchema,
  RemoteAccessEndedReasonSchema,
  type RemoteDeviceSigner,
  type RemotePinnedHost,
} from "../remote-pairing";
import {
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
