import { createPrivateKey } from "node:crypto";
import { z } from "zod";
import { encoded, randomToken } from "@zeros/protocol/relay/credentials";
import { registerDevRoom } from "../../../electron/remote-hosts/relay-connector";
import { relayEndpoint, relayHeaders, type TestRelayTarget } from "../../../electron/remote-hosts/relay-target";
import { deviceSigner, generateDeviceKey } from "./device-keys";
import { SERVICE_EXIT } from "./service-exit";

export const room = z.strictObject({
  version: z.literal(1), origin: z.string().max(256), roomId: encoded(16), slot: encoded(16),
  key: z.string().min(1).max(512), registered: z.boolean(),
  /** Relay no longer knew the room: registering it again must not mistake the old binding for this one. */
  expired: z.literal(true).optional(),
});
export type Room = z.infer<typeof room>;
const reservation = z.strictObject({
  status: z.literal("issued"),
  reservation: z.strictObject({ owner: encoded(32), roomId: encoded(16), roomKey: encoded(32), slot: encoded(16), issuedAt: z.int().positive() }),
});
export const signedRequest = z.strictObject({ request: z.strictObject({ body: z.string().max(1024), proof: z.string().length(86) }) });
const ticketReply = z.strictObject({ ticket: z.string().max(1024), expiresAt: z.int().positive() });

/** A refusal the owner reads, with the exit code a service manager acts on. */
export class Refused extends Error {
  constructor(message: string, readonly exit: number = SERVICE_EXIT.failed, readonly limit?: "room-limit" | "ticket-limit") { super(message); }
}

export function issuerPost(origin: string, path: "/issuer/reserve" | "/issuer/remove", signed: { body: string; proof: string }, signal?: AbortSignal) {
  return fetch(origin + path, {
    method: "POST", redirect: "error", body: signed.body, signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]),
    headers: { "Content-Type": "application/json", "X-Zeros-Issuer-Proof": signed.proof },
  });
}

/**
 * Whether Relay knows the room at all, whoever holds it. The probe carries
 * only the room ID: Relay answers 410 for an unknown room and refuses the
 * missing proof of a known one.
 */
export async function roomKnown(target: TestRelayTarget, roomId: string) {
  const probe = Buffer.from(JSON.stringify({ roomId })).toString("base64url");
  const response = await fetch(relayEndpoint(target).origin + "/certificate", {
    redirect: "error", signal: AbortSignal.timeout(10_000),
    headers: relayHeaders(target, "/certificate", { Authorization: "Bearer " + probe }),
  });
  await response.body?.cancel().catch(() => {});
  if (response.status === 410 && response.headers.get("x-relay-notice") === "room-unknown") return false;
  if (response.status === 401) return true;
  throw new Refused("Relay could not confirm the room. Retry later.", SERVICE_EXIT.retryLater);
}

export type RoomIssuer = (action: "reserve" | "ticket" | "remove", input: unknown) => Promise<{ status: number; data: unknown }>;

/** Reserves with the issuer's signature, then has the issuer ticket what the Relay reserved. */
export async function provisionRoom(ask: RoomIssuer, target: TestRelayTarget, saved: Room | null,
  save: (value: Room) => void | Promise<void>, signal: AbortSignal) {
  const { origin } = relayEndpoint(target);
  const key = saved ? createPrivateKey({ key: Buffer.from(saved.key, "base64url"), format: "der", type: "pkcs8" })
    : generateDeviceKey().privateKey;
  const signer = deviceSigner(key);
  const roomId = saved?.roomId ?? randomToken(16);
  const relay = async (action: "reserve" | "ticket" | "remove", input: unknown) => {
    signal.throwIfAborted();
    const reply = await ask(action, input);
    if (reply.status === 403) throw new Refused("This Zeros login cannot reserve a Relay room.", SERVICE_EXIT.needsAttention);
    if (reply.status !== 200) throw new Refused("Zeros did not issue a Relay room. Retry later.", SERVICE_EXIT.retryLater);
    return reply.data;
  };
  const reserve = async () => {
    const { request } = signedRequest.parse(await relay("reserve", { roomId, roomKey: signer.publicKey }));
    const response = await issuerPost(origin, "/issuer/reserve", request);
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      throw new Refused("Relay did not reserve a room.");
    }
    return await response.json() as { status?: unknown };
  };
  let reserved = await reserve();
  if (saved && reserved.status === "conflict") {
    // After expiry the conflict is the old binding, which Relay erases within minutes.
    if (saved.expired) throw new Refused("Relay is still removing this host's expired room. Retry in a few minutes.", SERVICE_EXIT.retryLater);
    // The slot may be binding after a failed registration, or registered with the reply lost.
    if (await roomKnown(target, roomId)) return saved;
    const { request } = signedRequest.parse(await relay("remove", { roomId, slot: saved.slot }));
    signal.throwIfAborted();
    const removed = await issuerPost(origin, "/issuer/remove", request);
    await removed.body?.cancel().catch(() => {});
    if (removed.status !== 204) throw new Refused("Relay could not release this reservation. Retry later.", SERVICE_EXIT.retryLater);
    reserved = await reserve();
  }
  if (reserved.status === "room-limit") throw new Refused("This account already has three Relay rooms.", SERVICE_EXIT.needsAttention, "room-limit");
  if (reserved.status === "ticket-limit") throw new Refused("Too many Relay reservations this hour. Retry later.", SERVICE_EXIT.retryLater, "ticket-limit");
  const { reservation: r } = reservation.parse(reserved);
  if (r.roomId !== roomId || r.roomKey !== signer.publicKey) throw new Refused("Relay reserved a different room.");
  const record: Room = {
    version: 1, origin, roomId, slot: r.slot,
    key: key.export({ format: "der", type: "pkcs8" }).toString("base64url"), registered: false,
  };
  // Saved before registration: a crash after it still holds the key that owns the room.
  await save(record);
  const { ticket, expiresAt } = ticketReply.parse(await relay("ticket", { roomId, roomKey: signer.publicKey, slot: r.slot, issuedAt: r.issuedAt }));
  await registerDevRoom({ enabled: true, ...target, roomId, slot: r.slot, roomKey: signer, token: randomToken(32),
    runtimeDir: "", signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) }, ticket, expiresAt);
  return { ...record, registered: true };
}
