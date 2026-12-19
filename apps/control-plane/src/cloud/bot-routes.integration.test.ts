import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";
import { CloudProjects } from "./projects.js";
import { CloudRepositoryLevels } from "./repository-levels.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("Cloud Bot identity before compute", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6 }); });
  afterEach(async () => { vi.restoreAllMocks(); await f?.close(); });
  afterAll(() => pool.end());

  it("requires Cloud projects as well as the rollout", async () => {
    f = await executionFixture(pool, { botsEnabled: true });
    expect((await f.call(`/v1/cloud-v2/organizations/${f.organizationId}/bots`)).status).toBe(404);
  });

  it("accepts a first message in an organization with no projects", async () => {
    f = await executionFixture(pool, { readyCopies: true, botsEnabled: true });
    const { creator, organizationId: org } = f;
    await f.login(creator, "cursor");
    const base = `/v1/cloud-v2/organizations/${org}/bots`;
    expect(await new CloudProjects(pool).list(org, creator.id)).toEqual([]);
    const body = { name: "Scout", agent: "cursor", model: "default",
      avatar: { version: 1, type: "cog", color: "#59d2c4", shading: "plastic", glowColor: "#9fe8ff" } };
    const key = () => ({ "Idempotency-Key": randomUUID() });
    const created = await f.call(base, "POST", body, creator, key());
    expect(created.status).toBe(201);
    const { bot } = await created.json();
    const path = base + "/" + bot.id + "/messages";
    expect((await f.call(path, "POST", { text: "Hello" }, creator, key())).status).toBe(202);
    expect((await f.call(path, "GET", undefined, f.viewer)).status).toBe(404);
    expect(await (await f.call(path)).json()).toMatchObject({ messages: [{ role: "user", text: "Hello" }] });
    expect(await new CloudProjects(pool).list(org, creator.id)).toEqual([]);
  });

  it("creates one private profile against a real project and connection without starting another workspace", async () => {
    f = await executionFixture(pool, { readyCopies: true, botsEnabled: true });
    const { creator, organizationId: org } = f;
    await f.login(creator, "cursor");
    await new CloudRepositoryLevels(pool).connect(org, creator.id, { installationId: 80, accountLogin: "example", level: "organization" });
    const project = await new CloudProjects(pool).create(org, creator.id, {
      name: "Review", level: "organization", repositories: [{ repositoryId: "122", repository: "example/web" }],
    });
    const base = `/v1/cloud-v2/organizations/${org}/bots`;
    const workspaces = async () => (await pool.query("SELECT id,state FROM cloud_v2_workspaces ORDER BY id")).rows;
    const before = await workspaces();
    const git = vi.spyOn(f.cp.routes.bots!, "authorize").mockResolvedValue();
    const options = await f.call(base + "/options?projectId=" + project.id);
    expect(options.status).toBe(200);
    const { projectRevision, agents } = await options.json();
    expect(agents).toEqual([expect.objectContaining({ id: "cursor", models: [expect.objectContaining({ id: "default" })] })]);
    const body = { projectId: project.id, projectRevision, name: "Scout", agent: "cursor", model: "default",
      avatar: { version: 1, type: "cog", color: "#59d2c4", shading: "plastic", glowColor: "#9fe8ff" } };
    const key = { "Idempotency-Key": randomUUID() };
    const create = () => f.call(base, "POST", body, creator, key);
    const [a, b] = await Promise.all([create(), create()]);
    expect([a.status, b.status]).toEqual([201, 201]);
    const { bot } = await a.json();
    expect(await b.json()).toEqual({ bot });
    expect(git).toHaveBeenCalledWith(org, creator.id, [{ repository: "example/web", repositoryId: "122" }]);
    const path = base + "/" + bot.id;
    const update = { name: "Beacon", expectedRevision: bot.revision };
    expect((await f.call(path, "PATCH", update)).status).toBe(200);
    expect((await f.call(path, "PATCH", update)).status).toBe(409);
    expect(await (await f.call(path)).json()).toMatchObject({ bot: { name: "Beacon", revision: 2 } });
    for (const visitor of [f.viewer, f.admin]) {
      expect(await (await f.call(base, "GET", undefined, visitor)).json()).toEqual({ bots: [] });
      expect((await f.call(path, "GET", undefined, visitor)).status).toBe(404);
      expect((await f.call(path, "PATCH", update, visitor)).status).toBe(404);
    }
    expect((await f.call(base, "GET", undefined, f.outsider)).status).toBe(404);
    await pool.query("DELETE FROM cloud_agent_organization_connections WHERE org_id=$1 AND owner_user_id=$2", [org, creator.id]);
    expect((await f.call(base, "POST", body, creator, { "Idempotency-Key": randomUUID() })).status).toBe(422);
    expect(await workspaces()).toEqual(before);
  });
});
