import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthedUser } from "../../auth.js";
import { ACCOUNT_STREAM_PATH, ACCOUNT_STREAM_PROTOCOL, type AccountStreamTopicEnd } from "../account-stream-contract.js";
import { AccountStream } from "../account-stream.js";
import { DeployDrain } from "../deploy-drain.js";
import { createCloudV2WorkerRoutes } from "../worker-routes.js";
import { DEVICE_PRESENCE_HOLDER, ProcessLease } from "../process-lease.js";
import { DEVICE_LIVENESS_FEATURE } from "./contract.js";
import { DEVICE_LIVENESS_HEARTBEAT_MS } from "./devices.js";
import { DeviceTopicGate } from "./device-gate.js";
import { createDeviceTopic } from "./device-topic.js";
import { CloudLocalDevices } from "./devices.js";
import type { CloudLocalDeviceRoutes } from "./routes.js";
import { localCommandsFixture, localDeviceStream, type LocalCommandsFixture } from "./test-fixture.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("the device topic (CLOUD_V2_DEVICE_TOPIC) through PostgreSQL", () => {
  let pool: pg.Pool, f: LocalCommandsFixture, lease: ProcessLease, boot: string, token: string;
  const stops: Array<() => void> = [];
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 10, statement_timeout: 4000 }); });
  beforeEach(async () => {
    lease = new ProcessLease(pool, [DEVICE_PRESENCE_HOLDER], { ttlMs: 30_000, renewMs: 600_000, retryMs: 600_000, graceMs: 500 });
    f = await localCommandsFixture(pool, { push: true, presenceLease: lease, tokenHandoff: true });
    f.app.route("/", createCloudV2WorkerRoutes({ store: f.store, runtimeSha256: "a".repeat(64), promptOutbox: true,
      localCommands: { requests: f.requests, signals: f.signals },
      config: async () => { throw new Error("unused fixture config"); }, githubToken: async () => { throw new Error("unused fixture credential"); } }));
  });
  afterEach(async () => {
    for (const stop of stops.splice(0)) stop();
    lease.close();
    await f?.signals.close();
  });
  afterAll(() => pool.end());

  const register = async (connect = true) => {
    const deviceId = randomUUID(), input = { requestId: randomUUID(), name: "Fixture Mac",
      capabilities: ["local-commands-v1", "local-commands-reason-v1", "device-liveness-v1"] };
    const response = await f.call(`/v1/cloud-v2/devices/${deviceId}`, "PUT", input);
    expect(response.status).toBe(200);
    const reply = await response.json() as Awaited<ReturnType<LocalCommandsFixture["register"]>>;
    const mac = { ...reply, input, headers: { "x-zeros-device-id": deviceId, "x-zeros-device-registration": reply.device.registrationId,
      "x-zeros-device-instance": reply.device.instanceId } };
    if (connect) expect((await f.call(`/v1/cloud-v2/workspaces/${f.workspaceId}/macs/${deviceId}/connect`, "POST", {}, mac.headers)).status).toBe(200);
    return mac;
  };
  type Mac = Awaited<ReturnType<typeof register>>;
  const deps = (extra: Partial<CloudLocalDeviceRoutes> = {}): CloudLocalDeviceRoutes => ({ devices: f.devices, signals: f.signals,
    requests: f.requests, notifications: f.notifications, push: true, presenceLease: lease, tokenHandoff: true, ...extra });
  const binding = (mac: Mac) => ({ deviceId: mac.device.deviceId, registrationId: mac.device.registrationId, instanceId: mac.device.instanceId });
  const row = async (mac: Mac) => (await pool.query<{ presence_process_id: string | null; presence_stream_id: string | null; liveness_stream_id: string | null }>(
    "SELECT presence_process_id,presence_stream_id,liveness_stream_id FROM local_command_devices WHERE device_id=$1", [mac.device.deviceId])).rows[0]!;
  const reachable = async (mac: Mac) => (await f.devices.list(f.owner, f.workspaceId)).macs.find(value => value.deviceId === mac.device.deviceId)!.reachable;
  /** A socket's side of one topic: what it was sent, and the person it last verified. */
  const socket = (user: AuthedUser = f.owner) => {
    let current = user;
    const messages: Array<{ event: string; data: unknown }> = [], ends: AccountStreamTopicEnd[] = [], closing = new AbortController();
    return { messages, ends, reauthenticate: (next: AuthedUser) => { current = next; }, close: (reason?: string) => closing.abort(reason),
      sink: { user: () => current, message: (event: string, data: unknown) => { messages.push({ event, data }); }, end: (code: AccountStreamTopicEnd) => { ends.push(code); },
        signal: closing.signal } };
  };
  const open = async (mac: Mac, side = socket(), routes = deps(), gate?: DeviceTopicGate) => {
    const opened = await createDeviceTopic(routes, gate ? { gate } : {}).open({ topic: "device", device: binding(mac), options: { syncWanted: true } }, side.sink);
    if ("stop" in opened) stops.push(() => opened.stop());
    return opened;
  };

  it("answers with the route's ready and holds the row under this process's lease", async () => {
    const mac = await register(), close = vi.spyOn(f.devices, "closeStream");
    const opened = await open(mac);
    if (!("ready" in opened)) throw new Error(`ended ${opened.ended}`);
    expect(opened.ready).toMatchObject({ ...binding(mac), heartbeatIntervalMs: DEVICE_LIVENESS_HEARTBEAT_MS, features: [DEVICE_LIVENESS_FEATURE] });
    // The same ready the route sends for this device.
    const route = await localDeviceStream(f, { ...mac, headers: { ...mac.headers, "x-test-actor": f.owner.id } } as never);
    try {
      const routeReady = await route.event("ready") as Record<string, unknown>;
      expect(Object.keys(opened.ready).sort()).toEqual(Object.keys(routeReady).sort());
    } finally { await route.close(); }
    close.mockClear();
    const reopened = await open(mac);
    if (!("ready" in reopened)) throw new Error("ended");
    const current = await row(mac);
    expect(current).toMatchObject({ presence_process_id: lease.current, presence_stream_id: current.liveness_stream_id });
    expect(current.liveness_stream_id).not.toBeNull();
    expect(await reachable(mac)).toBe(true);
  }, 15_000);

  it("closes the stream's row when the topic stops", async () => {
    const mac = await register(), close = vi.spyOn(f.devices, "closeStream"), side = socket();
    const opened = await open(mac, side);
    if (!("stop" in opened)) throw new Error("ended");
    opened.stop();
    await expect.poll(() => close.mock.calls.length).toBe(1);
    await expect.poll(async () => (await row(mac)).liveness_stream_id).toBeNull();
    expect(await reachable(mac)).toBe(false);
    expect(side.ends).toEqual([]);
  }, 15_000);

  it.each([[true, 0], [false, 1]] as const)("with tokenHandoff=%s, a socket ended for its token closes the row %i times", async (handoff, closes) => {
    const mac = await register(), close = vi.spyOn(f.devices, "closeStream");
    const opened = await open(mac, socket(), deps({ tokenHandoff: handoff }));
    if (!("stop" in opened)) throw new Error("ended");
    const first = (await row(mac)).liveness_stream_id;
    const released = vi.spyOn(lease, "orphan");
    opened.stop("token_end");
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(close).toHaveBeenCalledTimes(closes);
    expect(released).not.toHaveBeenCalled();
    if (handoff) {
      // The Mac's reopen takes the row over; until then the lease's reconciliation would clear it.
      expect(await row(mac)).toMatchObject({ liveness_stream_id: first, presence_process_id: lease.current });
      expect(await reachable(mac)).toBe(true);
      const next = await open(mac);
      expect("ready" in next).toBe(true);
      expect((await row(mac)).liveness_stream_id).not.toBe(first);
    } else expect((await row(mac)).liveness_stream_id).toBeNull();
  }, 15_000);

  it("drops only its hold when a deploy's drain closes its socket: no close write, and the Mac stays reachable until it reopens", async () => {
    const mac = await register(), close = vi.spyOn(f.devices, "closeStream"), orphan = vi.spyOn(lease, "orphan");
    const opened = await open(mac, socket(), deps({ tokenHandoff: false }));
    if (!("stop" in opened)) throw new Error("ended");
    const first = (await row(mac)).liveness_stream_id;
    opened.stop("deploy_drain");
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(close).not.toHaveBeenCalled();
    expect(orphan).not.toHaveBeenCalled();
    expect(await row(mac)).toMatchObject({ liveness_stream_id: first, presence_process_id: lease.current, presence_stream_id: first });
    expect(await reachable(mac)).toBe(true);
    // Its reopen on another replica (here, this one) takes the row over.
    expect("ready" in await open(mac)).toBe(true);
    expect((await row(mac)).liveness_stream_id).not.toBe(first);
    expect(await reachable(mac)).toBe(true);
  }, 15_000);

  it.each([
    ["its replica closes", (replica: AccountStream) => { replica.close(); }],
    ["a deploy's drain reaches", (_: AccountStream, drain: DeployDrain) => { void drain.start(0); }],
  ] as const)("keeps the row, with no close write, when %s the socket (1012)", async (_, end) => {
    const mac = await register(), close = vi.spyOn(f.devices, "closeStream"), drain = new DeployDrain();
    const verified = async (authorization: string) => ({ user: { ...f.owner, authentication: { ...f.owner.authentication,
      tokenExpiresAt: Number(authorization.replace(/^Bearer /, "")) } } });
    const replica = new AccountStream({ authenticate: async request => verified(String(request.headers.authorization ?? "")),
      authority: { sessions: async (users: unknown[]) => users.map(() => true) } as never, topics: { device: createDeviceTopic(deps()) }, drain });
    replica.notifications(true);
    const server = createServer();
    server.on("upgrade", (request, socket, head) => { if (!replica.handleUpgrade(request, socket, head)) socket.destroy(); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const frames: Array<{ type: string }> = [];
      const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}${ACCOUNT_STREAM_PATH}`, ACCOUNT_STREAM_PROTOCOL,
        { headers: { authorization: `Bearer ${Math.floor(Date.now()/1000) + 600}` } });
      const closed = new Promise<number>(resolve => ws.on("close", code => resolve(code)));
      ws.on("message", data => frames.push(JSON.parse(data.toString()) as { type: string }));
      await vi.waitFor(() => expect(frames.map(value => value.type)).toContain("ready"));
      ws.send(JSON.stringify({ type: "topic.subscribe", id: "t1", topics: [{ topic: "device", device: binding(mac) }] }));
      await vi.waitFor(() => expect(frames.map(value => value.type)).toContain("topic.subscribed"), { timeout: 5_000 });
      const held = (await row(mac)).liveness_stream_id;
      end(replica, drain);
      expect(await closed).toBe(1012);
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(close).not.toHaveBeenCalled();
      expect(await row(mac)).toMatchObject({ liveness_stream_id: held, presence_stream_id: held, presence_process_id: lease.current });
      expect(await reachable(mac)).toBe(true);
    } finally { await new Promise(resolve => server.close(resolve)); }
  }, 15_000);

  describe("an open its socket stopped never takes the row from the Mac's newer stream", () => {
    it("while it waited for the gate", async () => {
      const mac = await register(), gate = new DeviceTopicGate(1, 0), late = socket();
      let free!: () => void;
      const busy = gate.run(() => new Promise<void>(resolve => { free = resolve; }));
      const pending = open(mac, late, deps(), gate);
      await vi.waitFor(() => expect(gate.waited).toBe(1));
      late.close();
      free(); await busy;
      expect(await pending).toEqual({ ended: "signals_unhealthy" });
      const newer = await open(mac);
      if (!("ready" in newer)) throw new Error("ended");
      const held = (await row(mac)).liveness_stream_id;
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(await row(mac)).toMatchObject({ liveness_stream_id: held, presence_stream_id: held, presence_process_id: lease.current });
      expect(await reachable(mac)).toBe(true);
    }, 15_000);

    it("while its row was being written, after the newer stream wrote its own", async () => {
      const mac = await register(), late = socket(), original = f.devices.openStream.bind(f.devices);
      let write!: () => void;
      const waiting = new Promise<void>(resolve => { write = resolve; });
      vi.spyOn(f.devices, "openStream").mockImplementationOnce(async (...args) => { await waiting; return original(...args); });
      const pending = open(mac, late);
      await vi.waitFor(() => expect(f.devices.openStream).toHaveBeenCalledOnce());
      late.close();
      const newer = await open(mac);
      if (!("ready" in newer)) throw new Error("ended");
      const held = (await row(mac)).liveness_stream_id;
      write();
      expect(await pending).toEqual({ ended: "signals_unhealthy" });
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(await row(mac)).toMatchObject({ liveness_stream_id: held, presence_stream_id: held, presence_process_id: lease.current });
      expect(await reachable(mac)).toBe(true);
    }, 15_000);
  });

  it("keeps the Mac online past its first token's end, which the topic never reopens at, until it stops", async () => {
    // Not connected to this workspace, so only the stream makes it online.
    const mac = await register(false), opened = await open(mac);
    if (!("stop" in opened)) throw new Error("ended");
    const online = async () => {
      const response = await f.call(`/v1/cloud-v2/workspaces/${f.workspaceId}/macs`, "GET", undefined, { "x-zeros-client-features": "mac-machines-v1" });
      return (await response.json() as { macs: Array<{ deviceId: string; online?: boolean }> }).macs.find(row => row.deviceId === mac.device.deviceId)!.online;
    };
    await pool.query("UPDATE local_command_devices SET online_until=clock_timestamp()-interval '1 second' WHERE device_id=$1", [mac.device.deviceId]);
    expect(await online()).toBe(true);
    opened.stop();
    await expect.poll(online).toBe(false);
  }, 15_000);

  it("does not serve a stream no process lease holds: it closes the row and the Mac uses the route", async () => {
    const mac = await register(), close = vi.spyOn(f.devices, "closeStream");
    expect(await open(mac, socket(), deps({ presenceLease: undefined }))).toEqual({ ended: "unavailable" });
    expect(close).toHaveBeenCalledOnce();
    expect(await row(mac)).toMatchObject({ liveness_stream_id: null, presence_process_id: null });
  }, 15_000);

  it("delivers a new request as the route's request event", async () => {
    const mac = await register();
    await f.submit(f.prompt(), mac.headers);
    token = await f.store.rotateWorkerToken(f.workspaceId); boot = randomUUID();
    await f.store.acceptWorkerHello(token, boot);
    await pool.query("UPDATE cloud_v2_workspaces SET local_command_boot_ids=ARRAY[$2::uuid] WHERE id=$1", [f.workspaceId, boot]);
    const side = socket(), opened = await open(mac, side);
    expect("ready" in opened).toBe(true);
    const requestId = randomUUID();
    const created = await f.call("/v2/cloud/worker/local-commands", "POST", { requestId, chatId: "chat", executionId: "native-execution",
      input: { command: "printf fixture" } }, { authorization: `Bearer ${token}`, "x-zeros-worker-boot": boot, "x-zeros-worker-features": "local-commands-v1" });
    expect(created.status).toBe(201);
    await expect.poll(() => side.messages.find(message => message.event === "request")?.data, { timeout: 5_000 })
      .toMatchObject({ requestId });
  }, 15_000);

  it("keeps serving across a reauthentication, and ends revoked when the device is", async () => {
    const mac = await register(), side = socket();
    const opened = await open(mac, side);
    expect("ready" in opened).toBe(true);
    // reauth-v1 keeps the session and moves the token's end; the stream reads on as the socket's person.
    side.reauthenticate({ ...f.owner, authentication: { ...f.owner.authentication, tokenExpiresAt: Math.floor(Date.now()/1000)+7200 } });
    expect((await f.call(`/v1/cloud-v2/devices/${mac.device.deviceId}`, "DELETE", undefined, mac.headers)).status).toBe(204);
    await expect.poll(() => side.ends, { timeout: 15_000 }).toEqual(["revoked"]);
    expect(side.messages.at(-1)).toEqual({ event: "revoked", data: { code: "device_registration_changed" } });
  }, 20_000);

  it("stops as revoked when its socket was refused its session (4001): no close write, the lease's reconciliation clears it", async () => {
    const mac = await register(), close = vi.spyOn(f.devices, "closeStream"), orphan = vi.spyOn(lease, "orphan");
    const opened = await open(mac);
    if (!("stop" in opened)) throw new Error("ended");
    opened.stop("revoked");
    await vi.waitFor(() => expect(orphan).toHaveBeenCalled());
    expect(close).not.toHaveBeenCalled();
  }, 15_000);

  describe("many sockets on one replica", () => {
    /** The most device database calls in flight at once, across every stream. */
    const inFlight = () => {
      let now = 0, peak = 0;
      const wrap = <T extends object>(target: T, names: Array<keyof T>) => {
        for (const name of names) {
          const original = (target[name] as (...args: unknown[]) => Promise<unknown>).bind(target);
          vi.spyOn(target, name as never).mockImplementation((async (...args: unknown[]) => {
            peak = Math.max(peak, ++now);
            try { return await original(...args); } finally { now--; }
          }) as never);
        }
      };
      wrap(f.devices, ["openStream", "snapshot", "closeStream", "renewPresence"]);
      wrap(f.requests, ["notices", "deviceRead"]);
      wrap(f.notifications, ["read"]);
      return () => peak;
    };

    it("opens 20 at once (a person's device cap) and rereads all 20 on a wake of every stream, never more than the gate's limit at a time", async () => {
      const macs = [];
      for (let index = 0; index < 20; index++) macs.push(await register());
      const gate = new DeviceTopicGate(3, 50), peak = inFlight(), sides = macs.map(() => socket());
      const snapshots = vi.mocked(f.devices.snapshot);
      const opened = await Promise.all(macs.map((mac, index) => open(mac, sides[index], deps(), gate)));
      expect(opened.filter(value => !("ready" in value))).toEqual([]);
      expect(peak()).toBeLessThanOrEqual(3);
      expect(gate.peak).toBe(3);
      const before = snapshots.mock.calls.length;
      // A security event for an organization wakes every device stream on the replica.
      await pool.query("SELECT pg_notify('zeros_security_event','')");
      await vi.waitFor(() => expect(snapshots.mock.calls.length - before).toBeGreaterThanOrEqual(20), { timeout: 10_000 });
      expect(peak()).toBeLessThanOrEqual(3);
      expect(sides.flatMap(side => side.ends)).toEqual([]);
      // Every socket closes at once: the closes queue at the gate too.
      for (const value of opened) if ("stop" in value) value.stop();
      stops.splice(0);
      await vi.waitFor(async () => expect((await Promise.all(macs.map(row))).every(value => value.liveness_stream_id === null)).toBe(true), { timeout: 10_000 });
      expect(peak()).toBeLessThanOrEqual(3);
    }, 60_000);

    it("retries opens that find no pool connection in time instead of ending them unavailable", async () => {
      const tiny = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1, connectionTimeoutMillis: 200 });
      try {
        const devices = new CloudLocalDevices(tiny), macs = [];
        for (let index = 0; index < 6; index++) macs.push(await register());
        const failures = vi.fn(), openStream = devices.openStream.bind(devices);
        vi.spyOn(devices, "openStream").mockImplementation(async (...args) => {
          try { return await openStream(...args); } catch (error) { failures(); throw error; }
        });
        // The pool's one connection is busy past the first attempts' deadline.
        const busy = await tiny.connect();
        setTimeout(() => busy.release(), 500);
        const opened = await Promise.all(macs.map(mac => open(mac, socket(), deps({ devices }), new DeviceTopicGate(10, 0))));
        expect(opened.map(value => "ready" in value)).toEqual(macs.map(() => true));
        expect(failures.mock.calls.length).toBeGreaterThan(0);
      } finally { for (const stop of stops.splice(0)) stop(); await new Promise(resolve => setTimeout(resolve, 300)); await tiny.end(); }
    }, 30_000);

    it("reads again after a failed read instead of ending the topic", async () => {
      const mac = await register(), side = socket(), opened = await open(mac, side);
      expect("ready" in opened).toBe(true);
      const snapshot = vi.spyOn(f.devices, "snapshot");
      snapshot.mockRejectedValueOnce(new Error("timeout exceeded when trying to connect"));
      await pool.query("SELECT pg_notify('zeros_local_commands',json_build_object('userId',$1::uuid,'deviceId',$2::uuid)::text)", [f.owner.id, mac.device.deviceId]);
      await vi.waitFor(() => expect(snapshot.mock.results.filter(result => result.type === "return").length).toBeGreaterThanOrEqual(2), { timeout: 5_000 });
      expect(snapshot.mock.calls.length).toBeGreaterThanOrEqual(2);
      // The change it was woken for is still delivered by the read that succeeded.
      await vi.waitFor(() => expect(side.messages.map(message => message.event)).toContain("presence"));
      expect(side.ends).toEqual([]);
    }, 15_000);

    it("hands its row over at a token end that arrives while its read waits for the gate", async () => {
      const mac = await register(), gate = new DeviceTopicGate(1, 0), close = vi.spyOn(f.devices, "closeStream");
      const opened = await open(mac, socket(), deps(), gate);
      if (!("stop" in opened)) throw new Error("ended");
      let release!: () => void;
      const busy = gate.run(() => new Promise<void>(resolve => { release = resolve; }));
      const snapshot = vi.spyOn(f.devices, "snapshot");
      await pool.query("SELECT pg_notify('zeros_local_commands',json_build_object('userId',$1::uuid,'deviceId',$2::uuid)::text)", [f.owner.id, mac.device.deviceId]);
      await vi.waitFor(() => expect(gate.waited).toBeGreaterThan(0));
      opened.stop("token_end");
      await new Promise(resolve => setTimeout(resolve, 300));
      release(); await busy;
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(snapshot).not.toHaveBeenCalled();
      expect(close).not.toHaveBeenCalled();
      expect((await row(mac)).presence_process_id).toBe(lease.current);
    }, 15_000);
  });

  it.each([
    ["an older registration", (mac: Mac) => ({ ...binding(mac), registrationId: randomUUID() }), "revoked"],
    ["another person's device", (mac: Mac) => binding(mac), "revoked", true],
    ["a device that is not a binding", () => ({ deviceId: "not-a-uuid" }), "unavailable"],
  ] as const)("refuses %s before writing anything", async (_name, device, code, other = false) => {
    const mac = await register(), before = await row(mac);
    const side = socket(other ? f.other : f.owner);
    const opened = await createDeviceTopic(deps()).open({ topic: "device", device: device(mac) as never }, side.sink);
    expect(opened).toEqual({ ended: code });
    expect(await row(mac)).toEqual(before);
  });
});
