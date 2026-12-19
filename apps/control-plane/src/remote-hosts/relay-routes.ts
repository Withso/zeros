import { Hono, type Context } from "hono";
import type pg from "pg";
import { z } from "zod";
import type { AuthedUser } from "../auth.js";
import { HttpError } from "../authz.js";
import { withSystemTx } from "../db.js";
import { rateLimit } from "../ratelimit.js";
import { SECURITY_STREAM_AUTHORITY, securityStreamParameters } from "../security-events.js";
import { boundedJson } from "../zeros-dev-auth-workos.js";
import { roomId, roomKey, slot, TICKET_LIFE_MS, type RelayIssuer } from "./relay-issuer.js";

/** The desktop's Remote Hosts staff roles (electron/remote-hosts/entitlement.ts). */
const STAFF = new Set(["developer", "platform_owner"]);
const PATH = "/v1/remote-hosts/relay/";
const reserve = z.strictObject({ roomId, roomKey });
const ticket = z.strictObject({ roomId, roomKey, slot, issuedAt: z.number().int().safe() });
const remove = z.strictObject({ roomId, slot });

const eligible = (user: AuthedUser | undefined): user is AuthedUser =>
  !!user && user.accountStatus === "active" && !!user.authentication.sessionId &&
  user.staffRole !== null && STAFF.has(user.staffRole);

/** The verdict that admitted this request may be cached. Read the session and role themselves. */
async function stillEntitled(pool: pg.Pool, user: AuthedUser) {
  return withSystemTx(pool, async tx => {
    const row = (await tx.query<{ live: boolean; role: string | null }>(
      `SELECT ${SECURITY_STREAM_AUTHORITY} AS live, (SELECT staff_role FROM users WHERE id=$1) AS role`,
      securityStreamParameters(user))).rows[0];
    return row?.live === true && row.role !== null && STAFF.has(row.role);
  });
}

/**
 * The private Relay issuer for a signed-in host. The host carries each signed
 * request to the Relay itself, so this service needs no Relay address and the
 * Relay never sees the account. Registration requires two calls: the host
 * reserves with the first signature, and the second call checks the session
 * again before signing the ticket for what the Relay reserved.
 */
export function createRelayIssuerRoutes({ pool, issuer, now = Date.now }: {
  pool: pg.Pool; issuer: RelayIssuer; now?: () => number;
}) {
  const app = new Hono();
  app.onError((error, c) => error instanceof HttpError && error.status === 429
    ? c.json({ ok: false }, 429) : c.json({ ok: false }, 503));
  const read = async <T>(c: Context, schema: z.ZodType<T>) => {
    try {
      return schema.safeParse(await boundedJson(c.req.raw, 1024, AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(10_000)])));
    } catch {
      return { success: false } as const;
    }
  };
  app.use(PATH + "*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    if (!eligible(c.get("user"))) return c.json({ ok: false }, 403);
    if (c.req.method === "POST" && c.req.header("content-type")?.split(";")[0]?.trim() !== "application/json")
      return c.json({ ok: false }, 415);
    await next();
  });
  app.use(PATH + "*", rateLimit("remote-host-relay", 20, 60_000));

  app.get(PATH + "issuer", c => c.json({
    environment: issuer.environment, requestKey: issuer.publicKeys.request, ticketKey: issuer.publicKeys.ticket,
  }));
  app.post(PATH + "reserve", async c => {
    const input = await read(c, reserve);
    if (!input.success || Object.values(issuer.publicKeys).includes(input.data.roomKey)) return c.json({ ok: false }, 400);
    const { roomId: room, roomKey: key } = input.data;
    return c.json({ request: issuer.request("reserve", issuer.owner(c.get("user").id), room, key) });
  });
  app.post(PATH + "ticket", async c => {
    const input = await read(c, ticket);
    const at = now();
    if (!input.success || input.data.issuedAt > at + 5_000 || input.data.issuedAt <= at - 60_000)
      return c.json({ ok: false }, 400);
    const user = c.get("user");
    if (!await stillEntitled(pool, user)) return c.json({ ok: false }, 403);
    // A slot the Relay never reserved yields a ticket that its owner ledger refuses.
    return c.json({ ticket: issuer.ticket(issuer.owner(user.id), input.data), expiresAt: input.data.issuedAt + TICKET_LIFE_MS });
  });
  app.post(PATH + "remove", async c => {
    const input = await read(c, remove);
    if (!input.success) return c.json({ ok: false }, 400);
    return c.json({ request: issuer.request("remove", issuer.owner(c.get("user").id), input.data.roomId, input.data.slot) });
  });
  return app;
}
