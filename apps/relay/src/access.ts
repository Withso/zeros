import { DurableObject } from "cloudflare:workers";
import { decode, validId, verify, type Environment } from "./ticket";
import { features } from "./features";
import type { Bindings } from "./index";

export const day = 86_400_000;
const lifetime = { pairing: 45 * 60_000, session: 7 * day, reentry: 90 * day, recovery: 365 * day };
/** How long a removed room's ID stays reserved for its own room key. */
export const tombstoneLife = 365 * day;
export type Pass = {
  passId: string;
  scope: keyof typeof lifetime;
  epoch: number;
  roomId: string;
  exp: number;
  signature: string;
};
type Host = {
  roomId: string;
  slot: string;
  at: number;
  nonce: string;
  signature: string;
};
type Route = { slot: string; roomKey: string };
/** A removed room: only the same room key may bind its ID again, so nobody else can take it while devices still hold recovery passes. */
type Tombstone = { roomKey: string; until: number };
const tombKey = (roomId: string) => "tomb:" + roomId;
/** Ordered by expiry, so the oldest can be swept without reading the rest. */
const tombTime = (until: number, roomId: string) => "tomb-at:" + String(until).padStart(16, "0") + ":" + roomId;
export type Policy = {
  epoch: number;
  enabled: boolean;
  budgetAvailable: boolean;
};
export class Directory extends DurableObject<Bindings> {
  // Only private bindings can change policy or add a registered public key.
  policy(): Policy {
    const { ENVIRONMENT: environment, ENABLED: switched } = this.env;
    // Alpha and Production have no operator route: whoever deploys them switches them, and open rooms read that here within a minute.
    const on = environment === "dev" || environment === "staging" || ((environment === "alpha" || environment === "production") && switched === "1");
    return (
      this.ctx.storage.kv.get<Policy>("policy") ?? {
        enabled: on,
        epoch: 1,
        budgetAvailable: on,
      }
    );
  }
  setEnabled(enabled: boolean) {
    const epoch = this.policy().epoch + 1;
    this.ctx.storage.kv.put("policy", {
      ...this.policy(),
      epoch,
      enabled: enabled === true,
    });
  }
  setBudgetAvailable(available: boolean) {
    const current = this.policy();
    this.ctx.storage.kv.put("policy", {
      ...current,
      epoch: current.epoch + 1,
      budgetAvailable: available === true,
    });
  }
  lookup(roomId: string) {
    return this.ctx.storage.kv.get<Route>("route:" + roomId);
  }
  add(roomId: string, route: Route) {
    // The room RPC can be delayed across a pause. Recheck synchronously
    // before publishing the binding. Only confirm a veto for an absent
    // route. An existing one could be a retry after a lost RPC response.
    const policy = this.policy();
    const existing = this.lookup(roomId);
    if (policy.enabled !== true || policy.budgetAvailable !== true) {
      if (existing) throw new Error("paused");
      return "unpublished" as const;
    }
    if (
      existing &&
      (existing.slot !== route.slot || existing.roomKey !== route.roomKey)
    )
      throw new Error("route conflict");
    if (!existing) {
      const kv = this.ctx.storage.kv;
      const tomb = kv.get<Tombstone>(tombKey(roomId));
      if (tomb && tomb.until > Date.now() && tomb.roomKey !== route.roomKey)
        return "conflict" as const;
      if (tomb) {
        kv.delete(tombKey(roomId));
        kv.delete(tombTime(tomb.until, roomId));
      }
    }
    this.ctx.storage.kv.put("route:" + roomId, route);
    return "published" as const;
  }
  remove(roomId: string, slot: string) {
    const kv = this.ctx.storage.kv;
    const route = this.lookup(roomId);
    if (route?.slot !== slot) return;
    kv.delete("route:" + roomId);
    const now = Date.now();
    const previous = kv.get<Tombstone>(tombKey(roomId));
    if (previous) kv.delete(tombTime(previous.until, roomId));
    const until = now + tombstoneLife;
    kv.put(tombKey(roomId), { roomKey: route.roomKey, until });
    kv.put(tombTime(until, roomId), roomId);
    // A bounded sweep of expired tombstones on each removal keeps the directory from growing.
    for (const [key, id] of kv.list<string>({ prefix: "tomb-at:", end: "tomb-at:" + String(now).padStart(16, "0"), limit: 16 })) {
      kv.delete(key);
      if ((kv.get<Tombstone>(tombKey(id))?.until ?? 0) <= now) kv.delete(tombKey(id));
    }
  }
}

