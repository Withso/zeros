// The automations of an organization in Cloud, each seen by whoever made it. Mounted only while
// `automations` is on in config.ts, below the authentication that sets c.get("user").
import { Hono } from "hono";
import { HttpError } from "../authz.js";

const root = "/v1/cloud-v2/organizations/:org/automations";

export function createAutomationRoutes(): Hono {
  const app = new Hono();
  for (const path of [root, `${root}/*`]) app.use(path, async (c, next) => {
    // support_admin is account recovery, not engineering access.
    const role = c.get("user").staffRole;
    if (role !== "developer" && role !== "platform_owner") throw new HttpError(404, "not_found", "Not found");
    c.header("Cache-Control", "no-store");
    await next();
  });
  return app;
}
