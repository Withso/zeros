import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { syncFixture, type SyncFixture } from "./test-fixture.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const optIn = { "x-zeros-sync": "1", "x-zeros-sync-wanted": "1" };

suite("a sync link outlives the 12-hour command window while its device keeps syncing", () => {
  let pool: pg.Pool, f: SyncFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 10, statement_timeout: 5000 }); });
  beforeEach(async () => { f = await syncFixture(pool, { preview: true }); });
  afterEach(async () => { await f?.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  afterAll(() => pool.end());

  /** Moves the connection's own clocks back; a sync check-in made since keeps its real time. */
  const age = (by: string) => pool.query(`UPDATE cloud_v2_connected_macs SET connected_at=connected_at-$2::interval,
    last_used_at=last_used_at-$2::interval WHERE workspace_id=$1`, [f.workspaceId, by]);
  const stop = async () => {
    await f.cp.store.requestLifecycle(f.workspaceId, f.owner.id, "stop");
    await f.cp.store.transition(f.workspaceId, ["stopping"], "stopped");
  };
  const code = async (response: Response) => (await response.json()).error?.code;
  async function mirror() {
    const response = await f.call(f.path + "/sync/device", "POST", { requestId: randomUUID(), platform: "linux" });
    expect(response.status).toBe(200);
    const device = await response.json();
    return { "x-zeros-device-id": device.deviceId, "x-zeros-device-registration": device.registrationId, "x-zeros-device-instance": device.instanceId };
  }
  async function mac() {
    const registered = await f.register();
    expect((await f.call(`${f.path}/macs/${registered.device.deviceId}/connect`, "POST", undefined, registered.headers)).status).toBe(200);
    expect((await f.call(`${f.path}/macs/${registered.device.deviceId}/sync`, "PUT", { wanted: true }, { ...registered.headers, ...optIn })).status).toBe(200);
    expect((await f.call(`${f.path}/macs/${registered.device.deviceId}/sync`, "PUT", { syncing: true }, registered.headers)).status).toBe(200);
    return registered;
  }
  const connections = async (registered: Awaited<ReturnType<typeof mac>>) => {
    const response = await f.call(`/v1/cloud-v2/devices/${registered.device.deviceId}/connections`, "GET", undefined, { ...registered.headers, ...optIn });
    expect(response.status).toBe(200);
    return (await response.json()).connections.map((row: { workspaceId: string }) => row.workspaceId);
  };
  const listed = async (deviceId: string) =>
    (await (await f.call(`${f.path}/macs`, "GET", undefined, optIn)).json()).macs.find((row: { deviceId: string }) => row.deviceId === deviceId);

  it("keeps granting a CLI mirror 12 hours and a minute after it enrolled", async () => {
    const headers = await mirror();
    await age("11 hours 59 minutes");
    expect((await f.grant(headers)).status).toBe(200);
    await age("2 minutes");
    expect((await f.grant(headers)).status).toBe(200);
  });

  it("keeps a CLI mirror's link while it waits for a stopped workspace", async () => {
    const headers = await mirror();
    await stop();
    await age("11 hours 59 minutes");
    let response = await f.grant(headers);
    expect(response.status).toBe(409); expect(await code(response)).toBe("cloud_workspace_not_running");
    await age("2 minutes");
    response = await f.grant(headers);
    expect(response.status).toBe(409); expect(await code(response)).toBe("cloud_workspace_not_running");
  });

  it("keeps a desktop Mac that never sent the latest message syncing past 12 hours, without making it a command target", async () => {
    const registered = await mac(), deviceId = registered.device.deviceId;
    await age("11 hours 59 minutes");
    expect((await f.grant(registered.headers)).status).toBe(200);
    await age("1 hour 2 minutes");
    expect((await f.grant(registered.headers)).status).toBe(200);
    expect(await connections(registered)).toEqual([f.workspaceId]);
    expect((await f.call(`${f.path}/macs/${deviceId}/sync`, "PUT", { syncing: true }, registered.headers)).status).toBe(200);
    expect(await listed(deviceId)).toMatchObject({ connected: false, active: false, reachable: false, expiresAt: null, syncing: true, syncWanted: true });
    const heartbeat = await f.call(`/v1/cloud-v2/devices/${deviceId}/heartbeat`, "POST", undefined, registered.headers);
    expect((await heartbeat.json()).presenceRequired).toBe(false);
  });

  it("keeps the sync state when a Mac whose command window ended connects again", async () => {
    const registered = await mac(), deviceId = registered.device.deviceId;
    expect((await f.grant(registered.headers)).status).toBe(200);
    await age("13 hours");
    const reply = await f.call(`${f.path}/macs/${deviceId}/connect`, "POST", undefined, { ...registered.headers, ...optIn });
    expect((await reply.json()).mac).toMatchObject({ connected: true, syncing: true, syncWanted: true });
  });

  it("ends the link at Disconnect even while the device keeps checking in", async () => {
    const registered = await mac(), deviceId = registered.device.deviceId;
    expect((await f.grant(registered.headers)).status).toBe(200);
    await age("13 hours");
    expect((await f.call(`${f.path}/macs/${deviceId}/disconnect`, "POST", undefined, registered.headers)).status).toBe(200);
    const response = await f.grant(registered.headers);
    expect(response.status).toBe(403); expect(await code(response)).toBe("mac_not_connected");
    expect(await connections(registered)).toEqual([]);
  });

  it("ends a mirror's link when it disconnects", async () => {
    const headers = await mirror();
    expect((await f.grant(headers)).status).toBe(200);
    expect((await f.call(f.path + "/sync/device/disconnect", "POST", {})).status).toBe(204);
    expect((await f.grant(headers)).status).toBe(409);
  });

  it("never revives a link whose command window ended before any check-in", async () => {
    const registered = await mac();
    await age("13 hours");
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await f.grant(registered.headers);
      expect(response.status).toBe(403); expect(await code(response)).toBe("mac_not_connected");
    }
    expect((await pool.query("SELECT 1 FROM cloud_v2_sync_check_ins WHERE workspace_id=$1", [f.workspaceId])).rowCount).toBe(0);
    expect(await connections(registered)).toEqual([]);
  });

  it("ends the link seven days after the last check-in", async () => {
    const registered = await mac();
    expect((await f.grant(registered.headers)).status).toBe(200);
    await age("8 days");
    await pool.query("UPDATE cloud_v2_sync_check_ins SET checked_at=now()-interval '7 days 1 minute' WHERE workspace_id=$1", [f.workspaceId]);
    const response = await f.grant(registered.headers);
    expect(response.status).toBe(403); expect(await code(response)).toBe("mac_not_connected");
    expect(await connections(registered)).toEqual([]);
    expect((await pool.query("SELECT checked_at<now()-interval '7 days' AS lapsed FROM cloud_v2_sync_check_ins WHERE workspace_id=$1",
      [f.workspaceId])).rows).toEqual([{ lapsed: true }]);
  });

  it("does not count a check-in from before the connection began or from another registration", async () => {
    const registered = await mac();
    expect((await f.grant(registered.headers)).status).toBe(200);
    await age("13 hours");
    const checkIn = (sql: string, values: unknown[] = []) => pool.query(`UPDATE cloud_v2_sync_check_ins SET ${sql} WHERE workspace_id=$1`, [f.workspaceId, ...values]);
    await checkIn("checked_at=now()-interval '14 hours'");
    expect((await f.grant(registered.headers)).status).toBe(403);
    await checkIn("checked_at=now()-interval '1 minute',registration_id=$2", [randomUUID()]);
    expect((await f.grant(registered.headers)).status).toBe(403);
    await checkIn("registration_id=$2", [registered.device.registrationId]);
    expect((await f.grant(registered.headers)).status).toBe(200);
  });

  it("writes at most one check-in a minute and none for a refused device", async () => {
    const registered = await mac();
    const checkIns = () => pool.query("SELECT xmin::text,checked_at FROM cloud_v2_sync_check_ins WHERE workspace_id=$1", [f.workspaceId]).then(result => result.rows);
    expect((await f.grant(registered.headers)).status).toBe(200);
    const first = await checkIns();
    expect(first).toHaveLength(1);
    expect((await f.grant(registered.headers)).status).toBe(200);
    expect(await checkIns()).toEqual(first);
    await pool.query("UPDATE cloud_v2_sync_check_ins SET checked_at=checked_at-interval '61 seconds' WHERE workspace_id=$1", [f.workspaceId]);
    const aged = await checkIns();
    expect((await f.grant({ ...registered.headers, "x-zeros-device-instance": randomUUID() })).status).toBe(409);
    expect(await checkIns()).toEqual(aged);
    expect((await f.grant(registered.headers)).status).toBe(200);
    expect((await checkIns())[0].checked_at.getTime()).toBeGreaterThan(aged[0].checked_at.getTime());
  });
});
