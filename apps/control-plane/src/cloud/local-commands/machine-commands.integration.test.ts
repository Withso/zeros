import { generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { AuthedUser } from "../../auth.js";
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

  it("with device commands on, still refuses a signature or mayHaveRun on a Mac's request", async () => {
    const { mac, worker } = await setup(true);
    const call = input({});
    expect((await worker("", "POST", call)).status).toBe(201);
    const macCall = (action: string, body: unknown) => f.call(`/v1/cloud-v2/devices/${mac.device.deviceId}/requests/${call.requestId}/${action}`, "POST", body, mac.headers);
    expect((await macCall("claim", { decision: "approve", signature: "B".repeat(86) })).status).toBe(400);
    expect((await macCall("claim", { decision: "approve" })).status).toBe(200);
    expect((await macCall("result", { result: { outcome: "interrupted", mayHaveRun: true } })).status).toBe(400);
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
