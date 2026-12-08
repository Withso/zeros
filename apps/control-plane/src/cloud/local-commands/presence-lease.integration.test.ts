import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DEVICE_PRESENCE_HOLDER, ProcessLease } from "../process-lease.js";
import { DEVICE_REACHABLE } from "./devices.js";
import { localCommandsFixture, localDeviceStream, type LocalCommandsFixture } from "./test-fixture.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("device presence under a process lease (CLOUD_V2_DEVICE_PRESENCE_LEASE)", () => {
  let pool: pg.Pool, f: LocalCommandsFixture;
  const leases: ProcessLease[] = [], streams: Awaited<ReturnType<typeof localDeviceStream>>[] = [];
  /** A control-plane process: short periods so a test can watch one die. */
  const processLease = (options: ConstructorParameters<typeof ProcessLease>[2] = {}) => {
    const lease = new ProcessLease(pool, [DEVICE_PRESENCE_HOLDER], { ttlMs: 1_500, renewMs: 60_000, graceMs: 500, ...options });
    leases.push(lease); return lease;
  };
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8, statement_timeout: 4000 }); });
  afterEach(async () => {
    for (const stream of streams.splice(0)) await stream.close();
    for (const lease of leases.splice(0)) lease.close();
    await f?.signals.close();
  });
  afterAll(() => pool.end());

  const register = async () => {
    const deviceId = randomUUID(), input = { requestId: randomUUID(), name: "Fixture Mac",
      capabilities: ["local-commands-v1", "local-commands-reason-v1", "device-liveness-v1"] };
    const response = await f.call(`/v1/cloud-v2/devices/${deviceId}`, "PUT", input);
    expect(response.status).toBe(200);
    const reply = await response.json() as Awaited<ReturnType<LocalCommandsFixture["register"]>>;
    const mac = { ...reply, input, headers: { "x-zeros-device-id": deviceId, "x-zeros-device-registration": reply.device.registrationId,
      "x-zeros-device-instance": reply.device.instanceId } };
    expect((await f.call(`/v1/cloud-v2/workspaces/${f.workspaceId}/macs/${deviceId}/connect`, "POST", {}, mac.headers)).status).toBe(200);
    // Only the lease may keep it reachable from here on.
    await pool.query("UPDATE local_command_devices SET reachable_until=clock_timestamp()-interval '1 second' WHERE device_id=$1", [deviceId]);
    return mac;
  };
  type Mac = Awaited<ReturnType<typeof register>>;
  const reachable = async () => (await f.devices.list(f.owner, f.workspaceId)).macs[0]!.reachable;
  /** The shared predicate itself, for changes after which the person can no longer list their Macs. */
  const reachableSql = async (mac: Mac) => (await pool.query<{ reachable: boolean }>(
    `SELECT coalesce(${DEVICE_REACHABLE},false) AS reachable FROM local_command_devices d WHERE device_id=$1`, [mac.device.deviceId])).rows[0]!.reachable;
  const row = async (mac: Mac) => (await pool.query<{ presence_process_id: string | null; presence_stream_id: string | null;
    liveness_stream_id: string | null; reachable_until: Date | null; updated_at: Date }>(
    "SELECT presence_process_id,presence_stream_id,liveness_stream_id,reachable_until,updated_at FROM local_command_devices WHERE device_id=$1",
    [mac.device.deviceId])).rows[0]!;
  const held = async (lease: ProcessLease, mac: Mac) => {
    const id = await lease.acquire(), opened = await f.devices.openStream(f.owner, mac.device, id);
    expect(opened.leased).toBe(true);
    lease.hold(id, opened.streamId!, () => {}); // As the route does: renewal runs while a stream is held.
    return { id, streamId: opened.streamId! };
  };
  const leaseRow = async (id: string) => (await pool.query<{ live: boolean }>(
    "SELECT expires_at>clock_timestamp() AS live FROM cloud_control_plane_leases WHERE process_id=$1", [id])).rows[0];
  const kill = (id: string, msAgo = 0) => pool.query(
    "UPDATE cloud_control_plane_leases SET expires_at=clock_timestamp()-$2*interval '1 millisecond' WHERE process_id=$1", [id, msAgo]);

  describe("readers", () => {
    beforeEach(async () => { f = await localCommandsFixture(pool, { push: true }); });

    it("counts a device held by a live lease as reachable with no reachable_until, and reports the lease in its presence", async () => {
      const lease = processLease(), mac = await register();
      expect(await reachable()).toBe(false);
      const { id, streamId } = await held(lease, mac);
      expect(await row(mac)).toMatchObject({ presence_process_id: id, presence_stream_id: streamId, liveness_stream_id: streamId });
      expect(await reachable()).toBe(true);
      const presence = (await f.devices.snapshot(f.owner, mac.device, streamId)).presence;
      expect(presence.presenceRequired).toBe(true);
      expect(Date.parse(presence.reachableUntil!)).toBeGreaterThan(Date.now());
    });

    it("writes no presence on the stream's reads or the Mac's heartbeat while the lease holds it", async () => {
      const lease = processLease(), mac = await register(), { streamId } = await held(lease, mac);
      const before = await row(mac);
      await f.devices.snapshot(f.owner, mac.device, streamId);
      expect((await f.call(`/v1/cloud-v2/devices/${mac.device.deviceId}/heartbeat`, "POST", undefined, mac.headers)).status).toBe(200);
      expect(await row(mac)).toEqual(before);
    });

    it.each([
      ["the stream closes", async (mac: Mac, streamId: string) => { await f.devices.closeStream(f.owner, mac.device, streamId); }],
      ["a writer without the lease replaces the stream", async (mac: Mac) => { await f.devices.openStream(f.owner, mac.device); }],
      ["an older writer replaces the stream", async (mac: Mac) => {
        await pool.query("UPDATE local_command_devices SET liveness_stream_id=$2 WHERE device_id=$1", [mac.device.deviceId, randomUUID()]);
      }],
      ["the device is revoked", async (mac: Mac) => {
        await pool.query("UPDATE local_command_devices SET revoked_at=clock_timestamp() WHERE device_id=$1", [mac.device.deviceId]);
      }],
      ["the session is revoked", async () => {
        await pool.query("UPDATE auth_sessions SET status='revoked',revoked_at=clock_timestamp() WHERE provider_session_id=$1", [f.owner.authentication.sessionId]);
      }],
      ["the process lease lapses", async (_mac: Mac, _streamId: string, id: string) => { await kill(id); }],
    ])("stops counting it when %s", async (_name, change) => {
      const lease = processLease(), mac = await register(), { id, streamId } = await held(lease, mac);
      expect(await reachable()).toBe(true);
      await change(mac, streamId, id);
      expect(await reachableSql(mac)).toBe(false);
    });

    it("does not hold a stream under a lease that has already lapsed", async () => {
      const lease = processLease(), mac = await register(), id = await lease.acquire();
      await kill(id);
      const opened = await f.devices.openStream(f.owner, mac.device, id);
      expect(opened.leased).toBe(false);
      expect(await row(mac)).toMatchObject({ presence_process_id: null, presence_stream_id: null });
      expect(await reachable()).toBe(false);
    });

    it("leaves the columns alone without a lease (flag off)", async () => {
      const mac = await register(), opened = await f.devices.openStream(f.owner, mac.device);
      expect(opened.leased).toBe(false);
      expect(await row(mac)).toMatchObject({ presence_process_id: null, presence_stream_id: null });
    });
  });

  describe("two processes", () => {
    beforeEach(async () => { f = await localCommandsFixture(pool, { push: true }); });

    it("expires a dead process's devices within its TTL, and the survivor persists it after the grace period", async () => {
      const a = processLease(), b = processLease({ renewMs: 300 }), mac = await register(), { id } = await held(a, mac);
      const other = await register(), { id: survivor } = await held(b, other);
      a.close(); // A dies: it stops renewing and never cleans up.
      const died = Date.now();
      await vi.waitFor(async () => expect((await f.devices.list(f.owner, f.workspaceId)).macs.find(value => value.deviceId === mac.device.deviceId)!.reachable).toBe(false),
        { timeout: 5_000, interval: 50 });
      expect(Date.now() - died).toBeLessThanOrEqual(1_500 + 500);
      expect((await f.devices.list(f.owner, f.workspaceId)).macs.find(value => value.deviceId === other.device.deviceId)!.reachable).toBe(true);
      await b.tick(); // Within the grace period: nothing is deleted yet.
      expect(await leaseRow(id)).toEqual({ live: false });
      await new Promise(resolve => setTimeout(resolve, 600));
      await b.tick();
      expect(await leaseRow(id)).toBeUndefined();
      expect(await row(mac)).toMatchObject({ presence_process_id: null, presence_stream_id: null });
      expect(await row(other)).toMatchObject({ presence_process_id: survivor });
      expect(await leaseRow(survivor)).toEqual({ live: true });
    });

    it("never lets a paused process renew a lease another process swept: it reports the loss and starts a new lease", async () => {
      const a = processLease(), b = processLease(), mac = await register(), { id, streamId } = await held(a, mac);
      const lost = vi.fn(); a.hold(id, streamId, lost);
      await kill(id, 1_000); await b.tick();
      expect(await leaseRow(id)).toBeUndefined();
      await a.tick(); // A resumes.
      expect(lost).toHaveBeenCalledOnce();
      expect(a.current).toBeNull();
      expect(await leaseRow(id)).toBeUndefined();
      const next = await a.acquire();
      expect(next).not.toBe(id);
      expect(await leaseRow(next)).toEqual({ live: true });
      const late = vi.fn(); a.hold(id, streamId, late);
      expect(late).toHaveBeenCalledOnce();
    });

    it("reports the loss when the lease lapsed but was not swept yet", async () => {
      const a = processLease(), mac = await register(), { id, streamId } = await held(a, mac);
      const lost = vi.fn(); a.hold(id, streamId, lost);
      await kill(id);
      await a.tick();
      expect(lost).toHaveBeenCalledOnce();
      expect(await leaseRow(id)).toEqual({ live: false });
    });

    it("decides every race between a renewal and a sweep by the row: a renewed lease is never swept, a swept one never renewed", async () => {
      for (let i = 0; i < 20; i++) {
        const a = processLease({ graceMs: 0 }), b = processLease({ graceMs: 0 }), c = processLease({ graceMs: 0 });
        const id = await a.acquire(); await b.acquire(); await c.acquire();
        const lost = vi.fn(); a.hold(id, randomUUID(), lost);
        // Expires now: A's renewal and the sweeps contend for the row.
        await kill(id, i % 2);
        await Promise.all([a.tick(), b.tick(), c.tick()]);
        const after = await leaseRow(id);
        if (a.current === id) expect(after).toEqual({ live: true });
        else { expect(lost).toHaveBeenCalledOnce(); expect(after?.live ?? false).toBe(false); }
        for (const lease of [a, b, c]) lease.close();
      }
    });

    it("clears a hold whose close failed on the next renewal", async () => {
      const a = processLease(), mac = await register(), { streamId } = await held(a, mac);
      await pool.query("UPDATE local_command_devices SET liveness_stream_id=NULL WHERE device_id=$1", [mac.device.deviceId]);
      a.orphan(streamId);
      await a.tick();
      expect(await row(mac)).toMatchObject({ presence_process_id: null, presence_stream_id: null });
    });
  });

  describe("device stream", () => {
    it("ends the stream when its lease is lost and reopens it under a new one", async () => {
      const lease = processLease();
      f = await localCommandsFixture(pool, { push: true, presenceLease: lease });
      const mac = await register(), stream = await localDeviceStream(f, mac); streams.push(stream);
      expect((await stream.event("ready")).presence.presenceRequired).toBe(true);
      const first = (await row(mac)).presence_process_id!;
      expect(first).toBe(lease.current);
      expect(await reachable()).toBe(true);
      await kill(first); await lease.tick();
      await expect(stream.event("heartbeat")).rejects.toThrow("channel ended");
      await expect.poll(async () => (await row(mac)).liveness_stream_id).toBeNull();
      const reopened = await localDeviceStream(f, mac); streams.push(reopened);
      await reopened.event("ready");
      expect((await row(mac)).presence_process_id).toBe(lease.current);
      expect(lease.current).not.toBe(first);
      expect(await reachable()).toBe(true);
    });
  });
});
