import { Hono, type Handler } from "hono";
import type pg from "pg";

import type { PhonePlatform } from "./auth-token-contract.js";
import { withSystemTx } from "./db.js";
import type { WorkOSDesktopProvider } from "./workos-provider.js";
import { KeySetUnavailable } from "./auth-key-set.js";

const PAGE_SIZE = 100;
const MAX_SESSIONS = 1_000;
const REVOKE_CONCURRENCY = 10;
const MAX_REQUEST_BYTES = 1_024;
const MAX_BEARER_BYTES = 64 * 1_024;

function requiredIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512;
}

function pageAfter(value: unknown): string | null {
  if (value === null) return null;
  if (!requiredIdentifier(value)) throw new Error("Invalid session cursor");
  return value;
}

export type WorkOSSessionProvider = Pick<WorkOSDesktopProvider, "listSessions" | "revokeSession">;

export async function revokeInBatches(
  provider: WorkOSSessionProvider,
  sessionIds: string[],
  onRevoked?: (ids: string[]) => Promise<void>,
): Promise<void> {
  let incomplete = false;
  for (
    let offset = 0;
    offset < sessionIds.length;
    offset += REVOKE_CONCURRENCY
  ) {
    const batch = sessionIds.slice(offset, offset + REVOKE_CONCURRENCY);
    const results = await Promise.allSettled(batch.map(async id => provider.revokeSession(id)));
    const revoked = batch.filter((_, index) => results[index]?.status === "fulfilled");
    if (revoked.length && onRevoked) await onRevoked(revoked);
    if (revoked.length !== batch.length) incomplete = true;
  }
  if (incomplete) throw new Error("Session revocation incomplete");
}

export async function revocableWorkOSSessions(
  provider: WorkOSSessionProvider,
  subject: string,
  sessionId: string,
): Promise<Set<string>> {
  const sessionIds = new Set<string>();
  const seenCursors = new Set<string>();
  let callerValidUntil: number | undefined;
  let after: string | null = null;
  do {
    if (after) {
      if (seenCursors.has(after) || seenCursors.size >= MAX_SESSIONS)
        throw new Error("Invalid session pagination");
      seenCursors.add(after);
    }
    const page = await provider.listSessions(
      subject,
      after ? { limit: PAGE_SIZE, after } : { limit: PAGE_SIZE },
    );
    if (!page || !Array.isArray(page.data) || !page.listMetadata) {
      throw new Error("Session list response is invalid");
    }
    for (const session of page.data) {
      if (session?.userId !== undefined && session.userId !== subject)
        throw new Error("Session owner mismatch");
      if (!requiredIdentifier(session?.id)) continue;
      if (session.id === sessionId) {
        let expiry = session.expiresAt == null ? Infinity : Date.parse(session.expiresAt);
        if (session.status !== "active") expiry = 0;
        callerValidUntil = Math.min(callerValidUntil ?? Infinity, expiry);
      }
      // Only the caller grants authority. Try every identifiable target the provider
      // has not explicitly ended, even with an unfamiliar status or a stale expiry.
      if (session.status !== "revoked" && session.status !== "expired") sessionIds.add(session.id);
    }
    if (sessionIds.size > MAX_SESSIONS) {
      throw new Error("Session list exceeds the bounded revocation limit");
    }
    after = pageAfter(page.listMetadata.after);
  } while (after);

  if (callerValidUntil === undefined || !(callerValidUntil > Date.now()))
    throw Object.assign(new Error("The authorizing session is no longer active"), { code: "session_inactive" });
  return sessionIds;
}

export async function revokeWorkOSDesktopSessions(options: {
  scope: "current" | "all";
  subject: string;
  sessionId: string;
  provider: WorkOSDesktopProvider;
  otherDevicesOff?: NativeRevocationOptions["otherDevicesOff"];
  signsOut?: NativeRevocationOptions["signsOut"];
}): Promise<{ revoked: number }> {
  const { scope, subject, sessionId, provider, otherDevicesOff, signsOut } = options;
  if (!requiredIdentifier(subject) || !requiredIdentifier(sessionId)) {
    throw new TypeError("Verified desktop session identity is incomplete");
  }
  // Signing out doesn't depend on the database: without the note, the device only has to be added to the person's computers again.
  const takeBack = await signsOut?.(subject, sessionId).catch(() => console.error("[auth] device sign-out not noted"));
  let over = false;
  try {
    if (scope === "current") {
      await provider.revokeSession(sessionId);
      return { revoked: 1 };
    }
    const sessionIds = await revocableWorkOSSessions(provider, subject, sessionId);
    // Neither waits for the other: whatever fails, the rest is done, and the person hears that it isn't finished.
    const done = await Promise.allSettled([
      revokeInBatches(provider, [...sessionIds], async ids => { over ||= ids.includes(sessionId); }),
      otherDevicesOff?.(subject, sessionId),
    ]);
    if (done.some(({ status }) => status === "rejected")) throw new Error("Session revocation incomplete");
    return { revoked: sessionIds.size };
  } catch (error) {
    if (!over) await takeBack?.().catch(() => console.error("[auth] device sign-out still noted"));
    throw error;
  }
}

