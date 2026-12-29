import { createHmac, createPrivateKey, createPublicKey, hkdfSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { z } from "zod";

// The Relay Worker verifies everything signed here (apps/relay/src/ticket.ts
// and issuer-route.ts). relay-issuer.test.ts checks this copy against that
// source, since the control plane deploys without the Relay package.
export const RELAY_ENVIRONMENTS = ["dev", "staging", "alpha", "production"] as const;
export type RelayEnvironment = (typeof RELAY_ENVIRONMENTS)[number];
const encoded = (bytes: number) => z.string().length(Math.ceil(bytes * 4 / 3)).regex(/^[A-Za-z0-9_-]+$/)
  .refine(s => Buffer.from(s, "base64url").toString("base64url") === s);
export const roomId = encoded(16);
export const roomKey = encoded(32);
export const slot = encoded(16);
export const TICKET_LIFE_MS = 10 * 60_000;
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export type SignedRelayRequest = { body: string; proof: string };
export type RelayReservation = { roomId: string; roomKey: string; slot: string; issuedAt: number };

export interface RelayIssuer {
  environment: RelayEnvironment;
  /** Public halves the Relay Worker binds as ISSUER_KEY and TICKET_PUBLIC_KEY. */
  publicKeys: { request: string; ticket: string };
  owner(accountId: string): string;
  request(action: "reserve", owner: string, roomId: string, roomKey: string): SignedRelayRequest;
  request(action: "remove" | "usage", owner: string, roomId: string, slot: string): SignedRelayRequest;
  ticket(owner: string, reservation: RelayReservation): string;
}

function signingKey(seed: Buffer) {
  const key = createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]), format: "der", type: "pkcs8" });
  const spki = createPublicKey(key).export({ format: "der", type: "spki" });
  return { key, publicKey: spki.subarray(spki.length - 32).toString("base64url") };
}

const signed = (key: KeyObject, domain: string, text: string) =>
  sign(null, Buffer.from(domain + "\0" + text), key).toString("base64url");

/**
 * One secret yields three independent keys. The owner key turns an account
 * into the Relay's opaque quota owner; the Relay never sees the account.
 * Of several secrets, oldest first, the newest signs and the first one's owner
 * key stays, since a new one would leave every room with an owner nobody is.
 */
export function relayIssuer(secrets: Buffer | readonly Buffer[], environment: RelayEnvironment, now: () => number = Date.now): RelayIssuer {
  const all = Buffer.isBuffer(secrets) ? [secrets] : secrets, first = all[0], newest = all.at(-1);
  if (!first || !newest || all.some(secret => secret.length < 32)) throw new Error("Relay issuer secret too short");
  const derive = (secret: Buffer, purpose: string) => Buffer.from(hkdfSync("sha256", secret, "zeros.relay.issuer.v1", purpose, 32));
  const ownerKey = derive(first, "owner");
  const requests = signingKey(derive(newest, "request"));
  const tickets = signingKey(derive(newest, "ticket"));
  return {
    environment,
    publicKeys: { request: requests.publicKey, ticket: tickets.publicKey },
    owner: accountId => createHmac("sha256", ownerKey)
      .update(JSON.stringify(["zeros.relay.owner.v1", environment, accountId])).digest("base64url"),
    request(action: "reserve" | "remove" | "usage", owner: string, room: string, value: string) {
      const body = JSON.stringify({
        v: 1, action, environment, at: now(), nonce: randomBytes(16).toString("base64url"), owner, roomId: room,
        [action === "reserve" ? "roomKey" : "slot"]: value,
      });
      return { body, proof: signed(requests.key, "zeros.relay.v1/issuer", body) };
    },
    ticket(owner, { roomId: room, roomKey: key, slot: id, issuedAt }) {
      const body = ["v1", environment, owner, room, key, id, String(issuedAt)].join(".");
      return body + "." + signed(tickets.key, "zeros.relay.v1/create-ticket", body);
    },
  };
}
