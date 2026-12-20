import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AuthedUser } from "../../auth.js";
import { createCloudV2WorkerRoutes } from "../worker-routes.js";
import { deviceMachineProofMessage, type DeviceMachineProof } from "./machine-contract.js";
import { localCommandsFixture, localDeviceStream, type LocalCommandsFixture } from "./test-fixture.js";

const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
type Key = { privateKey: KeyObject; publicKey: string };
function machineKey(): Key {
  const pair = generateKeyPairSync("ed25519");
  const der = pair.publicKey.export({ format: "der", type: "spki" });
  return { privateKey: pair.privateKey, publicKey: der.subarray(SPKI_PREFIX.length).toString("base64url") };
}
const signed = (key: Key, proof: DeviceMachineProof) => sign(null, deviceMachineProofMessage(proof), key.privateKey).toString("base64url");
const expectedDeviceId = (userId: string, machineId: string) => {
  const hex = createHash("sha256").update(JSON.stringify(["zeros.machine-commands.v1", userId, machineId])).digest("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), "4" + hex.slice(13, 16), "8" + hex.slice(17, 20), hex.slice(20, 32)].join("-");
};

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("paired machine identity", () => {
  let pool: pg.Pool, f: LocalCommandsFixture, key: Key, machineId: string;
  const streams: Awaited<ReturnType<typeof localDeviceStream>>[] = [];
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8, statement_timeout: 4000 }); });
  beforeEach(async () => {
    f = await localCommandsFixture(pool);
    key = machineKey();
    machineId = await f.machines.create(f.owner, { publicKey: key.publicKey, name: "Build box", platform: "linux", shell: "posix", hardwareHash: null });
  });
  afterEach(async () => { for (const stream of streams.splice(0)) await stream.close(); await f?.signals.close(); });
  afterAll(() => pool.end());

  /** Another login of the owner on the same machine (`zeros login` again): its own desktop-client session. */
  const logins: AuthedUser[] = [];
  async function secondLogin(): Promise<AuthedUser> {
    const sessionId = `session_${randomUUID()}`;
    await pool.query(`INSERT INTO auth_sessions(provider,provider_session_id,provider_sub,user_id,client_kind,status,provider_session_expires_at)
      VALUES('workos',$1,$2,$3,'desktop','active',now()+interval '90 days')`, [sessionId, f.owner.identity.subject, f.owner.id]);
    const login = { ...f.owner, authentication: { ...f.owner.authentication, sessionId } };
    logins.push(login);
    return login;
  }
  const as = (user: AuthedUser) => ({ "x-test-actor": user.id, "x-test-session": user.authentication.sessionId });
  /** The machine's current registration challenge, asked by whichever of the owner's logins the machine is bound to. */
  async function challenge(machine = machineId): Promise<string> {
    for (const login of [f.owner, ...logins]) {
      const reply = await f.call(`/v1/cloud-v2/machines/${machine}/challenge`, "POST", {}, as(login));
      if (reply.status === 200) return (await reply.json() as { challenge: string }).challenge;
    }
    return "c".repeat(43);
  }
  type Fields = { requestId?: string; name?: string; platform?: string; shell?: string; sessionId?: string; machine?: string; challenge?: string };
  /** A registration request over a fresh challenge unless one is given; `sessionId` is the login the proof names, by
   * default the sender's own. */
  const bodyWith = async (user: AuthedUser, signer: Key, fields: Fields = {}) => {
    const { requestId = randomUUID(), name = "Build box", platform = "linux", shell = "posix" } = fields;
    const value = fields.challenge ?? await challenge(fields.machine ?? machineId);
    return { requestId, name, platform, shell, signature: signed(signer, { action: "register", userId: user.id, machineId: fields.machine ?? machineId,
      sessionId: fields.sessionId ?? user.authentication.sessionId, requestId, name, platform, shell, challenge: value }) };
  };
  const body = (user: AuthedUser, signer = key, requestId = randomUUID(), name = "Build box") => bodyWith(user, signer, { requestId, name });
  const register = async (user: AuthedUser, input: object | Promise<object> = body(user), machine = machineId) =>
    f.call(`/v1/cloud-v2/machines/${machine}/registration`, "PUT", await input, as(user));
  const headers = (user: AuthedUser, device: { deviceId: string; registrationId: string; instanceId: string }) => ({ ...as(user),
    "x-zeros-device-id": device.deviceId, "x-zeros-device-registration": device.registrationId, "x-zeros-device-instance": device.instanceId });

  it("registers a paired machine for commands only with its own key, under one device id per machine", async () => {
    const input = await body(f.owner), first = await register(f.owner, input);
    expect(first.status).toBe(200);
    const reply = await first.json() as { machineId: string; device: { deviceId: string; registrationId: string; instanceId: string; name: string } };
    expect(reply).toMatchObject({ machineId, device: { deviceId: expectedDeviceId(f.owner.id, machineId), name: "Build box" } });
    // The same request replays; a new one keeps the registration and replaces the instance.
    expect(await (await register(f.owner, input)).json()).toMatchObject({ device: reply.device });
    expect((await (await register(f.owner)).json() as typeof reply).device.registrationId).toBe(reply.device.registrationId);
    // A signed-in bearer without the key, or with another machine's key, proves nothing.
    const tampered = await body(f.owner);
    expect(await (await register(f.owner, { ...tampered, signature: tampered.signature.replace(/^./, c => c === "A" ? "B" : "A") })).json())
      .toMatchObject({ error: { code: "machine_proof_invalid" } });
    expect((await register(f.owner, body(f.owner, machineKey()))).status).toBe(403);
    // A proof names its fields: another name than the one signed is refused.
    expect((await register(f.owner, { ...await body(f.owner), name: "Renamed" })).status).toBe(403);
    expect((await register(f.other, body(f.other))).status).toBe(404);
  });

  it("keeps the machine across a new login, moved only by a proof from the login it is bound to", async () => {
    const old = await (await register(f.owner)).json() as { device: { deviceId: string; registrationId: string; instanceId: string } };
    const next = await secondLogin();
    expect(await (await register(next, body(next))).json()).toMatchObject({ error: { code: "machine_session_changed" } });
    const move = (from: string, signer = key, requestId = randomUUID()) => f.call(`/v1/cloud-v2/machines/${machineId}/session`, "POST",
      { requestId, from, signature: signed(signer, { action: "session", userId: f.owner.id, machineId, from, sessionId: next.authentication.sessionId, requestId }) }, as(next));
    expect((await move(f.owner.authentication.sessionId, machineKey())).status).toBe(403);
    expect((await move("session_somewhere_else")).status).toBe(403);
    const moved = await move(f.owner.authentication.sessionId);
    expect(moved.status).toBe(200);
    expect(await moved.json()).toMatchObject({ machine: { machineId, current: true } });
    // The previous login's registration ended with the move; the new login registers the same device id.
    expect((await f.call(`/v1/cloud-v2/devices/${old.device.deviceId}/heartbeat`, "POST", {}, headers(f.owner, old.device))).status).toBe(409);
    const renewed = await (await register(next, body(next))).json() as typeof old;
    expect(renewed.device.deviceId).toBe(old.device.deviceId);
    expect((await f.call(`/v1/cloud-v2/devices/${renewed.device.deviceId}/heartbeat`, "POST", {}, headers(next, renewed.device))).status).toBe(200);
    // The old login cannot take it back, and its old registration proof is spent.
    expect(await (await register(f.owner)).json()).toMatchObject({ error: { code: "machine_session_changed" } });
    const listed = await (await f.call("/v1/cloud-v2/machines", "GET", undefined, as(f.owner))).json() as { machines: Array<{ machineId: string; current: boolean }> };
    expect(listed.machines).toEqual([expect.objectContaining({ machineId, current: false, name: "Build box", platform: "linux", shell: "posix" })]);
  });

  it("never lists a machine as a Mac, connects it as one, or lets the Mac route take its device id", async () => {
    const mac = await f.register();
    const machine = await (await register(f.owner)).json() as { device: { deviceId: string; registrationId: string; instanceId: string } };
    const macs = await (await f.call(`/v1/cloud-v2/workspaces/${f.workspaceId}/macs`, "GET", undefined, as(f.owner))).json() as { macs: Array<{ deviceId: string }> };
    expect(macs.macs.map(row => row.deviceId)).toEqual([mac.device.deviceId]);
    expect((await f.call(`/v1/cloud-v2/workspaces/${f.workspaceId}/macs/${machine.device.deviceId}/connect`, "POST", {}, headers(f.owner, machine.device))).status).toBe(409);
    const hijack = await f.call(`/v1/cloud-v2/devices/${machine.device.deviceId}`, "PUT",
      { requestId: randomUUID(), name: "Fixture Mac", capabilities: ["local-commands-v1"] }, as(f.owner));
    expect(hijack.status).toBe(409);
    expect((await f.call(`/v1/cloud-v2/devices/${machine.device.deviceId}/heartbeat`, "POST", {}, headers(f.owner, machine.device))).status).toBe(200);
  });

  it("never resolves `mac` to a machine, even one a stale row links to the workspace", async () => {
    f.app.route("/", createCloudV2WorkerRoutes({ store: f.store, runtimeSha256: "a".repeat(64), promptOutbox: true,
      localCommands: { requests: f.requests, signals: f.signals },
      config: async () => { throw new Error("unused fixture config"); }, githubToken: async () => { throw new Error("unused fixture credential"); } }));
    const mac = await f.register();
    await f.submit(f.prompt(), mac.headers);
    const machine = await (await register(f.owner)).json() as { device: { deviceId: string; registrationId: string } };
    await pool.query(`INSERT INTO cloud_v2_connected_macs(workspace_id,user_id,device_id,registration_id) VALUES($1,$2,$3,$4)`,
      [f.workspaceId, f.owner.id, machine.device.deviceId, machine.device.registrationId]);
    await pool.query("UPDATE local_command_devices SET reachable_until=now()+interval '1 minute' WHERE device_id=$1", [machine.device.deviceId]);
    const token = await f.store.rotateWorkerToken(f.workspaceId), boot = randomUUID();
    await f.store.acceptWorkerHello(token, boot);
    await pool.query("UPDATE cloud_v2_workspaces SET local_command_boot_ids=ARRAY[$2::uuid] WHERE id=$1", [f.workspaceId, boot]);
    const created = await f.call("/v2/cloud/worker/local-commands", "POST",
      { requestId: randomUUID(), chatId: "chat", executionId: "native-execution", input: { command: "printf fixture", mac: "Build box" } },
      { authorization: `Bearer ${token}`, "x-zeros-worker-boot": boot, "x-zeros-worker-features": "local-commands-v1" });
    expect(await created.json()).toMatchObject({ state: "terminal", result: { outcome: "mac_not_connected" } });
  });

  it("opens the device stream for a machine registration and ends it when the owner revokes the machine", async () => {
    const machine = await (await register(f.owner)).json() as { device: { deviceId: string; registrationId: string; instanceId: string } };
    const stream = await localDeviceStream(f, { device: machine.device, headers: headers(f.owner, machine.device) } as never); streams.push(stream);
    expect(await stream.event("ready")).toMatchObject({ deviceId: machine.device.deviceId, presence: { presenceRequired: false } });
    expect((await f.call(`/v1/cloud-v2/machines/${machineId}`, "DELETE", undefined, as(f.owner))).status).toBe(204);
    expect(await stream.event("revoked")).toMatchObject({ code: "device_registration_changed" });
    expect((await f.call(`/v1/cloud-v2/devices/${machine.device.deviceId}/heartbeat`, "POST", {}, headers(f.owner, machine.device))).status).toBe(409);
    expect(await (await f.call("/v1/cloud-v2/machines", "GET", undefined, as(f.owner))).json()).toEqual({ machines: [] });
    expect((await register(f.owner)).status).toBe(404);
  });

  it("keeps the paired platform and shell through fresh registration challenges", async () => {
    const first = await (await register(f.owner)).json() as { device: { deviceId: string; instanceId: string } };
    for (const changed of [{ platform: "win32", shell: "powershell" }, { shell: "powershell" }]) {
      const reply = await register(f.owner, bodyWith(f.owner, key, changed));
      expect(reply.status).toBe(409);
    }
    const original = (await pool.query("SELECT instance_id FROM local_command_devices WHERE user_id=$1 AND device_id=$2",
      [f.owner.id, first.device.deviceId])).rows[0];
    expect(original.instance_id).toBe(first.device.instanceId);
  });

  it("renews after login expiry without reopening the machine's expired command window", async () => {
    const old = await (await register(f.owner)).json() as { device: { deviceId: string; registrationId: string; instanceId: string } };
    const from = f.owner.authentication.sessionId;
    await pool.query(`INSERT INTO cloud_v2_machine_links(workspace_id,user_id,machine_id,connected_at,last_used_at)
      VALUES($1,$2,$3,now()-interval '13 hours',now()-interval '13 hours')`, [f.workspaceId, f.owner.id, machineId]);
    await pool.query("UPDATE auth_sessions SET provider_session_expires_at=now()-interval '1 second' WHERE user_id=$1 AND provider_session_id=$2",
      [f.owner.id, from]);
    const next = await secondLogin();
    const requestId = randomUUID();
    const move = () => f.call(`/v1/cloud-v2/machines/${machineId}/session`, "POST", { requestId, from,
      signature: signed(key, { action: "session", userId: f.owner.id, machineId, from, sessionId: next.authentication.sessionId, requestId }) }, as(next));
    expect((await move()).status).toBe(200);
    expect((await move()).status).toBe(200);
    const registered = await register(next);
    expect(registered.status).toBe(200);
    expect(await registered.json()).toMatchObject({
      device: { deviceId: old.device.deviceId, registrationId: expect.not.stringMatching(old.device.registrationId) },
      presence: { presenceRequired: false },
    });
    expect((await pool.query(`SELECT greatest(connected_at,last_used_at) < now()-interval '12 hours' AS expired
      FROM cloud_v2_machine_links WHERE workspace_id=$1 AND user_id=$2 AND machine_id=$3`,
    [f.workspaceId, f.owner.id, machineId])).rows).toEqual([{ expired: true }]);
  });

  it("replays a registration request only with the fields it first named", async () => {
    const requestId = randomUUID(), value = await challenge(), first = await (await register(f.owner, bodyWith(f.owner, key, { requestId, challenge: value })))
      .json() as { device: object };
    expect(await (await register(f.owner, bodyWith(f.owner, key, { requestId, challenge: value }))).json()).toMatchObject({ device: first.device });
    for (const changed of [{ name: "Renamed" }, { platform: "win32" }, { shell: "powershell" }]) {
      const reply = await register(f.owner, bodyWith(f.owner, key, { requestId, challenge: value, ...changed }));
      expect([changed, reply.status, await reply.json()]).toEqual([changed, 409, { error: expect.objectContaining({ code: "device_registration_conflict" }) }]);
    }
  });

  it("registers only over this server's current challenge, so a copied login cannot replay a registration to learn its binding", async () => {
    // Nothing to sign before a challenge was issued.
    const none = await register(f.owner, bodyWith(f.owner, key, { challenge: "c".repeat(43) }));
    expect([none.status, await none.json()]).toEqual([409, { error: expect.objectContaining({ code: "machine_challenge_required" }) }]);
    // A login without the key gets a challenge but cannot sign it.
    expect((await register(f.owner, bodyWith(f.owner, machineKey()))).status).toBe(403);
    const value = await challenge(), captured = await bodyWith(f.owner, key, { challenge: value });
    expect((await register(f.owner, captured)).status).toBe(200);
    // One challenge, one registration request.
    const second = await register(f.owner, bodyWith(f.owner, key, { challenge: value }));
    expect([second.status, await second.json()]).toEqual([409, { error: expect.objectContaining({ code: "machine_challenge_required" }) }]);
    // The captured request replays only until the next challenge (a lost reply); after it, its proof names a challenge
    // that is gone, and the binding is never returned again.
    expect((await register(f.owner, captured)).status).toBe(200);
    await challenge();
    const replayed = await register(f.owner, captured);
    expect([replayed.status, await replayed.json()]).toEqual([403, { error: expect.objectContaining({ code: "machine_proof_invalid" }) }]);
    // An expired challenge signs nothing.
    const late = await challenge();
    await pool.query("UPDATE cloud_v2_device_machines SET registration_challenge_expires_at=now()-interval '1 second' WHERE id=$1", [machineId]);
    expect((await register(f.owner, bodyWith(f.owner, key, { challenge: late }))).status).toBe(409);
    // Only the login the machine is bound to is given a challenge.
    const next = await secondLogin();
    expect(await (await f.call(`/v1/cloud-v2/machines/${machineId}/challenge`, "POST", {}, as(next))).json())
      .toMatchObject({ error: { code: "machine_session_changed" } });
    expect((await f.call(`/v1/cloud-v2/machines/${machineId}/challenge`, "POST", {}, { "x-test-actor": f.other.id })).status).toBe(404);
  });

  it("counts a machine registration once toward the device cap, and refuses one at the cap", async () => {
    for (let index = 0; index < 19; index++) await f.register();
    expect((await register(f.owner)).status).toBe(200);
    // Its own row is not counted twice: a new request of the same machine still fits.
    expect((await register(f.owner)).status).toBe(200);
    const twentieth = await f.call(`/v1/cloud-v2/devices/${randomUUID()}`, "PUT",
      { requestId: randomUUID(), name: "Fixture Mac", capabilities: ["local-commands-v1"] }, as(f.owner));
    expect([twentieth.status, await twentieth.json()]).toEqual([429, { error: expect.objectContaining({ code: "local_commands_limited" }) }]);
    const secondKey = machineKey(), second = await f.machines.create(f.owner, { publicKey: secondKey.publicKey, name: "Build box", platform: "linux",
      shell: "posix", hardwareHash: null });
    const refused = await register(f.owner, bodyWith(f.owner, secondKey, { machine: second }), second);
    expect([refused.status, await refused.json()]).toEqual([429, { error: expect.objectContaining({ code: "local_commands_limited" }) }]);
  });

  it("refuses a proof made for another login of the same person as invalid, not as a session change", async () => {
    const next = await secondLogin();
    const forOwner = bodyWith(next, key, { sessionId: f.owner.authentication.sessionId });
    expect(await (await register(next, forOwner)).json()).toMatchObject({ error: { code: "machine_proof_invalid" } });
    // The bound login cannot use a proof made for the other login either.
    expect(await (await register(f.owner, bodyWith(f.owner, key, { sessionId: next.authentication.sessionId }))).json())
      .toMatchObject({ error: { code: "machine_proof_invalid" } });
  });

  it("ends the previous login's registration and its workspace links when the machine moves", async () => {
    const old = await (await register(f.owner)).json() as { device: { deviceId: string; registrationId: string } };
    await pool.query(`INSERT INTO cloud_v2_connected_macs(workspace_id,user_id,device_id,registration_id,syncing,sync_wanted) VALUES($1,$2,$3,$4,true,true)`,
      [f.workspaceId, f.owner.id, old.device.deviceId, old.device.registrationId]);
    const next = await secondLogin(), requestId = randomUUID(), from = f.owner.authentication.sessionId;
    expect((await f.call(`/v1/cloud-v2/machines/${machineId}/session`, "POST", { requestId, from,
      signature: signed(key, { action: "session", userId: f.owner.id, machineId, from, sessionId: next.authentication.sessionId, requestId }) }, as(next))).status).toBe(200);
    const device = (await pool.query("SELECT revoked_at,provider_session_id FROM local_command_devices WHERE user_id=$1 AND device_id=$2",
      [f.owner.id, old.device.deviceId])).rows[0];
    expect(device).toMatchObject({ revoked_at: expect.any(Date), provider_session_id: from });
    expect((await pool.query("SELECT disconnected_at,syncing,sync_wanted FROM cloud_v2_connected_macs WHERE user_id=$1 AND device_id=$2",
      [f.owner.id, old.device.deviceId])).rows).toEqual([{ disconnected_at: expect.any(Date), syncing: false, sync_wanted: false }]);
  });

  it("answers 404 to a revoked machine's registration and move, and revokes only once", async () => {
    await register(f.owner);
    expect((await f.call(`/v1/cloud-v2/machines/${machineId}`, "DELETE", undefined, as(f.owner))).status).toBe(204);
    expect((await f.call(`/v1/cloud-v2/machines/${machineId}`, "DELETE", undefined, as(f.owner))).status).toBe(204);
    expect(await (await register(f.owner)).json()).toMatchObject({ error: { code: "not_found" } });
    const next = await secondLogin(), requestId = randomUUID(), from = f.owner.authentication.sessionId;
    const moved = await f.call(`/v1/cloud-v2/machines/${machineId}/session`, "POST", { requestId, from,
      signature: signed(key, { action: "session", userId: f.owner.id, machineId, from, sessionId: next.authentication.sessionId, requestId }) }, as(next));
    expect([moved.status, await moved.json()]).toEqual([404, { error: expect.objectContaining({ code: "not_found" }) }]);
    // Another person's machine id is not found either, and cannot be revoked.
    expect((await f.call(`/v1/cloud-v2/machines/${machineId}`, "DELETE", undefined, { "x-test-actor": f.other.id })).status).toBe(404);
  });
});
