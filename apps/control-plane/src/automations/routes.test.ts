import { Hono } from "hono";
import { expect, it } from "vitest";
import { HttpError } from "../authz.js";
import { createCloudV2Routes, type CloudV2RouteDeps } from "../cloud/routes.js";
import { cloudFeatures } from "../config.js";
import { createAutomationRoutes } from "./routes.js";

const base = "/v1/cloud-v2/organizations/11111111-1111-4111-8111-111111111111/automations";
function request(on: boolean, staffRole: string | null) {
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("user", { id: "22222222-2222-4222-8222-222222222222", staffRole } as never); await next(); });
  app.onError((error, c) => error instanceof HttpError ? c.json({ code: error.code }, error.status) : c.json({ code: "internal" }, 500));
  const automations = createAutomationRoutes();
  // Stands for the routes to come: below the gate.
  automations.get(base, c => c.json({ items: [] }));
  app.route("/", createCloudV2Routes({ store: {}, ...(on ? { automations } : {}) } as unknown as CloudV2RouteDeps));
  return app.request(base);
}

it("is off in every deployment", () => expect(cloudFeatures.automations).toBe(false));

it("has no route while it is off, also for a developer", async () => {
  expect((await request(false, "developer")).status).toBe(404);
});

it("answers only the people of Zeros once it is on", async () => {
  for (const role of [null, "support_admin"]) expect((await request(true, role)).status).toBe(404);
  for (const role of ["developer", "platform_owner"]) {
    const answer = await request(true, role);
    expect(answer.status).toBe(200);
    expect(answer.headers.get("cache-control")).toBe("no-store");
  }
});
