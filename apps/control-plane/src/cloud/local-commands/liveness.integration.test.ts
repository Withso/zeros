import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { localCommandsFixture, localDeviceStream, type LocalCommandsFixture } from "./test-fixture.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database.each([false, true])("negotiated device stream liveness (pushes %s)", push => {
  let pool: pg.Pool, f: LocalCommandsFixture;
  const streams: Awaited<ReturnType<typeof localDeviceStream>>[] = [];
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8, statement_timeout: 4000 }); });
  beforeEach(async () => { f = await localCommandsFixture(pool, { push }); });
  afterEach(async () => { for (const stream of streams.splice(0)) await stream.close(); await f?.signals.close(); });
  afterAll(() => pool.end());

  const register = async (capable = true, deviceId = randomUUID()) => {
    const input = { requestId: randomUUID(), name: "Fixture Mac", capabilities: capable
      ? ["local-commands-v1", "local-commands-reason-v1", "device-liveness-v1"] : ["local-commands-v1"] };
    const response = await f.call(`/v1/cloud-v2/devices/${deviceId}`, "PUT", input);
    expect(response.status).toBe(200);
    const reply = await response.json() as Awaited<ReturnType<LocalCommandsFixture["register"]>>;
    const headers = { "x-zeros-device-id": deviceId, "x-zeros-device-registration": reply.device.registrationId,
      "x-zeros-device-instance": reply.device.instanceId };
    return { ...reply, input, headers };
  };
  type Mac = Awaited<ReturnType<typeof register>>;
  const connect = async (mac: Mac) => {
    expect((await f.call(`/v1/cloud-v2/workspaces/${f.workspaceId}/macs/${mac.device.deviceId}/connect`, "POST", {}, mac.headers)).status).toBe(200);
  };
  const open = async (mac: Mac) => {
    const stream = await localDeviceStream(f, mac); streams.push(stream); return stream;
  };
  const row = async (mac: Mac) => (await pool.query<{ liveness_stream_id: string | null; liveness_instance_id: string | null; reachable_until: Date | null }>(
    "SELECT liveness_stream_id,liveness_instance_id,reachable_until FROM local_command_devices WHERE user_id=$1 AND device_id=$2",
    [f.owner.id, mac.device.deviceId])).rows[0]!;
  const wake = (mac: Mac) => pool.query("SELECT pg_notify('zeros_local_commands',json_build_object('userId',$1::uuid,'deviceId',$2::uuid)::text)",
    [f.owner.id, mac.device.deviceId]);

  it.each([false, true])("negotiates the heartbeat only for a capable stream (%s)", async capable => {
    const mac = await register(capable), stream = await open(mac), ready = await stream.event("ready");
    expect(ready).toMatchObject({ deviceId: mac.device.deviceId, registrationId: mac.device.registrationId, instanceId: mac.device.instanceId,
      heartbeatIntervalMs: capable ? 300_000 : 25_000 });
    expect(ready.features).toEqual(capable ? ["device-liveness-v1"] : undefined);
    expect(ready.presence).toEqual({ presenceRequired: false, reachableUntil: null });
    expect((await row(mac)).liveness_instance_id).toBe(capable ? mac.device.instanceId : null);
  });

  it("refreshes reachability from the owning stream without a client heartbeat", async () => {
    const mac = await register(); await connect(mac);
    const stream = await open(mac); await stream.event("ready");
    await pool.query("UPDATE local_command_devices SET reachable_until=clock_timestamp()-interval '1 second' WHERE device_id=$1", [mac.device.deviceId]);
    await wake(mac);
    const presence = await stream.event("presence");
    expect(presence.presenceRequired).toBe(true);
    expect(Date.parse(presence.reachableUntil) - Date.now()).toBeGreaterThan(50_000);
    expect(Date.parse(presence.reachableUntil) - Date.now()).toBeLessThanOrEqual(65_000);
    await stream.close();
    await expect.poll(async () => (await row(mac)).reachable_until).toBeNull();
  });

  it("does not let an old stream close or refresh its successor's lease", async () => {
    const mac = await register(); await connect(mac);
    const first = await open(mac); await first.event("ready");
    const oldId = (await row(mac)).liveness_stream_id!;
    const second = await open(mac); await second.event("ready");
    const currentId = (await row(mac)).liveness_stream_id!;
    expect(currentId).not.toBe(oldId);
    await expect(f.devices.snapshot(f.owner, mac.device, oldId)).rejects.toMatchObject({ status: 409, code: "device_registration_changed" });
    await f.devices.closeStream(f.owner, mac.device, oldId);
    await first.close();
    expect((await row(mac)).liveness_stream_id).toBe(currentId);
    expect((await row(mac)).reachable_until!.getTime()).toBeGreaterThan(Date.now());
  });

  it("cannot restore reachability from ordinary reads after stream renewal stops", async () => {
    const mac = await register(); await connect(mac);
    const opened = await f.devices.openStream(f.owner, mac.device);
    expect(opened.streamId).toBeTruthy();
    await pool.query("UPDATE local_command_devices SET reachable_until=clock_timestamp()-interval '1 second' WHERE device_id=$1", [mac.device.deviceId]);
    const snapshot = await f.devices.snapshot(f.owner, mac.device);
    expect(Date.parse(snapshot.presence.reachableUntil!)).toBeLessThan(Date.now());
    expect((await f.devices.list(f.owner, f.workspaceId)).macs[0]!.reachable).toBe(false);
    await f.devices.closeStream(f.owner, mac.device, opened.streamId!);
  });

  it("does not revive a disconnected workspace from an open device channel", async () => {
    const mac = await register(); await connect(mac);
    const stream = await open(mac); await stream.event("ready");
    expect((await f.call(`/v1/cloud-v2/workspaces/${f.workspaceId}/macs/${mac.device.deviceId}/disconnect`, "POST", {}, mac.headers)).status).toBe(200);
    expect(await stream.event("presence")).toEqual({ presenceRequired: false, reachableUntil: null });
    const previous = (await row(mac)).reachable_until;
    await f.devices.snapshot(f.owner, mac.device, (await row(mac)).liveness_stream_id!);
    expect((await row(mac)).reachable_until).toEqual(previous);
  });

  it("does not inherit negotiation when an N-1 writer rotates the instance", async () => {
    const mac = await register(), stream = await open(mac); await stream.event("ready");
    const instanceId = randomUUID();
    await pool.query("UPDATE local_command_devices SET instance_id=$2,registration_request_id=$3 WHERE device_id=$1", [mac.device.deviceId, instanceId, randomUUID()]);
    await wake(mac);
    expect(await stream.event("revoked")).toEqual({ code: "device_registration_changed" });
    const next = { ...mac, device: { ...mac.device, instanceId }, headers: { ...mac.headers, "x-zeros-device-instance": instanceId } };
    expect((await f.devices.snapshot(f.owner, next.device)).device.capabilities).toEqual(["local-commands-v1"]);
    const ready = await (await open(next)).event("ready");
    expect(ready.heartbeatIntervalMs).toBe(25_000); expect(ready.features).toBeUndefined();
  });

  // Each input of the stream's session authority: with pushes, its change must reach the stream as a hint (zeros_sign_in),
  // not wait for the safety interval. Without them the stream rereads every minute, so these are registered only with
  // pushes rather than skipped: CI refuses skipped database tests.
  if (push) {
    it.each([
      ["the account is suspended", "UPDATE users SET auth_status='suspended' WHERE id=$1"],
      ["the account is deleted", "UPDATE users SET deleted_at=clock_timestamp() WHERE id=$1"],
      ["the account revision moves", "UPDATE users SET auth_revision=auth_revision+1 WHERE id=$1"],
      ["the identity is revoked", "UPDATE user_identities SET status='revoked' WHERE user_id=$1"],
      ["the session is revoked", "UPDATE auth_sessions SET status='revoked',revoked_at=clock_timestamp() WHERE user_id=$1"],
    ])("ends a stream when %s", async (_name, statement) => {
      const mac = await register(); await connect(mac);
      const stream = await open(mac); await stream.event("ready");
      await pool.query(statement, [f.owner.id]);
      expect(await stream.event("revoked")).toEqual({ code: "session_revoked" });
    });

    it("rereads only the changed person's streams on a sign-in hint", async () => {
      const mac = await register(); await connect(mac);
      // Proven first: proof arriving after the stream opens replays (rereads) every stream once.
      await f.signals.start(); await vi.waitFor(() => expect(f.signals.delivering()).toBe(true), { timeout: 5_000 });
      const stream = await open(mac); await stream.event("ready");
      const snapshot = vi.spyOn(f.devices, "snapshot");
      await pool.query("UPDATE users SET display_name='Someone else' WHERE id=$1", [f.other.id]);
      await pool.query("UPDATE users SET display_name='Owner' WHERE id=$1", [f.owner.id]);
      await expect.poll(() => snapshot.mock.calls.length).toBe(1);
      await new Promise(resolve => setTimeout(resolve, 250));
      expect(snapshot).toHaveBeenCalledOnce();
      snapshot.mockRestore();
    });
  }

  describe("keyed presence renewal", () => {
    const lease = async (mac: Mac) => (await row(mac)).reachable_until;
    const opened = async () => {
      const mac = await register(); await connect(mac);
      const { streamId } = await f.devices.openStream(f.owner, mac.device);
      return { mac, streamId: streamId! };
    };
    const expire = (mac: Mac) => pool.query("UPDATE local_command_devices SET reachable_until=clock_timestamp()-interval '1 second' WHERE device_id=$1", [mac.device.deviceId]);

    it("renews the owning stream's lease to 65 seconds and returns it", async () => {
      const { mac, streamId } = await opened(); await expire(mac);
      const renewed = await f.devices.renewPresence(f.owner, mac.device, streamId);
      expect(renewed).not.toBeNull();
      expect(Date.parse(renewed!) - Date.now()).toBeGreaterThan(50_000);
      expect(Date.parse(renewed!) - Date.now()).toBeLessThanOrEqual(65_000);
      expect((await lease(mac))!.toISOString()).toBe(renewed);
      expect((await f.devices.list(f.owner, f.workspaceId)).macs[0]!.reachable).toBe(true);
    });

    it("leaves a lease with more than 50 seconds untouched and returns it", async () => {
      const { mac, streamId } = await opened();
      await pool.query("UPDATE local_command_devices SET reachable_until=clock_timestamp()+interval '60 seconds' WHERE device_id=$1", [mac.device.deviceId]);
      const before = await lease(mac), updated = (await pool.query<{ updated_at: Date }>("SELECT updated_at FROM local_command_devices WHERE device_id=$1", [mac.device.deviceId])).rows[0]!.updated_at;
      expect(await f.devices.renewPresence(f.owner, mac.device, streamId)).toBe(before!.toISOString());
      expect((await pool.query<{ updated_at: Date }>("SELECT updated_at FROM local_command_devices WHERE device_id=$1", [mac.device.deviceId])).rows[0]!.updated_at).toEqual(updated);
    });

    it.each([
      ["the stream was replaced", async (mac: Mac) => { await f.devices.openStream(f.owner, mac.device); }],
      ["the stream was closed", async (mac: Mac, streamId: string) => { await f.devices.closeStream(f.owner, mac.device, streamId); }],
      ["the workspace connection ended", async (mac: Mac) => {
        expect((await f.call(`/v1/cloud-v2/workspaces/${f.workspaceId}/macs/${mac.device.deviceId}/disconnect`, "POST", {}, mac.headers)).status).toBe(200);
      }],
      ["the device was unregistered", async (mac: Mac) => {
        await pool.query("UPDATE local_command_devices SET revoked_at=clock_timestamp() WHERE device_id=$1", [mac.device.deviceId]);
      }],
      ["the instance was rotated", async (mac: Mac) => {
        await pool.query("UPDATE local_command_devices SET instance_id=$2 WHERE device_id=$1", [mac.device.deviceId, randomUUID()]);
      }],
      ["the session was revoked", async () => {
        await pool.query("UPDATE auth_sessions SET status='revoked',revoked_at=clock_timestamp() WHERE provider_session_id=$1", [f.owner.authentication.sessionId]);
      }],
      ["the account was suspended", async () => { await pool.query("UPDATE users SET auth_status='suspended' WHERE id=$1", [f.owner.id]); }],
      ["the account revision moved", async () => { await pool.query("UPDATE users SET auth_revision=auth_revision+1 WHERE id=$1", [f.owner.id]); }],
    ])("matches nothing and writes nothing when %s, so the stream falls back to its snapshot", async (_name, change) => {
      const { mac, streamId } = await opened(); await expire(mac);
      await change(mac, streamId);
      const before = await lease(mac);
      expect(await f.devices.renewPresence(f.owner, mac.device, streamId)).toBeNull();
      expect(await lease(mac)).toEqual(before);
      if (before) expect(before.getTime()).toBeLessThan(Date.now());
    });
  });

  it("ends the bound stream and clears reachability after session revocation", async () => {
    const mac = await register(); await connect(mac);
    const stream = await open(mac); await stream.event("ready");
    await pool.query("UPDATE auth_sessions SET status='revoked',revoked_at=clock_timestamp() WHERE provider_session_id=$1", [f.owner.authentication.sessionId]);
    expect(await stream.event("revoked")).toEqual({ code: "session_revoked" });
    await expect.poll(async () => (await row(mac)).reachable_until).toBeNull();
  });
});
