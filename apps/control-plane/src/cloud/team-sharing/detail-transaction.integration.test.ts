import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { teamSharingFixture, type TeamSharingFixture } from "./test-fixture.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;

/** CLOUD_V2_TEAM_DETAIL_ONE_TRANSACTION: a team workspace's detail read admits the viewer and builds the document
 * in one transaction, as lifecycleDocument already does, instead of one each. */
database("team workspace detail in one transaction", () => {
  let pool: pg.Pool, f: TeamSharingFixture | undefined;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4 }); });
  afterEach(async () => { vi.restoreAllMocks(); await f?.sharing.signals.close(); f = undefined; });
  afterAll(async () => { await pool.end(); });

  const detail = async (fixture: TeamSharingFixture, id: string, user = fixture.viewer) => {
    const connects = vi.spyOn(pool, "connect");
    const response = await fixture.call(`/v1/cloud-v2/workspaces/${id}`, "GET", undefined, user);
    const checkouts = connects.mock.calls.length;
    connects.mockRestore();
    return { status: response.status, body: await response.json() as Record<string, unknown>, checkouts };
  };
  const stable = (body: Record<string, unknown>) => JSON.parse(JSON.stringify(body));

  it("answers a viewer's detail read with one checkout and the same document", async () => {
    f = await teamSharingFixture(pool);
    const before = await detail(f, f.workspace.id);
    expect(before.status).toBe(200);
    expect(before.checkouts).toBe(2);
    await f.sharing.signals.close();
    f = await teamSharingFixture(pool, { detailOneTransaction: true });
    const after = await detail(f, f.workspace.id);
    expect(after.status).toBe(200);
    expect(after.checkouts).toBe(1);
    const shape = (body: Record<string, unknown>) => {
      const workspace = { ...(body.workspace as Record<string, unknown>) };
      for (const key of ["id", "createdAt", "updatedAt", "createdByUserId", "creatorUserId", "organizationId", "followerIds"]) delete workspace[key];
      return { ...body, workspace };
    };
    expect(shape(stable(after.body))).toEqual(shape(stable(before.body)));
    expect(after.body.workspace).toMatchObject({ id: f.workspace.id, teamSharing: 1, viewerRole: "member", readOnly: true });
  });

  it("keeps the refusals and the Personal fall-through", async () => {
    f = await teamSharingFixture(pool, { detailOneTransaction: true });
    expect((await detail(f, f.workspace.id, f.outsider)).status).toBe(404);
    expect((await detail(f, f.own.id, f.creator)).body.workspace).toMatchObject({ id: f.own.id, viewerRole: "admin" });
    await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.viewer.id]);
    expect((await detail(f, f.workspace.id)).status).toBe(404);
    await f.sharing.signals.close();
    f = await teamSharingFixture(pool, { personal: true, detailOneTransaction: true });
    const personal = await detail(f, f.workspace.id, f.creator);
    expect(personal.status).toBe(200);
    expect(personal.body.workspace).toMatchObject({ id: f.workspace.id });
    expect(personal.body.workspace).not.toHaveProperty("teamSharing");
  });
});