function bearerToken(request: Request): string | null {
  const header = request.headers.get("authorization") ?? "";
  if (
    !header.startsWith("Bearer ") ||
    header.length === 7 ||
    header.length > MAX_BEARER_BYTES ||
    /\s/.test(header.slice(7))
  ) {
    return null;
  }
  return header.slice(7);
}

async function boundedJson(request: Request): Promise<unknown | null> {
  if (
    !(request.headers.get("content-type") ?? "")
      .toLowerCase()
      .startsWith("application/json")
  ) {
    return null;
  }
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) return null;
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.byteLength;
    if (size > MAX_REQUEST_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(part.value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

function json(value: unknown, status = 200): Response {
  return Response.json(value, {
    status,
    headers: { "cache-control": "no-store", pragma: "no-cache" },
  });
}

export async function enqueueSessionsRevokedNotification(
  pool: pg.Pool,
  providerSubject: string,
): Promise<boolean> {
  if (!requiredIdentifier(providerSubject)) return false;
  return withSystemTx(pool, async (tx) => {
    const inserted = await tx.query(
      `INSERT INTO security_notification_outbox (
         user_id, destination_email, template, payload
       )
       SELECT u.id, u.email, 'sessions_revoked',
              jsonb_build_object('reason', 'user_requested_global_signout')
       FROM user_identities ui
       JOIN users u ON u.id = ui.user_id
       WHERE ui.provider = 'workos'
         AND ui.provider_sub = $1
         AND ui.status = 'active'
         AND u.deleted_at IS NULL
       RETURNING id`,
      [providerSubject],
    );
    return (inserted.rowCount ?? 0) === 1;
  });
}

type NativeBearerVerifier = WorkOSDesktopProvider["verifyDesktopBearer"];

type NativeRevocationOptions = {
  phones?: { platform: PhonePlatform; verifyBearer: NativeBearerVerifier }[];
  /** Takes every other device of the person off their computers. */
  otherDevicesOff?: ((subject: string, sessionId: string) => Promise<void>) | undefined;
  /** Notes that this device signs itself out. Returns how to take that back. */
  signsOut?: ((subject: string, sessionId: string) => Promise<() => Promise<void>>) | undefined;
  onAllSessionsRevoked?: (input: {
    providerSubject: string;
    revoked: number;
  }) => Promise<void>;
};

export function createWorkOSNativeRevocationRoutes(
  provider: WorkOSDesktopProvider,
  options: NativeRevocationOptions = {},
): Hono {
  const app = new Hono();
  const revoke = (verifyBearer: NativeBearerVerifier): Handler => async (c) => {
    const token = bearerToken(c.req.raw);
    const body = await boundedJson(c.req.raw);
    const scope =
      body && typeof body === "object" && "scope" in body ? body.scope : null;
    if (!token || (scope !== "current" && scope !== "all")) {
      return json({ error: "bad_request" }, 400);
    }
    let claims: { subject: string; sessionId: string };
    try {
      claims = await verifyBearer(token);
    } catch (error) {
      // Unverifiable is not invalid: a 401 would tell the app its session is already gone.
      if (error instanceof KeySetUnavailable) return json({ error: "unavailable" }, 503);
      return json({ error: "unauthorized" }, 401);
    }
    try {
      const result = await revokeWorkOSDesktopSessions({
        scope,
        subject: claims.subject,
        sessionId: claims.sessionId,
        provider,
        otherDevicesOff: options.otherDevicesOff,
        signsOut: options.signsOut,
      });
      if (scope === "all" && options.onAllSessionsRevoked) {
        // Revocation is the security boundary. A notification-database outage
        // must never turn successful provider revocation into a failed logout.
        // The durable outbox takes over once this bounded enqueue succeeds.
        await options
          .onAllSessionsRevoked({
            providerSubject: claims.subject,
            revoked: result.revoked,
          })
          .catch(() => {
            console.error(
              "[auth] sessions-revoked notification enqueue failed",
            );
          });
      }
      return json(result);
    } catch (error) {
      if ((error as { code?: string }).code === "session_inactive") return json({ error: "unauthorized" }, 401);
      return json({ error: "unavailable" }, 503);
    }
  };
  app.post("/auth/desktop-revoke", revoke(token => provider.verifyDesktopBearer(token)));
  for (const phone of options.phones ?? []) app.post(`/auth/${phone.platform}-revoke`, revoke(phone.verifyBearer));
  return app;
}
