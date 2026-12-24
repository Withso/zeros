import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createCloudV2WorkerRoutes } from "../worker-routes.js";
import { DEVICE_PRESENCE_HOLDER, ProcessLease } from "../process-lease.js";
import { DeployDrain } from "../deploy-drain.js";
import { DEVICE_REACHABLE } from "./devices.js";
import { localCommandsFixture, localDeviceStream, type LocalCommandsFixture } from "./test-fixture.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("device presence under a process lease (CLOUD_V2_DEVICE_PRESENCE_LEASE)", () => {
  let pool: pg.Pool, f: LocalCommandsFixture;
  const leases: ProcessLease[] = [], streams: Awaited<ReturnType<typeof localDeviceStream>>[] = [];
  /** A control-plane process: short periods so a test can watch one die. Timers stay off; tests tick. */
  const processLease = (options: ConstructorParameters<typeof ProcessLease>[2] = {}) => {
    const lease = new ProcessLease(pool, [DEVICE_PRESENCE_HOLDER], { ttlMs: 1_500, renewMs: 600_000, retryMs: 600_000, graceMs: 500, ...options });
    leases.push(lease); return lease;
  };
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 10, statement_timeout: 4000 }); });
  afterEach(async () => {
    for (const stream of streams.splice(0)) await stream.close();
    for (const lease of leases.splice(0)) lease.close();
    await f?.signals.close();
  });
  afterAll(() => pool.end());

  const capable = ["local-commands-v1", "local-commands-reason-v1", "device-liveness-v1"];
  const register = async (deviceId: string = randomUUID()) => {
    const input = { requestId: randomUUID(), name: `Fixture Mac ${deviceId.slice(0, 8)}`, capabilities: capable };
    const response = await f.call(`/v1/cloud-v2/devices/${deviceId}`, "PUT", input);
    expect(response.status).toBe(200);
    const reply = await response.json() as Awaited<ReturnType<LocalCommandsFixture["register"]>>;
    const mac = { ...reply, input, headers: { "x-zeros-device-id": deviceId, "x-zeros-device-registration": reply.device.registrationId,
      "x-zeros-device-instance": reply.device.instanceId } };
    expect((await f.call(`/v1/cloud-v2/workspaces/${f.workspaceId}/macs/${deviceId}/connect`, "POST", {}, mac.headers)).status).toBe(200);
    await expire(mac); // Only the lease may keep it reachable from here on.
    return mac;
  };
  type Mac = Awaited<ReturnType<typeof register>>;
  const expire = (mac: Mac) => pool.query("UPDATE local_command_devices SET reachable_until=clock_timestamp()-interval '1 second' WHERE device_id=$1", [mac.device.deviceId]);
  const reachable = async (mac: Mac) => (await f.devices.list(f.owner, f.workspaceId)).macs.find(value => value.deviceId === mac.device.deviceId)!.reachable;
  /** The shared predicate itself, for changes after which the person can no longer list their Macs. */
  const reachableSql = async (mac: Mac) => (await pool.query<{ reachable: boolean }>(
    `SELECT coalesce(${DEVICE_REACHABLE},false) AS reachable FROM local_command_devices d WHERE device_id=$1`, [mac.device.deviceId])).rows[0]!.reachable;
  const row = async (mac: Mac) => (await pool.query<{ presence_process_id: string | null; presence_stream_id: string | null;
    liveness_stream_id: string | null; reachable_until: Date | null; revoked_at: Date | null }>(
    "SELECT presence_process_id,presence_stream_id,liveness_stream_id,reachable_until,revoked_at FROM local_command_devices WHERE device_id=$1",
    [mac.device.deviceId])).rows[0]!;
  /** As the route does: the hold first, then the row. */
  const held = async (lease: ProcessLease, mac: Mac) => {
    const key = randomUUID(), hold = lease.hold(key), id = await lease.acquire();
    const opened = await f.devices.openStream(f.owner, mac.device, id, key);
    expect(opened).toMatchObject({ leased: true, streamId: key });
    hold.confirm();
    return { id, streamId: key, release: hold.release };
  };
  const leaseRow = async (id: string) => (await pool.query<{ live: boolean }>(
    "SELECT expires_at>clock_timestamp() AS live FROM cloud_control_plane_leases WHERE process_id=$1", [id])).rows[0];
  const kill = (id: string, msAgo = 0) => pool.query(
    "UPDATE cloud_control_plane_leases SET expires_at=clock_timestamp()-$2*interval '1 millisecond' WHERE process_id=$1", [id, msAgo]);
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

  describe("readers", () => {
    beforeEach(async () => { f = await localCommandsFixture(pool, { push: true }); });

    it("counts a device held by a live lease as reachable with no reachable_until, and reports the lease in its presence", async () => {
      const lease = processLease(), mac = await register();
      expect(await reachable(mac)).toBe(false);
      const { id, streamId } = await held(lease, mac);
      expect(await row(mac)).toMatchObject({ presence_process_id: id, presence_stream_id: streamId, liveness_stream_id: streamId });
      expect(await reachable(mac)).toBe(true);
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
      expect(await reachable(mac)).toBe(true);
      await change(mac, streamId, id);
      expect(await reachableSql(mac)).toBe(false);
    });

    it("does not hold a stream under a lease that has already lapsed", async () => {
      const lease = processLease(), mac = await register(), id = await lease.acquire();
      await kill(id);
      const opened = await f.devices.openStream(f.owner, mac.device, id);
      expect(opened.leased).toBe(false);
      expect(await row(mac)).toMatchObject({ presence_process_id: null, presence_stream_id: null });
      expect(await reachable(mac)).toBe(false);
    });

    it("leaves the columns alone without a lease (flag off)", async () => {
      const mac = await register(), opened = await f.devices.openStream(f.owner, mac.device);
      expect(opened.leased).toBe(false);
      expect(await row(mac)).toMatchObject({ presence_process_id: null, presence_stream_id: null });
    });

    it("re-registers a held device and lets a lease-less process renew its heartbeat", async () => {
      const lease = processLease(), mac = await register();
      await held(lease, mac);
      const again = await f.call(`/v1/cloud-v2/devices/${mac.device.deviceId}`, "PUT", { ...mac.input, requestId: randomUUID() });
      expect(again.status).toBe(200);
      const { device } = await again.json() as { device: Mac["device"] };
      expect(await row(mac)).toMatchObject({ presence_process_id: null, presence_stream_id: null, liveness_stream_id: null });
      const headers = { "x-zeros-device-id": device.deviceId, "x-zeros-device-registration": device.registrationId, "x-zeros-device-instance": device.instanceId };
      expect((await f.call(`/v1/cloud-v2/workspaces/${f.workspaceId}/macs/${device.deviceId}/connect`, "POST", {}, headers)).status).toBe(200);
      await expire(mac);
      expect((await f.call(`/v1/cloud-v2/devices/${device.deviceId}/heartbeat`, "POST", undefined, headers)).status).toBe(200);
      expect((await row(mac)).reachable_until!.getTime()).toBeGreaterThan(Date.now() + 50_000);
    });

    it("renews the heartbeat after an older writer cleared the stream but not its hold (a NULL comparison is not held)", async () => {
      const lease = processLease(), mac = await register();
      await held(lease, mac);
      await pool.query("UPDATE local_command_devices SET liveness_stream_id=NULL WHERE device_id=$1", [mac.device.deviceId]);
      expect((await f.call(`/v1/cloud-v2/devices/${mac.device.deviceId}/heartbeat`, "POST", undefined, mac.headers)).status).toBe(200);
      expect((await row(mac)).reachable_until!.getTime()).toBeGreaterThan(Date.now() + 50_000);
    });

    it("clears the hold when the device is unregistered", async () => {
      const lease = processLease(), mac = await register();
      await held(lease, mac);
      expect((await f.call(`/v1/cloud-v2/devices/${mac.device.deviceId}`, "DELETE", undefined, mac.headers)).status).toBeLessThan(300);
      expect(await row(mac)).toMatchObject({ presence_process_id: null, presence_stream_id: null });
    });

    it("never evicts a lease-held device, even when it is the oldest idle candidate", async () => {
      const keep = await register();
      for (let i = 0; i < 19; i++) await register();
      // The fixture never renews its short lease. Fill the registry first so
      // the eviction check measures a live hold even on slower machines.
      const { id } = await held(processLease(), keep);
      await pool.query(`UPDATE local_command_devices SET online_until=NULL,reachable_until=NULL,
        updated_at=clock_timestamp()-interval '8 days'-CASE WHEN device_id=$2 THEN interval '1 day' ELSE interval '0' END WHERE user_id=$1`,
      [f.owner.id, keep.device.deviceId]);
      expect((await leaseRow(id)).live).toBe(true);
      const newcomer = await f.call(`/v1/cloud-v2/devices/${randomUUID()}`, "PUT", { requestId: randomUUID(), name: "Newcomer", capabilities: capable });
      expect(newcomer.status).toBe(200);
      expect(await row(keep)).toMatchObject({ revoked_at: null });
      const evicted = await pool.query("SELECT count(*)::int AS n FROM local_command_devices WHERE user_id=$1 AND revoked_at IS NOT NULL", [f.owner.id]);
      expect(evicted.rows[0].n).toBe(1);
    });
  });

  describe("dispatch", () => {
    let token: string, boot: string;
    beforeEach(async () => {
      f = await localCommandsFixture(pool, { push: true });
      f.app.route("/", createCloudV2WorkerRoutes({ store: f.store, runtimeSha256: "a".repeat(64), promptOutbox: true,
        localCommands: { requests: f.requests, signals: f.signals },
        config: async () => { throw new Error("unused fixture config"); }, githubToken: async () => { throw new Error("unused fixture credential"); } }));
    });
    const worker = (body: unknown) => f.call("/v2/cloud/worker/local-commands", "POST", body,
      { authorization: `Bearer ${token}`, "x-zeros-worker-boot": boot, "x-zeros-worker-features": "local-commands-v1" });
    const input = () => ({ requestId: randomUUID(), chatId: "chat", executionId: "native-execution", input: { command: "printf fixture" } });

    it("delivers to a Mac only the lease keeps reachable, and refuses it once that lease lapses", async () => {
      const lease = processLease(), mac = await register();
      await f.submit(f.prompt(), mac.headers);
      token = await f.store.rotateWorkerToken(f.workspaceId); boot = randomUUID();
      await f.store.acceptWorkerHello(token, boot);
      await pool.query("UPDATE cloud_v2_workspaces SET local_command_boot_ids=ARRAY[$2::uuid] WHERE id=$1", [f.workspaceId, boot]);
      const { id } = await held(lease, mac);
      await expire(mac);
      const delivered = await worker(input());
      expect(delivered.status).toBe(201);
      expect(await delivered.json()).toMatchObject({ state: "pending" });
      await kill(id);
      expect(await (await worker(input())).json()).toMatchObject({ state: "terminal", result: { outcome: "mac_not_connected" } });
    });
  });

  describe("process lease", () => {
    beforeEach(async () => { f = await localCommandsFixture(pool, { push: true }); });

    it("expires a dead process's devices within its TTL, and the survivor persists it after the grace period", async () => {
      const a = processLease(), b = processLease({ ttlMs: 60_000 }), mac = await register(), { id } = await held(a, mac);
      const other = await register(), { id: survivor } = await held(b, other);
      a.close(); // A dies: it stops renewing and never cleans up.
      const died = Date.now();
      await vi.waitFor(async () => expect(await reachable(mac)).toBe(false), { timeout: 5_000, interval: 50 });
      expect(Date.now() - died).toBeLessThanOrEqual(1_500 + 500);
      await b.tick(); // B renews; A is past its TTL but inside the grace period, so nothing is swept yet.
      expect(await reachable(other)).toBe(true);
      expect(await leaseRow(id)).toEqual({ live: false });
      await sleep(600);
      await b.tick();
      expect(await leaseRow(id)).toBeUndefined();
      expect(await row(mac)).toMatchObject({ presence_process_id: null, presence_stream_id: null });
      expect(await row(other)).toMatchObject({ presence_process_id: survivor });
      expect(await leaseRow(survivor)).toEqual({ live: true });
    });

    it("moves a paused process's live streams to a new lease after another process swept the old one, so no stream drops", async () => {
      const a = processLease(), b = processLease(), mac = await register(), { id, streamId } = await held(a, mac);
      await kill(id, 1_000); await b.acquire(); await b.tick();
      expect(await leaseRow(id)).toBeUndefined();
      expect(await reachable(mac)).toBe(false);
      await a.tick(); // A resumes.
      expect(a.current).not.toBe(id);
      expect(await leaseRow(a.current!)).toEqual({ live: true });
      expect(await row(mac)).toMatchObject({ presence_process_id: a.current, presence_stream_id: streamId });
      expect(await reachable(mac)).toBe(true);
    });

    it("moves its holds when its lease lapsed but was not swept yet", async () => {
      const a = processLease(), mac = await register(), { id } = await held(a, mac);
      await kill(id);
      await a.tick();
      expect(a.current).not.toBe(id);
      expect(await row(mac)).toMatchObject({ presence_process_id: a.current });
      expect(await reachable(mac)).toBe(true);
    });

    it("does not move a stream that another process took over while this one was paused", async () => {
      const a = processLease(), mac = await register(), { id } = await held(a, mac);
      await kill(id);
      const elsewhere = await f.devices.openStream(f.owner, mac.device);
      await a.tick();
      expect(await row(mac)).toMatchObject({ liveness_stream_id: elsewhere.streamId, presence_process_id: id });
      expect(await reachableSql(mac)).toBe(false);
    });

    it("decides every race between a renewal and a sweep by the row: a renewed lease is never swept, a swept one never renewed", async () => {
      for (let i = 0; i < 20; i++) {
        const a = processLease({ graceMs: 0 }), b = processLease({ graceMs: 0 }), c = processLease({ graceMs: 0 });
        // The first hold starts a tick. Join it before expiring the row, or the race can reuse a pre-expiry renewal.
        a.hold(randomUUID());
        const id = await a.acquire(), survivor = await b.acquire();
        await c.acquire();
        const before = await pool.query<{ deadline: string }>(
          "SELECT expires_at::text AS deadline FROM cloud_control_plane_leases WHERE process_id=$1", [survivor]);
        await kill(id, i % 2);
        await Promise.all([a.tick(), b.tick(), c.tick()]);
        expect(a.current).not.toBe(id);
        expect(await leaseRow(id)).toBeUndefined();
        expect(await leaseRow(a.current!)).toEqual({ live: true });
        expect(b.current).toBe(survivor);
        const after = await pool.query(
          "SELECT expires_at>clock_timestamp() AS live, expires_at>$2 AS renewed FROM cloud_control_plane_leases WHERE process_id=$1",
          [survivor, before.rows[0]!.deadline]);
        expect(after.rows[0]).toEqual({ live: true, renewed: true });
        for (const lease of [a, b, c]) lease.close();
      }
    });

    it("renews while a sweep is blocked on a dead process's locked row, and finishes the sweep once it is free", async () => {
      const dead = processLease(), b = processLease({ sweepLockTimeoutMs: 200 }), mac = await register(), { id } = await held(dead, mac);
      await b.acquire();
      dead.close(); await kill(id, 1_000);
      const blocker = await pool.connect();
      try {
        await blocker.query("BEGIN");
        await blocker.query("SELECT 1 FROM local_command_devices WHERE device_id=$1 FOR UPDATE", [mac.device.deviceId]);
        const started = Date.now();
        await b.tick();
        expect(Date.now() - started).toBeLessThan(2_000);
        expect(await leaseRow(b.current!)).toEqual({ live: true });
        expect(await leaseRow(id)).toEqual({ live: false });
        expect(await row(mac)).toMatchObject({ presence_process_id: id });
      } finally { await blocker.query("ROLLBACK"); blocker.release(); }
      await b.tick();
      expect(await leaseRow(id)).toBeUndefined();
      expect(await row(mac)).toMatchObject({ presence_process_id: null });
    });

    it("lets several sweepers clear several dead leases at once, each exactly once", async () => {
      const macs: Mac[] = [], dead: string[] = [];
      for (let i = 0; i < 4; i++) {
        const lease = processLease(), mac = await register();
        dead.push((await held(lease, mac)).id); macs.push(mac); lease.close();
      }
      for (const id of dead) await kill(id, 1_000);
      const warn = vi.fn(), sweepers = [0, 1, 2].map(() => processLease({ logger: { warn } }));
      for (const sweeper of sweepers) await sweeper.acquire();
      await Promise.all(sweepers.map(sweeper => sweeper.tick()));
      await Promise.all(sweepers.map(sweeper => sweeper.tick()));
      expect(warn).not.toHaveBeenCalled();
      for (const id of dead) expect(await leaseRow(id)).toBeUndefined();
      for (const mac of macs) expect(await row(mac)).toMatchObject({ presence_process_id: null, presence_stream_id: null });
    });

    it("touches no holder table on a steady renewal, and reconciles through the process index", async () => {
      const lease = processLease({ reconcileEvery: 1_000 }), mac = await register();
      await held(lease, mac);
      const statements: string[] = [], query = pg.Client.prototype.query;
      const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
        const text = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string } | undefined)?.text;
        if (text) statements.push(text);
        return (query as (...values: unknown[]) => unknown).apply(this, args);
      } as never);
      try { await lease.tick(); } finally { spy.mockRestore(); }
      expect(statements.some(text => text.includes("cloud_control_plane_leases"))).toBe(true);
      expect(statements.filter(text => /local_command_devices/.test(text))).toEqual([]);
      const client = await pool.connect();
      try {
        await client.query("BEGIN"); await client.query("SET LOCAL enable_seqscan=off");
        const plan = (await client.query(`EXPLAIN UPDATE local_command_devices SET presence_process_id=NULL
          WHERE presence_process_id=$1 AND NOT (presence_stream_id=ANY($2::uuid[]))`, [lease.current, [randomUUID()]])).rows.map(r => r["QUERY PLAN"]).join("\n");
        expect(plan).toContain("local_command_devices_presence_process");
      } finally { await client.query("ROLLBACK"); client.release(); }
    });

    it("reconciles missed closes: rows this process no longer holds are cleared, however many there are", async () => {
      const lease = processLease(), macs: Mac[] = [];
      for (let i = 0; i < 3; i++) { const mac = await register(); (await held(lease, mac)).release(); macs.push(mac); }
      const kept = await register(); await held(lease, kept);
      lease.orphan();
      await lease.tick();
      for (const mac of macs) expect(await row(mac)).toMatchObject({ presence_process_id: null, presence_stream_id: null });
      expect(await row(kept)).toMatchObject({ presence_process_id: lease.current });
    });

    it("repairs an open that committed under the old lease after the move, at the next reconciliation", async () => {
      let clock = 0;
      const lease = processLease({ ttlMs: 60_000, now: () => clock }), mac = await register();
      const old = await lease.acquire(), key = randomUUID(), hold = lease.hold(key);
      await lease.tick();
      // This process gives up on its lease by its own clock (renewals failed past the TTL) while the row is still live.
      const down = vi.spyOn(pool, "connect").mockRejectedValueOnce(new Error("down") as never);
      clock += 61_000; await lease.tick(); down.mockRestore();
      expect(lease.current).toBeNull();
      await lease.tick();
      const replacement = lease.current!;
      expect(replacement).not.toBe(old);
      // The open read the old id before the move and commits after it.
      expect(await f.devices.openStream(f.owner, mac.device, old, key)).toMatchObject({ leased: true });
      hold.confirm();
      await kill(old);
      expect(await reachable(mac)).toBe(false);
      lease.orphan(); await lease.tick();
      expect(await row(mac)).toMatchObject({ presence_process_id: replacement, presence_stream_id: key });
      expect(await reachable(mac)).toBe(true);
    });

    it("repairs a held stream whose move back failed, at the next pass", async () => {
      const lease = processLease({ reconcileEvery: 1 }), mac = await register(), { streamId } = await held(lease, mac);
      await pool.query("UPDATE local_command_devices SET presence_process_id=NULL,presence_stream_id=NULL WHERE device_id=$1", [mac.device.deviceId]);
      expect(await reachable(mac)).toBe(false);
      await lease.tick();
      expect(await row(mac)).toMatchObject({ presence_process_id: lease.current, presence_stream_id: streamId });
      expect(await reachable(mac)).toBe(true);
    });

    it("never adopts an open the lease did not take: a replacement moves only confirmed holds", async () => {
      const lease = processLease({ reconcileEvery: 1 }), mac = await register(), key = randomUUID();
      // The first hold starts a renewal of its own. Still under way below, it would stand in for the one after the kill.
      lease.hold(key); const id = await lease.acquire();
      expect(await f.devices.openStream(f.owner, mac.device, null, key)).toMatchObject({ leased: false, streamId: key });
      await kill(id); await lease.tick();
      expect(lease.current).not.toBe(id);
      expect(await row(mac)).toMatchObject({ liveness_stream_id: key, presence_process_id: null });
    });

    it("expires its lease on shutdown, so its devices stop counting at once", async () => {
      const lease = processLease({ ttlMs: 60_000 }), mac = await register(), { id } = await held(lease, mac);
      await lease.expire();
      expect(await leaseRow(id)).toEqual({ live: false });
      expect(await reachable(mac)).toBe(false);
    });
  });

  describe("device stream", () => {
    it.each([
      ["a process with the lease, then one without", true],
      ["a process without the lease, then one with it", false],
    ])("keeps a Mac reachable when its stream moves from %s", async (_name, leasedFirst) => {
      const lease = processLease();
      f = await localCommandsFixture(pool, { push: true });
      const withLease = f.routes(lease), without = f.routes(null);
      const mac = await register();
      const first = await localDeviceStream(f, mac, leasedFirst ? withLease : without); streams.push(first);
      await first.event("ready");
      expect((await row(mac)).presence_process_id).toBe(leasedFirst ? lease.current : null);
      await first.close();
      await expect.poll(async () => (await row(mac)).liveness_stream_id).toBeNull();
      const second = await localDeviceStream(f, mac, leasedFirst ? without : withLease); streams.push(second);
      await second.event("ready");
      if (leasedFirst) {
        // The lease-less process renews by time; the old hold no longer applies even while its lease lives.
        expect((await row(mac)).presence_process_id).toBeNull();
        expect((await row(mac)).reachable_until!.getTime()).toBeGreaterThan(Date.now() + 50_000);
      } else {
        await expire(mac);
        expect((await row(mac)).presence_process_id).toBe(lease.current);
      }
      expect(await reachable(mac)).toBe(true);
    });

    describe("token end handoff (CLOUD_V2_DEVICE_TOKEN_HANDOFF)", () => {
      /** A stream whose token ends in about 3 s (the leases here outlive it); `ended` resolves once the route has finished. */
      const shortLived = async (mac: Mac, app?: ReturnType<LocalCommandsFixture["routes"]>) => {
        f.owner.authentication.tokenExpiresAt = Math.floor(Date.now()/1000)+4;
        try {
          const stream = await localDeviceStream(f, mac, app); streams.push(stream);
          await stream.event("ready");
          return { stream, ended: stream.event("never").catch(() => undefined) };
        } finally { f.owner.authentication.tokenExpiresAt = Math.floor(Date.now()/1000)+3600; }
      };
      it("leaves a held stream's row for the Mac's reopen at token end, with no close write", async () => {
        const lease = processLease({ ttlMs: 30_000 });
        f = await localCommandsFixture(pool, { push: true, presenceLease: lease, tokenHandoff: true });
        const mac = await register(), close = vi.spyOn(f.devices, "closeStream");
        const { ended } = await shortLived(mac);
        const first = (await row(mac)).liveness_stream_id!;
        await ended;
        expect(close).not.toHaveBeenCalled();
        expect(await row(mac)).toMatchObject({ liveness_stream_id: first, presence_stream_id: first, presence_process_id: lease.current });
        expect(await reachable(mac)).toBe(true);
        // The reopen takes the row over under its own stream, held by the same lease.
        const second = await localDeviceStream(f, mac); streams.push(second);
        await second.event("ready");
        const next = await row(mac);
        expect(next.liveness_stream_id).not.toBe(first);
        expect(next).toMatchObject({ presence_stream_id: next.liveness_stream_id, presence_process_id: lease.current });
        // The released hold of the first stream is not cleared from under its successor.
        await lease.tick();
        expect(await row(mac)).toMatchObject({ presence_stream_id: next.liveness_stream_id, presence_process_id: lease.current });
        expect(await reachable(mac)).toBe(true);
      }, 15_000);
      it("stops counting a Mac that never reopens at the lease's next reconciliation", async () => {
        const lease = processLease({ ttlMs: 30_000, reconcileEvery: 1 });
        f = await localCommandsFixture(pool, { push: true, presenceLease: lease, tokenHandoff: true });
        const mac = await register();
        await (await shortLived(mac)).ended;
        expect(await reachable(mac)).toBe(true);
        await lease.tick();
        expect(await row(mac)).toMatchObject({ presence_process_id: null, presence_stream_id: null });
        expect(await reachable(mac)).toBe(false);
      }, 15_000);
      it.each([
        ["without the flag", false, true, "token"],
        ["for a stream no lease holds", true, false, "token"],
        ["when the Mac closes it", true, true, "client"],
      ] as const)("still closes the stream %s", async (_name, handoff, leased, end) => {
        const lease = processLease({ ttlMs: 30_000 });
        f = await localCommandsFixture(pool, { push: true, ...(leased ? { presenceLease: lease } : {}), tokenHandoff: handoff });
        const mac = await register(), close = vi.spyOn(f.devices, "closeStream");
        if (end === "token") await (await shortLived(mac)).ended;
        else {
          const stream = await localDeviceStream(f, mac); await stream.event("ready"); await stream.close();
        }
        await expect.poll(() => close.mock.calls.length).toBe(1);
        await expect.poll(async () => (await row(mac)).liveness_stream_id).toBeNull();
        expect(await reachable(mac)).toBe(false);
      }, 15_000);
    });

    describe("deploy drain (CLOUD_V2_DEPLOY_DRAIN)", () => {
      /** A held stream on a draining process; `ended` resolves once the route has finished with it. */
      const draining = async (options: ConstructorParameters<typeof ProcessLease>[2] = {}) => {
        const lease = processLease({ ttlMs: 30_000, reconcileEvery: 1, ...options }), drain = new DeployDrain({ random: () => 0.5 });
        f = await localCommandsFixture(pool, { push: true, presenceLease: lease, drain });
        const mac = await register(), close = vi.spyOn(f.devices, "closeStream");
        const stream = await localDeviceStream(f, mac); streams.push(stream);
        await stream.event("ready");
        const first = await row(mac);
        expect(first.presence_process_id).toBe(lease.current);
        return { lease, drain, mac, close, first, ended: stream.event("never").then(() => "ended", () => "ended") };
      };

      it("keeps a Mac reachable from its stream's drain until it reopens on another process, then ends the lease", async () => {
        const { lease, drain, mac, close, first, ended } = await draining();
        const id = lease.current!;
        lease.drain();
        const drained = drain.start(400);
        expect(await ended).toBe("ended");
        await drained;
        // The stream ended without its close write: the row stays under the live lease, and a renewal does not reconcile it away.
        expect(close).not.toHaveBeenCalled();
        await lease.tick();
        expect(await row(mac)).toMatchObject({ liveness_stream_id: first.liveness_stream_id, presence_stream_id: first.liveness_stream_id, presence_process_id: id });
        expect(await leaseRow(id)).toEqual({ live: true });
        expect(await reachable(mac)).toBe(true);
        // The Mac reopens on the next replica, under that process's lease.
        const next = processLease({ ttlMs: 30_000 });
        const reopened = await localDeviceStream(f, mac, f.routes(next, null)); streams.push(reopened);
        await reopened.event("ready");
        expect((await row(mac)).presence_process_id).toBe(next.current);
        await lease.expire();
        expect(await leaseRow(id)).toEqual({ live: false });
        expect(await reachable(mac)).toBe(true);
      }, 15_000);

      it("stops counting a Mac that never reopens once the drained process ends its lease", async () => {
        const { lease, drain, mac } = await draining();
        lease.drain();
        await drain.start(200);
        expect(await reachable(mac)).toBe(true);
        await lease.expire();
        expect(await reachable(mac)).toBe(false);
      }, 15_000);

      it("still stops counting the Mac within the lease's TTL when the process is killed during the drain", async () => {
        const { lease, drain, mac } = await draining({ ttlMs: 1_500 });
        lease.drain();
        await drain.start(200);
        // SIGKILL: no expiry, no more renewals.
        lease.close();
        const killed = Date.now();
        await vi.waitFor(async () => expect(await reachable(mac)).toBe(false), { timeout: 5_000, interval: 50 });
        expect(Date.now() - killed).toBeLessThanOrEqual(1_500 + 500);
      }, 15_000);

      it("tells the Mac its stream ends for a deploy's drain before ending it", async () => {
        const drain = new DeployDrain({ random: () => 0 });
        f = await localCommandsFixture(pool, { push: true, drain });
        const mac = await register(), stream = await localDeviceStream(f, mac); streams.push(stream);
        await stream.event("ready");
        const ending = stream.event("ending");
        await drain.start(100);
        expect(await ending).toEqual({ reason: "deploy_drain" });
        await expect(stream.event("never")).rejects.toThrow("channel ended");
      }, 15_000);

      it("takes a Mac's reopen while it drains, keyed by its person and device, and ends it with the rest of the window", async () => {
        // A refused reopen would back the Mac off (1, 2, 4, 8, 16 s); one it is taken on resets that, so after the
        // process exits the Mac reaches the next one within a second or two.
        const drain = new DeployDrain({ random: () => 0 }), enroll = vi.spyOn(drain, "enroll");
        f = await localCommandsFixture(pool, { push: true, drain });
        const mac = await register(), stream = await localDeviceStream(f, mac); streams.push(stream);
        await stream.event("ready");
        const key = `device:${f.owner.id}:${mac.device.deviceId}`;
        expect(enroll).toHaveBeenLastCalledWith(expect.any(Function), key);
        const ended = stream.event("never").then(() => "ended", () => "ended");
        const started = Date.now();
        const drained = drain.start(3_000);
        expect(await ended).toBe("ended");
        // Another person naming this Mac is refused before the drain hears of it.
        const foreign = await f.app.request(`/v1/cloud-v2/devices/${mac.device.deviceId}/events`, { headers: { ...mac.headers, "x-test-actor": f.other.id } });
        expect(foreign.status).not.toBe(200);
        expect(enroll).toHaveBeenCalledTimes(1);
        const reopened = await localDeviceStream(f, mac); streams.push(reopened);
        await reopened.event("ready");
        expect(enroll).toHaveBeenLastCalledWith(expect.any(Function), key);
        expect(await reopened.event("ending")).toEqual({ reason: "deploy_drain" });
        expect(Date.now() - started).toBeGreaterThanOrEqual(3_000 - 50);
        await drained;
      }, 15_000);

      it("closes a stream no lease holds, as before", async () => {
        const drain = new DeployDrain({ random: () => 0 });
        f = await localCommandsFixture(pool, { push: true, drain });
        const mac = await register(), close = vi.spyOn(f.devices, "closeStream");
        const stream = await localDeviceStream(f, mac); streams.push(stream);
        await stream.event("ready");
        const ended = stream.event("never").then(() => "ended", () => "ended");
        await drain.start(100);
        expect(await ended).toBe("ended");
        await expect.poll(() => close.mock.calls.length).toBe(1);
      }, 15_000);
    });

    it("keeps the stream open through a lost lease: its hold moves to the new one", async () => {
      const lease = processLease();
      f = await localCommandsFixture(pool, { push: true, presenceLease: lease });
      const mac = await register(), stream = await localDeviceStream(f, mac); streams.push(stream);
      await stream.event("ready");
      const first = (await row(mac)).presence_process_id!;
      expect(first).toBe(lease.current);
      await kill(first); await lease.tick();
      expect(lease.current).not.toBe(first);
      expect((await row(mac)).presence_process_id).toBe(lease.current);
      expect(await reachable(mac)).toBe(true);
      const closed = stream.event("revoked").then(() => "ended", () => "ended");
      await expect(Promise.race([closed, sleep(300).then(() => "open")])).resolves.toBe("open");
    });
  });
});
