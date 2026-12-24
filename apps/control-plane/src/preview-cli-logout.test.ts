import { Hono } from "hono";
import type pg from "pg";
import { beforeEach, expect, it, vi } from "vitest";
import { createAccountSessionRoutes } from "./account-sessions.js";
import type { AuthedUser } from "./auth.js";
import { HttpError } from "./authz.js";
import type { WorkOSSessionProvider } from "./workos-desktop-revocation.js";

const { query } = vi.hoisted(() => ({ query: vi.fn(async () => ({ rowCount: 1 })) }));
vi.mock("./db.js", async importOriginal => ({
  ...(await importOriginal<typeof import("./db.js")>()),
  withSystemTx: (_pool: unknown, callback: (tx: { query: typeof query }) => Promise<void>) => callback({ query }),
}));

beforeEach(() => query.mockClear());

function call(preview: boolean, kind = "desktop", revokeSession?: WorkOSSessionProvider["revokeSession"]) {
  const app = new Hono();
  app.onError((error, c) => {
    if (error instanceof HttpError) return c.json({ error: { code: error.code } }, error.status);
    throw error;
  });
  app.use("*", async (c, next) => {
    c.set("user", { id: "owner", identity: { provider: "workos", subject: "subject" },
      authentication: { clientKind: kind, sessionId: "current" } } as AuthedUser);
    await next();
  });
  app.route("/", createAccountSessionRoutes({} as pg.Pool,
    revokeSession && { revokeSession, listSessions: vi.fn() }, preview));
  return app.request("/v1/auth/sessions/end-current", { method: "POST",
    body: JSON.stringify({ scope: "all", sessionId: "someone-else" }) });
}

it("ends exactly the authenticated preview desktop session without a provider management key", async () => {
  expect((await call(true, "web")).status).toBe(403);
  expect(query).not.toHaveBeenCalled();
  const result = await call(true);
  expect(result.status).toBe(204);
  expect(query).toHaveBeenCalledWith(expect.stringContaining("session.revoked"), ["owner", "subject", ["current"]]);
});

it("ends exactly the authenticated desktop session at WorkOS, then here", async () => {
  const revokeSession = vi.fn(async () => { expect(query).not.toHaveBeenCalled(); });
  expect((await call(false, "web", revokeSession)).status).toBe(403);
  expect(revokeSession).not.toHaveBeenCalled();
  expect((await call(false, "desktop", revokeSession)).status).toBe(204);
  expect(revokeSession.mock.calls).toEqual([["current"]]);
  expect(query).toHaveBeenCalledWith(expect.stringContaining("session.revoked"), ["owner", "subject", ["current"]]);
});

it("finishes a sign-out that WorkOS already did", async () => {
  const gone = Object.assign(new Error("Not found"), { status: 404 });
  expect((await call(false, "desktop", async () => { throw gone; })).status).toBe(204);
  expect(query).toHaveBeenCalled();
});

it("never says signed out while WorkOS still renews that session", async () => {
  const failed = await call(false, "desktop", async () => { throw Object.assign(new Error("Unavailable"), { status: 500 }); });
  expect([failed.status, await failed.json()]).toEqual([503, { error: { code: "session_revocation_incomplete" } }]);
  const missing = await call(false);
  expect([missing.status, await missing.json()]).toEqual([503, { error: { code: "sessions_unavailable" } }]);
  expect(query).not.toHaveBeenCalled();
});
