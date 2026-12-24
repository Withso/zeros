import { generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAccountSessionRoutes } from "../../account-sessions.js";
import { createCloudV2WorkerRoutes } from "../worker-routes.js";
import { deviceMachineProofMessage, type DeviceMachinePassReply, type DeviceMachineProof } from "./machine-contract.js";
import { CloudMachinePasses, createMachinePassRoute, machinePassAuth } from "./machine-passes.js";
import { localCommandsFixture, localDeviceStream, type LocalCommandsFixture } from "./test-fixture.js";

const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
type Key = { privateKey: KeyObject; publicKey: string };
function machineKey(): Key {
  const pair = generateKeyPairSync("ed25519");
  return { privateKey: pair.privateKey, publicKey: pair.publicKey.export({ format: "der", type: "spki" }).subarray(SPKI_PREFIX.length).toString("base64url") };
}
const signed = (key: Key, proof: DeviceMachineProof) => sign(null, deviceMachineProofMessage(proof), key.privateKey).toString("base64url");
type Binding = { deviceId: string; registrationId: string; instanceId: string };
type Machine = { key: Key; machineId: string };

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("a paired machine's pass", () => {
  let pool: pg.Pool, f: LocalCommandsFixture, app: Hono, session: string, worker: (suffix?: string, body?: unknown) => Promise<Response>;
  const streams: Array<{ close(): Promise<void> }> = [];
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8, statement_timeout: 4000 }); });
  const signIn = async () => {
    const id = `session_${randomUUID()}`;
    await pool.query(`INSERT INTO auth_sessions(provider,provider_session_id,provider_sub,user_id,client_kind,status,last_token_expires_at)
      VALUES('workos',$1,$2,$3,'desktop','active',now())`, [id, f.owner.identity.subject, f.owner.id]);
    return id;
  };
  afterEach(async () => { for (const stream of streams.splice(0)) await stream.close(); await f?.signals.close(); });
  afterAll(() => pool.end());

  beforeEach(async () => {
    f = await localCommandsFixture(pool, { deviceCommands: true, push: true });
    session = f.owner.authentication.sessionId!;
    const passes = new CloudMachinePasses(pool);
    // The order of app.ts: the machine's own route, then sign-in, then everything else. `x-test-actor` is a sign-in.
    app = new Hono();
    app.route("/", createMachinePassRoute(passes));
    app.use("/v1/*", machinePassAuth(passes, async (c, next) => c.req.header("x-test-actor") ? next() : c.json({ error: { code: "unauthorized" } }, 401)));
    app.route("/", f.app);
    f.app.route("/", createCloudV2WorkerRoutes({ store: f.store, runtimeSha256: "a".repeat(64), promptOutbox: true,
      localCommands: { requests: f.requests, signals: f.signals },
      config: async () => { throw new Error("unused fixture config"); }, githubToken: async () => { throw new Error("unused fixture credential"); } }));
    const mac = await f.register();
    await f.submit(f.prompt(), mac.headers);
    const token = await f.store.rotateWorkerToken(f.workspaceId), boot = randomUUID();
    await f.store.acceptWorkerHello(token, boot);
    await pool.query("UPDATE cloud_v2_workspaces SET local_command_boot_ids=ARRAY[$2::uuid] WHERE id=$1", [f.workspaceId, boot]);
    worker = async (suffix = "", body?: unknown) => f.call(`/v2/cloud/worker/local-commands${suffix}`, body ? "POST" : "GET", body,
      { authorization: `Bearer ${token}`, "x-zeros-worker-boot": boot, "x-zeros-worker-features": "local-commands-v1,device-commands-v1" });
    await pool.query("UPDATE auth_sessions SET last_token_expires_at=now() WHERE user_id=ANY($1::uuid[])", [[f.owner.id, f.other.id]]);
  });

  const send = (path: string, method: string, body: unknown, headers: Record<string, string>) => app.request(path, { method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const pair = async (user = f.owner, name = "Build box"): Promise<Machine> => {
    const key = machineKey();
    return { key, machineId: await f.machines.create(user, { publicKey: key.publicKey, name, platform: "linux", shell: "posix", hardwareHash: null }) };
  };
  const link = (machineId: string) => pool.query("INSERT INTO cloud_v2_machine_links(workspace_id,user_id,machine_id) VALUES($1,$2,$3)",
    [f.workspaceId, f.owner.id, machineId]);
  let last = 0;
  const ask = (m: Machine, action: "pass" | "end" = "pass", change: Partial<{ at: string; sessionId: string; key: Key; machineId: string }> = {}) => {
    last = Math.max(Date.now(), last + 1);
    const fields = { machineId: change.machineId ?? m.machineId, sessionId: change.sessionId ?? session, at: change.at ?? new Date(last).toISOString() };
    const body = { action, ...fields, signature: signed(change.key ?? m.key, { action, ...fields }) };
    return Object.assign(send("/v1/cloud-v2/machines/pass", "POST", body, {}), { body });
  };
  const given = async (m: Machine) => {
    const reply = await ask(m);
    expect(reply.status).toBe(200);
    return await reply.json() as DeviceMachinePassReply;
  };
  const said = async (reply: Response | Promise<Response>) => {
    const answer = await reply;
    return [answer.status, answer.status === 204 ? null : (await answer.json() as { error?: { code: string } }).error?.code];
  };
  const ranOut = (ago = "1 hour") => pool.query("UPDATE auth_sessions SET provider_session_expires_at=now()-$2::interval WHERE provider_session_id=$1", [session, ago]);
  /** The machine's command registration, asked for under `credential`. */
  const register = async (m: Machine, credential: Record<string, string>, name = "Build box") => {
    const { challenge } = await (await send(`/v1/cloud-v2/machines/${m.machineId}/challenge`, "POST", {}, credential)).json() as { challenge: string };
    const requestId = randomUUID();
    const reply = await send(`/v1/cloud-v2/machines/${m.machineId}/registration`, "PUT", { requestId, name, platform: "linux", shell: "posix",
      signature: signed(m.key, { action: "register", userId: f.owner.id, machineId: m.machineId, sessionId: session, requestId, name,
        platform: "linux", shell: "posix", challenge }) }, credential);
    expect(reply.status).toBe(200);
    return (await reply.json() as { device: Binding }).device;
  };
  const bearer = (pass: string) => ({ authorization: `Bearer ${pass}` });
  const signedIn = () => ({ "x-test-actor": f.owner.id });
  const bound = (credential: Record<string, string>, device: Binding) => ({ ...credential, "x-zeros-device-id": device.deviceId,
    "x-zeros-device-registration": device.registrationId, "x-zeros-device-instance": device.instanceId });
  const claim = (m: Machine, device: Binding, requestId: string) => ({ decision: "approve", signature: signed(m.key, { action: "claim", userId: f.owner.id,
    machineId: m.machineId, sessionId: session, deviceId: device.deviceId, registrationId: device.registrationId, instanceId: device.instanceId,
    requestId, decision: "approve" }) });
  const command = (device = "Build box") => ({ requestId: randomUUID(), chatId: "chat", executionId: "native-execution", input: { command: "printf fixture", device } });
  const stream = async (credential: Record<string, string>, device: Binding) => {
    const opened = await localDeviceStream(f, { device, headers: bound(credential, device) } as never, app);
    streams.push(opened);
    return opened;
  };

  it("gives no pass and runs no command on a computer while connections are paused, and goes on with the same pairing afterwards", async () => {
    const m = await pair(), device = await register(m, signedIn());
    await link(m.machineId);
    await ranOut();
    const { pass } = await given(m), mine = bound(bearer(pass), device), beat = () => send(`/v1/cloud-v2/devices/${device.deviceId}/heartbeat`, "POST", {}, mine);
    const pause = (paused: boolean) => pool.query("INSERT INTO remote_access_pause(paused) VALUES($1) ON CONFLICT (singleton) DO UPDATE SET paused=excluded.paused", [paused]);
    const opened = await stream(bearer(pass), device);
    await opened.event("ready");
    await beat();
    const running = command(), path = `/v1/cloud-v2/devices/${device.deviceId}/requests/${running.requestId}`;
    await worker("", running);
    await send(`${path}/received`, "POST", {}, mine);
    expect((await send(`${path}/claim`, "POST", claim(m, device, running.requestId), mine)).status).toBe(200);

    await pause(true);
    const refused = [503, "remote-access-paused"];
    await expect(opened.event("never")).rejects.toThrow("channel ended");
    expect(await said(send(`/v1/cloud-v2/devices/${device.deviceId}/events`, "GET", undefined, mine))).toEqual(refused);
    expect(await said(beat())).toEqual(refused);
    expect(await said(ask(m))).toEqual(refused);
    expect(await (await worker(`/${running.requestId}`)).json()).toMatchObject({ state: "terminal", result: { outcome: "cancelled" } });
    expect(await (await worker("", command())).json()).toMatchObject({ state: "terminal", result: { outcome: "mac_not_connected" } });

    await pause(false);
    expect((await beat()).status).toBe(200);
    expect(await (await worker("", command())).json()).toMatchObject({ state: "pending" });
    expect((await ask(m)).status).toBe(200);
  });

  it("gives no pass and runs no command for a person whose staff role ended, and goes on with the same pairing once it is back", async () => {
    const m = await pair(), device = await register(m, signedIn());
    await link(m.machineId);
    await ranOut();
    const { pass } = await given(m), mine = bound(bearer(pass), device), beat = () => send(`/v1/cloud-v2/devices/${device.deviceId}/heartbeat`, "POST", {}, mine);
    const role = (next: string | null) => pool.query("UPDATE users SET staff_role=$2 WHERE id=$1", [f.owner.id, next]);
    await beat();
    const running = command(), path = `/v1/cloud-v2/devices/${device.deviceId}/requests/${running.requestId}`;
    await worker("", running);
    await send(`${path}/received`, "POST", {}, mine);
    expect((await send(`${path}/claim`, "POST", claim(m, device, running.requestId), mine)).status).toBe(200);

    await role(null);
    const refused = [403, "remote_machines_not_available"];
    expect(await said(beat())).toEqual(refused);
    expect(await said(ask(m))).toEqual(refused);
    expect(await said(send(`${path}/result`, "POST", { result: { outcome: "completed", code: 0, stdout: "", stderr: "" } }, mine))).toEqual(refused);
    expect(await (await worker(`/${running.requestId}`)).json()).toMatchObject({ state: "terminal", result: { outcome: "cancelled" } });
    expect(await (await worker("", command())).json()).toMatchObject({ state: "terminal", result: { outcome: "mac_not_connected" } });

    await role("developer");
    expect((await beat()).status).toBe(200);
    expect(await (await worker("", command())).json()).toMatchObject({ state: "pending" });
    expect((await ask(m)).status).toBe(200);
    // The computer itself can end its sign-in without the role.
    await role(null);
    expect(await said(ask(m, "end"))).toEqual([204, null]);
  });

  it("ends a command once, with its whole output, when the sign-in runs out while it runs", async () => {
    const m = await pair(), device = await register(m, signedIn());
    await link(m.machineId);
    await send(`/v1/cloud-v2/devices/${device.deviceId}/heartbeat`, "POST", {}, bound(signedIn(), device));
    const call = command(), path = `/v1/cloud-v2/devices/${device.deviceId}/requests/${call.requestId}`;
    expect(await (await worker("", call)).json()).toMatchObject({ state: "pending" });
    await send(`${path}/received`, "POST", {}, bound(signedIn(), device));
    expect((await send(`${path}/claim`, "POST", claim(m, device, call.requestId), bound(signedIn(), device))).status).toBe(200);
    await ranOut("1 second");
    // Before the machine noticed.
    expect(await (await worker(`/${call.requestId}`)).json()).toMatchObject({ state: "claimed" });
    expect(await said(send(`${path}/result`, "POST", { result: { outcome: "completed", code: 0, stdout: "fixture", stderr: "" } }, bound(signedIn(), device))))
      .toEqual([401, "session_revoked"]);

    const { pass, accountId, expiresAt, renewableUntil, serverTime } = await given(m);
    expect(accountId).toBe(f.owner.id);
    expect(Date.parse(expiresAt) - Date.parse(serverTime)).toBe(60 * 60_000);
    expect(Math.round((Date.parse(renewableUntil) - Date.parse(serverTime)) / 86_400_000)).toBe(90);
    await ranOut();
    const result = { outcome: "completed", code: 0, stdout: "fixture".repeat(1000), stderr: "" };
    const finish = () => send(`${path}/result`, "POST", { result }, bound(bearer(pass), device));
    expect([(await finish()).status, (await finish()).status]).toEqual([200, 200]);
    expect(await (await worker(`/${call.requestId}`)).json()).toMatchObject({ state: "terminal", result });
    expect((await send(`${path}/ack`, "POST", {}, bound(bearer(pass), device))).status).toBe(204);
  });

  it("starts again after the end and takes the next command on a pass alone", async () => {
    const m = await pair();
    await link(m.machineId);
    await ranOut();
    const { pass } = await given(m), device = await register(m, bearer(pass)), headers = bound(bearer(pass), device);
    const opened = await stream(bearer(pass), device);
    expect(await opened.event("ready")).toMatchObject({ presence: { presenceRequired: true } });
    expect((await send(`/v1/cloud-v2/machines/${m.machineId}/approver-revocations`, "GET", undefined, bearer(pass))).status).toBe(200);
    expect((await send(`/v1/cloud-v2/machines/${m.machineId}/always-allow`, "PUT", { on: true }, bearer(pass))).status).toBe(200);
    expect(await (await worker("/targets", { chatId: "chat" })).json()).toMatchObject({ targets: [expect.objectContaining({ kind: "device", name: "Build box", reachable: true })] });
    const call = command(), path = `/v1/cloud-v2/devices/${device.deviceId}/requests/${call.requestId}`;
    expect(await (await worker("", call)).json()).toMatchObject({ state: "pending", mac: "Build box" });
    expect(await opened.event("request")).toMatchObject({ requestId: call.requestId });
    expect((await send(`${path}/received`, "POST", {}, headers)).status).toBe(200);
    expect((await send(path, "GET", undefined, headers)).status).toBe(200);
    expect((await send(`${path}/claim`, "POST", claim(m, device, call.requestId), headers)).status).toBe(200);
    // Nothing made the person signed in.
    expect((await send("/v1/cloud-v2/machines", "GET", undefined, signedIn())).status).toBe(401);
  });

  it("opens nothing but the machine's own command routes", async () => {
    const m = await pair(), second = await pair(f.owner, "Second box");
    await link(m.machineId); await link(second.machineId);
    const theirs = await register(second, signedIn(), "Second box");
    const { pass } = await given(m), device = await register(m, bearer(pass)), id = randomUUID();
    const call = command("Second box");
    await send(`/v1/cloud-v2/devices/${theirs.deviceId}/heartbeat`, "POST", {}, bound(signedIn(), theirs));
    await worker("", call);
    for (const [method, path] of [["GET", "/v1/me"], ["GET", "/v1/cloud-v2/machines"], ["DELETE", `/v1/cloud-v2/machines/${m.machineId}`],
      ["POST", `/v1/cloud-v2/workspaces/${f.workspaceId}/machines/${m.machineId}/connect`], ["POST", `/v1/cloud-v2/machines/${m.machineId}/ask-each-time`],
      ["PUT", `/v1/cloud-v2/machines/${second.machineId}/always-allow`],
      ["POST", `/v1/cloud-v2/machines/${m.machineId}/session`], ["POST", `/v1/cloud-v2/machines/${second.machineId}/challenge`],
      ["PUT", `/v1/cloud-v2/machines/${second.machineId}/registration`], ["GET", `/v1/cloud-v2/machines/${second.machineId}/approver-revocations`],
      ["DELETE", `/v1/cloud-v2/device-approvers/${"a".repeat(64)}`], ["GET", "/v1/cloud-v2/device-approvals"],
      ["POST", `/v1/cloud-v2/workspaces/${f.workspaceId}/device-approvals/${id}`], ["POST", "/v1/cloud-v2/device-pairings/redeem"],
      ["GET", `/v1/cloud-v2/device-pairings/${id}`], ["PUT", `/v1/cloud-v2/devices/${device.deviceId}`], ["DELETE", `/v1/cloud-v2/devices/${device.deviceId}`],
      ["GET", `/v1/cloud-v2/devices/${device.deviceId}/connections`], ["GET", `/v1/cloud-v2/devices/${theirs.deviceId}/events`],
      ["GET", `/v1/cloud-v2/devices/${theirs.deviceId}/requests/${call.requestId}`], ["POST", `/v1/cloud-v2/devices/${theirs.deviceId}/requests/${call.requestId}/claim`],
      ["GET", `/v1/cloud-v2/workspaces/${f.workspaceId}`], ["GET", `/v1/cloud-v2/workspaces/${f.workspaceId}/macs`],
      ["POST", `/v1/cloud-v2/workspaces/${f.workspaceId}/macs/${device.deviceId}/connect`], ["POST", `/v1/cloud-v2/workspaces/${f.workspaceId}/prompts`],
      ["POST", `/v1/cloud-v2/workspaces/${f.workspaceId}/sync/grant`], ["GET", "/v1/cloud-v2/file-links"], ["POST", "/v1/remote-hosts/relay/reserve"],
      ["GET", "/v1/remote-hosts/machines"], ["POST", "/v1/remote-agent/turn"]] as const)
      expect([path, ...await said(send(path, method, method === "GET" ? undefined : {}, bound(bearer(pass), path.includes(theirs.deviceId) ? theirs : device)))])
        .toEqual([path, 403, "forbidden"]);
    // Another machine's command, named on the machine's own path.
    expect(await said(send(`/v1/cloud-v2/devices/${device.deviceId}/requests/${call.requestId}`, "GET", undefined, bound(bearer(pass), device)))).toEqual([404, "not_found"]);
    expect(await said(send(`/v1/cloud-v2/devices/${device.deviceId}/heartbeat`, "POST", {}, bound(bearer(pass), theirs)))).toEqual([404, "not_found"]);
    // The methods refuse it too, whatever a route lets through.
    const user = (await new CloudMachinePasses(pool).user(pass))!;
    await expect(f.machines.list(user)).rejects.toMatchObject({ status: 401 });
    await expect(f.machines.revocations(user, second.machineId)).rejects.toMatchObject({ status: 401 });
    await expect(f.devices.snapshot(user, theirs)).rejects.toMatchObject({ status: 401 });
  });

  it("gives no pass once somebody ended the sign-in, the account or the pairing, and stops one in use", async () => {
    const m = await pair(), device = await register(m, signedIn());
    await ranOut();
    const works = async (pass: string) => (await send(`/v1/cloud-v2/devices/${device.deviceId}/heartbeat`, "POST", {}, bound(bearer(pass), device))).status;
    for (const [end, back] of [
      ["UPDATE users SET auth_status='suspended' WHERE id=$1", "UPDATE users SET auth_status='active' WHERE id=$1"],
      ["UPDATE users SET deleted_at=now() WHERE id=$1", "UPDATE users SET deleted_at=NULL WHERE id=$1"],
      ["UPDATE user_identities SET status='revoked' WHERE user_id=$1", "UPDATE user_identities SET status='active' WHERE user_id=$1"],
      ["UPDATE auth_sessions SET last_token_expires_at=now()-interval '90 days' WHERE user_id=$1", "UPDATE auth_sessions SET last_token_expires_at=now() WHERE user_id=$1"],
      ["UPDATE auth_sessions SET last_token_expires_at=NULL WHERE user_id=$1", "UPDATE auth_sessions SET last_token_expires_at=now()-interval '89 days' WHERE user_id=$1"],
    ] as const) {
      const { pass } = await given(m);
      expect(await works(pass)).toBe(200);
      await pool.query(end, [f.owner.id]);
      expect([end, await said(ask(m)), await works(pass)]).toEqual([end, [403, "sign_in_required"], 401]);
      await pool.query(back, [f.owner.id]);
    }
    const { pass } = await given(m);
    await pool.query("UPDATE auth_sessions SET status='revoked',revoked_at=now(),revocation_reason='user_requested_signout' WHERE provider_session_id=$1", [session]);
    expect([await said(ask(m)), await works(pass)]).toEqual([[403, "sign_in_required"], 401]);
    await pool.query("UPDATE cloud_v2_device_machines SET revoked_at=now(),revoked_reason='owner' WHERE id=$1", [m.machineId]);
    expect(await said(ask(m))).toEqual([410, "machine_released"]);
  });

  it("says nothing about a machine to whoever doesn't hold its key, and takes each signed request once", async () => {
    const m = await pair(), theirs = await pair(f.other, "Their box");
    for (const change of [{ key: machineKey() }, { machineId: randomUUID() }, { machineId: theirs.machineId }])
      expect(await said(ask(m, "pass", change))).toEqual([403, "machine_proof_invalid"]);
    await pool.query("UPDATE cloud_v2_device_machines SET revoked_at=now(),revoked_reason='owner' WHERE id=$1", [theirs.machineId]);
    expect(await said(ask(m, "pass", { machineId: theirs.machineId }))).toEqual([403, "machine_proof_invalid"]);
    // A sign-in of somebody else, and one the machine isn't paired under.
    for (const sessionId of [f.other.authentication.sessionId!, "session_unknown"])
      expect(await said(ask(m, "pass", { sessionId }))).toEqual([403, "sign_in_required"]);
    for (const off of [-301_000, 301_000])
      expect(await said(ask(m, "pass", { at: new Date(Date.now() + off).toISOString() }))).toEqual([409, "machine_clock_wrong"]);
    const first = ask(m);
    expect((await first).status).toBe(200);
    expect(await said(send("/v1/cloud-v2/machines/pass", "POST", first.body, {}))).toEqual([409, "machine_clock_wrong"]);
    // Its signature fits no other action.
    expect(await said(send("/v1/cloud-v2/machines/pass", "POST", { ...first.body, action: "end" }, {}))).toEqual([403, "machine_proof_invalid"]);
  });

  it("keeps four passes, as after lost answers, and an unused or ended one opens nothing", async () => {
    const m = await pair(), device = await register(m, signedIn()), all: string[] = [];
    for (let n = 0; n < 5; n++) all.push((await given(m)).pass);
    const status = (pass: string) => send(`/v1/cloud-v2/devices/${device.deviceId}/heartbeat`, "POST", {}, bound(bearer(pass), device)).then(reply => reply.status);
    expect(await Promise.all(all.map(status))).toEqual([401, 200, 200, 200, 200]);
    expect(await status(`zmp_${"A".repeat(43)}`)).toBe(401);
    expect((await pool.query("SELECT 1 FROM cloud_v2_machine_passes WHERE encode(pass_sha256,'escape')=ANY($1)", [all])).rowCount).toBe(0);
    await pool.query("UPDATE cloud_v2_machine_passes SET expires_at=now()");
    expect(await status(all[4]!)).toBe(401);
  });

  it("ends every pass when the machine moves to a new sign-in", async () => {
    const m = await pair(), { pass } = await given(m), next = await signIn(), requestId = randomUUID();
    await ranOut();
    expect((await send(`/v1/cloud-v2/machines/${m.machineId}/session`, "POST", { requestId, from: session, signature: signed(m.key, { action: "session",
      userId: f.owner.id, machineId: m.machineId, from: session, sessionId: next, requestId }) }, { ...signedIn(), "x-test-session": next })).status).toBe(200);
    expect((await pool.query("SELECT 1 FROM cloud_v2_machine_passes")).rowCount).toBe(0);
    expect((await send(`/v1/cloud-v2/machines/${m.machineId}/challenge`, "POST", {}, bearer(pass))).status).toBe(401);
    expect(await said(ask(m))).toEqual([403, "sign_in_required"]);
    // The old sign-in's logout, sent late, leaves the new one alone.
    expect(await said(ask(m, "end"))).toEqual([204, null]);
    expect((await pool.query("SELECT status FROM auth_sessions WHERE provider_session_id=$1", [next])).rows).toEqual([{ status: "active" }]);
  });

  it("keeps the link's 12 hours", async () => {
    const m = await pair(), device = await register(m, signedIn());
    await link(m.machineId);
    await ranOut();
    const { pass } = await given(m);
    const presence = async () => (await send(`/v1/cloud-v2/devices/${device.deviceId}/heartbeat`, "POST", {}, bound(bearer(pass), device))).json();
    expect(await presence()).toMatchObject({ presenceRequired: true });
    await pool.query("UPDATE cloud_v2_machine_links SET connected_at=now()-interval '12 hours',last_used_at=now()-interval '12 hours' WHERE machine_id=$1", [m.machineId]);
    expect(await presence()).toMatchObject({ presenceRequired: false });
    expect(await (await worker("", command())).json()).toMatchObject({ state: "terminal", result: { outcome: "mac_not_connected" } });
  });

  it.each(["logout", "removed"])("closes an open stream at once: %s", async how => {
    const m = await pair(), device = await register(m, signedIn());
    await link(m.machineId);
    await ranOut();
    const { pass } = await given(m), opened = await stream(bearer(pass), device);
    await opened.event("ready");
    if (how === "logout") {
      // A wrong clock doesn't keep anybody signed in, and asking twice is no error.
      expect(await said(ask(m, "end", { at: "2020-01-01T00:00:00.000Z" }))).toEqual([204, null]);
      expect(await said(ask(m, "end"))).toEqual([204, null]);
      expect((await pool.query("SELECT status,revocation_reason FROM auth_sessions WHERE provider_session_id=$1", [session])).rows)
        .toEqual([{ status: "revoked", revocation_reason: "user_requested_signout" }]);
    } else {
      const other = await signIn();
      expect((await send(`/v1/cloud-v2/machines/${m.machineId}`, "DELETE", {}, { ...signedIn(), "x-test-session": other })).status).toBe(204);
    }
    expect(await opened.event("revoked")).toMatchObject({ code: expect.stringMatching(/^(session_revoked|device_registration_changed)$/) });
    expect(await said(ask(m))).toEqual(how === "logout" ? [403, "sign_in_required"] : [410, "machine_released"]);
    expect(await (await worker("", command())).json()).toMatchObject({ state: "terminal", result: { outcome: "mac_not_connected" } });
  });

  it("gives no pass after Sign out everywhere, though that sign-in had run out", async () => {
    const m = await pair(), other = await signIn();
    await given(m);
    await ranOut();
    const settings = new Hono();
    settings.use("*", async (c, next) => { c.set("user", { ...f.owner, authentication: { ...f.owner.authentication, sessionId: other } }); await next(); });
    settings.route("/", createAccountSessionRoutes(pool, { listSessions: async () => ({ data: [{ id: other, status: "active", userId: f.owner.identity.subject, createdAt: new Date().toISOString() }], listMetadata: { after: null } }), revokeSession: async () => {} } as never));
    expect((await settings.request("/v1/auth/sessions/revoke-others", { method: "POST" })).status).toBe(200);
    expect(await said(ask(m))).toEqual([403, "sign_in_required"]);
  });

  it("carries commands on its stream, and neither the person's notifications nor their sync", async () => {
    const m = await pair(), device = await register(m, signedIn());
    await link(m.machineId);
    const { pass } = await given(m), read = f.notifications.read.bind(f.notifications), asked: string[] = [];
    f.notifications.read = async (user, ...rest) => { asked.push(user.authentication.machinePass ? "pass" : "sign-in"); return read(user, ...rest); };
    const opened = await stream(bearer(pass), device);
    await opened.event("ready");
    await pool.query("SELECT pg_notify('zeros_notify_user',$1)", [JSON.stringify({ userId: f.owner.id, workspaceId: f.workspaceId, notificationId: randomUUID() })]);
    const call = command();
    await worker("", call);
    expect(await opened.event("request")).toMatchObject({ requestId: call.requestId });
    expect(asked).toEqual([]);
  });
});
