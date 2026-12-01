import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { localCommandsFixture, localDeviceStream, type LocalCommandsFixture } from "./test-fixture.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("Macs list machine identity and online state", () => {
  let pool: pg.Pool, f: LocalCommandsFixture;
  const streams: Awaited<ReturnType<typeof localDeviceStream>>[] = [];
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8, statement_timeout: 4000 }); });
  beforeEach(async () => { f = await localCommandsFixture(pool); });
  afterEach(async () => { for (const stream of streams.splice(0)) await stream.close(); await f?.signals.close(); });
  afterAll(() => pool.end());

  const machine = "ab".repeat(32);
  const register = async (machineHeader?: string, deviceId = randomUUID()) => {
    const input = { requestId: randomUUID(), name: "Fixture Mac", capabilities: ["local-commands-v1", "local-commands-reason-v1", "device-liveness-v1"] };
    const response = await f.call(`/v1/cloud-v2/devices/${deviceId}`, "PUT", input, machineHeader === undefined ? {} : { "x-zeros-machine-id": machineHeader });
    expect(response.status).toBe(200);
    const reply = await response.json() as Awaited<ReturnType<LocalCommandsFixture["register"]>>;
    return { ...reply, input, headers: { "x-zeros-device-id": deviceId, "x-zeros-device-registration": reply.device.registrationId,
      "x-zeros-device-instance": reply.device.instanceId } };
  };
  const list = async (features?: string) => {
    const response = await f.call(`/v1/cloud-v2/workspaces/${f.workspaceId}/macs`, "GET", undefined, features ? { "x-zeros-client-features": features } : {});
    expect(response.status).toBe(200);
    return (await response.json() as { macs: Array<Record<string, unknown>> }).macs;
  };

  it("stores the machine id from the registration header and lists it only to a client declaring mac-machines-v1", async () => {
    const grouped = await register(machine), legacy = await register(), malformed = await register("not-a-machine-id");
    const byId = (macs: Array<Record<string, unknown>>) => Object.fromEntries(macs.map(mac => [mac.deviceId, mac]));
    for (const mac of await list()) { expect(mac).not.toHaveProperty("machineId"); expect(mac).not.toHaveProperty("online"); }
    const rows = byId(await list("workspace-title-code-points-v1, mac-machines-v1"));
    expect(rows[grouped.device.deviceId]).toMatchObject({ machineId: machine, online: false });
    expect(rows[legacy.device.deviceId]).toMatchObject({ machineId: null, online: false });
    expect(rows[malformed.device.deviceId]).toMatchObject({ machineId: null });
  });

  it("reports online for an open stream on an unconnected Mac, and offline once the stream closes", async () => {
    const mac = await register(machine), stream = await localDeviceStream(f, mac); streams.push(stream);
    await stream.event("ready");
    const online = async () => (await list("mac-machines-v1")).find(row => row.deviceId === mac.device.deviceId)!.online;
    expect((await list("mac-machines-v1")).find(row => row.deviceId === mac.device.deviceId)).toMatchObject({ connected: false, reachable: false, online: true });
    await stream.close(); streams.pop();
    await expect.poll(online).toBe(false);
  });

  it("leases online until the stream's access token ends, without renewal writes, and expires a lease a crashed stream never closed", async () => {
    const mac = await register(machine), stream = await localDeviceStream(f, mac); streams.push(stream);
    await stream.event("ready");
    const lease = async () => (await pool.query<{ online_until: Date }>("SELECT online_until FROM local_command_devices WHERE device_id=$1", [mac.device.deviceId])).rows[0]!.online_until;
    const opened = await lease();
    expect(opened.getTime()).toBe((f.owner.authentication.tokenExpiresAt! + 120) * 1000);
    await pool.query("SELECT pg_notify('zeros_local_commands',json_build_object('userId',$1::uuid,'deviceId',$2::uuid)::text)", [f.owner.id, mac.device.deviceId]);
    await f.devices.snapshot(f.owner, mac.device);
    expect(await lease()).toEqual(opened);
    await pool.query("UPDATE local_command_devices SET online_until=clock_timestamp()-interval '1 second' WHERE device_id=$1", [mac.device.deviceId]);
    expect((await list("mac-machines-v1")).find(row => row.deviceId === mac.device.deviceId)!.online).toBe(false);
  });
});
