import {
  encode,
  ticketBody,
  ticketMessage,
  validId,
  type Environment,
  type Reservation,
} from "./ticket";

export type ReservationResult =
  | { status: "issued"; reservation: Reservation }
  | { status: "invalid" | "room-limit" | "ticket-limit" | "conflict" };

type AuthenticatedHost = { owner: string; session: string };
type Issuer = {
  environment: Environment;
  // The account service supplies a stable opaque owner reference. Never take
  // this value from the host request or send a raw account id to a room.
  currentHost(): AuthenticatedHost | undefined;
  reserve(
    owner: string,
    roomId: string,
    roomKey: string,
  ): Promise<ReservationResult>;
  sign(message: Uint8Array): Uint8Array;
};

// Private service seam only. The public Worker never imports the issuer or
// receives the signing key. The harness supplies synthetic authenticated hosts.
export async function issueHostTicket(
  issuer: Issuer,
  roomId: string,
  roomKey: string,
) {
  const host = issuer.currentHost();
  if (!host || !validId(host.owner, 32) || !host.session)
    return { status: "unauthorized" } as const;
  const { owner, session } = host;
  const result = await issuer.reserve(owner, roomId, roomKey);
  const current = issuer.currentHost();
  if (!current || current.owner !== owner || current.session !== session)
    return { status: "unauthorized" } as const;
  if (result.status !== "issued") return result;
  const r = result.reservation;
  if (r.owner !== owner || r.roomId !== roomId || r.roomKey !== roomKey)
    return { status: "invalid" } as const;
  const body = ticketBody(issuer.environment, r);
  return {
    status: "issued",
    slot: r.slot,
    ticket: body + "." + encode(issuer.sign(ticketMessage(body))),
  } as const;
}
