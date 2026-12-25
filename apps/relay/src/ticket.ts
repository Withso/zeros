import { ed25519 } from "@noble/curves/ed25519.js";
import type { RelayEnvironment } from "@zeros/protocol/relay/environments";

export const ticketLife = 10 * 60_000;
export type Environment = RelayEnvironment;
export type Reservation = {
  owner: string;
  roomId: string;
  roomKey: string;
  slot: string;
  issuedAt: number;
};

export function encode(data: Uint8Array): string {
  return btoa(String.fromCharCode(...data))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/={1,2}$/, "");
}

export function decode(text: string, bytes: number) {
  if (
    typeof text !== "string" ||
    text.length !== Math.ceil((bytes * 4) / 3) ||
    !/^[\w-]+$/.test(text)
  )
    throw new Error("invalid-encoding");
  const raw = Uint8Array.from(
    atob(text.replaceAll("-", "+").replaceAll("_", "/")),
    (c) => c.charCodeAt(0),
  );
  if (raw.length !== bytes || encode(raw) !== text)
    throw new Error("invalid-encoding");
  return raw;
}

export function validId(text: string, bytes: 16 | 32) {
  try {
    decode(text, bytes);
    return true;
  } catch {
    return false;
  }
}

export function validKey(key: string) {
  try {
    const point = ed25519.Point.fromBytes(decode(key, 32));
    return !point.isSmallOrder() && point.isTorsionFree();
  } catch {
    return false;
  }
}

export function ticketBody(environment: Environment, r: Reservation) {
  return [
    "v1",
    environment,
    r.owner,
    r.roomId,
    r.roomKey,
    r.slot,
    String(r.issuedAt),
  ].join(".");
}

export const ticketMessage = (body: string) =>
  new TextEncoder().encode("zeros.relay.v1/create-ticket\0" + body);
export const registrationMessage = (ticket: string) =>
  new TextEncoder().encode("zeros.relay.v1/host-register\0" + ticket);
// The issuer signs the exact request body bytes, so neither side canonicalizes JSON.
export const issuerMessage = (body: string) =>
  new TextEncoder().encode("zeros.relay.v1/issuer\0" + body);
export const issuerRequestLife = 30_000;

export function verify(key: string, signature: string, message: Uint8Array) {
  try {
    return (
      validKey(key) &&
      ed25519.verify(decode(signature, 64), message, decode(key, 32), {
        zip215: false,
      })
    );
  } catch {
    return false;
  }
}

// The ticket issuer has a private binding to the owner ledger. A public
// request cannot choose the owner, the room key or the target environment.
export function authenticate(
  headers: Headers,
  environment: Environment,
  issuerKeys: readonly string[],
  now: number,
): Reservation | null {
  const authorization = headers.get("Authorization");
  const proof = headers.get("X-Zeros-Room-Proof");
  if (
    !authorization?.startsWith("Bearer ") ||
    authorization.length > 384 ||
    proof?.length !== 86
  )
    return null;
  try {
    const ticket = authorization.slice(7);
    const fields = ticket.split(".");
    if (fields.length !== 8 || fields[0] !== "v1" || fields[1] !== environment)
      return null;
    const [, , owner, roomId, roomKey, slot, issued, signature] = fields;
    const issuedAt = Number(issued);
    if (
      !Number.isSafeInteger(issuedAt) ||
      issuedAt < 0 ||
      issuedAt > now ||
      now >= issuedAt + ticketLife ||
      !validId(owner, 32) ||
      !validId(roomId, 16) ||
      !validId(slot, 16) ||
      issuerKeys.includes(roomKey) ||
      !validId(roomKey, 32)
    )
      return null;
    const r = { owner, roomId, roomKey, slot, issuedAt };
    const body = ticketBody(environment, r);
    if (
      ticket !== body + "." + signature ||
      !issuerKeys.some((key) => verify(key, signature, ticketMessage(body))) ||
      !verify(roomKey, proof, registrationMessage(ticket))
    )
      return null;
    return r;
  } catch {
    return null;
  }
}
