import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeEach, describe, it, expect, vi } from "vitest";
import { resetMigratedTestDatabase } from "../test-database.js";
import { DriveEmptying, claimNight } from "./emptying.js";

describe.skipIf(!process.env.TEST_DATABASE_URL)("permanent Drive removal", () => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const org = randomUUID(),
    other = randomUUID(),
    member = randomUUID(),
    departed = randomUUID();
  const harness = () => import(new URL("../../../drive-rooms/test/harness.ts", import.meta.url).href);
  const tomorrow = () => pool.query("DELETE FROM drive_emptying_nights");
  afterAll(() => pool.end());
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    await pool.query(
      "INSERT INTO users(id,email) VALUES($1,'owner@example.test'),($2,'member@example.test'),($3,'former@example.test')",
      [org, member, departed],
    );
    await pool.query(
      "INSERT INTO organizations(id,name,slug,created_by) VALUES($1,'one','one',$1),($2,'two','two',$1)",
      [org, other],
    );
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'member')", [org, member]);
  });
  async function project(id = randomUUID(), owner = org) {
    await pool.query("INSERT INTO cloud_projects(id,org_id,name,level) VALUES($1,$2,$1::uuid::text,'organization')", [
      id,
      owner,
    ]);
    await pool.query("INSERT INTO drives(id,org_id,project_id,kind) VALUES($1,$2,$1,'project')", [id, owner]);
    return id;
  }
  async function expire(id: string) {
    await pool.query("DELETE FROM cloud_projects WHERE id=$1", [id]);
    await pool.query(
      "UPDATE drives SET deleted_at=now()-interval '31 days',purge_after=now()-interval '1 day' WHERE deleted_at IS NOT NULL AND emptying_at IS NULL",
    );
  }
  it("claims only overdue project and current members' private Drives, once across replicas", async () => {
    const id = await project(),
      mine = randomUUID(),
      held = randomUUID();
    await pool.query(
      "INSERT INTO drives(id,org_id,kind,project_id,person_id) VALUES ($1,$2,'private',$3,$4),($5,$2,'private',$3,$6)",
      [mine, org, id, member, held, departed],
    );
    await expire(id);
    const recent = await project();
    await pool.query("DELETE FROM cloud_projects WHERE id=$1", [recent]);
    await pool.query(
      "INSERT INTO drives(org_id,kind,deleted_at,purge_after) VALUES($1,'bot',now()-interval '31 days',now())",
      [org],
    );
    const claims = (await Promise.all([claimNight(pool), claimNight(pool)])).flat();
    expect(claims.map((x) => x.drive_id).sort()).toEqual([mine, id].sort());
    expect((await pool.query("SELECT 1 FROM drives WHERE id=$1 AND emptying_at IS NULL", [held])).rowCount).toBe(1);
  });
  it("gives each of 200 concurrent restores and claims exactly one winner", async () => {
    for (let i = 0; i < 200; i++) {
      await tomorrow();
      const id = await project();
      await expire(id);
      await pool.query("INSERT INTO cloud_projects(id,org_id,name,level) VALUES($1,$2,$1::uuid::text,'organization')", [
        id,
        org,
      ]);
      const restore = async () =>
        pool.query("UPDATE drives SET project_id=id,deleted_at=NULL,purge_after=NULL WHERE id=$1", [id]).then(
          (r) => r.rowCount === 1,
          (e: pg.DatabaseError) => {
            if (e.code !== "23514") throw e;
            return false;
          },
        );
      // Hold the same Drive until both operations have reached the row
      // lock. Alternate the first waiter so both paths really run.
      const blocker = await pool.connect();
      async function waitFor(count: number) {
        for (let attempts = 0; attempts < 1000; attempts++) {
          const r = await pool.query(
            "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
          );
          if (r.rows[0].n >= count) return;
        }
        throw Error("missing concurrent writer");
      }
      let claim: ReturnType<typeof claimNight> | undefined, restoreRequest: Promise<boolean> | undefined;
      try {
        await blocker.query("BEGIN");
        await blocker.query("SELECT id FROM drives WHERE id=$1 FOR UPDATE", [id]);
        if (i % 2) claim = claimNight(pool);
        else restoreRequest = restore();
        await waitFor(1);
        claim ??= claimNight(pool);
        restoreRequest ??= restore();
        await waitFor(2);
      } finally {
        await blocker.query("COMMIT");
        blocker.release();
      }
      const [claims, restored] = await Promise.all([claim, restoreRequest]);
      expect(restored).toBe(i % 2 === 0);
      const claimed = claims.some((job) => job.drive_id === id);
      expect(Number(claimed) + Number(restored)).toBe(1);
      const d = (await pool.query("SELECT project_id,emptying_at FROM drives WHERE id=$1", [id])).rows[0];
      if (restored) {
        expect(d).toEqual({ project_id: id, emptying_at: null });
        expect((await pool.query("SELECT 1 FROM drive_emptyings WHERE drive_id=$1", [id])).rowCount).toBe(0);
      } else {
        expect(d.emptying_at).not.toBeNull();
        await pool.query("DELETE FROM drives WHERE id=$1", [id]);
        await pool.query("DELETE FROM drive_emptyings WHERE drive_id=$1", [id]);
      }
    }
  }, 60000);
  it.each(["close", "objects", "room", "finish", "organization"])(
    "resumes after %s, leaving a neighbouring Drive intact",
    async (stop) => {
      const api = await harness(),
        h = await api.start();
      const deleted = stop === "organization",
        owner = deleted ? other : org;
      const id = await project(undefined, owner),
        neighbor = await project();
      const value = Buffer.from([0, 1, 2, 254, 255]);
      try {
        const client = await api.connect(h, id, "mac", { org: owner });
        client.send("save", { entries: [api.entry("file", "example")] });
        await client.next("answers");
        const bucket = await h.bucket();
        await bucket.put(id + "/packs/one", value);
        await bucket.put(neighbor + "/packs/two", value);
        if (deleted) await pool.query("DELETE FROM organizations WHERE id=$1", [owner]);
        else await expire(id);
        if (stop === "finish")
          await pool.query(`
       CREATE FUNCTION fail_finish() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'stop'; END; $$;
       CREATE TRIGGER fail_finish BEFORE DELETE ON drives FOR EACH ROW EXECUTE FUNCTION fail_finish()`);
        const config = async () => ({ key: Buffer.from(api.key.secretKey), origin: new URL(await h.url()).origin });
        const seen: string[] = [];
        const first = new DriveEmptying(pool, await config(), async (url, init) => {
          const result = await fetch(url, init);
          const token = new Headers(init?.headers).get("Authorization")!.slice(7);
          const step = JSON.parse(Buffer.from(token.split(".")[0]!, "base64url").toString()).step;
          seen.push(step);
          if (step === stop) throw Error("lost acknowledgement");
          return result;
        });
        await first.night();
        if (stop === "finish") await pool.query("DROP TRIGGER fail_finish ON drives");
        const steps = ["close", "objects", "room", "finish"];
        expect(seen).toEqual(steps.slice(0, deleted ? 3 : Math.min(3, steps.indexOf(stop) + 1)));
        expect((await pool.query("SELECT step FROM drive_emptyings")).rows).toEqual(deleted ? [] : [{ step: stop }]);
        expect((await pool.query("SELECT 1 FROM drives WHERE id=$1", [id])).rowCount).toBe(deleted ? 0 : 1);
        await h.replace();
        if (stop === "room") await (await h.bucket()).put(id + "/late", value);
        expect((await h.upgrade(id, client.token)).status).toBe(403);
        await tomorrow();
        await new DriveEmptying(pool, await config()).night();
        expect((await pool.query("SELECT 1 FROM drive_emptyings")).rowCount).toBe(0);
        expect((await pool.query("SELECT 1 FROM drives WHERE id=$1", [id])).rowCount).toBe(0);
        expect((await pool.query("SELECT 1 FROM drive_space_events WHERE drive_id=$1", [id])).rowCount).toBe(0);
        const files = await h.bucket();
        expect((await files.list()).objects).toHaveLength(1);
        expect(Buffer.from(await (await files.get(neighbor + "/packs/two")).arrayBuffer())).toEqual(value);
        expect(await h.inspect(id).remaining()).toEqual({ tables: [], keys: ["closed"], alarm: expect.any(Number) });
      } finally {
        await h.close();
      }
    },
    30000,
  );
  it("counts cascades in the brake and stops all work above a quarter", async () => {
    const ids = Array.from({ length: 20 }, () => randomUUID());
    for (const [i, id] of ids.entries()) await project(id, i < 5 ? other : org);
    await pool.query("DELETE FROM organizations WHERE id=$1", [other]);
    await expire(ids[5]!);
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await claimNight(pool)).toHaveLength(0);
      expect(await claimNight(pool)).toHaveLength(0);
      expect(log).toHaveBeenCalledExactlyOnceWith("[drive] emptying paused", { due: 6, total: 20 });
      expect((await pool.query("SELECT 1 FROM drive_emptyings")).rowCount).toBe(5);
    } finally {
      log.mockRestore();
    }
  });
  async function expired(count: number) {
    return (
      await pool.query<{ id: string }>(
        `INSERT INTO drives(org_id,kind,deleted_at,purge_after)
      SELECT $1,'project',now()-interval '31 days',now()-interval '1 day' FROM generate_series(1,$2::int) RETURNING id`,
        [org, count],
      )
    ).rows.map((d) => d.id);
  }
  it.each([0, 10])(
    "lets the brake expire after seven nights even with %i more due during the pause",
    async (second) => {
      await pool.query("INSERT INTO drives(org_id,kind) SELECT $1,'bot' FROM generate_series(1,14)", [org]);
      const ids = await expired(6);
      const log = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        for (let day = 0; day < 7; day++) {
          if (day === 3) ids.push(...(await expired(second)));
          expect(await claimNight(pool)).toHaveLength(0);
          // Move each saved night back one day, oldest first, without
          // removing the pause or advancing the real database clock.
          await pool.query(`DO $$ DECLARE n date; BEGIN
          FOR n IN SELECT night FROM drive_emptying_nights ORDER BY night LOOP
            UPDATE drive_emptying_nights SET night=n-1 WHERE night=n;
          END LOOP; END $$`);
        }
        const worker = new DriveEmptying(
          pool,
          { key: Buffer.alloc(32), origin: "http://127.0.0.1" },
          async () => new Response(null, { status: 204 }),
        );
        await worker.night();
        expect((await pool.query("SELECT 1 FROM drives WHERE id=ANY($1::uuid[])", [ids])).rowCount).toBe(0);
        expect((await pool.query("SELECT 1 FROM drives")).rowCount).toBe(14);
        expect((await pool.query("SELECT 1 FROM drive_emptying_due")).rowCount).toBe(0);
        expect(log).toHaveBeenCalledExactlyOnceWith("[drive] emptying paused", { due: 6, total: 20 });
      } finally {
        log.mockRestore();
      }
    },
  );
  it("gives new jobs a turn past twenty failures", async () => {
    await pool.query("INSERT INTO drives(org_id,kind) SELECT $1,'bot' FROM generate_series(1,180)", [org]);
    await expired(20);
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const bad = new DriveEmptying(
        pool,
        { key: Buffer.alloc(32), origin: "http://127.0.0.1" },
        async () => new Response(null, { status: 503 }),
      );
      await bad.night();
      const fresh = await expired(10);
      await tomorrow();
      const jobs = await claimNight(pool);
      expect(jobs).toHaveLength(20);
      expect(jobs.map((j) => j.drive_id)).toEqual(expect.arrayContaining(fresh));
    } finally {
      log.mockRestore();
    }
  });
  it("rechecks a duplicate job and claims its neighbours too", async () => {
    const ids = await expired(2);
    await pool.query("INSERT INTO drive_emptyings(drive_id,org_id) VALUES($1,$2)", [ids[0], org]);
    expect((await claimNight(pool)).map((j) => j.drive_id).sort()).toEqual(ids.sort());
    expect((await pool.query("SELECT 1 FROM drives WHERE emptying_at IS NOT NULL")).rowCount).toBe(2);
  });
  it.each(["objects", "room"])("closes a room found open during %s before continuing", async (step) => {
    await expired(1);
    await claimNight(pool);
    await pool.query("UPDATE drive_emptyings SET step=$1", [step]);
    await tomorrow();
    const seen: string[] = [];
    await new DriveEmptying(pool, { key: Buffer.alloc(32), origin: "http://127.0.0.1" }, async (_url, init) => {
      const token = new Headers(init?.headers).get("Authorization")!.slice(7);
      seen.push(JSON.parse(Buffer.from(token.split(".")[0]!, "base64url").toString()).step);
      return new Response(null, { status: seen.includes("close") ? 204 : 409 });
    }).night();
    expect(seen).toEqual([step, "close", "objects", "room"]);
    expect((await pool.query("SELECT 1 FROM drives")).rowCount).toBe(0);
  });
  it("resumes a night lost immediately after claiming before admitting more work", async () => {
    await pool.query("INSERT INTO drives(org_id,kind) SELECT $1,'bot' FROM generate_series(1,79)", [org]);
    await pool.query(
      `INSERT INTO drives(org_id,kind,deleted_at,purge_after)
      SELECT $1,'project',now()-interval '31 days',now()-interval '1 day' FROM generate_series(1,21)`,
      [org],
    );
    const claimed = await claimNight(pool);
    expect(claimed).toHaveLength(20);
    await tomorrow();
    expect(new Set(await claimNight(pool))).toEqual(new Set(claimed));
  });
  it("caps one night's claims and includes exactly a quarter", async () => {
    await pool.query("INSERT INTO drives(org_id,kind) SELECT $1,'bot' FROM generate_series(1,315)", [org]);
    await pool.query("INSERT INTO drives(org_id,kind) SELECT $1,'bot' FROM generate_series(1,105)", [other]);
    await pool.query("DELETE FROM organizations WHERE id=$1", [other]);
    expect(await claimNight(pool)).toHaveLength(21);
    expect(await claimNight(pool)).toHaveLength(0);
  });
});
