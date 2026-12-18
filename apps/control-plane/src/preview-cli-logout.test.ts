import { Hono } from "hono";
import type pg from "pg";
import { expect, it, vi } from "vitest";
import { createAccountSessionRoutes } from "./account-sessions.js";
import type { AuthedUser } from "./auth.js";

const { query } = vi.hoisted(() => ({ query: vi.fn(async () => ({ rowCount: 1 })) }));
vi.mock("./db.js", async importOriginal => ({
  ...(await importOriginal<typeof import("./db.js")>()),
  withSystemTx: (_pool: unknown, callback: (tx: { query: typeof query }) => Promise<void>) => callback({ query }),
}));

function call(preview: boolean, kind = "desktop") {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("user", { id: "owner", identity: { provider: "workos", subject: "subject" },
      authentication: { clientKind: kind, sessionId: "current" } } as AuthedUser);
    await next();
  });
  app.route("/", createAccountSessionRoutes({} as pg.Pool, undefined, preview));
  return app.request("/v1/auth/sessions/end-current", { method: "POST",
    body: JSON.stringify({ scope: "all", sessionId: "someone-else" }) });
}

it("ends exactly the authenticated preview desktop session without a provider management key", async () => {
  expect((await call(false)).status).toBe(404);
  expect((await call(true, "web")).status).toBe(403);
  expect(query).not.toHaveBeenCalled();
  const result = await call(true);
  expect(result.status).toBe(204);
  expect(query).toHaveBeenCalledWith(expect.stringContaining("session.revoked"), ["owner", "subject", ["current"]]);
});
