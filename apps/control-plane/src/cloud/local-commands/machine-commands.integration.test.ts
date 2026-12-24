import { generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AuthedUser } from "../../auth.js";
import { purgeRemoved } from "../../remote-hosts/removed.js";
import { createCloudV2WorkerRoutes } from "../worker-routes.js";
import { deviceMachineProofMessage, type DeviceMachineProof } from "./machine-contract.js";
import { localCommandsFixture, localDeviceStream, type LocalCommandsFixture } from "./test-fixture.js";

const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
type Key = { privateKey: KeyObject; publicKey: string };
function machineKey(): Key {
  const pair = generateKeyPairSync("ed25519");
  return { privateKey: pair.privateKey, publicKey: pair.publicKey.export({ format: "der", type: "spki" }).subarray(SPKI_PREFIX.length).toString("base64url") };
}
const signed = (key: Key, proof: DeviceMachineProof) => sign(null, deviceMachineProofMessage(proof), key.privateKey).toString("base64url");
type Binding = { deviceId: string; registrationId: string; instanceId: string };

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("local commands to a paired machine (CLOUD_V2_DEVICE_COMMANDS)", () => {
  let pool: pg.Pool, f: LocalCommandsFixture;
  const streams: Array<{ close(): Promise<void> }> = [];
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8, statement_timeout: 4000 }); });
  afterEach(async () => { for (const stream of streams.splice(0)) await stream.close(); await f?.signals.close(); });
  afterAll(() => pool.end());

  const as = (user: AuthedUser) => ({ "x-test-actor": user.id, "x-test-session": user.authentication.sessionId });
  const headers = (user: AuthedUser, device: Binding) => ({ ...as(user), "x-zeros-device-id": device.deviceId,
    "x-zeros-device-registration": device.registrationId, "x-zeros-device-instance": device.instanceId });

  /** The sender's Mac sent the chat's latest message; the worker may ask for local commands. */
  async function setup(deviceCommands = true) {
    f = await localCommandsFixture(pool, { deviceCommands });
    f.app.route("/", createCloudV2WorkerRoutes({ store: f.store, runtimeSha256: "a".repeat(64), promptOutbox: true,
      localCommands: { requests: f.requests, signals: f.signals },
      config: async () => { throw new Error("unused fixture config"); }, githubToken: async () => { throw new Error("unused fixture credential"); } }));
    const mac = await f.register();
    await f.submit(f.prompt(), mac.headers);
    const token = await f.store.rotateWorkerToken(f.workspaceId), boot = randomUUID();
    await f.store.acceptWorkerHello(token, boot);
    await pool.query("UPDATE cloud_v2_workspaces SET local_command_boot_ids=ARRAY[$2::uuid] WHERE id=$1", [f.workspaceId, boot]);
    // A worker that offers paired computers (device-commands-v1) unless a test names an older one.
    const worker = (suffix = "", method = "GET", body?: unknown, features = "local-commands-v1,device-commands-v1") =>
      f.call(`/v2/cloud/worker/local-commands${suffix}`, method, body, { authorization: `Bearer ${token}`, "x-zeros-worker-boot": boot, "x-zeros-worker-features": features });
    return { mac, worker };
  }

  /** A machine of `user` with its command registration, over a fresh challenge. */
  async function machine(user: AuthedUser = f.owner, name = "Build box", platform: "linux" | "win32" | "darwin" = "linux") {
    const shell = platform === "win32" ? "powershell" : "posix";
    const key = machineKey();
    const machineId = await f.machines.create(user, { publicKey: key.publicKey, name, platform, shell, hardwareHash: null });
    const register = async () => {
      const { challenge } = await (await f.call(`/v1/cloud-v2/machines/${machineId}/challenge`, "POST", {}, as(user))).json() as { challenge: string };
      const requestId = randomUUID();
      const reply = await f.call(`/v1/cloud-v2/machines/${machineId}/registration`, "PUT", { requestId, name, platform, shell,
        signature: signed(key, { action: "register", userId: user.id, machineId, sessionId: user.authentication.sessionId, requestId, name,
          platform, shell, challenge }) }, as(user));
      expect(reply.status).toBe(200);
      return (await reply.json() as { device: Binding; presence: { presenceRequired: boolean } });
    };
    const first = await register();
    return { key, machineId, register, ...first };
  }
  const link = (machineId: string, user: AuthedUser = f.owner, workspaceId = f.workspaceId) => pool.query(
    "INSERT INTO cloud_v2_machine_links(workspace_id,user_id,machine_id) VALUES($1,$2,$3)", [workspaceId, user.id, machineId]);
  const beat = (user: AuthedUser, device: Binding) => f.call(`/v1/cloud-v2/devices/${device.deviceId}/heartbeat`, "POST", {}, headers(user, device));
  const onDevice = (user: AuthedUser, device: Binding, id: string, action = "", body?: unknown) =>
    f.call(`/v1/cloud-v2/devices/${device.deviceId}/requests/${id}${action ? `/${action}` : ""}`, action ? "POST" : "GET", body, headers(user, device));
  const claimBody = (user: AuthedUser, key: Key, machineId: string, device: Binding, requestId: string, decision: "approve" | "deny" = "approve") =>
    ({ decision, signature: signed(key, { action: "claim", userId: user.id, machineId, sessionId: user.authentication.sessionId,
      deviceId: device.deviceId, registrationId: device.registrationId, instanceId: device.instanceId, requestId, decision }) });
  const input = (target: Record<string, string>) => ({ requestId: randomUUID(), chatId: "chat", executionId: "native-execution",
    input: { command: "printf fixture", ...target } });

  it.each(["linux", "darwin", "win32"] as const)("claims a linked %s command once with the machine's own key", async platform => {
    const { worker } = await setup(), m = await machine(f.owner, "Build box", platform);
    const { rows } = await pool.query("SELECT platform,shell FROM cloud_v2_device_machines WHERE id=$1", [m.machineId]);
    expect(rows).toEqual([{ platform, shell: platform === "win32" ? "powershell" : "posix" }]);
    // Not linked: not reachable through presence, and not a target.
    expect(m.presence.presenceRequired).toBe(false);
    const unlinked = await worker("", "POST", input({ device: "Build box" }));
    expect(await unlinked.json()).toMatchObject({ state: "terminal", result: { outcome: "mac_not_connected" } });
    await link(m.machineId);
    expect(await (await beat(f.owner, m.device)).json()).toMatchObject({ presenceRequired: true, reachableUntil: expect.any(String) });
    const stream = await localDeviceStream(f, { device: m.device, headers: headers(f.owner, m.device) } as never); streams.push(stream);
    expect(await stream.event("ready")).toMatchObject({ presence: { presenceRequired: true } });

    const call = input({ device: "Build box" }), created = await worker("", "POST", call);
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ state: "pending", mac: "Build box" });
    expect(await stream.event("request")).toMatchObject({ requestId: call.requestId, state: "pending", input: call.input, isDefaultTarget: false });
    expect((await pool.query("SELECT target_kind,target_machine_id FROM local_command_requests WHERE request_id=$1", [call.requestId])).rows)
      .toEqual([{ target_kind: "machine", target_machine_id: m.machineId }]);
    expect((await onDevice(f.owner, m.device, call.requestId, "received")).status).toBe(200);

    // The binding alone (a copied login that learned it) cannot claim: no signature, another key, or another decision.
    expect(await (await onDevice(f.owner, m.device, call.requestId, "claim", { decision: "approve" })).json())
      .toMatchObject({ error: { code: "machine_proof_invalid" } });
    expect((await onDevice(f.owner, m.device, call.requestId, "claim", claimBody(f.owner, machineKey(), m.machineId, m.device, call.requestId))).status).toBe(403);
    expect((await onDevice(f.owner, m.device, call.requestId, "claim",
      { ...claimBody(f.owner, m.key, m.machineId, m.device, call.requestId, "deny"), decision: "approve" })).status).toBe(403);
    const claimed = await onDevice(f.owner, m.device, call.requestId, "claim", claimBody(f.owner, m.key, m.machineId, m.device, call.requestId));
    expect([claimed.status, await claimed.json()]).toEqual([200, expect.objectContaining({ state: "claimed", runDeadline: expect.any(String) })]);
    expect((await onDevice(f.owner, m.device, call.requestId, "claim", claimBody(f.owner, m.key, m.machineId, m.device, call.requestId))).status).toBe(409);

    const result = { outcome: "completed", code: 0, stdout: "fixture", stderr: "" };
    expect((await onDevice(f.owner, m.device, call.requestId, "result", { result })).status).toBe(200);
    expect(await (await worker(`/${call.requestId}`)).json()).toMatchObject({ state: "terminal", mac: "Build box", result: { ...result, mac: "Build box" } });
    // A claim used the link: its 12-hour window starts again.
    expect((await pool.query("SELECT last_used_at>connected_at AS used FROM cloud_v2_machine_links WHERE machine_id=$1", [m.machineId])).rows).toEqual([{ used: true }]);
  });

  it("forgets a command's text a day after it ended and a removed computer 30 days later, and still says how the command ended", async () => {
    const { worker } = await setup(), m = await machine(), kept = await machine(f.owner, "Other box");
    for (const { machineId } of [m, kept]) await link(machineId);
    await beat(f.owner, m.device);
    const stream = await localDeviceStream(f, { device: m.device, headers: headers(f.owner, m.device) } as never); streams.push(stream);
    await stream.event("ready");
    const call = input({ device: "Build box" });
    expect((await worker("", "POST", call)).status).toBe(201);
    await onDevice(f.owner, m.device, call.requestId, "claim", claimBody(f.owner, m.key, m.machineId, m.device, call.requestId));
    expect((await onDevice(f.owner, m.device, call.requestId, "result", { result: { outcome: "completed", code: 0, stdout: "fixture text", stderr: "" } })).status).toBe(200);
    const texts = async () => (await pool.query("SELECT (input_envelope IS NOT NULL) AS input,(result_envelope IS NOT NULL) AS result FROM local_command_requests WHERE request_id=$1", [call.requestId])).rows[0];
    const ended = (hours: number) => pool.query("UPDATE local_command_requests SET terminal_at=now()-make_interval(hours => $2) WHERE request_id=$1", [call.requestId, hours]);
    await ended(23);
    expect(await f.requests.sweep()).toBe(0);
    expect(await texts()).toEqual({ input: true, result: true });
    await ended(25);
    // The regular work finds it due, though nobody asks for this command again.
    expect(await f.requests.nextDue()).toBeLessThanOrEqual(0);
    expect(await f.requests.sweep()).toBe(1);
    expect(await texts()).toEqual({ input: false, result: false });

    expect((await f.call(`/v1/cloud-v2/machines/${m.machineId}`, "DELETE", {}, as(f.owner))).status).toBe(204);
    const removed = (days: number) => pool.query("UPDATE cloud_v2_device_machines SET revoked_at=now()-make_interval(days => $2) WHERE id=$1", [m.machineId, days]);
    const rows = async () => (await pool.query(`SELECT (SELECT count(*) FROM cloud_v2_device_machines)::int AS computers,
      (SELECT count(*) FROM local_command_devices WHERE machine_ref IS NOT NULL)::int AS registrations,(SELECT count(*) FROM cloud_v2_machine_links)::int AS links`)).rows[0];
    const named = async () => (await pool.query("SELECT 1 FROM local_command_requests r WHERE position('Build box' IN r::text)>0")).rowCount;
    await removed(29);
    await purgeRemoved(pool);
    expect(await rows()).toEqual({ computers: 2, registrations: 2, links: 2 });
    expect(await named()).toBe(1);
    await removed(31);
    await purgeRemoved(pool);
    expect(await rows()).toEqual({ computers: 1, registrations: 1, links: 1 });
    expect(await named()).toBe(0);
    expect(await (await worker(`/${call.requestId}`)).json()).toMatchObject({ state: "terminal", mac: null, result: { outcome: "completed" } });
    expect(await (await f.call("/v1/cloud-v2/machines", "GET", undefined, as(f.owner))).json()).toMatchObject({ machines: [{ machineId: kept.machineId }] });
  });

  it("says which paired machines are online, and when each last was, only to a client that asks", async () => {
    await setup();
    const m = await machine();
    const list = async (features = "") => (await (await f.call("/v1/cloud-v2/machines", "GET", undefined,
      { "x-test-actor": f.owner.id, ...(features && { "x-zeros-client-features": features }) })).json() as { machines: Array<Record<string, unknown>> }).machines[0]!;
    expect(await list()).not.toHaveProperty("online");
    expect(await list("machine-presence-v1")).toMatchObject({ machineId: m.machineId, online: false });
    const stream = await localDeviceStream(f, { device: m.device, headers: headers(f.owner, m.device) } as never); streams.push(stream);
    await stream.event("ready");
    expect(await list("other, machine-presence-v1")).toMatchObject({ online: true });
    await pool.query("UPDATE local_command_devices SET online_until=NULL,reachable_until=NULL,presence_process_id=NULL,presence_stream_id=NULL,updated_at=now()+interval '1 hour' WHERE device_id=$1", [m.device.deviceId]);
    const gone = await list("machine-presence-v1");
    expect(gone).toMatchObject({ online: false });
    expect(Date.parse(gone.lastSeenAt as string)).toBeGreaterThan(Date.now() + 3_000_000);
  });

  it("ends a machine's Always allow at its person's press once the machine confirms it, and only while it is online", async () => {
    await setup();
    const m = await machine(), path = `/v1/cloud-v2/machines/${m.machineId}`, app = { "x-test-actor": f.owner.id };
    const list = async (features = "machine-always-allow-v1") => (await (await f.call("/v1/cloud-v2/machines", "GET", undefined,
      { ...app, "x-zeros-client-features": features })).json() as { machines: Array<Record<string, unknown>> }).machines[0]!;
    const says = async (on: boolean) => (await f.call(`${path}/always-allow`, "PUT", { on }, app)).json(), press = async (user = f.owner) =>
      (await f.call(`${path}/ask-each-time`, "POST", {}, { "x-test-actor": user.id })).status;
    expect(await list("machine-presence-v1")).not.toHaveProperty("alwaysAllowed");
    expect([(await list()).alwaysAllowed, await says(true), (await list()).alwaysAllowed]).toEqual([false, { askEachTime: false }, true]);
    expect(await press()).toBe(409);
    expect(await says(true)).toEqual({ askEachTime: false });
    const stream = await localDeviceStream(f, { device: m.device, headers: headers(f.owner, m.device) } as never); streams.push(stream);
    await stream.event("ready");
    expect(await press(f.other)).toBe(404);
    expect(await press()).toBe(204);
    expect(await stream.event("ask-each-time")).toEqual({});
    // Asked, not done: the row still says what the machine does, also after it said "on" again.
    expect([(await list()).alwaysAllowed, await says(true), (await list()).alwaysAllowed]).toEqual([true, { askEachTime: true }, true]);
    expect([await says(false), (await list()).alwaysAllowed, await says(true), (await list()).alwaysAllowed]).toEqual([{ askEachTime: false }, false, { askEachTime: false }, true]);
    await says(false);
    expect(await press()).toBe(204);
    expect(await says(true)).toEqual({ askEachTime: false });
    expect((await f.call(`${path}/always-allow`, "PUT", { on: false }, { "x-test-actor": f.other.id })).status).toBe(404);
  });

  it("connects a paired machine to any workspace of its person at their press: never used there, after the 12 hours, and taken off", async () => {
    const { worker } = await setup();
    // The computer signed in for itself, so the app's sign-in is another one.
    const signIn = async () => {
      const sessionId = `session_${randomUUID()}`;
      await pool.query(`INSERT INTO auth_sessions(provider,provider_session_id,provider_sub,user_id,client_kind,status,provider_session_expires_at)
        VALUES('workos',$1,$2,$3,'desktop','active',now()+interval '90 days')`, [sessionId, f.owner.identity.subject, f.owner.id]);
      return { ...f.owner, authentication: { ...f.owner.authentication, sessionId } };
    };
    const cli = await signIn(), m = await machine(cli), path = `/v1/cloud-v2/workspaces/${f.workspaceId}/machines`;
    const list = async (features = "") => (await (await f.call(path, "GET", undefined,
      { ...as(f.owner), ...(features && { "x-zeros-client-features": features }) })).json() as { machines: Array<Record<string, unknown>> }).machines;
    const connect = async (user: AuthedUser = f.owner, machineId = m.machineId, workspaceId = f.workspaceId) => {
      const reply = await f.call(`/v1/cloud-v2/workspaces/${workspaceId}/machines/${machineId}/connect`, "POST", {}, as(user));
      return [reply.status, await reply.json() as any] as const;
    };
    const lapse = () => pool.query("UPDATE cloud_v2_machine_links SET connected_at=now()-interval '13 hours',last_used_at=now()-interval '13 hours' WHERE machine_id=$1", [m.machineId]);
    const missing = [404, { error: expect.objectContaining({ code: "not_found" }) }];
    expect(await list()).toEqual([]);
    expect(await list("machine-connect-v1")).toEqual([expect.objectContaining({ machineId: m.machineId, connected: false, reachable: false })]);
    // Offline it is refused, so that nothing waits for it to come back.
    expect(await connect()).toEqual([409, { error: expect.objectContaining({ code: "machine_offline" }) }]);
    const stream = await localDeviceStream(f, { device: m.device, headers: headers(cli, m.device) } as never); streams.push(stream);
    expect(await stream.event("ready")).toMatchObject({ presence: { presenceRequired: false } });
    expect(await list("machine-connect-v1")).toEqual([expect.objectContaining({ connected: false, reachable: true })]);

    // Another person, an unknown workspace, and the computer for itself.
    expect(await connect(f.other)).toEqual(missing);
    expect(await connect(f.owner, m.machineId, randomUUID())).toEqual(missing);
    expect(await connect(cli)).toEqual(missing);
    // A teammate sees neither the computer nor a hint that it exists.
    expect((await f.call(path, "GET", undefined, { ...as(f.other), "x-zeros-client-features": "machine-connect-v1" })).status).toBe(404);
    expect((await pool.query("SELECT 1 FROM cloud_v2_machine_links WHERE machine_id=$1", [m.machineId])).rowCount).toBe(0);

    const [status, reply] = await connect();
    expect(status).toBe(200);
    expect(Date.parse(reply.expiresAt)).toBeGreaterThan(Date.now() + 11.9 * 3_600_000);
    // The running computer hears it, and takes commands again.
    expect(await stream.event("presence")).toMatchObject({ presenceRequired: true });
    expect(await list("machine-connect-v1")).toEqual([expect.objectContaining({ connected: true, reachable: true })]);
    expect(await list()).toEqual([expect.not.objectContaining({ connected: expect.anything() })]);
    expect((await list())[0]).toHaveProperty("expiresAt");
    const call = input({ device: "Build box" });
    expect(await (await worker("", "POST", call)).json()).toMatchObject({ state: "pending", mac: "Build box" });
    // Twice, also at once, is one connection.
    expect((await Promise.all([connect(), connect()])).map(([code]) => code)).toEqual([200, 200]);
    expect((await pool.query("SELECT machine_id FROM cloud_v2_machine_links WHERE workspace_id=$1", [f.workspaceId])).rowCount).toBe(1);

    // Twelve idle hours with `zeros connect` still running: it stays online, and a press is enough.
    await lapse();
    expect(await list()).toEqual([]);
    expect(await list("machine-connect-v1")).toEqual([expect.objectContaining({ connected: false, reachable: true })]);
    expect((await connect())[0]).toBe(200);
    expect(await (await worker("", "POST", input({ device: "Build box" }))).json()).toMatchObject({ state: "pending" });
    // Taken off this workspace, it can be connected again.
    expect((await f.call(`${path}/${m.machineId}`, "DELETE", undefined, as(f.owner))).status).toBe(204);
    expect(await list("machine-connect-v1")).toEqual([expect.objectContaining({ connected: false })]);
    expect((await connect())[0]).toBe(200);

    // The computer's sign-in ended.
    await lapse();
    await pool.query("UPDATE auth_sessions SET provider_session_expires_at=now()-interval '1 hour' WHERE provider_session_id=$1", [cli.authentication.sessionId]);
    expect(await connect()).toEqual(missing);
    await pool.query("UPDATE auth_sessions SET provider_session_expires_at=now()+interval '1 day' WHERE provider_session_id=$1", [cli.authentication.sessionId]);
    // Removed from the account: only a new code brings it back.
    expect((await f.call(`/v1/cloud-v2/machines/${m.machineId}`, "DELETE", undefined, as(f.owner))).status).toBe(204);
    expect(await connect()).toEqual(missing);
  });

  it("never names a Mac by `device` or a machine by `mac`, and refuses both at once", async () => {
    const { mac, worker } = await setup(), m = await machine(f.owner, "Fixture Mac");
    await link(m.machineId); await beat(f.owner, m.device);
    // The fixture's Mac is also called "Fixture Mac": each name space reaches only its own kind.
    const byMac = await (await worker("", "POST", input({ mac: "Fixture Mac" }))).json() as { requestId: string; state: string };
    expect(byMac.state).toBe("pending");
    expect((await pool.query("SELECT target_kind,target_device_id FROM local_command_requests WHERE request_id=$1", [byMac.requestId])).rows[0])
      .toMatchObject({ target_kind: "mac", target_device_id: mac.device.deviceId });
    const byDevice = await (await worker("", "POST", input({ device: "Fixture Mac" }))).json() as { requestId: string };
    expect((await pool.query("SELECT target_kind,target_device_id FROM local_command_requests WHERE request_id=$1", [byDevice.requestId])).rows[0])
      .toEqual({ target_kind: "machine", target_device_id: m.device.deviceId });
    expect((await worker("", "POST", input({ mac: "Fixture Mac", device: "Fixture Mac" }))).status).toBe(400);
  });

  it("counts only the person's own live, unrevoked link for presence and fences, and cancels when the link ends", async () => {
    const { worker } = await setup(), m = await machine();
    // Another person's link to the same machine id is no link of the owner's.
    const otherWorkspace = await f.store.createWorkspace({ id: randomUUID(), organizationId: f.organizationId, creatorUserId: f.other.id, name: "Other",
      repository: "example/project", branch: "work", baseBranch: "main", computerBuildId: null });
    await pool.query("ALTER TABLE cloud_v2_machine_links DISABLE TRIGGER ALL");
    try { await pool.query("INSERT INTO cloud_v2_machine_links(workspace_id,user_id,machine_id) VALUES($1,$2,$3)", [otherWorkspace.id, f.other.id, m.machineId]); }
    finally { await pool.query("ALTER TABLE cloud_v2_machine_links ENABLE TRIGGER ALL"); }
    expect(await (await beat(f.owner, m.device)).json()).toMatchObject({ presenceRequired: false });
    // A link older than the 12-hour window does not count either.
    await link(m.machineId);
    await pool.query("UPDATE cloud_v2_machine_links SET connected_at=now()-interval '13 hours',last_used_at=now()-interval '13 hours' WHERE user_id=$1", [f.owner.id]);
    expect(await (await beat(f.owner, m.device)).json()).toMatchObject({ presenceRequired: false });
    await pool.query("UPDATE cloud_v2_machine_links SET last_used_at=now() WHERE user_id=$1", [f.owner.id]);
    expect(await (await beat(f.owner, m.device)).json()).toMatchObject({ presenceRequired: true });

    const call = input({ device: "Build box" });
    expect(await (await worker("", "POST", call)).json()).toMatchObject({ state: "pending" });
    await onDevice(f.owner, m.device, call.requestId, "claim", claimBody(f.owner, m.key, m.machineId, m.device, call.requestId));
    await pool.query("UPDATE cloud_v2_machine_links SET disconnected_at=now() WHERE user_id=$1 AND machine_id=$2", [f.owner.id, m.machineId]);
    expect(await (await worker(`/${call.requestId}`)).json()).toMatchObject({ state: "terminal", result: { outcome: "cancelled" } });
    expect(await (await beat(f.owner, m.device)).json()).toMatchObject({ presenceRequired: false });
    expect(await (await onDevice(f.owner, m.device, call.requestId, "result", { result: { outcome: "completed", code: 0 } })).json())
      .toEqual({ outcome: "cancelled" });
  });

  it("ends a claimed command as interrupted at the machine's restart, and records only whether it may have run", async () => {
    const { worker } = await setup(), m = await machine();
    await link(m.machineId); await beat(f.owner, m.device);
    const started = input({ device: "Build box" }), never = input({ device: "Build box" });
    for (const call of [started, never]) expect((await worker("", "POST", call)).status).toBe(201);
    expect((await onDevice(f.owner, m.device, started.requestId, "claim", claimBody(f.owner, m.key, m.machineId, m.device, started.requestId))).status).toBe(200);
    // The machine restarts: a new instance of the same registration. Its claimed request ended there and then.
    const again = await m.register();
    expect(again.device.registrationId).toBe(m.device.registrationId);
    expect(await (await worker(`/${started.requestId}`)).json()).toMatchObject({ state: "terminal", result: { outcome: "interrupted" } });
    // Its journal said running: it may have run. That word lands once, on the interruption only.
    expect((await onDevice(f.owner, again.device, started.requestId, "result", { result: { outcome: "interrupted", mayHaveRun: true } })).status).toBe(200);
    expect(await (await worker(`/${started.requestId}`)).json()).toMatchObject({ result: { outcome: "interrupted", mayHaveRun: true, mac: "Build box" } });
    expect((await onDevice(f.owner, again.device, started.requestId, "result", { result: { outcome: "interrupted", mayHaveRun: false } })).status).toBe(409);
    // A request it only approved, never claimed, is still pending under the new instance: it never started.
    expect((await onDevice(f.owner, again.device, never.requestId, "result", { result: { outcome: "interrupted", mayHaveRun: false } })).status).toBe(200);
    expect(await (await worker(`/${never.requestId}`)).json()).toMatchObject({ result: { outcome: "interrupted", mayHaveRun: false } });
    expect((await onDevice(f.owner, again.device, never.requestId, "result", { result: { outcome: "completed", code: 0, mayHaveRun: false } })).status).toBe(400);
  });

  it("with device commands off, refuses `device`, a claim signature and mayHaveRun as it always refused unknown fields", async () => {
    const { mac, worker } = await setup(false), m = await machine();
    await link(m.machineId); await beat(f.owner, m.device);
    const refused = await worker("", "POST", input({ device: "Build box" }));
    expect([refused.status, await refused.json()]).toEqual([400, { error: expect.objectContaining({ code: "invalid_request" }) }]);
    const call = input({});
    expect((await worker("", "POST", call)).status).toBe(201);
    const macCall = (action: string, body: unknown) => f.call(`/v1/cloud-v2/devices/${mac.device.deviceId}/requests/${call.requestId}/${action}`, "POST", body, mac.headers);
    expect((await macCall("claim", { decision: "approve", signature: "B".repeat(86) })).status).toBe(400);
    expect((await macCall("claim", { decision: "approve" })).status).toBe(200);
    expect((await macCall("result", { result: { outcome: "interrupted", mayHaveRun: true } })).status).toBe(400);
    expect((await macCall("result", { result: { outcome: "completed", code: 0 } })).status).toBe(200);
  });

  it("tells the waiting worker of a restart together with whether the command may have run, and waits for that only shortly", async () => {
    const { worker } = await setup(), m = await machine();
    await link(m.machineId);
    for (const said of [true, false]) {
      await beat(f.owner, m.device);
      const call = input({ device: "Build box" });
      expect((await worker("", "POST", call)).status).toBe(201);
      expect((await onDevice(f.owner, m.device, call.requestId, "claim", claimBody(f.owner, m.key, m.machineId, m.device, call.requestId))).status).toBe(200);
      const waits = vi.spyOn(f.signals, "wait");
      const answer = worker(`/${call.requestId}?waitMs=20000`).then(async reply => ({ at: performance.now(), body: await reply.json() }));
      await expect.poll(() => waits.mock.calls.length).toBeGreaterThan(0);
      waits.mockRestore();
      const restarted = performance.now();
      Object.assign(m, await m.register());
      if (said) expect((await onDevice(f.owner, m.device, call.requestId, "result", { result: { outcome: "interrupted", mayHaveRun: true } })).status).toBe(200);
      const { at, body } = await answer;
      expect(body).toMatchObject({ state: "terminal", result: { outcome: "interrupted", ...(said ? { mayHaveRun: true } : {}) } });
      expect(at - restarted).toBeLessThan(said ? 2_900 : 6_000);
      if (!said) expect(body.result).not.toHaveProperty("mayHaveRun");
      // Later reads never wait for it.
      expect(await (await worker(`/${call.requestId}`)).json()).toMatchObject({ state: "terminal" });
    }
  });

  it("takes a restarted Mac's word on whether the command may have run, and leaves it out for an older worker", async () => {
    const { mac, worker } = await setup(), started = input({}), never = input({});
    for (const call of [started, never]) expect((await worker("", "POST", call)).status).toBe(201);
    const macCall = (from: typeof mac, id: string, action: string, body: unknown) =>
      f.call(`/v1/cloud-v2/devices/${from.device.deviceId}/requests/${id}/${action}`, "POST", body, from.headers);
    expect((await macCall(mac, started.requestId, "claim", { decision: "approve" })).status).toBe(200);
    const again = await f.register(mac.device.deviceId);
    expect(again.device.registrationId).toBe(mac.device.registrationId);
    expect((await macCall(again, started.requestId, "result", { result: { outcome: "interrupted", mayHaveRun: true } })).status).toBe(200);
    expect((await macCall(again, never.requestId, "result", { result: { outcome: "interrupted", mayHaveRun: false } })).status).toBe(200);
    for (const [call, mayHaveRun] of [[started, true], [never, false]] as const) {
      expect((await (await worker(`/${call.requestId}`)).json() as { result: unknown }).result).toEqual({ outcome: "interrupted", mayHaveRun, mac: "Fixture Mac" });
      for (const [suffix, method, body] of [[`/${call.requestId}`, "GET", undefined], [`/${call.requestId}/cancel`, "POST", {}], ["", "POST", call]] as const)
        expect((await (await worker(suffix, method, body, "local-commands-v1")).json() as { result: unknown }).result).toEqual({ outcome: "interrupted", mac: "Fixture Mac" });
    }
  });

  it("with device commands on, still refuses a signature on a Mac's request", async () => {
    const { mac, worker } = await setup(true);
    const call = input({});
    expect((await worker("", "POST", call)).status).toBe(201);
    const macCall = (action: string, body: unknown) => f.call(`/v1/cloud-v2/devices/${mac.device.deviceId}/requests/${call.requestId}/${action}`, "POST", body, mac.headers);
    expect((await macCall("claim", { decision: "approve", signature: "B".repeat(86) })).status).toBe(400);
    expect((await macCall("claim", { decision: "approve" })).status).toBe(200);
  });

  it("takes `device` only from a worker that offers paired computers", async () => {
    const { worker } = await setup(), m = await machine();
    await link(m.machineId); await beat(f.owner, m.device);
    expect((await worker("", "POST", input({ device: "Build box" }), "local-commands-v1")).status).toBe(400);
    expect((await worker("", "POST", input({ device: "Build box" }), "local-commands-v1,device-commands-v10")).status).toBe(400);
    expect((await worker("", "POST", input({ device: "Build box" }))).status).toBe(201);
    // A Mac request from an older worker is unchanged.
    expect((await worker("", "POST", input({}), "local-commands-v1")).status).toBe(201);
  });

  it("lists the sender's connected Macs and linked machines as targets, and nothing for another person or an invalid sender", async () => {
    const { worker } = await setup(), targets = (chatId = "chat", features?: string) => worker("/targets", "POST", { chatId }, features);
    // The sender's Mac only, before any machine is linked.
    expect(await (await targets()).json()).toEqual({ targets: [{ kind: "mac", name: "Fixture Mac", platform: "darwin", shell: "posix", reachable: expect.any(Boolean), isDefault: true }] });
    const m = await machine(), unlinked = await machine(f.owner, "Spare box");
    await link(m.machineId); await beat(f.owner, m.device); await beat(f.owner, unlinked.device);
    // Another person's machine linked to this workspace is never theirs to list.
    const other = await machine(f.other, "Their box");
    await link(other.machineId, f.other); await beat(f.other, other.device);
    const listed = (await (await targets()).json()) as { targets: { kind: string; name: string }[] };
    expect(listed.targets.filter(target => target.kind === "device")).toEqual([{ kind: "device", name: "Build box", platform: "linux", shell: "posix", reachable: true, isDefault: false }]);
    // A chat whose latest message came from no Zeros app has no sender, so no targets.
    expect(await (await targets("another-chat")).json()).toEqual({ targets: [] });
    // Only a worker that offers paired computers reaches it, and a malformed body is refused.
    expect((await targets("chat", "local-commands-v1")).status).toBe(404);
    expect((await worker("/targets", "POST", { chatId: "chat", extra: 1 })).status).toBe(400);
    // Organization off: none.
    await pool.query("UPDATE organizations SET local_commands_allowed=false WHERE id=(SELECT org_id FROM cloud_v2_workspaces WHERE id=$1)", [f.workspaceId]);
    expect(await (await targets()).json()).toEqual({ targets: [] });
  });

  it("with device commands off, lists Macs only", async () => {
    const { worker } = await setup(false), m = await machine();
    await link(m.machineId); await beat(f.owner, m.device);
    expect(((await (await worker("/targets", "POST", { chatId: "chat" })).json()) as { targets: { kind: string }[] }).targets.map(target => target.kind)).toEqual(["mac"]);
  });

  it("limits target lists per worker and chat with a fixed refusal", async () => {
    const { worker } = await setup(), targets = (chatId: string) => worker("/targets", "POST", { chatId });
    for (let i = 0; i < 20; i++) expect((await targets("chat")).status).toBe(200);
    const refused = await targets("chat");
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ error: { code: "rate_limited", message: "Too many requests — slow down" } });
    // Another chat of the same worker has its own budget.
    expect((await targets("another-chat")).status).toBe(200);
  });
});
