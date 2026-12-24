import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { clientAddress } from "../../client-address.js";
import { rateLimit } from "../../ratelimit.js";
import { staffOnly } from "../../remote-hosts/staff.js";
import { DevicePairingConfirmRequestSchema, DevicePairingIssueRequestSchema, DevicePairingNonceRequestSchema, DevicePairingRedeemRequestSchema, MACHINE_CONNECT_FEATURE } from "./machine-contract.js";
import type { CloudDevicePairings } from "./pairings.js";
import { localBody, localDeviceHeaders, localRouteError, localUuid } from "./routes.js";

/** Device pairing from a Cloud chat (CLOUD_V2_DEVICE_PAIRING). The app's routes sit under its
 * workspace; the device's under /device-pairings, where only the login that redeemed a code reads or confirms it.
 * Without message delivery no agent gets the command tool: nothing is offered then, but cancelling and removing stay. */
export function createCloudDevicePairingRoutes(pairings: CloudDevicePairings, offered: boolean): Hono {
  const app = new Hono(), device = "/v1/cloud-v2/device-pairings", issued = "/v1/cloud-v2/workspaces/:id/device-pairings", machines = "/v1/cloud-v2/workspaces/:id/machines";
  app.onError(localRouteError);
  for (const prefix of [device, `${device}/*`, issued, `${issued}/*`, machines, `${machines}/*`]) app.use(prefix, async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
    if (c.res.status === 429 && !c.res.headers.has("Retry-After")) c.header("Retry-After", "60");
  }, bodyLimit({ maxSize: 16 * 1024, onError: c => c.json({ error: { code: "payload_too_large", message: "Request is too large" } }, 413) }));
  const empty = z.object({}).strict();

  if (offered) {
    app.post(issued, rateLimit("device-pairing-issue", 5, 600_000), async c => c.json(await pairings.issue(c.get("user"), localUuid(c.req.param("id")),
      localDeviceHeaders(c)!, await localBody(c, DevicePairingIssueRequestSchema)), 201));
    app.get(`${issued}/:pairingId`, rateLimit("device-pairing-read", 120, 60_000), async c =>
      c.json(await pairings.readForApp(c.get("user"), localUuid(c.req.param("id")), localUuid(c.req.param("pairingId")))));
    app.post(`${issued}/:pairingId/confirm`, rateLimit("device-pairing-confirm", 30, 60_000), async c =>
      c.json(await pairings.confirmApp(c.get("user"), localUuid(c.req.param("id")), localUuid(c.req.param("pairingId")), localDeviceHeaders(c)!,
        await localBody(c, DevicePairingConfirmRequestSchema))));
    app.post(`${issued}/:pairingId/nonce`, rateLimit("device-pairing-confirm", 30, 60_000), async c =>
      c.json(await pairings.revealApproverNonce(c.get("user"), localUuid(c.req.param("id")), localUuid(c.req.param("pairingId")), localDeviceHeaders(c)!,
        await localBody(c, DevicePairingNonceRequestSchema))));
    app.get(machines, rateLimit("workspace-machines", 60, 60_000), async c => c.json(await pairings.machines(c.get("user"), localUuid(c.req.param("id")),
      (c.req.header("X-Zeros-Client-Features") ?? "").split(",").some(value => value.trim() === MACHINE_CONNECT_FEATURE))));
    app.post(`${machines}/:machineId/connect`, rateLimit("workspace-machine-connect", 30, 60_000), async c => {
      await localBody(c, empty);
      return c.json(await pairings.connect(c.get("user"), localUuid(c.req.param("id")), localUuid(c.req.param("machineId"))));
    });
  }
  app.delete(`${issued}/:pairingId`, async c => {
    await localBody(c, empty, true);
    await pairings.cancelForApp(c.get("user"), localUuid(c.req.param("id")), localUuid(c.req.param("pairingId")));
    return c.body(null, 204);
  });
  app.delete(`${machines}/:machineId`, rateLimit("workspace-machine-disconnect", 30, 60_000), async c => {
    await localBody(c, empty, true);
    await pairings.disconnect(c.get("user"), localUuid(c.req.param("id")), localUuid(c.req.param("machineId")));
    return c.body(null, 204);
  });

  // A code is 130 random bits, so guessing is hopeless; these bound a stuck or hostile client all the same.
  app.post(`${device}/redeem`, rateLimit("device-pairing-redeem-address", 10, 60_000, c => clientAddress(name => c.req.header(name))),
    rateLimit("device-pairing-redeem", 10, 600_000),
    async c => c.json(await pairings.redeem(c.get("user"), await localBody(c, DevicePairingRedeemRequestSchema))));
  app.get(`${device}/:pairingId`, rateLimit("device-pairing-read", 120, 60_000), async c =>
    c.json(await pairings.readForDevice(c.get("user"), localUuid(c.req.param("pairingId")))));
  app.get(`${device}/:pairingId/about`, rateLimit("device-pairing-read", 120, 60_000), async c =>
    c.json(await pairings.aboutForDevice(c.get("user"), localUuid(c.req.param("pairingId")))));
  app.post(`${device}/:pairingId/confirm`, rateLimit("device-pairing-confirm", 30, 60_000), async c =>
    c.json(await pairings.confirmDevice(c.get("user"), localUuid(c.req.param("pairingId")), await localBody(c, DevicePairingConfirmRequestSchema))));
  app.post(`${device}/:pairingId/nonce`, rateLimit("device-pairing-confirm", 30, 60_000), async c =>
    c.json(await pairings.setMachineNonce(c.get("user"), localUuid(c.req.param("pairingId")), await localBody(c, DevicePairingNonceRequestSchema))));
  app.delete(`${device}/:pairingId`, async c => {
    await localBody(c, empty, true);
    await pairings.cancelForDevice(c.get("user"), localUuid(c.req.param("pairingId")));
    return c.body(null, 204);
  });
  return staffOnly(pairings.pool, app, [`DELETE ${issued}/:pairingId`, `DELETE ${machines}/:machineId`, `DELETE ${device}/:pairingId`]);
}
