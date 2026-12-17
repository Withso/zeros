import { Hono, type Context } from "hono";
import { z } from "zod";
import { admissionAddress } from "../cloud/credential-admission.js";
import { rateLimit } from "../ratelimit.js";
import { boundedJson } from "../zeros-dev-auth-workos.js";
import {
  approveRemoteAgentLogin, currentRemoteAgentLogin, renewRemoteAgentLogin, restoreRemoteAgentLogin, revokeRemoteAgentLogin,
  type Dependencies,
} from "./remote-agent-login.js";

const lease = z.strictObject({ grantId: z.uuid() });
const consent = z.strictObject({ consentId: z.uuid() });

function boundary(host: boolean) {
  const app = new Hono();
  app.onError((_error, c) => c.json({ ok: false }, 403));
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    if ((!host && !c.get("user")) || c.req.header("content-type")?.split(";")[0]?.trim() !== "application/json")
      return c.json({ ok: false }, 403);
    await next();
  });
  app.use("*", host ? rateLimit("remote-text-host", 60, 60_000, admissionAddress)
    : rateLimit("remote-text-owner", 30, 60_000));
  return app;
}

function read(c: Context, max = 8192) {
  return boundedJson(c.req.raw, max, AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(10_000)]));
}

/** Source proof only. The owner API belongs behind Zeros authentication.
 * The host receives only the signed-turn endpoint, never a user session. */
export function createRemoteAgentRoutes(deps: Dependencies) {
  const owner = boundary(false);
  for (const action of ["approve", "current", "renew"] as const) {
    owner.post("/v1/remote-agent/" + action, async c => {
      const input = await read(c);
      const grant = action === "approve" ? await approveRemoteAgentLogin(deps, c.get("user"), input)
        : action === "current" ? await currentRemoteAgentLogin(deps, c.get("user"), consent.parse(input).consentId)
        : await renewRemoteAgentLogin(deps, c.get("user"), lease.parse(input).grantId);
      if (!grant) return c.json({ ok: false }, 403);
      const { id, consentId, expiresAt } = grant;
      return c.json({ id, consentId, expiresAt });
    });
  }
  owner.post("/v1/remote-agent/revoke", async c => {
    const { consentId } = consent.parse(await read(c));
    const ok = await revokeRemoteAgentLogin(deps, c.get("user"), consentId);
    return c.json({ ok }, ok ? 200 : 403);
  });

  const host = boundary(true);
  host.post("/v1/remote-agent/turn", async c => {
    const input = await read(c, 640 * 1024);
    const { grantId } = lease.strip().parse(input);
    const grant = await restoreRemoteAgentLogin(deps, grantId);
    const result = await grant?.execute(input, c.req.raw.signal);
    return result?.ok ? c.json(result) : c.json({ ok: false }, 403);
  });
  return { owner, host };
}
