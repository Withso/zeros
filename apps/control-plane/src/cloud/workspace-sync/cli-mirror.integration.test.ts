import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fenceRevokedSessions } from "../../account-sessions.js";
import { withSystemTx } from "../../db.js";
import { syncFixture, type SyncFixture } from "./test-fixture.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("Dev CLI mirror enrollment", () => {
  let pool: pg.Pool, f: SyncFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterEach(async () => { await f?.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  afterAll(() => pool.end());
  const start = (requestId = randomUUID()) =>
    f.call(f.path + "/sync/device", "POST", { requestId, platform: "linux" });

  it("has no route outside a preview", async () => {
    f = await syncFixture(pool);
    expect((await start()).status).toBe(404);
  });

  it("binds one passive device, never a command target, to the authenticated session and exact workspace", async () => {
    f = await syncFixture(pool, { preview: true, directReads: true, directTerminals: true });
    const requestId = randomUUID();
    const a = await start(requestId);
    expect(a.status).toBe(200);
    const device = await a.json();
    // `zeros` tells a mirror of an earlier sign-in by this id (cli-cloud.ts, mirrorDeviceId).
    const hex = createHash("sha256").update(JSON.stringify(["zeros.cli-mirror.v1", f.owner.id, f.owner.authentication.sessionId, f.workspaceId])).digest("hex");
    expect(device.deviceId).toBe(`${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`);
    expect(device).toEqual({ deviceId: expect.any(String), registrationId: expect.any(String), instanceId: expect.any(String) });
    expect(await (await start(requestId)).json()).toEqual(device);
    expect((await start()).status).toBe(409);
    const headers = { "x-zeros-device-id": device.deviceId, "x-zeros-device-registration": device.registrationId,
      "x-zeros-device-instance": device.instanceId };
    expect((await f.grant(headers)).status).toBe(200);
    for (const route of ["/terminal/grant", "/read/grant", "/macs/" + device.deviceId + "/connect"])
      expect((await f.call(f.path + route, "POST", {}, headers)).status).toBe(409);
    expect((await f.call("/v1/cloud-v2/devices/" + device.deviceId + "/heartbeat", "POST", {}, headers)).status).toBe(409);
    expect((await f.call("/v1/cloud-v2/workspaces/" + randomUUID() + "/sync/grant", "POST", {}, headers)).status).toBe(409);
    const { rows } = await pool.query("SELECT reachable_until,online_until FROM local_command_devices WHERE device_id=$1", [device.deviceId]);
    expect(rows).toEqual([{ reachable_until: null, online_until: null }]);
    expect((await f.grant({ ...headers, "x-test-actor": f.other.id })).status).not.toBe(200);
    const end = (id: string) => f.call(f.path + "/sync/device/disconnect", "POST", { requestId: id });
    expect((await end(requestId)).status).toBe(204);
    expect((await f.grant(headers)).status).toBe(409);
    expect((await start(requestId)).status).toBe(409);
    const fresh = await start();
    expect(fresh.status).toBe(200);
    const replacement = await fresh.json();
    expect(replacement.registrationId).not.toBe(device.registrationId);
    expect((await end(requestId)).status).toBe(409);
    expect((await f.grant({ ...headers, "x-zeros-device-registration": replacement.registrationId,
      "x-zeros-device-instance": replacement.instanceId })).status).toBe(200);
    expect((await f.call(f.path + "/sync/device/disconnect", "POST", {})).status).toBe(204);
    expect((await f.grant(headers)).status).toBe(409);
  });

  const enroll = (body: Record<string, unknown>) => f.call(f.path + "/sync/device", "POST", { requestId: randomUUID(), platform: "linux", ...body });
  const bound = async (response: Response) => {
    expect(response.status).toBe(200);
    const device = await response.json();
    return { device, headers: { "x-zeros-device-id": device.deviceId, "x-zeros-device-registration": device.registrationId,
      "x-zeros-device-instance": device.instanceId } };
  };
  const proof = (device: { registrationId: string; instanceId: string }) => ({ takeover: { registrationId: device.registrationId, instanceId: device.instanceId } });

  it("lets a restart that proves the previous registration take over a crashed mirror in one step", async () => {
    f = await syncFixture(pool, { preview: true });
    const crashed = await bound(await enroll({}));
    expect((await f.grant(crashed.headers)).status).toBe(200);
    // Past the command window the link is still live from its sync check-ins.
    await pool.query("UPDATE cloud_v2_connected_macs SET connected_at=connected_at-interval '13 hours',last_used_at=last_used_at-interval '13 hours' WHERE workspace_id=$1", [f.workspaceId]);
    const refused = await enroll({});
    expect(refused.status).toBe(409); expect((await refused.json()).error.code).toBe("mirror_in_use");
    const restarted = await bound(await enroll(proof(crashed.device)));
    expect(restarted.device.deviceId).toBe(crashed.device.deviceId);
    expect(restarted.device.registrationId).not.toBe(crashed.device.registrationId);
    expect(restarted.device.instanceId).not.toBe(crashed.device.instanceId);
    const old = await f.grant(crashed.headers);
    expect(old.status).toBe(409); expect((await old.json()).error.code).toBe("device_registration_changed");
    expect((await f.grant(restarted.headers)).status).toBe(200);
    expect((await pool.query("SELECT registration_id,disconnected_at FROM cloud_v2_connected_macs WHERE workspace_id=$1", [f.workspaceId])).rows)
      .toEqual([{ registration_id: restarted.device.registrationId, disconnected_at: null }]);
  });

  it.each(["registration", "instance", "stale"] as const)("refuses a takeover with the wrong %s while the mirror is in use", async wrong => {
    f = await syncFixture(pool, { preview: true });
    let current = await bound(await enroll({})), claimed = current.device;
    if (wrong === "stale") current = await bound(await enroll(proof(current.device)));
    else claimed = { ...claimed, [wrong === "registration" ? "registrationId" : "instanceId"]: randomUUID() };
    const refused = await enroll(proof(claimed));
    expect(refused.status).toBe(409); expect((await refused.json()).error.code).toBe("mirror_in_use");
    expect((await f.grant(current.headers)).status).toBe(200);
  });

  it("never lets another CLI login take over a mirror", async () => {
    f = await syncFixture(pool, { preview: true });
    const first = await bound(await enroll({}));
    const sessionId = `session_${randomUUID()}`, original = f.owner.authentication.sessionId;
    await pool.query(`INSERT INTO auth_sessions(provider,provider_session_id,provider_sub,user_id,client_kind,status,provider_session_expires_at)
      VALUES('workos',$1,$2,$3,'desktop','active',now()+interval '1 day')`, [sessionId, f.owner.identity.subject, f.owner.id]);
    f.owner.authentication.sessionId = sessionId;
    try {
      const other = await bound(await enroll(proof(first.device)));
      expect(other.device.deviceId).not.toBe(first.device.deviceId);
    } finally { f.owner.authentication.sessionId = original; }
    expect((await f.grant(first.headers)).status).toBe(200);
  });

  it("lets exactly one of two racing restarts with the same proof take over", async () => {
    f = await syncFixture(pool, { preview: true });
    const crashed = await bound(await enroll({}));
    const replies = await Promise.all([enroll(proof(crashed.device)), enroll(proof(crashed.device))]);
    expect(replies.map(reply => reply.status).sort()).toEqual([200, 409]);
    const winner = await bound(replies.find(reply => reply.status === 200)!);
    expect((await f.grant(winner.headers)).status).toBe(200);
    expect((await f.grant(crashed.headers)).status).toBe(409);
  });

  const lapse = () => pool.query(`UPDATE cloud_v2_connected_macs SET connected_at=connected_at-interval '8 days',
    last_used_at=last_used_at-interval '8 days' WHERE workspace_id=$1`, [f.workspaceId]);
  const code = async (response: Response) => (await response.json()).error?.code;

  it("tells a mirror its link lapsed and lets that run relink itself", async () => {
    f = await syncFixture(pool, { preview: true });
    const mirror = await bound(await enroll({}));
    await lapse();
    const lapsed = await f.grant(mirror.headers);
    expect(lapsed.status).toBe(403); expect(await code(lapsed)).toBe("sync_link_lapsed");
    const relinked = await bound(await enroll({ ...proof(mirror.device), relink: true }));
    expect(relinked.device.deviceId).toBe(mirror.device.deviceId);
    expect((await f.grant(relinked.headers)).status).toBe(200);
    expect((await f.grant(mirror.headers)).status).toBe(409);
  });

  it("answers a replayed relink with its registration after the link lapsed again, without reviving the link", async () => {
    f = await syncFixture(pool, { preview: true });
    const mirror = await bound(await enroll({}));
    await lapse();
    const requestId = randomUUID();
    // The relink commits, but its reply is lost, and the computer stays off past the sync window.
    const relinked = await bound(await enroll({ requestId, ...proof(mirror.device), relink: true }));
    await lapse();
    const replayed = await bound(await enroll({ requestId, ...proof(mirror.device), relink: true }));
    expect(replayed.device).toEqual(relinked.device);
    const lapsed = await f.grant(replayed.headers);
    expect(lapsed.status).toBe(403); expect(await code(lapsed)).toBe("sync_link_lapsed");
    // The replayed registration then proves itself to relink as usual.
    const renewed = await bound(await enroll({ ...proof(replayed.device), relink: true }));
    expect((await f.grant(renewed.headers)).status).toBe(200);
  });

  it("never replays an enrollment after Disconnect, even past the sync window", async () => {
    f = await syncFixture(pool, { preview: true });
    const requestId = randomUUID();
    await bound(await enroll({ requestId }));
    await lapse();
    expect((await f.call(f.path + "/sync/device/disconnect", "POST", {})).status).toBe(204);
    const replay = await enroll({ requestId });
    expect(replay.status).toBe(409); expect(await code(replay)).toBe("device_registration_changed");
  });

  it.each(["disconnect", "app-disconnect", "wrong-proof", "other-login", "no-proof"] as const)("never relinks a mirror after a real end (%s)", async end => {
    f = await syncFixture(pool, { preview: true });
    const mirror = await bound(await enroll({}));
    let claimed = proof(mirror.device);
    if (end === "disconnect") {
      expect((await f.call(f.path + "/sync/device/disconnect", "POST", {})).status).toBe(204);
      expect(await code(await f.grant(mirror.headers))).toBe("device_registration_changed");
    } else if (end === "app-disconnect") {
      const mac = await f.register();
      expect((await f.call(`${f.path}/macs/${mirror.device.deviceId}/disconnect`, "POST", undefined, mac.headers)).status).toBe(200);
      await lapse();
      expect(await code(await f.grant(mirror.headers))).toBe("mac_not_connected");
    } else {
      await lapse();
      expect(await code(await f.grant(mirror.headers))).toBe("sync_link_lapsed");
      if (end === "wrong-proof") claimed = proof({ ...mirror.device, instanceId: randomUUID() });
    }
    const sessionId = `session_${randomUUID()}`, original = f.owner.authentication.sessionId;
    if (end === "other-login") {
      await pool.query(`INSERT INTO auth_sessions(provider,provider_session_id,provider_sub,user_id,client_kind,status,provider_session_expires_at)
        VALUES('workos',$1,$2,$3,'desktop','active',now()+interval '1 day')`, [sessionId, f.owner.identity.subject, f.owner.id]);
      f.owner.authentication.sessionId = sessionId;
    }
    try {
      const refused = await enroll(end === "no-proof" ? { relink: true } : { ...claimed, relink: true });
      expect(refused.status).toBe(end === "no-proof" ? 400 : 409);
      if (end !== "no-proof") expect(await code(refused)).toBe("mirror_ended");
    } finally { f.owner.authentication.sessionId = original; }
    expect((await pool.query("SELECT registration_id FROM local_command_devices WHERE device_id=$1", [mirror.device.deviceId])).rows)
      .toEqual([{ registration_id: mirror.device.registrationId }]);
  });

  /** The person's new sign-in, in place of the one that made the mirror. */
  const signIn = async () => {
    const before = f.owner.authentication.sessionId, sessionId = `session_${randomUUID()}`;
    await pool.query("UPDATE auth_sessions SET last_token_expires_at=now()+interval '5 minutes' WHERE provider_session_id=$1", [before]);
    await pool.query(`INSERT INTO auth_sessions(provider,provider_session_id,provider_sub,user_id,client_kind,status,provider_session_expires_at,last_token_expires_at)
      VALUES('workos',$1,$2,$3,'desktop','active',now()+interval '30 days',now()+interval '5 minutes')`, [sessionId, f.owner.identity.subject, f.owner.id]);
    f.owner.authentication.sessionId = sessionId;
    return before;
  };
  const ranOut = (sessionId: string | null | undefined, days = 1) => pool.query(`UPDATE auth_sessions SET provider_session_expires_at=now()-$2*interval '1 day',
    last_token_expires_at=now()-$2*interval '1 day' WHERE provider_session_id=$1`, [sessionId, days]);
  const rows = async () => (await pool.query(`SELECT d.registration_id,d.revoked_at IS NULL AND c.disconnected_at IS NULL AS open FROM local_command_devices d
    JOIN cloud_v2_connected_macs c ON c.user_id=d.user_id AND c.device_id=d.device_id WHERE d.cli_mirror_workspace_id=$1 ORDER BY d.created_at,open`, [f.workspaceId])).rows;

  it("goes on with a mirror after its person's sign-in ran out and they signed in again, once", async () => {
    f = await syncFixture(pool, { preview: true });
    const mirror = await bound(await enroll({}));
    await lapse();
    await ranOut(await signIn());
    const requestId = randomUUID(), asked = { ...proof(mirror.device), relink: true };
    // A computer that copied the folder's record asks at the same moment.
    const replies = await Promise.all([enroll({ ...asked, requestId }), enroll(asked)]);
    expect(replies.map(reply => reply.status).sort()).toEqual([200, 409]);
    expect(await code(replies.find(reply => reply.status === 409)!)).toBe("mirror_ended");
    const next = await bound(replies.find(reply => reply.status === 200)!);
    expect(next.device).not.toMatchObject({ registrationId: mirror.device.registrationId });
    expect(next.device.instanceId).not.toBe(mirror.device.instanceId);
    expect((await f.grant(next.headers)).status).toBe(200);
    expect(await code(await f.grant(mirror.headers))).toBe("device_registration_changed");
    expect(await rows()).toEqual(expect.arrayContaining([{ registration_id: mirror.device.registrationId, open: false }, { registration_id: next.device.registrationId, open: true }]));
    // From here it renews as every mirror of this sign-in does.
    const again = await bound(await enroll({ ...proof(next.device), relink: true }));
    expect(again.device.deviceId).toBe(next.device.deviceId);
  });

  it("answers a renewal after a new sign-in again when its reply was lost", async () => {
    f = await syncFixture(pool, { preview: true });
    const mirror = await bound(await enroll({}));
    await ranOut(await signIn());
    const asked = { requestId: randomUUID(), ...proof(mirror.device), relink: true };
    expect((await bound(await enroll(asked))).device).toEqual((await bound(await enroll(asked))).device);
  });

  it.each(["still signed in", "signed out", "90 days ago", "no end known", "disconnected", "disconnected in the app", "wrong numbers", "another mirror",
    "another person", "another workspace", "archived", "deleted", "without relink"] as const)("doesn't go on with a mirror after a new sign-in (%s)", async why => {
    f = await syncFixture(pool, { preview: true });
    const mirror = await bound(await enroll({}));
    if (why === "disconnected") expect((await f.call(f.path + "/sync/device/disconnect", "POST", {})).status).toBe(204);
    if (why === "disconnected in the app") {
      const mac = await f.register();
      expect((await f.call(`${f.path}/macs/${mirror.device.deviceId}/disconnect`, "POST", undefined, mac.headers)).status).toBe(200);
    }
    const before = await signIn();
    if (why === "another mirror") await bound(await enroll({}));
    if (why !== "still signed in") await ranOut(before, why === "90 days ago" ? 91 : 1);
    if (why === "no end known") await pool.query("UPDATE auth_sessions SET provider_session_expires_at=NULL WHERE provider_session_id=$1", [before]);
    if (why === "signed out") await fenceRevokedSessions(pool, f.owner, [before!]);
    if (why === "archived") await pool.query("UPDATE cloud_v2_workspaces SET archived_at=now() WHERE id=$1", [f.workspaceId]);
    if (why === "deleted") await pool.query("UPDATE cloud_v2_workspaces SET state='deleting' WHERE id=$1", [f.workspaceId]);
    const path = why === "another workspace" ? `/v1/cloud-v2/workspaces/${(await f.store.createWorkspace({ id: randomUUID(), organizationId: f.organizationId,
      creatorUserId: f.owner.id, name: "Other", repository: "example/project", branch: "other", baseBranch: "main", computerBuildId: null })).id}` : f.path;
    const held = await rows();
    const reply = await f.call(path + "/sync/device", "POST", { requestId: randomUUID(), platform: "linux", ...proof(why === "wrong numbers"
      ? { ...mirror.device, instanceId: randomUUID() } : mirror.device), ...why !== "without relink" && { relink: true } },
    why === "another person" ? { "x-test-actor": f.other.id } : undefined);
    if (why === "without relink") {
      // An ordinary first link, which leaves the earlier one alone.
      expect((await bound(reply)).device.deviceId).not.toBe(mirror.device.deviceId);
      expect(await rows()).toEqual(expect.arrayContaining(held));
      return;
    }
    if (["another person", "deleted"].includes(why)) expect(reply.status).not.toBe(200);
    else expect([reply.status, await code(reply)]).toEqual([409, "mirror_ended"]);
    expect(await rows()).toEqual(held);
  });

  it("keeps a lapsed desktop Mac's reply unchanged", async () => {
    f = await syncFixture(pool, { preview: true });
    const mac = await f.register();
    expect((await f.call(`${f.path}/macs/${mac.device.deviceId}/connect`, "POST", undefined, mac.headers)).status).toBe(200);
    await lapse();
    expect(await code(await f.grant(mac.headers))).toBe("mac_not_connected");
  });

  it("rejects a malformed takeover proof before enrollment", async () => {
    f = await syncFixture(pool, { preview: true });
    for (const takeover of [{ registrationId: "x", instanceId: randomUUID() }, { registrationId: randomUUID() }, { ...proof({ registrationId: randomUUID(), instanceId: randomUUID() }).takeover, extra: 1 }])
      expect((await enroll({ takeover })).status).toBe(400);
  });

  it("rejects foreign workspaces, surplus fields and unsupported platforms before enrollment", async () => {
    f = await syncFixture(pool, { preview: true });
    const input = { requestId: randomUUID(), platform: "darwin" };
    const path = f.path + "/sync/device";
    expect((await f.call(path, "POST", { ...input, commands: true })).status).toBe(400);
    expect((await f.call(path, "POST", { ...input, platform: "other" })).status).toBe(400);
    expect((await f.call(path, "POST", input, { "x-test-actor": f.other.id })).status).not.toBe(200);
    expect((await pool.query("SELECT 1 FROM local_command_devices WHERE user_id=ANY($1::uuid[])", [[f.owner.id, f.other.id]])).rowCount).toBe(0);
  });

  it("lists a CLI mirror only in its own workspace, and never as a command target", async () => {
    f = await syncFixture(pool, { preview: true });
    const mirror = await bound(await enroll({}));
    const other = await f.store.createWorkspace({ id: randomUUID(), organizationId: f.organizationId, creatorUserId: f.owner.id, name: "Other",
      repository: "example/project", branch: "other", baseBranch: "main", computerBuildId: null });
    const listed = async (workspaceId: string, sync = true) => (await (await f.call(`/v1/cloud-v2/workspaces/${workspaceId}/macs`, "GET", undefined,
      sync ? { "x-zeros-sync": "1" } : {})).json()).macs.map((mac: { deviceId: string }) => mac.deviceId);
    expect(await listed(f.workspaceId)).toEqual([mirror.device.deviceId]);
    expect(await listed(other.id)).toEqual([]);
    // A list without sync fields predates mirrors and would show one as a Mac.
    expect(await listed(f.workspaceId, false)).toEqual([]);
    expect(await withSystemTx(pool, tx => f.devices.commandTargets(tx, f.owner.id, f.workspaceId))).toEqual([]);
  });

  it("lists a lapsed mirror no longer than it counts toward the cap, so old mirrors never push a Mac off the list", async () => {
    f = await syncFixture(pool, { preview: true });
    const mac = await f.register(randomUUID(), f.owner, randomUUID(), "Zed Mac");
    const { rows: [session] } = await pool.query("SELECT provider_session_id FROM auth_sessions WHERE user_id=$1 AND status='active' LIMIT 1", [f.owner.id]);
    await pool.query(`INSERT INTO local_command_devices(user_id,device_id,provider_session_id,registration_id,instance_id,registration_request_id,
      registration_hash,name,cli_mirror_workspace_id,updated_at)
      SELECT $1,gen_random_uuid(),$2,gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),decode(repeat('ab',32),'hex'),'Linux CLI',$3,
        clock_timestamp()-interval '8 days' FROM generate_series(1,25)`, [f.owner.id, session.provider_session_id, f.workspaceId]);
    await pool.query(`INSERT INTO cloud_v2_connected_macs(workspace_id,user_id,device_id,registration_id,connected_at,last_used_at,syncing,sync_wanted)
      SELECT $1,user_id,device_id,registration_id,clock_timestamp()-interval '8 days',clock_timestamp()-interval '8 days',true,true
      FROM local_command_devices WHERE user_id=$2 AND cli_mirror_workspace_id IS NOT NULL`, [f.workspaceId, f.owner.id]);
    const recent = await bound(await enroll({}));
    const listed = (await (await f.call(`${f.path}/macs`, "GET", undefined, { "x-zeros-sync": "1" })).json()).macs
      .map((row: { deviceId: string }) => row.deviceId);
    expect(listed.sort()).toEqual([mac.device.deviceId, recent.device.deviceId].sort());
  });

  it("does not disconnect a mirror through another workspace", async () => {
    f = await syncFixture(pool, { preview: true });
    const mac = await f.register();
    const mirror = await bound(await enroll({}));
    const other = await f.store.createWorkspace({ id: randomUUID(), organizationId: f.organizationId, creatorUserId: f.owner.id, name: "Other",
      repository: "example/project", branch: "other", baseBranch: "main", computerBuildId: null });
    const response = await f.call(`/v1/cloud-v2/workspaces/${other.id}/macs/${mirror.device.deviceId}/disconnect`, "POST", {},
      { ...mac.headers, "x-zeros-sync": "1" });
    expect(response.status).toBe(404);
  });

  it.each(["lapsed", "recent", "syncing"] as const)("counts a mirror toward the device cap only while live or recent (%s)", async kind => {
    f = await syncFixture(pool, { preview: true });
    const { rows: [session] } = await pool.query("SELECT provider_session_id FROM auth_sessions WHERE user_id=$1 AND status='active' LIMIT 1", [f.owner.id]);
    // Twenty mirror registrations of this login: lapsed and enrolled more than 7 days ago, enrolled recently, or still syncing.
    const age = kind === "recent" ? "1 day" : "8 days";
    await pool.query(`INSERT INTO local_command_devices(user_id,device_id,provider_session_id,registration_id,instance_id,registration_request_id,
      registration_hash,name,cli_mirror_workspace_id,updated_at)
      SELECT $1,gen_random_uuid(),$2,gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),decode(repeat('ab',32),'hex'),'Linux CLI',$3,
        clock_timestamp()-$4::interval FROM generate_series(1,20)`, [f.owner.id, session.provider_session_id, f.workspaceId, age]);
    await pool.query(`INSERT INTO cloud_v2_connected_macs(workspace_id,user_id,device_id,registration_id,connected_at,last_used_at,syncing,sync_wanted)
      SELECT $1,user_id,device_id,registration_id,clock_timestamp()-interval '8 days',clock_timestamp()-interval '8 days',true,true
      FROM local_command_devices WHERE user_id=$2 AND cli_mirror_workspace_id IS NOT NULL`, [f.workspaceId, f.owner.id]);
    if (kind === "syncing") await pool.query(`INSERT INTO cloud_v2_sync_check_ins(workspace_id,user_id,device_id,registration_id)
      SELECT workspace_id,user_id,device_id,registration_id FROM cloud_v2_connected_macs WHERE workspace_id=$1`, [f.workspaceId]);
    const response = await enroll({});
    if (kind === "lapsed") expect(response.status).toBe(200);
    else {
      expect(response.status).toBe(429);
      expect((await response.json()).error.code).toBe("local_commands_limited");
    }
  });
});
