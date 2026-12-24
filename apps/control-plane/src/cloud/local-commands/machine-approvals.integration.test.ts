import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { AuthedUser } from "../../auth.js";
import { createCloudV2WorkerRoutes } from "../worker-routes.js";
import { deviceApprovalInput, deviceApprovalInputMessage, deviceApprovalMessage, deviceMachineProofMessage, type DeviceApproval,
  type DeviceMachineProof } from "./machine-contract.js";
import { AgentHandoverDelivery } from "../../remote-hosts/handover-delivery.js";
import { localCommandsFixture, localDeviceStream, type LocalCommandsFixture } from "./test-fixture.js";

const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
type Key = { privateKey: KeyObject; publicKey: string; keyId: string };
function ed25519(): Key {
  const pair = generateKeyPairSync("ed25519");
  const publicKey = pair.publicKey.export({ format: "der", type: "spki" }).subarray(SPKI_PREFIX.length).toString("base64url");
  return { privateKey: pair.privateKey, publicKey, keyId: createHash("sha256").update(Buffer.from(publicKey, "base64url")).digest("hex") };
}
const signedBy = (key: Key, message: Uint8Array) => sign(null, message, key.privateKey).toString("base64url");
type Binding = { deviceId: string; registrationId: string; instanceId: string };
const digest = (command: string) => createHash("sha256").update(deviceApprovalInputMessage(deviceApprovalInput({ command },
  { platform: "linux", shell: "posix" }))).digest("hex");

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("approving a paired machine's commands from the app (CLOUD_V2_DEVICE_COMMANDS)", () => {
  let pool: pg.Pool, f: LocalCommandsFixture;
  const streams: Array<{ close(): Promise<void> }> = [];
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8, statement_timeout: 4000 }); });
  afterEach(async () => { for (const stream of streams.splice(0)) await stream.close(); await f?.signals.close(); });
  afterAll(() => pool.end());

  const as = (user: AuthedUser) => ({ "x-test-actor": user.id, "x-test-session": user.authentication.sessionId });
  const headers = (user: AuthedUser, device: Binding) => ({ ...as(user), "x-zeros-device-id": device.deviceId,
    "x-zeros-device-registration": device.registrationId, "x-zeros-device-instance": device.instanceId });

  /** The owner's Mac app (an approver, with its key on file), a linked machine and a worker. */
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
    const worker = (suffix = "", method = "GET", body?: unknown) => f.call(`/v2/cloud/worker/local-commands${suffix}`, method, body,
      { authorization: `Bearer ${token}`, "x-zeros-worker-boot": boot, "x-zeros-worker-features": "local-commands-v1,device-commands-v1" });
    const approver = ed25519();
    await pool.query("INSERT INTO cloud_v2_approver_keys(user_id,key_id,public_key,device_id) VALUES($1,$2,$3,$4)",
      [f.owner.id, approver.keyId, approver.publicKey, mac.device.deviceId]);
    const app = { ...mac.headers, "x-test-session": f.owner.authentication.sessionId };
    const key = ed25519(), name = "Build box";
    const machineId = await f.machines.create(f.owner, { publicKey: key.publicKey, name, platform: "linux", shell: "posix", hardwareHash: null });
    const { challenge } = await (await f.call(`/v1/cloud-v2/machines/${machineId}/challenge`, "POST", {}, as(f.owner))).json() as { challenge: string };
    const requestId = randomUUID();
    const registered = await f.call(`/v1/cloud-v2/machines/${machineId}/registration`, "PUT", { requestId, name, platform: "linux", shell: "posix",
      signature: signedBy(key, deviceMachineProofMessage({ action: "register", userId: f.owner.id, machineId, sessionId: f.owner.authentication.sessionId,
        requestId, name, platform: "linux", shell: "posix", challenge } as DeviceMachineProof)) }, as(f.owner));
    const device = (await registered.json() as { device: Binding }).device;
    await pool.query("INSERT INTO cloud_v2_machine_links(workspace_id,user_id,machine_id) VALUES($1,$2,$3)", [f.workspaceId, f.owner.id, machineId]);
    // What a confirmed pairing records: this machine pinned this approver key.
    await pool.query("INSERT INTO cloud_v2_machine_approver_pins(user_id,machine_id,key_id) VALUES($1,$2,$3)", [f.owner.id, machineId, approver.keyId]);
    await f.call(`/v1/cloud-v2/devices/${device.deviceId}/heartbeat`, "POST", {}, headers(f.owner, device));
    const onDevice = (id: string, action = "", body?: unknown) =>
      f.call(`/v1/cloud-v2/devices/${device.deviceId}/requests/${id}${action ? `/${action}` : ""}`, action ? "POST" : "GET", body, headers(f.owner, device));
    const claim = (id: string, approvedVia?: string) => onDevice(id, "claim", { decision: "approve", ...(approvedVia ? { approvedVia } : {}),
      signature: signedBy(key, deviceMachineProofMessage({ action: "claim", userId: f.owner.id, machineId, sessionId: f.owner.authentication.sessionId,
        deviceId: device.deviceId, registrationId: device.registrationId, instanceId: device.instanceId, requestId: id, decision: "approve" })) });
    const command = async (text = "printf fixture") => {
      const call = { requestId: randomUUID(), chatId: "chat", executionId: "native-execution", input: { command: text, device: name } };
      expect(await (await worker("", "POST", call)).json()).toMatchObject({ state: "pending" });
      return call.requestId;
    };
    const statement = (id: string, deviceChallenge: string, over: Partial<DeviceApproval> = {}, signer = approver) => {
      const approval: DeviceApproval = { decision: "approve", userId: f.owner.id, machineId, requestId: id, workspaceId: f.workspaceId, chatId: "chat",
        inputDigest: digest("printf fixture"), challenge: deviceChallenge, issuedAt: new Date().toISOString(), ...over };
      return { decision: approval.decision, issuedAt: approval.issuedAt, approverKeyId: signer.keyId, signature: signedBy(signer, deviceApprovalMessage(approval)) };
    };
    const decide = (id: string, body: unknown, from: Record<string, string> = app) =>
      f.call(`/v1/cloud-v2/workspaces/${f.workspaceId}/device-approvals/${id}`, "POST", body, from);
    return { mac, app, approver, machineId, device, onDevice, claim, command, statement, decide, worker };
  }
  const challenge = () => randomBytes(32).toString("base64url");
  const stored = async (requestId: string) => (await pool.query(`SELECT device_challenge,approval_decision,approval_key_id,approval_issued_at,
    approved_via FROM local_command_requests WHERE request_id=$1`, [requestId])).rows[0];

  it("lists a received request to the person's app, stores the first statement it checked, and delivers it on the machine's notice", async () => {
    const s = await setup();
    const stream = await localDeviceStream(f, { device: s.device, headers: headers(f.owner, s.device) } as never); streams.push(stream);
    await stream.event("ready");
    const id = await s.command();
    expect(await stream.event("request")).toMatchObject({ requestId: id, state: "pending" });
    // Nothing to approve until the machine named its challenge.
    expect(await (await f.call("/v1/cloud-v2/device-approvals", "GET", undefined, s.app)).json()).toEqual({ approvals: [] });
    const nonce = challenge();
    expect((await s.onDevice(id, "received", { challenge: nonce })).status).toBe(200);
    const listed = await (await f.call("/v1/cloud-v2/device-approvals", "GET", undefined, s.app)).json() as { approvals: unknown[] };
    expect(listed.approvals).toEqual([{ requestId: id, workspace: expect.objectContaining({ id: f.workspaceId }), chat: { id: "chat", title: expect.any(String) },
      input: { command: "printf fixture", device: "Build box" }, machine: { id: s.machineId, name: "Build box", platform: "linux", shell: "posix" },
      challenge: nonce, createdAt: expect.any(String), approvalDeadline: expect.any(String) }]);

    const body = s.statement(id, nonce);
    expect((await s.decide(id, body)).status).toBe(200);
    expect(await stream.event("request")).toMatchObject({ requestId: id, state: "pending", approval: body });
    // The same statement again is a replay; any other is refused, and the first stays.
    expect((await s.decide(id, body)).status).toBe(200);
    expect(await (await s.decide(id, s.statement(id, nonce, { decision: "deny" }))).json()).toMatchObject({ error: { code: "approval_decided" } });
    expect(await stored(id)).toMatchObject({ device_challenge: nonce, approval_decision: "approve", approval_key_id: s.approver.keyId, approval_issued_at: body.issuedAt });
    expect(await (await f.call("/v1/cloud-v2/device-approvals", "GET", undefined, s.app)).json()).toEqual({ approvals: [] });
    // The machine decides; who did is shown.
    expect((await s.claim(id, "app")).status).toBe(200);
    expect(await stored(id)).toMatchObject({ approved_via: "app" });
  });

  it("refuses statements that are not the app's own, valid and current, and stores none", async () => {
    const s = await setup(), id = await s.command(), nonce = challenge();
    expect(await (await s.decide(id, s.statement(id, nonce))).json()).toMatchObject({ error: { code: "approval_not_ready" } });
    await s.onDevice(id, "received", { challenge: nonce });
    const code = async (body: unknown, from?: Record<string, string>) => ((await (await s.decide(id, body, from)).json()) as { error: { code: string } }).error.code;
    // An unknown key, a signature over another command, challenge, request or decision, and a time outside the request.
    expect(await code(s.statement(id, nonce, {}, ed25519()))).toBe("approver_proof_invalid");
    expect(await code(s.statement(id, nonce, { inputDigest: digest("rm -rf ~") }))).toBe("approver_proof_invalid");
    expect(await code(s.statement(id, nonce, { challenge: challenge() }))).toBe("approver_proof_invalid");
    expect(await code(s.statement(id, nonce, { requestId: randomUUID() }))).toBe("approver_proof_invalid");
    expect(await code({ ...s.statement(id, nonce, { decision: "deny" }), decision: "approve" })).toBe("approver_proof_invalid");
    expect(await code(s.statement(id, nonce, { issuedAt: new Date(Date.now() - 3_600_000).toISOString() }))).toBe("approval_out_of_time");
    expect(await code(s.statement(id, nonce, { issuedAt: new Date(Date.now() + 3_600_000).toISOString() }))).toBe("approval_out_of_time");
    // The key belongs to the app's own registration: another registration of the person cannot use it.
    const other = await f.register();
    expect(await code(s.statement(id, nonce), { ...other.headers, "x-test-session": f.owner.authentication.sessionId })).toBe("approver_proof_invalid");
    // A machine is never an approver.
    expect(await code(s.statement(id, nonce), headers(f.owner, s.device))).toBe("approver_not_an_app");
    // A revoked key no longer approves.
    expect((await f.call(`/v1/cloud-v2/device-approvers/${s.approver.keyId}`, "DELETE", undefined, s.app)).status).toBe(204);
    expect(await code(s.statement(id, nonce))).toBe("approver_proof_invalid");
    expect(await stored(id)).toMatchObject({ approval_decision: null, approval_key_id: null });
    // Another person's app, or a Mac's request, is not found.
    const theirs = await f.register(randomUUID(), f.other);
    expect((await s.decide(id, s.statement(id, nonce), { ...theirs.headers, "x-test-session": f.other.authentication.sessionId })).status).toBe(404);
  });

  it("takes a machine's challenge once, never on a Mac's request, and keeps it across a repeated received", async () => {
    const s = await setup(), id = await s.command(), nonce = challenge();
    expect((await s.onDevice(id, "received", { challenge: nonce })).status).toBe(200);
    expect((await s.onDevice(id, "received", { challenge: nonce })).status).toBe(200);
    expect(await (await s.onDevice(id, "received", { challenge: challenge() })).json()).toMatchObject({ error: { code: "device_challenge_set" } });
    expect((await s.onDevice(id, "received")).status).toBe(200);
    expect(await stored(id)).toMatchObject({ device_challenge: nonce });
    const mac = { requestId: randomUUID(), chatId: "chat", executionId: "native-execution", input: { command: "printf mac" } };
    expect(await (await s.worker("", "POST", mac)).json()).toMatchObject({ state: "pending" });
    const onMac = (body?: unknown) => f.call(`/v1/cloud-v2/devices/${s.mac.device.deviceId}/requests/${mac.requestId}/received`, "POST", body, s.app);
    expect((await onMac({ challenge: nonce })).status).toBe(400);
    expect((await onMac()).status).toBe(200);
    // approvedVia is a machine's claim field only.
    expect((await f.call(`/v1/cloud-v2/devices/${s.mac.device.deviceId}/requests/${mac.requestId}/claim`, "POST",
      { decision: "approve", approvedVia: "app" }, s.app)).status).toBe(400);
  });

  it("tells the machine which approver keys were revoked, under its own login only", async () => {
    const s = await setup();
    const read = (user = f.owner) => f.call(`/v1/cloud-v2/machines/${s.machineId}/approver-revocations`, "GET", undefined, as(user));
    expect(await (await read()).json()).toEqual({ revoked: [] });
    expect((await f.call(`/v1/cloud-v2/device-approvers/${s.approver.keyId}`, "DELETE", undefined, as(f.other))).status).toBe(404);
    expect((await f.call(`/v1/cloud-v2/device-approvers/not-a-key`, "DELETE", undefined, s.app)).status).toBe(404);
    expect((await f.call(`/v1/cloud-v2/device-approvers/${s.approver.keyId}`, "DELETE", undefined, s.app)).status).toBe(204);
    expect((await f.call(`/v1/cloud-v2/device-approvers/${s.approver.keyId}`, "DELETE", undefined, s.app)).status).toBe(204);
    expect(await (await read()).json()).toEqual({ revoked: [s.approver.keyId] });
    // Only the caller's own live machine, under the login it is bound to.
    expect((await read(f.other)).status).toBe(404);
    const sessionId = `session_${randomUUID()}`;
    await pool.query(`INSERT INTO auth_sessions(provider,provider_session_id,provider_sub,user_id,client_kind,status,provider_session_expires_at)
      VALUES('workos',$1,$2,$3,'desktop','active',now()+interval '90 days')`, [sessionId, f.owner.identity.subject, f.owner.id]);
    expect(await (await f.call(`/v1/cloud-v2/machines/${s.machineId}/approver-revocations`, "GET", undefined,
      { "x-test-actor": f.owner.id, "x-test-session": sessionId })).json()).toMatchObject({ error: { code: "machine_session_changed" } });
    expect((await f.call(`/v1/cloud-v2/machines/${randomUUID()}/approver-revocations`, "GET", undefined, as(f.owner))).status).toBe(404);
    // A revoked machine gets the refusal its other routes give.
    expect((await f.call(`/v1/cloud-v2/machines/${s.machineId}`, "DELETE", undefined, as(f.owner))).status).toBe(204);
    const [revocations, challenge] = await Promise.all([read(), f.call(`/v1/cloud-v2/machines/${s.machineId}/challenge`, "POST", {}, as(f.owner))]);
    expect([revocations.status, await revocations.json()]).toEqual([challenge.status, await challenge.json()]);
    expect(revocations.status).toBe(404);
  });

  it("lists the revoked keys this machine pinned, however many other keys the person revoked since", async () => {
    const s = await setup();
    const read = async () => (await (await f.call(`/v1/cloud-v2/machines/${s.machineId}/approver-revocations`, "GET", undefined, as(f.owner))).json()) as { revoked: string[] };
    // The pinned key is revoked first, then 64 keys this machine never pinned, each later.
    await pool.query("UPDATE cloud_v2_approver_keys SET revoked_at=now()-interval '2 hours' WHERE user_id=$1 AND key_id=$2", [f.owner.id, s.approver.keyId]);
    const others = Array.from({ length: 64 }, () => ed25519());
    for (const [index, other] of others.entries()) await pool.query(`INSERT INTO cloud_v2_approver_keys(user_id,key_id,public_key,device_id,revoked_at)
      VALUES($1,$2,$3,$4,now()-interval '1 hour'+$5*interval '1 second')`, [f.owner.id, other.keyId, other.publicKey, s.mac.device.deviceId, index]);
    expect(await read()).toEqual({ revoked: [s.approver.keyId] });
    // A pinned key another machine holds, or one revoked for another machine only, is not this machine's.
    const elsewhere = await f.machines.create(f.owner, { publicKey: ed25519().publicKey, name: "Other box", platform: "linux", shell: "posix", hardwareHash: null });
    await pool.query("INSERT INTO cloud_v2_machine_approver_pins(user_id,machine_id,key_id) VALUES($1,$2,$3)", [f.owner.id, elsewhere, others[0]!.keyId]);
    expect(await read()).toEqual({ revoked: [s.approver.keyId] });
    // A pinned key whose row is gone (its app install was deleted) reads as revoked: nothing can verify it any more.
    const live = ed25519();
    await pool.query("INSERT INTO cloud_v2_approver_keys(user_id,key_id,public_key,device_id) VALUES($1,$2,$3,$4)", [f.owner.id, live.keyId, live.publicKey, s.mac.device.deviceId]);
    await pool.query("INSERT INTO cloud_v2_machine_approver_pins(user_id,machine_id,key_id) VALUES($1,$2,$3)", [f.owner.id, s.machineId, live.keyId]);
    expect(await read()).toEqual({ revoked: [s.approver.keyId] });
    await pool.query("DELETE FROM cloud_v2_approver_keys WHERE user_id=$1 AND key_id=$2", [f.owner.id, live.keyId]);
    expect((await read()).revoked.sort()).toEqual([s.approver.keyId, live.keyId].sort());
  });

  it("asks only the apps whose key the machine pinned, and another app's answer blocks nothing", async () => {
    const s = await setup(), id = await s.command(), nonce = challenge();
    await s.onDevice(id, "received", { challenge: nonce });
    // The person's second Mac: signed in, with a key of its own, but never part of pairing this machine.
    const second = await f.register(), secondKey = ed25519(), other = { ...second.headers, "x-test-session": f.owner.authentication.sessionId };
    await pool.query("INSERT INTO cloud_v2_approver_keys(user_id,key_id,public_key,device_id) VALUES($1,$2,$3,$4)",
      [f.owner.id, secondKey.keyId, secondKey.publicKey, second.device.deviceId]);
    const listed = async (from: Record<string, string>) => ((await (await f.call("/v1/cloud-v2/device-approvals", "GET", undefined, from)).json()) as
      { approvals: Array<{ requestId: string }> }).approvals.map(view => view.requestId);
    expect.soft(await listed(other)).toEqual([]);
    expect.soft((await s.decide(id, s.statement(id, nonce, {}, secondKey), other)).status).toBe(403);
    expect.soft(await stored(id)).toMatchObject({ approval_decision: null });
    // Asked for by name, it learns where the command waits and nothing it would run.
    const named = { ...other, "x-zeros-client-features": "approvals-elsewhere-v1" };
    const reply = await (await f.call("/v1/cloud-v2/device-approvals", "GET", undefined, named)).text();
    expect.soft(JSON.parse(reply)).toEqual({ approvals: [], elsewhere: [{ requestId: id, workspaceId: f.workspaceId, chatId: "chat", machine: { id: s.machineId, name: "Build box" }, approvalDeadline: expect.any(String) }] });
    expect.soft(reply).not.toContain("printf");
    expect.soft(await (await f.call("/v1/cloud-v2/device-approvals", "GET", undefined, { ...s.app, "x-zeros-client-features": "approvals-elsewhere-v1" })).json()).toMatchObject({ approvals: [{ requestId: id }], elsewhere: [] });
    // Never another person's.
    const theirs = await f.register(randomUUID(), f.other);
    expect.soft(await (await f.call("/v1/cloud-v2/device-approvals", "GET", undefined, { ...theirs.headers, "x-test-session": f.other.authentication.sessionId, "x-zeros-client-features": "approvals-elsewhere-v1" })).json()).toEqual({ approvals: [], elsewhere: [] });
    // The first Mac can still answer.
    expect.soft(await listed(s.app)).toEqual([id]);
    expect.soft((await s.decide(id, s.statement(id, nonce))).status).toBe(200);
  });

  it("tells the person's apps when a command waits, and when it no longer does", async () => {
    const s = await setup();
    const open = async (device: unknown, from: Record<string, string>) => {
      const stream = await localDeviceStream(f, { device, headers: from } as never); streams.push(stream);
      await stream.event("ready");
      return stream;
    };
    const list = async (from: Record<string, string>) => ((await (await f.call("/v1/cloud-v2/device-approvals", "GET", undefined, from)).json()) as
      { approvals: Array<{ requestId: string }> }).approvals.map(view => view.requestId);
    const second = await f.register(), secondApp = { ...second.headers, "x-test-session": f.owner.authentication.sessionId };
    const theirs = await f.register(randomUUID(), f.other), stranger = { ...theirs.headers, "x-test-session": f.other.authentication.sessionId };
    const app = await open(s.mac.device, s.app), beside = await open(second.device, secondApp), other = await open(theirs.device, stranger);
    const waiting = async (id: string) => { await s.onDevice(id, "received", { challenge: challenge() }); for (const each of [app, beside]) expect(await each.event("approvals")).toEqual({}); expect(await list(s.app)).toEqual([id]); };
    const gone = async () => { for (const each of [app, beside]) expect(await each.event("approvals")).toEqual({}); expect(await list(s.app)).toEqual([]); };
    const ended = (id: string) => pool.query("UPDATE local_command_requests SET phase='terminal',outcome='cancelled',terminal_at=clock_timestamp(),reserved_output_bytes=0 WHERE request_id=$1", [id]);
    // Decided in the app, at the terminal, and ended before anybody did.
    const first = await s.command();
    await waiting(first);
    await s.decide(first, s.statement(first, (await stored(first)).device_challenge));
    await gone();
    await s.claim(first, "app");
    await ended(first);
    const next = await s.command();
    await waiting(next);
    await s.claim(next, "terminal");
    await gone();
    await ended(next);
    const last = await s.command();
    await waiting(last);
    await ended(last);
    await gone();
    // An app that opens its stream while one waits is told at once; another person's never is.
    await s.onDevice(await s.command(), "received", { challenge: challenge() });
    expect(await (await open(s.mac.device, s.app)).event("approvals")).toEqual({});
    const heard = other.event("approvals").then(() => "told", () => "never");
    await other.close();
    expect(await heard).toBe("never");
  });

  it("tells the person's apps, and nobody else's, whenever a question about handed-over work opens, changes or closes", async () => {
    const s = await setup(false), delivery = new AgentHandoverDelivery(pool, { currentKeyVersion: 1, keys: {} }, { open: () => { throw new Error("unused fixture signals"); } });
    f.devices.alsoWaiting = (tx, userId) => delivery.waiting(tx, userId);
    const computer = randomUUID(), work = randomUUID(), theirs = await f.register(randomUUID(), f.other);
    const open = async (device: unknown, from: Record<string, string>) => {
      const stream = await localDeviceStream(f, { device, headers: from } as never); streams.push(stream);
      await stream.event("ready");
      return stream;
    };
    const app = await open(s.mac.device, s.app), other = await open(theirs.device, { ...theirs.headers, "x-test-session": f.other.authentication.sessionId });
    await pool.query("INSERT INTO remote_machines(id,owner_user_id,host_id,profile_id,host_key,name,offline_history) VALUES($1,$2,$3,$4,$5,'Studio','allowed')", [computer, f.owner.id, randomUUID(), randomUUID(), challenge()]);
    await pool.query("INSERT INTO agent_handovers(id,user_id,workspace_id,chat_id,machine_id,input_sha256,deadline) VALUES($1,$2,$3,'chat',$4,$5,clock_timestamp()+interval '30 minutes')", [work, f.owner.id, f.workspaceId, computer, randomBytes(32)]);
    const changes: [string, unknown[]][] = [
      ["state='asking',challenge=$2", [challenge()]], ["answer='{}'", []], ["answer=NULL,refused_answers='[{}]'", []], ["challenge=$2,refused_answers='[]'", [challenge()]],
      ["state='running',challenge=NULL", []],
    ];
    for (const [change, values] of changes) {
      await pool.query(`UPDATE agent_handovers SET ${change} WHERE id=$1`, [work, ...values]);
      expect(await app.event("approvals")).toEqual({});
    }
    await pool.query("UPDATE agent_handovers SET state='asking',challenge=$2 WHERE id=$1", [work, challenge()]);
    expect(await app.event("approvals")).toEqual({});
    expect(await (await open(s.mac.device, s.app)).event("approvals")).toEqual({});
    const heard = other.event("approvals").then(() => "told", () => "never");
    await other.close();
    expect(await heard).toBe("never");
  });

  it("off, has no approval routes and takes no challenge, exactly as before", async () => {
    const s = await setup(false);
    expect((await f.call("/v1/cloud-v2/device-approvals", "GET", undefined, s.app)).status).toBe(404);
    expect((await f.call(`/v1/cloud-v2/machines/${s.machineId}/approver-revocations`, "GET", undefined, as(f.owner))).status).toBe(404);
    const mac = { requestId: randomUUID(), chatId: "chat", executionId: "native-execution", input: { command: "printf mac" } };
    expect(await (await s.worker("", "POST", mac)).json()).toMatchObject({ state: "pending" });
    expect((await f.call(`/v1/cloud-v2/devices/${s.mac.device.deviceId}/requests/${mac.requestId}/received`, "POST", { challenge: challenge() }, s.app)).status).toBe(400);
  });
});
