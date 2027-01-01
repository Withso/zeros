import { randomUUID, verify } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { observeTransactionTiming } from "../../request-timing.js";
import { syncFixture, type SyncFixture } from "./test-fixture.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("direct read grants (direct-reads-v1) through the production composition and PostgreSQL", () => {
  let pool: pg.Pool, f: SyncFixture | undefined;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 10, statement_timeout: 5000 }); });
  afterEach(async () => { await f?.close(); f = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  afterAll(() => pool.end());
  const setup = async (options: { directDesign?: boolean; directReads?: boolean; directTerminals?: boolean } = { directReads: true }) => { f = await syncFixture(pool, options); return f; };
  const connected = async (fixture: SyncFixture, user = fixture.owner) => {
    const mac = await fixture.register(randomUUID(), user);
    expect((await fixture.call(`${fixture.path}/macs/${mac.device.deviceId}/connect`, "POST", undefined, mac.headers)).status).toBe(200);
    return mac;
  };
  const readGrant = (fixture: SyncFixture, headers: Record<string, string>) => fixture.call(`${fixture.path}/read/grant`, "POST", undefined, headers);
  const terminalGrant = (fixture: SyncFixture, headers: Record<string, string>) => fixture.call(`${fixture.path}/terminal/grant`, "POST", undefined, headers);
  const bootIds = (fixture: SyncFixture) => pool.query("SELECT read_boot_ids,terminal_boot_ids FROM cloud_v2_workspaces WHERE id=$1", [fixture.workspaceId])
    .then(result => result.rows[0] as { read_boot_ids: string[]; terminal_boot_ids: string[] });
  const claims = (grant: string) => JSON.parse(Buffer.from(grant.split(".")[1]!, "base64url").toString());

  it("issues only a short Design grant without a connected Mac or a read grant", async () => {
    const fixture = await setup({ directDesign: true });
    const mac = await fixture.register(randomUUID(), fixture.owner);
    expect((await (await fixture.call(fixture.path)).json()).workspace.capabilities).toMatchObject({ design: false, designPreview: 1 });
    const response = await fixture.call(`${fixture.path}/design/grant`, "POST", undefined, mac.headers);
    expect(response.status).toBe(200);
    expect(claims((await response.json()).grant)).toMatchObject({ aud: fixture.workspaceId, scope: "design", dev: mac.device.deviceId });
    expect((await readGrant(fixture, mac.headers)).status).toBe(404);
  });

  it("keeps Design grant renewal read-only and checks ownership, sharing, device and lifecycle", async () => {
    const fixture = await setup({ directDesign: true, directGrantLife: true });
    const mac = await fixture.register(randomUUID(), fixture.owner);
    const grant = (headers = mac.headers) => fixture.call(`${fixture.path}/design/grant`, "POST", undefined, headers);
    const rows = async () => ({
      workspace: (await pool.query("SELECT * FROM cloud_v2_workspaces WHERE id=$1", [fixture.workspaceId])).rows[0],
      device: (await pool.query("SELECT * FROM local_command_devices WHERE device_id=$1", [mac.device.deviceId])).rows[0],
      macs: (await pool.query("SELECT * FROM cloud_v2_connected_macs WHERE workspace_id=$1", [fixture.workspaceId])).rows,
    });
    const before = await rows();
    for (let count = 0; count < 2; count++) {
      let transactions = 0;
      const response = await observeTransactionTiming(() => grant({ ...mac.headers, "x-zeros-grant-life": "v1" }),
        summary => { transactions = summary.transactions; });
      expect(transactions).toBe(1);
      expect(response.status).toBe(200);
      expect(claims((await response.json()).grant)).not.toHaveProperty("life");
    }
    expect(await rows()).toEqual(before);
    expect((await grant({ ...mac.headers, "x-zeros-device-registration": randomUUID() })).status).toBe(409);
    const other = await fixture.register(randomUUID(), fixture.other);
    expect((await grant(other.headers)).status).toBe(404);
    await pool.query("UPDATE cloud_v2_workspaces SET checkout_path='zeros-app/api', folder='zeros-app' WHERE id=$1", [fixture.workspaceId]);
    expect((await grant()).status).toBe(200);
    await pool.query("UPDATE cloud_v2_workspaces SET state='stopped' WHERE id=$1", [fixture.workspaceId]);
    expect((await grant()).status).toBe(409);
    await pool.query("UPDATE cloud_v2_workspaces SET state='running', execution_mode='active' WHERE id=$1", [fixture.workspaceId]);
    expect((await grant()).status).toBe(409);
  });

  it("is absent with the flag off, and hello then leaves read_boot_ids alone", async () => {
    const fixture = await setup({});
    expect((await fixture.hello("sync-v1,direct-reads-v1")).status).toBe(200);
    expect((await bootIds(fixture)).read_boot_ids).toEqual([]);
    const mac = await connected(fixture);
    expect((await readGrant(fixture, mac.headers)).status).toBe(404);
    expect((await fixture.call(`${fixture.path}/design/grant`, "POST", undefined, mac.headers)).status).toBe(404);
    expect(fixture.cp.routes.workspaceSync!.takeReadCensus()).toBeNull();
  });

  it("mints a single-use read-scoped grant on a boot that advertises the feature, independently of terminals", async () => {
    const fixture = await setup(), mac = await connected(fixture);
    const refused = await readGrant(fixture, mac.headers);
    expect(refused.status).toBe(409);
    expect((await refused.json()).error.code).toBe("worker_update_required");
    expect((await fixture.hello("sync-v1,direct-terminals-v1,direct-reads-v1")).status).toBe(200);
    // Terminals are off here: hello records only the read boot, and the terminal route does not exist.
    expect(await bootIds(fixture)).toEqual({ read_boot_ids: [fixture.boot], terminal_boot_ids: [] });
    expect((await terminalGrant(fixture, mac.headers)).status).toBe(404);
    const response = await readGrant(fixture, mac.headers);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const value = await response.json();
    expect(Object.keys(value).sort()).toEqual(["expiresAt", "grant", "portAuth", "url"]);
    expect(value.portAuth).toBe(fixture.portAuth);
    const [version, body, signature] = value.grant.split(".");
    expect(verify(null, Buffer.from(`${version}.${body}`), fixture.publicKey, Buffer.from(signature, "base64url"))).toBe(true);
    expect(claims(value.grant)).toEqual({ iss: "zeros-cp", aud: fixture.workspaceId, boot: fixture.boot, scope: "read", sub: fixture.owner.id,
      dev: mac.device.deviceId, iat: expect.any(Number), exp: expect.any(Number), jti: expect.any(String) });
    expect(claims(value.grant).exp - claims(value.grant).iat).toBe(60);
    expect(claims((await (await fixture.grant(mac.headers)).json()).grant).scope).toBe("sync");
    // A boot that stops advertising it loses it at its next hello.
    expect((await fixture.hello("sync-v1")).status).toBe(200);
    expect((await bootIds(fixture)).read_boot_ids).toEqual([]);
    expect((await readGrant(fixture, mac.headers)).status).toBe(409);
    expect(fixture.cp.routes.workspaceSync!.takeReadCensus()).toEqual({ minted: 1, refused: { worker_update_required: 2 } });
    expect(fixture.cp.routes.workspaceSync!.takeReadCensus()).toBeNull();
  });

  it("keeps terminal and read boots apart when both flags are on", async () => {
    const fixture = await setup({ directReads: true, directTerminals: true }), mac = await connected(fixture);
    expect((await fixture.hello("sync-v1,direct-terminals-v1")).status).toBe(200);
    expect(await bootIds(fixture)).toEqual({ read_boot_ids: [], terminal_boot_ids: [fixture.boot] });
    expect((await readGrant(fixture, mac.headers)).status).toBe(409);
    expect(claims((await (await terminalGrant(fixture, mac.headers)).json()).grant).scope).toBe("terminal");
    expect((await fixture.hello("sync-v1,direct-reads-v1")).status).toBe(200);
    expect(await bootIds(fixture)).toEqual({ read_boot_ids: [fixture.boot], terminal_boot_ids: [] });
    expect(claims((await (await readGrant(fixture, mac.headers)).json()).grant).scope).toBe("read");
    expect((await terminalGrant(fixture, mac.headers)).status).toBe(409);
  });

  it("refuses another person, device or registration, and a stopped workspace; a signed-in registered device needs no connect", async () => {
    const fixture = await setup();
    expect((await fixture.hello("sync-v1,direct-reads-v1")).status).toBe(200);
    const mac = await connected(fixture), theirs = await fixture.register(randomUUID(), fixture.other);
    expect((await readGrant(fixture, theirs.headers)).status).toBe(404);
    expect((await readGrant(fixture, { ...mac.headers, "x-zeros-device-id": theirs.device.deviceId })).status).toBe(404);
    const replaced = await readGrant(fixture, { ...mac.headers, "x-zeros-device-registration": randomUUID() });
    expect(replaced.status).toBe(409);
    expect((await replaced.json()).error.code).toBe("device_registration_changed");
    expect((await readGrant(fixture, (await fixture.register()).headers)).status).toBe(200);
    await pool.query("UPDATE cloud_v2_workspaces SET state='stopped' WHERE id=$1", [fixture.workspaceId]);
    const stopped = await readGrant(fixture, mac.headers);
    expect(stopped.status).toBe(409);
    expect((await stopped.json()).error.code).toBe("cloud_workspace_not_running");
  });

  // Every kind beside the others, so that opening one never opens another.
  it.each([
    { several: false, shared: false, read: 200, terminal: 200 },
    { several: true, shared: false, read: 200, terminal: "direct_terminals_unavailable" },
    { several: false, shared: true, read: "direct_reads_unavailable", terminal: "direct_terminals_unavailable" },
    { several: true, shared: true, read: "direct_reads_unavailable", terminal: "direct_terminals_unavailable" },
  ])("with several repositories $several and shared $shared: reads $read, terminals $terminal", async ({ several, shared, read, terminal }) => {
    const fixture = await setup({ directReads: true, directTerminals: true });
    expect((await fixture.hello("sync-v1,direct-reads-v1,direct-terminals-v1")).status).toBe(200);
    const mac = await connected(fixture);
    if (several) await pool.query("UPDATE cloud_v2_workspaces SET checkout_path='zeros-app/api', folder='zeros-app' WHERE id=$1", [fixture.workspaceId]);
    if (shared) await pool.query("UPDATE cloud_v2_workspaces SET execution_mode='active' WHERE id=$1", [fixture.workspaceId]);
    const answer = async (response: Response) => response.status === 200 ? claims((await response.json()).grant) : `${response.status} ${(await response.json()).error.code}`;
    for (const [scope, expected, response] of [["read", read, await readGrant(fixture, mac.headers)], ["terminal", terminal, await terminalGrant(fixture, mac.headers)]] as const)
      expect(await answer(response), scope).toEqual(expected === 200 ? { iss: "zeros-cp", aud: fixture.workspaceId, boot: fixture.boot, scope, sub: fixture.owner.id,
        dev: mac.device.deviceId, iat: expect.any(Number), exp: expect.any(Number), jti: expect.any(String) } : `409 ${expected}`);
  });

  it("checks person, device, session and a running workspace for several repositories as for one", async () => {
    const fixture = await setup();
    expect((await fixture.hello("sync-v1,direct-reads-v1")).status).toBe(200);
    await pool.query("UPDATE cloud_v2_workspaces SET checkout_path='zeros-app/api', folder='zeros-app' WHERE id=$1", [fixture.workspaceId]);
    const mac = await connected(fixture), theirs = await fixture.register(randomUUID(), fixture.other);
    const refused = async (headers: Record<string, string>) => { const response = await readGrant(fixture, headers); return [response.status, (await response.json()).error?.code]; };
    expect((await readGrant(fixture, mac.headers)).status).toBe(200);
    expect((await refused(theirs.headers))[0]).toBe(404);
    expect(await refused({ ...mac.headers, "x-zeros-device-registration": randomUUID() })).toEqual([409, "device_registration_changed"]);
    await pool.query("UPDATE cloud_v2_workspaces SET state='stopped' WHERE id=$1", [fixture.workspaceId]);
    expect(await refused(mac.headers)).toEqual([409, "cloud_workspace_not_running"]);
    await pool.query("UPDATE cloud_v2_workspaces SET state='running', creator_user_id=$2 WHERE id=$1", [fixture.workspaceId, fixture.other.id]);
    expect((await refused(mac.headers))[0]).toBe(404);
    await pool.query("UPDATE cloud_v2_workspaces SET creator_user_id=$2 WHERE id=$1", [fixture.workspaceId, fixture.owner.id]);
    await pool.query("UPDATE auth_sessions SET status='revoked', revoked_at=now() WHERE user_id=$1", [fixture.owner.id]);
    expect(await refused(mac.headers)).toEqual([401, "session_revoked"]);
  });

  it("writes nothing when it mints, and answers a device past its rate as 429 rate_limited", async () => {
    const fixture = await setup();
    expect((await fixture.hello("sync-v1,direct-reads-v1")).status).toBe(200);
    const mac = await connected(fixture);
    const rows = async () => ({
      workspace: (await pool.query("SELECT * FROM cloud_v2_workspaces WHERE id=$1", [fixture.workspaceId])).rows[0],
      device: (await pool.query("SELECT * FROM local_command_devices WHERE device_id=$1", [mac.device.deviceId])).rows[0],
      macs: (await pool.query("SELECT * FROM cloud_v2_connected_macs WHERE workspace_id=$1", [fixture.workspaceId])).rows,
    });
    const before = await rows();
    for (let index = 0; index < 12; index++) expect((await readGrant(fixture, mac.headers)).status).toBe(200);
    expect(await rows()).toEqual(before);
    const limited = await readGrant(fixture, mac.headers);
    expect(limited.status).toBe(429);
    expect((await limited.json()).error.code).toBe("rate_limited");
    expect(fixture.cp.routes.workspaceSync!.takeReadCensus()).toEqual({ minted: 12, refused: { rate_limited: 1 } });
  });

  it("stops minting the moment the creator's access ends or the session is revoked", async () => {
    const fixture = await setup();
    expect((await fixture.hello("sync-v1,direct-reads-v1")).status).toBe(200);
    const mac = await connected(fixture);
    expect((await readGrant(fixture, mac.headers)).status).toBe(200);
    await pool.query("UPDATE cloud_v2_workspaces SET creator_user_id=$2 WHERE id=$1", [fixture.workspaceId, fixture.other.id]);
    expect((await readGrant(fixture, mac.headers)).status).toBe(404);
    await pool.query("UPDATE cloud_v2_workspaces SET creator_user_id=$2 WHERE id=$1", [fixture.workspaceId, fixture.owner.id]);
    expect((await readGrant(fixture, mac.headers)).status).toBe(200);
    await pool.query("UPDATE auth_sessions SET status='revoked', revoked_at=now() WHERE user_id=$1", [fixture.owner.id]);
    const revoked = await readGrant(fixture, mac.headers);
    expect({ status: revoked.status, code: (await revoked.json()).error.code }).toEqual({ status: 401, code: "session_revoked" });
  });
});
