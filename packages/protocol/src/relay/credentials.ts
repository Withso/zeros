import { ed25519 } from "@noble/curves/ed25519.js";
import { z } from "zod";
import {
  concatBytes,
  fromBase64,
  randomBytes,
  sha256Hash,
  toBase64,
  utf8Encode,
} from "../crypto/primitives";
import { canonicalRemoteJson } from "../remote-host";
import type { RemoteDeviceSigner, RemotePinnedHost } from "../remote-pairing";
import type { RelayContext } from "../crypto/noise/relay-noise";
import { RELAY_ENVIRONMENTS } from "./environments";

export const randomToken = (size: 16 | 32) => toBase64(randomBytes(size));
export const encoded = (bytes: number) =>
  z
    .string()
    .length(Math.ceil((bytes * 4) / 3))
    .refine((value) => {
      if (!/^[A-Za-z0-9_-]+$/.test(value)) return false;
      try {
        return (
          value.length === Math.ceil((bytes * 4) / 3) &&
          toBase64(fromBase64(value)) === value
        );
      } catch {
        return false;
      }
    });
export const deviceKey = encoded(32).refine((value) => {
  try {
    const point = ed25519.Point.fromBytes(fromBase64(value));
    return !point.isSmallOrder() && point.isTorsionFree();
  } catch {
    return false;
  }
});
export const uuid = z.uuid().refine((s) => s === s.toLowerCase());
const context = z.strictObject({
  roomId: encoded(16),
  environment: z.enum(RELAY_ENVIRONMENTS),
});
export type Room = z.infer<typeof context>;
export const day = 86_400_000;
export const domain = (name: string) =>
  utf8Encode("zeros.remote.v4/" + name + "\0");

const emptyGrantTag = (nonce: Uint8Array) =>
  sha256Hash(
    concatBytes(domain("empty-grant-invitation"), nonce),
  ).subarray(0, 8);
const committedTag = (code: CommittedCode, nonce: Uint8Array) =>
  sha256Hash(
    concatBytes(domain("committed-code-" + code), nonce),
  ).subarray(0, 4);
/**
 * Whether a host takes the code that both sides commit to: beside the earlier
 * one, or it alone. An invitation can ask for this code alone. One that didn't
 * come by the person's own hands has to.
 */
export type CommittedCode = "offered" | "required";
/**
 * An invitation id that tells a newer controller what its host takes: version
 * 5 beside 4 (its second half is a hash of its first) and the committed code
 * (so is the first half's own). Earlier controllers read it as any other id.
 * It is public; the secret is separate.
 */
export function pairingInvitationId(code: CommittedCode = "offered") {
  const random = randomBytes(4);
  const nonce = concatBytes(random, committedTag(code, random));
  return toBase64(concatBytes(nonce, emptyGrantTag(nonce)));
}
export function committedCode(invitationId: string): CommittedCode | undefined {
  if (!acceptsEmptyGrant(invitationId)) return;
  const id = fromBase64(invitationId);
  return (["offered", "required"] as const).find(
    (code) =>
      toBase64(committedTag(code, id.subarray(0, 4))) ===
      toBase64(id.subarray(4, 8)),
  );
}
export function acceptsEmptyGrant(invitationId: string) {
  const id = fromBase64(encoded(16).parse(invitationId));
  return toBase64(emptyGrantTag(id.subarray(0, 8))) === toBase64(id.subarray(8));
}

export function signedBytes(name: string, body: unknown, transcript?: string) {
  return concatBytes(
    domain(name),
    transcript === undefined
      ? new Uint8Array()
      : sha256Hash(utf8Encode(transcript)),
    utf8Encode(canonicalRemoteJson(body)),
  );
}
export function validSignature(
  key: string,
  message: Uint8Array,
  signature: string,
) {
  try {
    return (
      deviceKey.safeParse(key).success &&
      encoded(64).safeParse(signature).success &&
      ed25519.verify(fromBase64(signature), message, fromBase64(key), {
        zip215: false,
      })
    );
  } catch {
    return false;
  }
}

export const certificate = context.extend({
  generation: z.uint32(),
  relayKey: encoded(32),
  notBefore: z.int().nonnegative(),
  notAfter: z.int().positive(),
  signature: encoded(64),
});
export type RelayCertificate = Readonly<z.infer<typeof certificate>>;
const lifetime = 120 * day; // 90 days to rotation, then 30 days for existing pins.
export function issueCertificate(
  device: RemoteDeviceSigner,
  room: Room,
  generation: number,
  relayKey: string,
  now: number,
): RelayCertificate {
  const body = {
    ...context.parse(room),
    generation,
    relayKey,
    notBefore: now,
    notAfter: now + lifetime,
  };
  return Object.freeze(
    certificate.parse({
      ...body,
      signature: device.sign(signedBytes("relay-key-certificate", body)),
    }),
  );
}

export function verifyCertificate(
  pin: RemotePinnedHost,
  room: Room,
  input: unknown,
  now: number,
  previous?: RelayCertificate,
): RelayCertificate {
  const cert = certificate.parse(input);
  const { signature, ...body } = cert;
  if (
    !Number.isSafeInteger(now) ||
    now < cert.notBefore ||
    now >= cert.notAfter ||
    cert.notAfter - cert.notBefore > lifetime ||
    cert.environment !== room.environment ||
    cert.roomId !== room.roomId ||
    (previous &&
      (previous.generation > cert.generation ||
        (previous.generation === cert.generation &&
          signature !== previous.signature))) ||
    !validSignature(
      pin.hostKey,
      signedBytes("relay-key-certificate", body),
      signature,
    )
  )
    throw new Error("invalid-relay-certificate");
  return Object.freeze(cert);
}

export function relayContext(cert: RelayCertificate): RelayContext {
  return {
    environment: cert.environment,
    roomId: fromBase64(cert.roomId),
    relayKeyGeneration: cert.generation,
  };
}
