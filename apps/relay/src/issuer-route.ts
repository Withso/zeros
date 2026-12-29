import { directory, empty, exact } from "./access";
import type { Bindings } from "./index";
import { requestKeys, ticketKeys } from "./keys";
import { issuerMessage, issuerRequestLife, validId, validKey, verify } from "./ticket";

const MAX_BODY = 1024;
const fields = {
  reserve: ["v", "action", "environment", "at", "nonce", "owner", "roomId", "roomKey"],
  usage: ["v", "action", "environment", "at", "nonce", "owner", "roomId", "slot"],
  remove: ["v", "action", "environment", "at", "nonce", "owner", "roomId", "slot"],
} as const;
export type IssuerAction = keyof typeof fields;

/** The route exists only with valid issuer keys that differ from the ticket keys. */
export function issuerMounted(env: Bindings) {
  const tickets = ticketKeys(env);
  return env.ISSUER_KEY !== undefined && requestKeys(env).every(key => validKey(key) && !tickets.includes(key));
}

async function signedBody(req: Request, env: Bindings, action: IssuerAction, now: number) {
  const length = Number(req.headers.get("Content-Length"));
  const proof = req.headers.get("X-Zeros-Issuer-Proof") ?? "";
  if (
    req.headers.get("Content-Type") !== "application/json" ||
    !Number.isSafeInteger(length) ||
    length < 1 ||
    length > MAX_BODY ||
    proof.length !== 86
  )
    return null;
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (bytes.length !== length) return null;
  let text: string;
  let input: unknown;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    input = JSON.parse(text);
  } catch {
    return null;
  }
  if (!exact(input, [...fields[action]])) return null;
  const { v, environment, at, nonce, owner, roomId } = input;
  const value = input[action === "reserve" ? "roomKey" : "slot"];
  if (
    v !== 1 ||
    input.action !== action ||
    environment !== env.ENVIRONMENT ||
    typeof at !== "number" ||
    !Number.isSafeInteger(at) ||
    at > now + 5000 ||
    at <= now - issuerRequestLife ||
    typeof nonce !== "string" ||
    !validId(nonce, 16) ||
    typeof owner !== "string" ||
    !validId(owner, 32) ||
    typeof roomId !== "string" ||
    !validId(roomId, 16) ||
    typeof value !== "string" ||
    !requestKeys(env).some(key => verify(key, proof, issuerMessage(text)))
  )
    return null;
  return { nonce, owner, roomId, value };
}

// Only the private issuer signs these requests. It derives the opaque owner
// from an authenticated account session; the Worker never sees the account.
export async function issuerRequest(req: Request, env: Bindings, action: IssuerAction) {
  const body = await signedBody(req, env, action, Date.now());
  if (!body) return empty(401);
  const { nonce, owner, roomId, value } = body;
  const ledger = env.OWNERS.getByName(owner);
  if (action === "usage") {
    if (!validId(value, 16)) return empty(400);
    const totals = await ledger.usage(owner, roomId, value, nonce);
    return totals ? Response.json(totals, { headers: { "Cache-Control": "no-store" } }) : empty(404);
  }
  if (action === "remove") {
    if (!validId(value, 16)) return empty(400);
    const outcome = await ledger.remove(owner, roomId, value);
    return empty(outcome === "removed" ? 204 : outcome === "absent" ? 404 : 409);
  }
  // A reservation that registration would refuse only consumes the owner's quota.
  const policy = await directory(env).policy();
  if (policy.enabled !== true || policy.budgetAvailable !== true) return empty(503);
  return Response.json(await ledger.reserve(owner, roomId, value, nonce), {
    headers: { "Cache-Control": "no-store" },
  });
}
