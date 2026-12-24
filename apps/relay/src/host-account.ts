import { issueHostTicket, type ReservationResult } from "./issuer";
import { RELAY_ENVIRONMENTS } from "@zeros/protocol/relay/environments";
import { encode, validId, validKey, type Environment } from "./ticket";

interface HostSession {
  kind: "host" | "controller";
  account: string;
  session: string;
  enabled: boolean;
  expiresAt: number;
}

interface AccountService {
  environment: Environment;
  secret: Uint8Array;
  current(): HostSession | undefined;
  reserve(
    owner: string,
    roomId: string,
    roomKey: string,
  ): Promise<ReservationResult>;
  sign(message: Uint8Array): Uint8Array;
}

// Private account-service adapter only. The public Worker must never receive
// the account identifier, login state, signing key or owner derivation key.
export async function createAccountIssuer(service: AccountService) {
  const { environment } = service;
  if (
    !RELAY_ENVIRONMENTS.includes(environment) ||
    service.secret.length !== 32
  )
    throw new Error("Invalid Relay issuer");
  const secret = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(service.secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  return async (roomId: string, roomKey: string) => {
    const denied = { status: "unauthorized" } as const;
    const initial = service.current();
    if (!initial || !initial.account || !initial.session) return denied;
    const { account, session } = initial;
    const stillHost = () => {
      const active = service.current();
      return (
        active?.kind === "host" &&
        active.enabled === true &&
        active.account === account &&
        active.session === session &&
        Number.isSafeInteger(active.expiresAt) &&
        active.expiresAt > Date.now()
      );
    };
    if (!stillHost()) return denied;
    if (!validId(roomId, 16) || !validKey(roomKey))
      return { status: "invalid" } as const;
    const input = new TextEncoder().encode(
      JSON.stringify(["zeros.relay.owner.v1", environment, account]),
    );
    const owner = encode(
      new Uint8Array(await crypto.subtle.sign("HMAC", secret, input)),
    );
    return issueHostTicket(
      {
        environment,
        currentHost: () => (stillHost() ? { owner, session } : undefined),
        reserve: (id, room, key) => service.reserve(id, room, key),
        sign: (bytes) => service.sign(bytes),
      },
      roomId,
      roomKey,
    );
  };
}
