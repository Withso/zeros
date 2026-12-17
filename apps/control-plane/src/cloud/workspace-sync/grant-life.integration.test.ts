import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { DIRECT_GRANT_LIFE_HEADER } from "./contract.js";
import { syncFixture, type SyncFixture } from "./test-fixture.js";

// direct-grant-life-v1: a terminal, read or Design grant names a 300 s socket life only when the flag is on, the running boot
// advertised the feature, and the Mac asked. Anything less is exactly today's grant and reply.
const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("direct grant life (direct-grant-life-v1) through the production composition and PostgreSQL", () => {
  let pool: pg.Pool, f: SyncFixture | undefined;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 10, statement_timeout: 5000 }); });
  afterEach(async () => { await f?.close(); f = undefined; });
  afterAll(() => pool.end());
  const setup = async (directGrantLife: boolean) => { f = await syncFixture(pool, { directDesign: true, directReads: true, directTerminals: true, directGrantLife }); return f; };
  const connected = async (fixture: SyncFixture) => {
    const mac = await fixture.register(randomUUID(), fixture.owner);
    expect((await fixture.call(`${fixture.path}/macs/${mac.device.deviceId}/connect`, "POST", undefined, mac.headers)).status).toBe(200);
    return mac;
  };
  const asks = { [DIRECT_GRANT_LIFE_HEADER]: "v1" };
  const grant = async (fixture: SyncFixture, kind: "read" | "terminal" | "design", headers: Record<string, string>) => {
    const response = await fixture.call(`${fixture.path}/${kind}/grant`, "POST", undefined, headers);
    expect(response.status).toBe(200);
    const value = await response.json() as { grant: string; expiresAt: string; deadlineAt?: string };
    return { value, claims: JSON.parse(Buffer.from(value.grant.split(".")[1]!, "base64url").toString()) as Record<string, number> };
  };
  const lifeBoots = (fixture: SyncFixture) => pool.query("SELECT grant_life_boot_ids FROM cloud_v2_workspaces WHERE id=$1", [fixture.workspaceId])
    .then(result => (result.rows[0] as { grant_life_boot_ids: string[] }).grant_life_boot_ids);
  const ALL = "sync-v1,direct-terminals-v1,direct-reads-v1,direct-grant-life-v1";

  it.each(["read", "terminal", "design"] as const)("mints a %s grant with a 300 s life and its deadline for a Mac that asks, on a boot that advertised it", async kind => {
    const fixture = await setup(true), mac = await connected(fixture);
    expect((await fixture.hello(ALL)).status).toBe(200);
    expect(await lifeBoots(fixture)).toEqual([fixture.boot]);
    const { value, claims } = await grant(fixture, kind, { ...mac.headers, ...asks });
    expect(claims).toMatchObject({ scope: kind, life: 300 });
    // The acceptance window is unchanged; only the socket lives longer.
    expect(claims.exp! - claims.iat!).toBe(60);
    expect(Object.keys(value).sort()).toEqual(["deadlineAt", "expiresAt", "grant", "portAuth", "url"]);
    expect(Date.parse(value.deadlineAt!)).toBe((claims.iat! + 270) * 1000);
  });

  it("gives a Mac that does not ask exactly today's grant and reply (N-1 Mac)", async () => {
    const fixture = await setup(true), mac = await connected(fixture);
    expect((await fixture.hello(ALL)).status).toBe(200);
    for (const kind of ["read", "terminal", "design"] as const) {
      for (const headers of [mac.headers, { ...mac.headers, [DIRECT_GRANT_LIFE_HEADER]: "v2" }]) {
        const { value, claims } = await grant(fixture, kind, headers);
        expect(claims.life).toBeUndefined();
        expect(Object.keys(value).sort()).toEqual(["expiresAt", "grant", "portAuth", "url"]);
      }
    }
  });

  it("names no life for a boot that did not advertise it (N-1 worker), and answers the asking Mac with no deadline", async () => {
    const fixture = await setup(true), mac = await connected(fixture);
    expect((await fixture.hello("sync-v1,direct-terminals-v1,direct-reads-v1")).status).toBe(200);
    expect(await lifeBoots(fixture)).toEqual([]);
    for (const kind of ["read", "terminal", "design"] as const) {
      const { value, claims } = await grant(fixture, kind, { ...mac.headers, ...asks });
      expect(claims.life).toBeUndefined();
      expect(value.deadlineAt).toBeUndefined();
    }
    // A boot that stops advertising it loses it at its next hello.
    expect((await fixture.hello(ALL)).status).toBe(200);
    expect(await lifeBoots(fixture)).toEqual([fixture.boot]);
    expect((await fixture.hello("sync-v1,direct-terminals-v1,direct-reads-v1")).status).toBe(200);
    expect(await lifeBoots(fixture)).toEqual([]);
  });

  it("with the flag off, leaves grant_life_boot_ids alone and mints no life even when both sides ask", async () => {
    const fixture = await setup(false), mac = await connected(fixture);
    expect((await fixture.hello(ALL)).status).toBe(200);
    expect(await lifeBoots(fixture)).toEqual([]);
    for (const kind of ["read", "terminal", "design"] as const) {
      const { value, claims } = await grant(fixture, kind, { ...mac.headers, ...asks });
      expect(claims.life).toBeUndefined();
      expect(value.deadlineAt).toBeUndefined();
    }
  });

  it("never names a life on a sync grant", async () => {
    const fixture = await setup(true), mac = await connected(fixture);
    expect((await fixture.hello(ALL)).status).toBe(200);
    const response = await fixture.grant({ ...mac.headers, ...asks });
    expect(response.status).toBe(200);
    const value = await response.json() as { grant: string };
    expect(Object.keys(value).sort()).toEqual(["expiresAt", "grant", "portAuth", "url"]);
    expect(JSON.parse(Buffer.from(value.grant.split(".")[1]!, "base64url").toString()).life).toBeUndefined();
  });
});
