import { randomUUID, verify } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { syncFixture, type SyncFixture } from "./test-fixture.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("direct terminal grants (direct-terminals-v1) through the production composition and PostgreSQL", () => {
  let pool: pg.Pool, f: SyncFixture | undefined;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 10, statement_timeout: 5000 }); });
  afterEach(async () => { await f?.close(); f = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  afterAll(() => pool.end());
  const setup = async (directTerminals = true) => { f = await syncFixture(pool, { directTerminals }); return f; };
  const connected = async (fixture: SyncFixture, user = fixture.owner) => {
    const mac = await fixture.register(randomUUID(), user);
    expect((await fixture.call(`${fixture.path}/macs/${mac.device.deviceId}/connect`, "POST", undefined, mac.headers)).status).toBe(200);
    return mac;
  };
  const terminalGrant = (fixture: SyncFixture, headers: Record<string, string>) => fixture.call(`${fixture.path}/terminal/grant`, "POST", undefined, headers);
  const bootIds = (fixture: SyncFixture) => pool.query("SELECT terminal_boot_ids FROM cloud_v2_workspaces WHERE id=$1", [fixture.workspaceId]).then(result => result.rows[0].terminal_boot_ids);

  it("is absent with the flag off, and hello then leaves terminal_boot_ids alone", async () => {
    const fixture = await setup(false);
    expect((await fixture.hello("sync-v1,direct-terminals-v1")).status).toBe(200);
    expect(await bootIds(fixture)).toEqual([]);
    const mac = await connected(fixture);
    expect((await terminalGrant(fixture, mac.headers)).status).toBe(404);
  });

  it("mints a single-use terminal-scoped grant for the creator's connected Mac on a boot that advertises the feature", async () => {
    const fixture = await setup(), mac = await connected(fixture);
    const refused = await terminalGrant(fixture, mac.headers);
    expect(refused.status).toBe(409);
    expect((await refused.json()).error.code).toBe("worker_update_required");
    expect((await fixture.hello("sync-v1,direct-terminals-v1")).status).toBe(200);
    expect(await bootIds(fixture)).toEqual([fixture.boot]);
    const response = await terminalGrant(fixture, mac.headers);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const value = await response.json();
    expect(Object.keys(value).sort()).toEqual(["expiresAt", "grant", "portAuth", "url"]);
    expect(value.portAuth).toBe(fixture.portAuth);
    const [version, body, signature] = value.grant.split("."), claims = JSON.parse(Buffer.from(body, "base64url").toString());
    expect(verify(null, Buffer.from(`${version}.${body}`), fixture.publicKey, Buffer.from(signature, "base64url"))).toBe(true);
    expect(claims).toEqual({ iss: "zeros-cp", aud: fixture.workspaceId, boot: fixture.boot, scope: "terminal", sub: fixture.owner.id,
      dev: mac.device.deviceId, iat: expect.any(Number), exp: expect.any(Number), jti: expect.any(String) });
    expect(claims.exp - claims.iat).toBe(60);
    // The sync route still mints only sync grants.
    const sync = await (await fixture.grant(mac.headers)).json();
    expect(JSON.parse(Buffer.from(sync.grant.split(".")[1], "base64url").toString()).scope).toBe("sync");
    // A boot that stops advertising it loses it at its next hello.
    expect((await fixture.hello("sync-v1")).status).toBe(200);
    expect(await bootIds(fixture)).toEqual([]);
    expect((await terminalGrant(fixture, mac.headers)).status).toBe(409);
  });

  it("refuses another person, device or organization, and a stopped workspace", async () => {
    const fixture = await setup();
    expect((await fixture.hello("sync-v1,direct-terminals-v1")).status).toBe(200);
    const mac = await connected(fixture), theirs = await fixture.register(randomUUID(), fixture.other);
    expect((await terminalGrant(fixture, theirs.headers)).status).toBe(404);
    expect((await terminalGrant(fixture, { ...mac.headers, "x-zeros-device-id": theirs.device.deviceId })).status).toBe(404);
    expect((await terminalGrant(fixture, { ...mac.headers, "x-zeros-device-registration": randomUUID() })).status).toBe(409);
    // A connected-Mac row is created by the same session and device registration this grant already checks, so it
    // adds no factor for a terminal: the creator's signed-in registered device is enough. Sync still requires it.
    const idle = await fixture.register();
    expect((await terminalGrant(fixture, idle.headers)).status).toBe(200);
    const notConnected = await fixture.grant(idle.headers);
    expect(notConnected.status).toBe(403);
    expect((await notConnected.json()).error.code).toBe("mac_not_connected");
    await pool.query("UPDATE cloud_v2_workspaces SET state='stopped' WHERE id=$1", [fixture.workspaceId]);
    expect((await terminalGrant(fixture, mac.headers)).status).toBe(409);
  });

  it("keeps activated workspaces and workspaces of several repositories on the relay", async () => {
    const fixture = await setup();
    expect((await fixture.hello("sync-v1,direct-terminals-v1")).status).toBe(200);
    const mac = await connected(fixture);
    const { rows: [workspace] } = await pool.query("SELECT checkout_path FROM cloud_v2_workspaces WHERE id=$1", [fixture.workspaceId]);
    await pool.query("UPDATE cloud_v2_workspaces SET checkout_path='zeros-app/api', folder='zeros-app' WHERE id=$1", [fixture.workspaceId]);
    const several = await terminalGrant(fixture, mac.headers);
    expect(several.status).toBe(409);
    expect((await several.json()).error.code).toBe("direct_terminals_unavailable");
    await pool.query("UPDATE cloud_v2_workspaces SET folder=NULL, checkout_path=$2 WHERE id=$1", [fixture.workspaceId, workspace.checkout_path]);
    await pool.query("UPDATE cloud_v2_workspaces SET execution_mode='active' WHERE id=$1", [fixture.workspaceId]);
    const activated = await terminalGrant(fixture, mac.headers);
    expect(activated.status).toBe(409);
    expect((await activated.json()).error.code).toBe("direct_terminals_unavailable");
    await pool.query("UPDATE cloud_v2_workspaces SET execution_mode='legacy' WHERE id=$1", [fixture.workspaceId]);
    expect((await terminalGrant(fixture, mac.headers)).status).toBe(200);
  });

  it("writes nothing when it mints", async () => {
    const fixture = await setup();
    expect((await fixture.hello("sync-v1,direct-terminals-v1")).status).toBe(200);
    const mac = await connected(fixture);
    const rows = async () => ({
      workspace: (await pool.query("SELECT * FROM cloud_v2_workspaces WHERE id=$1", [fixture.workspaceId])).rows[0],
      device: (await pool.query("SELECT * FROM local_command_devices WHERE device_id=$1", [mac.device.deviceId])).rows[0],
      macs: (await pool.query("SELECT * FROM cloud_v2_connected_macs WHERE workspace_id=$1", [fixture.workspaceId])).rows,
    });
    const before = await rows();
    for (let index = 0; index < 3; index++) expect((await terminalGrant(fixture, mac.headers)).status).toBe(200);
    expect(await rows()).toEqual(before);
  });

  it("stops minting the moment the creator's access ends", async () => {
    const fixture = await setup();
    expect((await fixture.hello("sync-v1,direct-terminals-v1")).status).toBe(200);
    const mac = await connected(fixture);
    expect((await terminalGrant(fixture, mac.headers)).status).toBe(200);
    await pool.query("UPDATE cloud_v2_workspaces SET creator_user_id=$2 WHERE id=$1", [fixture.workspaceId, fixture.other.id]);
    expect((await terminalGrant(fixture, mac.headers)).status).toBe(404);
  });
});
