import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AuthedUser } from "../../auth.js";
import { deviceApproverProofMessage, deviceMachineProofMessage, devicePairingCommitmentMessage, normalizeDevicePairingCode, type DeviceApproverProof,
  type DeviceMachineProof } from "./machine-contract.js";
import { DEVICE_PAIRING_ERASE_AT } from "./pairings.js";
import { localCommandsFixture, type LocalCommandsFixture } from "./test-fixture.js";

const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
type Key = { privateKey: KeyObject; publicKey: string };
const keyId = (key: Key) => createHash("sha256").update(Buffer.from(key.publicKey, "base64url")).digest("hex");
function newKey(): Key {
  const pair = generateKeyPairSync("ed25519");
  return { privateKey: pair.privateKey, publicKey: pair.publicKey.export({ format: "der", type: "spki" }).subarray(SPKI_PREFIX.length).toString("base64url") };
}
const machineSigned = (key: Key, proof: DeviceMachineProof) => sign(null, deviceMachineProofMessage(proof), key.privateKey).toString("base64url");
const approverSigned = (key: Key, proof: DeviceApproverProof) => sign(null, deviceApproverProofMessage(proof), key.privateKey).toString("base64url");
const code = (error: string) => ({ error: expect.objectContaining({ code: error }) });
const newNonce = () => randomBytes(32).toString("base64url");
const commitment = (approverKey: string, nonce: string) => createHash("sha256").update(devicePairingCommitmentMessage(approverKey, nonce)).digest("hex");

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("pairing a device from a Cloud chat", () => {
  let pool: pg.Pool, f: LocalCommandsFixture, app: Awaited<ReturnType<LocalCommandsFixture["register"]>>, approver: Key, machine: Key, cli: AuthedUser;
  let address = 0;
  let protocol: Record<string, any>;
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8, statement_timeout: 4000 });
    const root = new URL(process.env.CLOUD_API_TEST_PROTOCOL_ROOT ?? "../../../../../packages/protocol/src/", import.meta.url);
    protocol = await import(new URL("device-commands.ts", root).href);
  });
  /** A reply the clients will parse with the protocol's strict schemas. */
  const wire = <T>(schema: string, value: T): T => { expect(protocol[schema].safeParse(value)).toMatchObject({ success: true }); return value; };
  beforeEach(async () => {
    f = await localCommandsFixture(pool);
    app = await f.register();
    approver = newKey(); machine = newKey();
    // The CLI is another desktop-client login of the same person.
    const sessionId = `session_${randomUUID()}`;
    await pool.query(`INSERT INTO auth_sessions(provider,provider_session_id,provider_sub,user_id,client_kind,status,provider_session_expires_at)
      VALUES('workos',$1,$2,$3,'desktop','active',now()+interval '90 days')`, [sessionId, f.owner.identity.subject, f.owner.id]);
    cli = { ...f.owner, authentication: { ...f.owner.authentication, sessionId } };
  });
  afterEach(async () => { await f?.signals.close(); });
  afterAll(() => pool.end());

  // Each call comes from its own address, so the per-address redeem limit is exercised only where a test means it.
  const as = (user: AuthedUser, ip = `198.51.100.${++address % 250}`) => ({ "x-test-actor": user.id, "x-test-session": user.authentication.sessionId, "x-real-ip": ip });
  const pairings = () => `/v1/cloud-v2/workspaces/${f.workspaceId}/device-pairings`;
  /** Each pairing's two nonces, as its app and device hold them. */
  const nonces = new Map<string, { approver: string; machine: string }>();
  let lastApproverNonce = "";
  async function issue(chatId = "chat", key = approver, user = f.owner) {
    lastApproverNonce = newNonce();
    const approverCommitment = commitment(key.publicKey, lastApproverNonce);
    const signature = approverSigned(key, { action: "issue", userId: user.id, sessionId: user.authentication.sessionId, deviceId: app.device.deviceId,
      workspaceId: f.workspaceId, chatId, approverKey: key.publicKey, approverCommitment });
    return f.call(pairings(), "POST", { chatId, approverKey: key.publicKey, approverCommitment, signature }, { ...app.headers, ...as(user) });
  }
  async function issued(chatId = "chat") {
    const response = await issue(chatId);
    expect(response.status).toBe(201);
    const reply = await response.json() as { pairingId: string; code: string; expiresAt: string };
    nonces.set(reply.pairingId, { approver: lastApproverNonce, machine: newNonce() });
    return reply;
  }
  const machineNonce = (pairingId: string, nonce = nonces.get(pairingId)!.machine, user = cli) =>
    f.call(`/v1/cloud-v2/device-pairings/${pairingId}/nonce`, "POST", { nonce }, as(user));
  const reveal = (pairingId: string, nonce = nonces.get(pairingId)!.approver) =>
    f.call(`${pairings()}/${pairingId}/nonce`, "POST", { nonce }, { ...app.headers, ...as(f.owner) });
  /** The device's nonce, then the app's reveal, in the only order the routes take. */
  async function exchange(pairingId: string) {
    expect((await machineNonce(pairingId)).status).toBe(200);
    expect((await reveal(pairingId)).status).toBe(200);
  }
  function redeemBody(value: string, user = cli, key = machine, fields: { requestId?: string; name?: string; machineId?: string | null; platform?: string; shell?: string } = {}) {
    const { requestId = randomUUID(), name = "Build box", machineId = null, platform = "linux", shell = "posix" } = fields;
    const body = { code: value, requestId, machineKey: key.publicKey, name, platform, shell, hardwareHash: null, machineId };
    return { ...body, signature: machineSigned(key, { action: "redeem", userId: user.id, sessionId: user.authentication.sessionId,
      code: normalizeDevicePairingCode(value)!, requestId, machineKey: key.publicKey, name, platform, shell, hardwareHash: null, machineId }) };
  }
  const redeem = (body: object, user = cli, ip?: string) => f.call("/v1/cloud-v2/device-pairings/redeem", "POST", body, as(user, ip));
  const deviceConfirm = (pairingId: string, key = machine, approverKey = approver.publicKey, user = cli) => f.call(`/v1/cloud-v2/device-pairings/${pairingId}/confirm`, "POST",
    { signature: machineSigned(key, { action: "confirm", userId: user.id, pairingId, sessionId: user.authentication.sessionId, approverKey,
      approverNonce: nonces.get(pairingId)!.approver, machineNonce: nonces.get(pairingId)!.machine }) }, as(user));
  const appConfirm = (pairingId: string, key = approver, machineKey = machine.publicKey, chatId = "chat") => f.call(`${pairings()}/${pairingId}/confirm`, "POST",
    { signature: approverSigned(key, { action: "confirm", userId: f.owner.id, pairingId, workspaceId: f.workspaceId, chatId, machineKey,
      approverNonce: nonces.get(pairingId)!.approver, machineNonce: nonces.get(pairingId)!.machine }) },
    { ...app.headers, ...as(f.owner) });
  const appView = async (pairingId: string) => (await f.call(`${pairings()}/${pairingId}`, "GET", undefined, as(f.owner))).json() as Promise<any>;
  const deviceView = async (pairingId: string, user = cli) => (await f.call(`/v1/cloud-v2/device-pairings/${pairingId}`, "GET", undefined, as(user))).json() as Promise<any>;
  const links = async () => (await pool.query("SELECT machine_id,disconnected_at FROM cloud_v2_machine_links WHERE workspace_id=$1", [f.workspaceId])).rows;
  const pins = async () => (await pool.query("SELECT machine_id,key_id FROM cloud_v2_machine_approver_pins WHERE user_id=$1 ORDER BY pinned_at", [f.owner.id])).rows;

  it("issues a one-time code that only its own person can redeem, once", async () => {
    const pairing = await issued();
    expect(pairing.code).toMatch(/^zc-[a-z2-9]{5}(-[a-z2-9]{5}){3}-[a-z2-9]{6}$/);
    expect(new Date(pairing.expiresAt).getTime() - Date.now()).toBeGreaterThan(9 * 60_000);
    expect(new Date(pairing.expiresAt).getTime() - Date.now()).toBeLessThanOrEqual(10 * 60_000);
    // Only a digest is kept.
    expect(JSON.stringify((await pool.query("SELECT * FROM cloud_v2_device_pairings")).rows)).not.toContain(normalizeDevicePairingCode(pairing.code));
    // Another person learns nothing and does not use it up.
    const stranger = await f.call("/v1/cloud-v2/device-pairings/redeem", "POST", redeemBody(pairing.code, f.other), { "x-test-actor": f.other.id, "x-real-ip": "198.51.100.251" });
    expect([stranger.status, await stranger.json()]).toEqual([404, code("not_found")]);
    // Typed in another case and grouping, it is the same code.
    const body = redeemBody(pairing.code.toUpperCase().replace(/-/g, " "));
    const redeemed = await redeem(body);
    expect(redeemed.status).toBe(200);
    const reply = await redeemed.json();
    expect(reply).toMatchObject({ pairingId: pairing.pairingId, state: "redeemed", workspace: { id: f.workspaceId, name: "w-1" }, chatId: "chat",
      approverKey: approver.publicKey, deviceConfirmed: false, appSignature: null, machineId: null });
    // The same request replays; any other redeem finds it used, and another person still finds nothing.
    expect(await (await redeem(body)).json()).toEqual(reply);
    expect(await (await redeem(redeemBody(pairing.code))).json()).toEqual(code("pairing_used"));
    expect(await (await redeem(redeemBody(pairing.code, cli, newKey()))).json()).toEqual(code("pairing_used"));
    expect((await f.call("/v1/cloud-v2/device-pairings/redeem", "POST", redeemBody(pairing.code, f.other), { "x-test-actor": f.other.id, "x-real-ip": "198.51.100.252" })).status).toBe(404);
    // Only the login that redeemed it reads it as the device.
    expect(await deviceView(pairing.pairingId, f.owner)).toEqual(code("not_found"));
  });

  it("names the workspace as the app does: its number, and its title once it has one", async () => {
    const pairing = await issued(); await redeem(redeemBody(pairing.code));
    expect((await deviceView(pairing.pairingId)).workspace.name).toBe("w-1");
    await pool.query("UPDATE cloud_v2_workspaces SET title='Fix export' WHERE id=$1", [f.workspaceId]);
    expect((await deviceView(pairing.pairingId)).workspace.name).toBe("w-1 · Fix export");
  });

  it("stops a code 10 minutes after it was issued", async () => {
    const pairing = await issued();
    await pool.query("UPDATE cloud_v2_device_pairings SET created_at=created_at-interval '11 minutes',expires_at=expires_at-interval '11 minutes' WHERE id=$1", [pairing.pairingId]);
    expect(await (await redeem(redeemBody(pairing.code))).json()).toEqual(code("not_found"));
    expect(await appView(pairing.pairingId)).toMatchObject({ state: "expired" });
    // The table itself refuses a longer life.
    await expect(pool.query("UPDATE cloud_v2_device_pairings SET expires_at=created_at+interval '11 minutes' WHERE id=$1", [pairing.pairingId])).rejects.toThrow();
  });

  it("replaces the pending code of a chat with a new one, and holds at most three at once", async () => {
    const first = await issued(), second = await issued();
    expect(await appView(first.pairingId)).toMatchObject({ state: "cancelled" });
    expect(await (await redeem(redeemBody(first.code))).json()).toEqual(code("not_found"));
    expect((await redeem(redeemBody(second.code))).status).toBe(200);
    await issued("chat-2"); await issued("chat-3");
    expect(await (await issue("chat-4")).json()).toEqual(code("device_pairing_limited"));
  });

  it("refuses a redeem without proof of the key it brings, and ends the code after five", async () => {
    const pairing = await issued();
    const forged = { ...redeemBody(pairing.code), machineKey: newKey().publicKey };
    for (let attempt = 0; attempt < 4; attempt++) expect(await (await redeem(forged)).json()).toEqual(code("machine_proof_invalid"));
    // A proof made for another login is no proof either.
    expect(await (await redeem(redeemBody(pairing.code, f.owner), cli)).json()).toEqual(code("machine_proof_invalid"));
    expect(await appView(pairing.pairingId)).toMatchObject({ state: "cancelled" });
    expect(await (await redeem(redeemBody(pairing.code))).json()).toEqual(code("not_found"));
  });

  it("limits redeems per address and per person", async () => {
    const pairing = await issued(), body = redeemBody("zc-" + "a".repeat(26));
    for (let attempt = 0; attempt < 10; attempt++) expect((await redeem(body, cli, "203.0.113.9")).status).toBe(404);
    expect((await redeem(body, cli, "203.0.113.9")).status).toBe(429);
    expect((await redeem(redeemBody(pairing.code), cli, "203.0.113.10")).status).toBe(429);
  });

  it("links the machine only after both sides confirmed what they compared", async () => {
    const pairing = wire("DevicePairingIssueReplySchema", await issued());
    wire("DevicePairingDeviceViewSchema", await (await redeem(redeemBody(pairing.code))).json());
    expect(await appView(pairing.pairingId)).toMatchObject({ state: "redeemed", machine: { key: machine.publicKey, name: "Build box", platform: "linux",
      shell: "posix", hardwareHash: null }, machineNonce: null, approverNonce: null, deviceConfirmed: false, appConfirmed: false, machineId: null });
    // Neither side confirms before both nonces are in.
    expect(await (await deviceConfirm(pairing.pairingId)).json()).toEqual(code("pairing_nonce_early"));
    await exchange(pairing.pairingId);
    // Each side signs what it was shown: a confirmation over another key is refused.
    expect(await (await deviceConfirm(pairing.pairingId, machine, newKey().publicKey)).json()).toEqual(code("machine_proof_invalid"));
    expect(await (await appConfirm(pairing.pairingId, approver, newKey().publicKey)).json()).toEqual(code("approver_proof_invalid"));
    expect(await (await appConfirm(pairing.pairingId, newKey())).json()).toEqual(code("approver_proof_invalid"));
    expect((await deviceConfirm(pairing.pairingId)).status).toBe(200);
    expect(await links()).toEqual([]);
    expect(await deviceView(pairing.pairingId)).toMatchObject({ state: "redeemed", deviceConfirmed: true, machineId: null, appSignature: null });
    const confirmed = await appConfirm(pairing.pairingId);
    expect(confirmed.status).toBe(200);
    const view = wire("DevicePairingAppViewSchema", await appView(pairing.pairingId));
    expect(view).toMatchObject({ state: "confirmed", deviceConfirmed: true, appConfirmed: true, machineId: expect.any(String) });
    expect(await links()).toEqual([{ machine_id: view.machineId, disconnected_at: null }]);
    // The machine pinned the approver key, recorded so its revocations can be listed for this machine.
    expect(await pins()).toEqual([{ machine_id: view.machineId, key_id: keyId(approver) }]);
    // The device reads the app's signature to verify before it pins the approver key, and its machine id.
    const device = wire("DevicePairingDeviceViewSchema", await deviceView(pairing.pairingId));
    expect(device).toMatchObject({ state: "confirmed", machineId: view.machineId, appSignature: expect.any(String) });
    // The machine is bound to the login that redeemed, and registers for commands under it.
    const requestId = randomUUID();
    const { challenge } = await (await f.call(`/v1/cloud-v2/machines/${view.machineId}/challenge`, "POST", {}, as(cli))).json() as { challenge: string };
    const registration = await f.call(`/v1/cloud-v2/machines/${view.machineId}/registration`, "PUT", { requestId, name: "Build box", platform: "linux", shell: "posix",
      signature: machineSigned(machine, { action: "register", userId: cli.id, machineId: view.machineId, sessionId: cli.authentication.sessionId, requestId,
        name: "Build box", platform: "linux", shell: "posix", challenge }) }, as(cli));
    expect(registration.status).toBe(200);
    // Confirming again changes nothing; revoking the machine closes its link.
    expect((await appConfirm(pairing.pairingId)).status).toBe(200);
    expect((await f.call(`/v1/cloud-v2/machines/${view.machineId}`, "DELETE", undefined, as(f.owner))).status).toBe(204);
    expect(await links()).toEqual([{ machine_id: view.machineId, disconnected_at: expect.any(Date) }]);
  });

  it("adds a workspace to an already paired machine under its own identity", async () => {
    const first = await issued();
    await redeem(redeemBody(first.code)); await exchange(first.pairingId); await deviceConfirm(first.pairingId); await appConfirm(first.pairingId);
    const machineId = (await appView(first.pairingId)).machineId as string;
    const second = await issued("chat-2");
    // Another key cannot claim the machine.
    expect(await (await redeem(redeemBody(second.code, cli, newKey(), { machineId }))).json()).toEqual(code("machine_proof_invalid"));
    expect((await redeem(redeemBody(second.code, cli, machine, { machineId, platform: "win32", shell: "powershell" }))).status).toBe(409);
    expect((await redeem(redeemBody(second.code, cli, machine, { machineId }))).status).toBe(200);
    await exchange(second.pairingId); await deviceConfirm(second.pairingId); await appConfirm(second.pairingId, approver, machine.publicKey, "chat-2");
    expect(await appView(second.pairingId)).toMatchObject({ state: "confirmed", machineId });
    expect((await pool.query("SELECT count(*)::int AS count FROM cloud_v2_device_machines WHERE user_id=$1", [f.owner.id])).rows[0].count).toBe(1);
    // One pin for the one key, and it outlives the pairings, which are erased a day after they end.
    await pool.query("UPDATE cloud_v2_device_pairings SET ended_at=ended_at-interval '25 hours' WHERE user_id=$1", [f.owner.id]);
    expect(await f.pairings.sweep()).toBe(2);
    expect(await pins()).toEqual([{ machine_id: machineId, key_id: keyId(approver) }]);
  });

  it("needs both confirmations within the 10 minutes, and either side can cancel", async () => {
    const late = await issued();
    await redeem(redeemBody(late.code)); await exchange(late.pairingId); await deviceConfirm(late.pairingId);
    await pool.query("UPDATE cloud_v2_device_pairings SET created_at=created_at-interval '11 minutes',expires_at=expires_at-interval '11 minutes' WHERE id=$1", [late.pairingId]);
    expect(await (await appConfirm(late.pairingId)).json()).toEqual(code("pairing_expired"));
    expect(await links()).toEqual([]);
    const byApp = await issued("chat-2");
    await redeem(redeemBody(byApp.code));
    expect((await f.call(`${pairings()}/${byApp.pairingId}`, "DELETE", undefined, as(f.owner))).status).toBe(204);
    expect(await (await deviceConfirm(byApp.pairingId)).json()).toEqual(code("pairing_cancelled"));
    const byDevice = await issued("chat-3");
    await redeem(redeemBody(byDevice.code));
    expect((await f.call(`/v1/cloud-v2/device-pairings/${byDevice.pairingId}`, "DELETE", undefined, as(cli))).status).toBe(204);
    expect(await (await appConfirm(byDevice.pairingId, approver, machine.publicKey, "chat-3")).json()).toEqual(code("pairing_cancelled"));
  });

  it("takes the approver key only with proof, from the app's own registration", async () => {
    const forged = await f.call(pairings(), "POST", { chatId: "chat", approverKey: newKey().publicKey,
      signature: approverSigned(approver, { action: "issue", userId: f.owner.id, sessionId: f.owner.authentication.sessionId, deviceId: app.device.deviceId,
        workspaceId: f.workspaceId, chatId: "chat", approverKey: approver.publicKey, approverCommitment: "0".repeat(64) }), approverCommitment: "0".repeat(64) },
    { ...app.headers, ...as(f.owner) });
    expect(await forged.json()).toEqual(code("approver_proof_invalid"));
    // A proof over another commitment is no proof of this one.
    const nonce = newNonce();
    const swapped = await f.call(pairings(), "POST", { chatId: "chat", approverKey: approver.publicKey, approverCommitment: commitment(approver.publicKey, newNonce()),
      signature: approverSigned(approver, { action: "issue", userId: f.owner.id, sessionId: f.owner.authentication.sessionId, deviceId: app.device.deviceId,
        workspaceId: f.workspaceId, chatId: "chat", approverKey: approver.publicKey, approverCommitment: commitment(approver.publicKey, nonce) }) },
    { ...app.headers, ...as(f.owner) });
    expect(await swapped.json()).toEqual(code("approver_proof_invalid"));
    // Without the app's registration there is no approver.
    expect((await f.call(pairings(), "POST", { chatId: "chat", approverKey: approver.publicKey, approverCommitment: "0".repeat(64), signature: "A".repeat(86) },
      as(f.owner))).status).toBe(400);
    // Another person's workspace is not found.
    const other = await f.register(randomUUID(), f.other);
    const stranger = await f.call(pairings(), "POST", { chatId: "chat", approverKey: approver.publicKey,
      approverCommitment: "0".repeat(64),
      signature: approverSigned(approver, { action: "issue", userId: f.other.id, sessionId: f.other.authentication.sessionId, deviceId: other.device.deviceId,
        workspaceId: f.workspaceId, chatId: "chat", approverKey: approver.publicKey, approverCommitment: "0".repeat(64) }) },
    { ...other.headers, "x-real-ip": "198.51.100.253" });
    expect(stranger.status).toBe(404);
  });

  it("takes each nonce once, in order: the device's after redeem, then only the app's committed one", async () => {
    const pairing = await issued();
    const { approver: na, machine: nm } = nonces.get(pairing.pairingId)!;
    // Before redeem the device has no pairing to send to, and the app cannot reveal first.
    expect(await (await machineNonce(pairing.pairingId)).json()).toEqual(code("not_found"));
    expect(await (await reveal(pairing.pairingId)).json()).toEqual(code("pairing_not_redeemed"));
    const redeemed = wire("DevicePairingDeviceViewSchema", await (await redeem(redeemBody(pairing.code))).json());
    // The device holds the commitment before it sends its nonce.
    expect(redeemed).toMatchObject({ approverCommitment: commitment(approver.publicKey, na), machineNonce: null, approverNonce: null });
    expect(await (await reveal(pairing.pairingId)).json()).toEqual(code("pairing_nonce_early"));
    // Another login of the person is not the device.
    expect(await (await machineNonce(pairing.pairingId, nm, f.owner)).json()).toEqual(code("not_found"));
    expect((await machineNonce(pairing.pairingId)).status).toBe(200);
    // A second nonce, even the same one, is refused, and the first stays.
    expect(await (await machineNonce(pairing.pairingId, newNonce())).json()).toEqual(code("pairing_nonce_set"));
    expect(await (await machineNonce(pairing.pairingId)).json()).toEqual(code("pairing_nonce_set"));
    expect(await appView(pairing.pairingId)).toMatchObject({ machineNonce: nm, approverNonce: null });
    // The app reveals only the nonce it committed to, once.
    expect(await (await reveal(pairing.pairingId, newNonce())).json()).toEqual(code("approver_commitment_invalid"));
    expect(wire("DevicePairingAppViewSchema", await (await reveal(pairing.pairingId)).json())).toMatchObject({ machineNonce: nm, approverNonce: na });
    expect(await (await reveal(pairing.pairingId)).json()).toEqual(code("pairing_nonce_set"));
    expect(await deviceView(pairing.pairingId)).toMatchObject({ machineNonce: nm, approverNonce: na });
    // The table holds the order too.
    const other = await issued("chat-2");
    await expect(pool.query("UPDATE cloud_v2_device_pairings SET machine_nonce=$2 WHERE id=$1", [other.pairingId, nm])).rejects.toThrow();
    await redeem(redeemBody(other.code));
    await expect(pool.query("UPDATE cloud_v2_device_pairings SET approver_nonce=$2 WHERE id=$1", [other.pairingId, na])).rejects.toThrow();
  });

  it("lists a workspace's paired computers to its creator, and ends one there only", async () => {
    const path = `/v1/cloud-v2/workspaces/${f.workspaceId}/machines`;
    const list = async (user = f.owner) => { const reply = await f.call(path, "GET", undefined, as(user)); return [reply.status, await reply.json()]; };
    expect(await list()).toEqual([200, { machines: [] }]);
    const pairing = await issued();
    await redeem(redeemBody(pairing.code)); await exchange(pairing.pairingId);
    await deviceConfirm(pairing.pairingId); await appConfirm(pairing.pairingId);
    const { machineId } = await appView(pairing.pairingId);
    const [status, body] = await list();
    expect([status, wire("WorkspaceMachinesReplySchema", body)]).toEqual([200, { machines: [{ machineId, name: "Build box", platform: "linux", reachable: false,
      expiresAt: expect.any(String) }] }]);
    expect(Date.parse(body.machines[0].expiresAt) - Date.now()).toBeGreaterThan(11.9 * 3_600_000);
    expect((await list(f.other))[0]).toBe(404);
    // Shared with the organization: an administrator there still learns nothing of its creator's computers.
    await pool.query("UPDATE organization_members SET role='admin' WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.other.id]);
    await pool.query("UPDATE cloud_v2_workspaces SET execution_mode='active' WHERE id=$1", [f.workspaceId]);
    expect((await pool.query("SELECT role FROM organization_members WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.other.id])).rows).toEqual([{ role: "admin" }]);
    expect((await list())[1]).toEqual(body);
    expect((await list(f.other))[0]).toBe(404);
    expect((await f.call(`${path}/${machineId}`, "DELETE", undefined, as(f.other))).status).toBe(404);
    // The same computer in a second workspace stays there.
    const second = await f.store.createWorkspace({ id: randomUUID(), organizationId: f.organizationId, creatorUserId: f.owner.id, name: "Second",
      repository: "example/project", branch: "second", baseBranch: "main", computerBuildId: null });
    await pool.query("INSERT INTO cloud_v2_machine_links(workspace_id,user_id,machine_id) VALUES($1,$2,$3)", [second.id, f.owner.id, machineId]);
    for (let again = 0; again < 2; again++) expect((await f.call(`${path}/${machineId}`, "DELETE", undefined, as(f.owner))).status).toBe(204);
    expect(await list()).toEqual([200, { machines: [] }]);
    expect((await pool.query("SELECT 1 FROM cloud_v2_machine_links WHERE workspace_id=$1 AND disconnected_at IS NULL", [second.id])).rowCount).toBe(1);
    // Twelve hours after its last use it is no target any more, and isn't listed.
    await pool.query("UPDATE cloud_v2_machine_links SET disconnected_at=NULL,connected_at=now()-interval '13 hours',last_used_at=now()-interval '13 hours' WHERE workspace_id=$1", [f.workspaceId]);
    expect(await list()).toEqual([200, { machines: [] }]);
  });

  it("offers no pairing without message delivery, and still ends the ones there are", async () => {
    const pairing = await issued(), pending = await issued("second chat");
    await redeem(redeemBody(pairing.code)); await exchange(pairing.pairingId);
    await deviceConfirm(pairing.pairingId); await appConfirm(pairing.pairingId);
    const { machineId } = await appView(pairing.pairingId), path = `/v1/cloud-v2/workspaces/${f.workspaceId}/machines`;
    const without = f.routes(undefined, undefined, false);
    f.call = (url, method = "GET", body?: unknown, headers: Record<string, string> = {}) => without.request(url, {
      method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const own = as(f.owner);
    expect((await issue()).status).toBe(404);
    expect((await f.call(path, "GET", undefined, own)).status).toBe(404);
    expect((await f.call(`${path}/${machineId}/connect`, "POST", {}, own)).status).toBe(404);

    expect((await f.call(`${pairings()}/${pending.pairingId}`, "DELETE", undefined, own)).status).toBe(204);
    expect((await f.call(`${path}/${machineId}`, "DELETE", undefined, own)).status).toBe(204);
    expect(await links()).toEqual([{ machine_id: machineId, disconnected_at: expect.any(Date) }]);
    expect(await (await f.call("/v1/cloud-v2/machines", "GET", undefined, own)).json()).toEqual({ machines: [expect.objectContaining({ machineId })] });
    expect((await f.call(`/v1/cloud-v2/machines/${machineId}`, "DELETE", undefined, own)).status).toBe(204);
    expect(await (await f.call("/v1/cloud-v2/machines", "GET", undefined, own)).json()).toEqual({ machines: [] });
  });

  it("tells the device whose account and organization it is about to join, and nobody else", async () => {
    const pairing = await issued(), about = (user = cli) => f.call(`/v1/cloud-v2/device-pairings/${pairing.pairingId}/about`, "GET", undefined, as(user));
    expect((await about()).status).toBe(404);
    await redeem(redeemBody(pairing.code));
    const { rows: [names] } = await pool.query("SELECT u.email AS account,o.name AS organization FROM users u,organizations o WHERE u.id=$1 AND o.id=$2",
      [f.owner.id, f.organizationId]);
    expect(wire("DevicePairingAboutSchema", await (await about()).json())).toEqual(names);
    expect((await about(f.owner)).status).toBe(404);
    expect((await about(f.other)).status).toBe(404);
    await f.call(`/v1/cloud-v2/device-pairings/${pairing.pairingId}`, "DELETE", undefined, as(cli));
    expect(await (await about()).json()).toEqual(code("not_found"));
    const late = await issued("late");
    await redeem(redeemBody(late.code));
    await pool.query("UPDATE cloud_v2_device_pairings SET created_at=created_at-interval '11 minutes',expires_at=expires_at-interval '11 minutes' WHERE id=$1", [late.pairingId]);
    expect((await f.call(`/v1/cloud-v2/device-pairings/${late.pairingId}/about`, "GET", undefined, as(cli))).status).toBe(404);
  });

  it("erases a pairing a day after it ended", async () => {
    const pairing = await issued();
    await pool.query("UPDATE cloud_v2_device_pairings SET created_at=created_at-interval '25 hours',expires_at=expires_at-interval '25 hours' WHERE id=$1", [pairing.pairingId]);
    // The maintenance read finds it due, so a quiet deployment still erases it.
    expect(await f.requests.nextDue([DEVICE_PAIRING_ERASE_AT])).toBeLessThanOrEqual(0);
    expect(await f.pairings.sweep()).toBe(1);
    expect(await f.requests.nextDue([DEVICE_PAIRING_ERASE_AT])).toBeNull();
    expect((await pool.query("SELECT 1 FROM cloud_v2_device_pairings WHERE id=$1", [pairing.pairingId])).rowCount).toBe(0);
  });
});
