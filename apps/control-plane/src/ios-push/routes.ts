import { Hono, type Context } from "hono";
import type pg from "pg";
import type { CloudAgentCredentialKeys } from "../agent-credentials/agent-credential-envelope.js";
import { HttpError } from "../authz.js";
import type { IosScheme } from "../config.js";
import { IosPushActivityPath, IosPushActivitySchema, IosPushInstallationPath, IosPushInstallationSchema, type IosPushReply } from "./contract.js";
import { deleteActivity, deleteInstallation, registerActivity, registerInstallation } from "./store.js";

const base = "/v1/ios/push";
const reply: IosPushReply = { ok: true };
const invalid = () => new HttpError(400, "invalid_request", "Invalid push registration.");

export function createIosPushRoutes(pool: pg.Pool, scheme: IosScheme, keys: CloudAgentCredentialKeys | null) {
  const app = new Hono();
  const bundleId = scheme === "zeros-ios-alpha" ? "build.zeros.ios.alpha" : "build.zeros.ios";
  function owner(c: Context) {
    const user = c.get("user"), { sessionId, clientKind } = user.authentication;
    if (clientKind !== "ios" || !sessionId) throw new HttpError(403, "ios_session_required", "Sign in with the iOS app.");
    return { pool, user, sessionId };
  }
  function storageKeys() {
    if (!keys) throw new HttpError(503, "push_registration_unavailable", "Push registration is unavailable.");
    return keys;
  }
  app.put(base + "/installations", async c => {
    const actor = owner(c);
    const body = IosPushInstallationSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success || body.data.bundleId !== bundleId) throw invalid();
    await registerInstallation(actor, body.data, storageKeys());
    return c.json(reply);
  });
  app.put(base + "/activities", async c => {
    const actor = owner(c);
    const body = IosPushActivitySchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) throw invalid();
    await registerActivity(actor, body.data, bundleId, storageKeys());
    return c.json(reply);
  });
  app.delete(base + "/installations/:installationId", async c => {
    const actor = owner(c), path = IosPushInstallationPath.safeParse(c.req.param());
    if (!path.success) throw invalid();
    await deleteInstallation(actor, path.data.installationId);
    return c.json(reply);
  });
  app.delete(base + "/installations/:installationId/activities/:activityId", async c => {
    const actor = owner(c), path = IosPushActivityPath.safeParse(c.req.param());
    if (!path.success) throw invalid();
    await deleteActivity(actor, path.data.installationId, path.data.activityId);
    return c.json(reply);
  });
  return app;
}
