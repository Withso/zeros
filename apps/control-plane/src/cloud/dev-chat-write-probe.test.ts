import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import type { AuthedUser } from "../auth.js";
import { PREVIEW_LEASE_HEADER } from "../development-environment.js";
import { createDevChatWriteProbeRoutes } from "./dev-chat-write-probe.js";

const lease = "0123456789ab";
const scope = { organizationId: randomUUID(), workspaceId: randomUUID(), chatId: "exact-native-chat" };
const path = "/v1/cloud-v2/dev-acceptance/chat-writes";
const fixture = { id: randomUUID(), identity: { provider: "workos", verifiedEmail: "zd-test-1@zeros.build" },
  authentication: { clientKind: "desktop", sessionId: "fixture-session-id" } } as AuthedUser;

it("admits only a verified desktop fixture on the matching Dev lease", async () => {
  const observationId = randomUUID();
  const start = vi.fn(async () => ({ observationId, writes: 0 }));
  const read = vi.fn(async () => ({ writes: 2 }));
  let user = fixture;
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("user", user); await next(); });
  app.route("/", createDevChatWriteProbeRoutes(lease, { start, read }));
  const call = (body: object, leaseHeader = lease) => app.request(path, {
    method: "POST", headers: { [PREVIEW_LEASE_HEADER]: leaseHeader, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  expect((await call({ action: "start", ...scope }, "aaaaaaaaaaaa")).status).toBe(404);
  user = { ...fixture, authentication: { ...fixture.authentication, clientKind: "ios" } };
  expect((await call({ action: "start", ...scope })).status).toBe(404);
  user = { ...fixture, authentication: { ...fixture.authentication, sessionId: null } };
  expect((await call({ action: "start", ...scope })).status).toBe(404);
  user = { ...fixture, identity: { ...fixture.identity, verifiedEmail: "real@example.test" } };
  expect((await call({ action: "start", ...scope })).status).toBe(404);
  expect(start).not.toHaveBeenCalled();

  user = fixture;
  expect((await call({ action: "start", ...scope, query: "extra" })).status).toBe(400);
  const opened = await call({ action: "start", ...scope });
  expect(opened.headers.get("cache-control")).toBe("no-store");
  expect(await opened.json()).toEqual({ observationId, writes: 0 });
  expect(start).toHaveBeenCalledWith(scope, fixture.id, fixture.authentication.sessionId);
  expect(await (await call({ action: "read", observationId, ...scope })).json()).toEqual({ writes: 2 });
  expect(read).toHaveBeenCalledWith(scope, fixture.id, fixture.authentication.sessionId, observationId);
});
