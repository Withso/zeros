import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { rateLimit } from "../../ratelimit.js";
import { staffOnly } from "../../remote-hosts/staff.js";
import { DeviceMachineAlwaysAllowRequestSchema, DeviceMachineRegistrationRequestSchema, DeviceMachineSessionRequestSchema, MACHINE_ALWAYS_ALLOW_FEATURE, MACHINE_PRESENCE_FEATURE } from "./machine-contract.js";
import type { CloudDeviceMachines } from "./machines.js";
import { localBody, localRouteError, localUuid } from "./routes.js";

/** Paired machines (CLOUD_V2_DEVICE_PAIRING). */
export function createCloudDeviceMachineRoutes(machines: CloudDeviceMachines): Hono {
  const app = new Hono(), root = "/v1/cloud-v2/machines", path = `${root}/:machineId`;
  app.onError(localRouteError);
  for (const prefix of [root, `${root}/*`]) app.use(prefix, async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
    if (c.res.status === 429 && !c.res.headers.has("Retry-After")) c.header("Retry-After", "60");
  }, bodyLimit({ maxSize: 16 * 1024, onError: c => c.json({ error: { code: "payload_too_large", message: "Request is too large" } }, 413) }));
  app.get(root, rateLimit("device-machines", 60, 60_000), async c => {
    const features = (c.req.header("X-Zeros-Client-Features") ?? "").split(",").map(value => value.trim());
    return c.json(await machines.list(c.get("user"), features.includes(MACHINE_PRESENCE_FEATURE), features.includes(MACHINE_ALWAYS_ALLOW_FEATURE)));
  });
  app.put(`${path}/always-allow`, rateLimit("device-machine-always-allow", 120, 60_000), async c =>
    c.json(await machines.saysAlwaysAllow(c.get("user"), localUuid(c.req.param("machineId")), (await localBody(c, DeviceMachineAlwaysAllowRequestSchema)).on)));
  app.post(`${path}/ask-each-time`, rateLimit("device-machine-ask-each-time", 30, 60_000), async c => {
    await localBody(c, z.object({}).strict(), true);
    await machines.askEachTime(c.get("user"), localUuid(c.req.param("machineId")));
    return c.body(null, 204);
  });
  app.post(`${path}/challenge`, rateLimit("device-machine-challenge", 30, 60_000), async c => {
    await localBody(c, z.object({}).strict(), true);
    return c.json(await machines.challenge(c.get("user"), localUuid(c.req.param("machineId"))));
  });
  app.put(`${path}/registration`, rateLimit("device-machine-registration", 30, 60_000), async c =>
    c.json(await machines.register(c.get("user"), localUuid(c.req.param("machineId")), await localBody(c, DeviceMachineRegistrationRequestSchema))));
  app.post(`${path}/session`, rateLimit("device-machine-session", 10, 60_000), async c =>
    c.json(await machines.rebind(c.get("user"), localUuid(c.req.param("machineId")), await localBody(c, DeviceMachineSessionRequestSchema))));
  app.delete(path, rateLimit("device-machine-revoke", 30, 60_000), async c => {
    await localBody(c, z.object({}).strict(), true);
    await machines.revoke(c.get("user"), localUuid(c.req.param("machineId")));
    return c.body(null, 204);
  });
  return staffOnly(machines.pool, app, [`DELETE ${path}`]);
}