export const directory = (env: Bindings) =>
  env.DIRECTORY.getByName(
    env.ENVIRONMENT === "staging"
      ? "staging:" + env.TICKET_PUBLIC_KEY
      : env.ENVIRONMENT,
  );
export const empty = (status: number) => new Response(null, { status });
export function exact(
  o: unknown,
  keys: string[],
): o is Record<string, unknown> {
  return (
    !!o &&
    typeof o === "object" &&
    !Array.isArray(o) &&
    Object.keys(o).length === keys.length &&
    keys.every((k) => Object.hasOwn(o, k))
  );
}
export function validPass(
  input: unknown,
  roomId: string,
  key: string,
  now: number,
): input is Pass {
  if (!exact(input, ["roomId", "passId", "exp", "scope", "epoch", "signature"]))
    return false;
  const { epoch, exp, passId, scope, signature } = input as Pass;
  if (
    input.roomId !== roomId ||
    !validId(passId, 16) ||
    !Number.isSafeInteger(exp) ||
    !Number.isSafeInteger(epoch) ||
    epoch <= 0 ||
    typeof scope !== "string" ||
    !Object.hasOwn(lifetime, scope) ||
    exp <= now ||
    exp - now > lifetime[scope]
  )
    return false;
  // Fixed scalar fields in the canonical order signed by the protocol PassBook.
  const body = JSON.stringify({ epoch, exp, passId, roomId, scope });
  return verify(
    key,
    signature,
    new TextEncoder().encode("zeros.remote.v4/room-pass\0" + body),
  );
}
function validHost(
  input: unknown,
  route: Route,
  env: Environment,
  now: number,
): input is Host {
  if (!exact(input, ["roomId", "slot", "at", "nonce", "signature"]))
    return false;
  const { roomId, slot, at, nonce, signature } = input as Host;
  if (
    slot !== route.slot ||
    !validId(nonce, 16) ||
    !Number.isSafeInteger(at) ||
    at > now + 5000 ||
    at <= now - 30000
  )
    return false;
  const bytes = new TextEncoder().encode(
    ["zeros.relay.v1/host", env, roomId, slot, nonce, at].join("\0"),
  );
  return verify(route.roomKey, signature, bytes);
}

export async function routeRequest(req: Request, env: Bindings, path: string) {
  const auth = req.headers.get("Authorization");
  if (!auth?.startsWith("Bearer ") || auth.length > 1024) return empty(401);
  if (
    path !== "/certificate" &&
    req.headers.get("Upgrade")?.toLowerCase() !== "websocket"
  )
    return empty(426);
  let proof: Host | Pass;
  try {
    const encoded = auth.slice(7);
    proof = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        decode(encoded, Math.floor((encoded.length * 3) / 4)),
      ),
    );
    if (!validId(proof?.roomId, 16)) return empty(401);
  } catch {
    return empty(401);
  }
  const { roomId } = proof;
  const route = await directory(env).lookup(roomId);
  // Distinct from a refused proof, so a host or device stops retrying a room that expired or was removed.
  if (!route) return new Response(null, { status: 410, headers: { "X-Relay-Notice": "room-unknown" } });
  if (path === "/host") {
    // The Relay's time lets a host whose clock is skewed say so instead of retrying silently.
    if (!validHost(proof, route, env.ENVIRONMENT, Date.now()))
      return new Response(null, { status: 401, headers: { Date: new Date().toUTCString() } });
    // The host counts apart from its devices.
    if (!(await env.ROOM_LIMIT.limit({ key: roomId })).success) return empty(429);
  } else {
    if (!validPass(proof, roomId, route.roomKey, Date.now())) return empty(401);
    if (
      !(await env.PASS_LIMIT.limit({ key: roomId + "." + proof.passId }))
        .success
    )
      return empty(429);
  }
  // Construct a fresh internal request. Never trust caller-supplied routing headers.
  const headers = new Headers({
    "X-Slot": route.slot,
    "X-Proof": JSON.stringify(proof),
  });
  if (path !== "/certificate") headers.set("Upgrade", "websocket");
  // Only the features this path honours reach the room, as one canonical list; anything else is dropped.
  const asked = features(req.headers.get("X-Relay-Features"), path);
  if (asked.length) headers.set("X-Relay-Features", asked.join(","));
  return env.ROOMS.getByName(roomId).fetch("https://internal.invalid" + path, {
    headers,
  });
}
