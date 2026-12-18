import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { syncFixture, type SyncFixture } from "./test-fixture.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("Dev CLI mirror enrollment", () => {
  let pool: pg.Pool, f: SyncFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterEach(async () => { await f?.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  afterAll(() => pool.end());
  const start = (requestId = randomUUID()) =>
    f.call(f.path + "/sync/device", "POST", { requestId, platform: "linux" });

  it("has no route outside a preview", async () => {
    f = await syncFixture(pool);
    expect((await start()).status).toBe(404);
  });

  it("binds one passive device, never a command target, to the authenticated session and exact workspace", async () => {
    f = await syncFixture(pool, { preview: true, directReads: true, directTerminals: true });
    const requestId = randomUUID();
    const a = await start(requestId);
    expect(a.status).toBe(200);
    const device = await a.json();
    expect(device).toEqual({ deviceId: expect.any(String), registrationId: expect.any(String), instanceId: expect.any(String) });
    expect(await (await start(requestId)).json()).toEqual(device);
    expect((await start()).status).toBe(409);
    const headers = { "x-zeros-device-id": device.deviceId, "x-zeros-device-registration": device.registrationId,
      "x-zeros-device-instance": device.instanceId };
    expect((await f.grant(headers)).status).toBe(200);
    for (const route of ["/terminal/grant", "/read/grant", "/macs/" + device.deviceId + "/connect"])
      expect((await f.call(f.path + route, "POST", {}, headers)).status).toBe(409);
    expect((await f.call("/v1/cloud-v2/devices/" + device.deviceId + "/heartbeat", "POST", {}, headers)).status).toBe(409);
    expect((await f.call("/v1/cloud-v2/workspaces/" + randomUUID() + "/sync/grant", "POST", {}, headers)).status).toBe(409);
    const { rows } = await pool.query("SELECT reachable_until,online_until FROM local_command_devices WHERE device_id=$1", [device.deviceId]);
    expect(rows).toEqual([{ reachable_until: null, online_until: null }]);
    expect((await f.grant({ ...headers, "x-test-actor": f.other.id })).status).not.toBe(200);
    const end = (id: string) => f.call(f.path + "/sync/device/disconnect", "POST", { requestId: id });
    expect((await end(requestId)).status).toBe(204);
    expect((await f.grant(headers)).status).toBe(409);
    expect((await start(requestId)).status).toBe(409);
    const fresh = await start();
    expect(fresh.status).toBe(200);
    const replacement = await fresh.json();
    expect(replacement.registrationId).not.toBe(device.registrationId);
    expect((await end(requestId)).status).toBe(409);
    expect((await f.grant({ ...headers, "x-zeros-device-registration": replacement.registrationId,
      "x-zeros-device-instance": replacement.instanceId })).status).toBe(200);
    expect((await f.call(f.path + "/sync/device/disconnect", "POST", {})).status).toBe(204);
    expect((await f.grant(headers)).status).toBe(409);
  });

  it("rejects foreign workspaces, surplus fields and unsupported platforms before enrollment", async () => {
    f = await syncFixture(pool, { preview: true });
    const input = { requestId: randomUUID(), platform: "darwin" };
    const path = f.path + "/sync/device";
    expect((await f.call(path, "POST", { ...input, commands: true })).status).toBe(400);
    expect((await f.call(path, "POST", { ...input, platform: "other" })).status).toBe(400);
    expect((await f.call(path, "POST", input, { "x-test-actor": f.other.id })).status).not.toBe(200);
    expect((await pool.query("SELECT 1 FROM local_command_devices WHERE user_id=ANY($1::uuid[])", [[f.owner.id, f.other.id]])).rowCount).toBe(0);
  });
});
