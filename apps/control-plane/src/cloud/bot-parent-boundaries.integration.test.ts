import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";
import { CloudEnvironments } from "./environment-store.js";
import { ENVIRONMENT_RELOAD_FEATURE } from "./environment-contract.js";
import * as selected from "./github-selected-tokens.js";
import { CloudProjects } from "./projects.js";
import { CloudRepositoryLevels } from "./repository-levels.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("Cloud parent boundaries", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterEach(async () => { vi.restoreAllMocks(); await f?.close(); });
  afterAll(() => pool.end());

  async function prepare() {
    f = await executionFixture(pool, { readyCopies: true, botsEnabled: true, lifecycle: true });
    const { creator, organizationId: org } = f;
    await f.login(creator, "cursor");
    await new CloudRepositoryLevels(pool).connect(org, creator.id, { installationId: 80, accountLogin: "example", level: "organization" });
    const source = { repositoryId: "42", repository: "example/project" };
    const project = await new CloudProjects(pool).create(org, creator.id, { name: "Review", level: "organization", repositories: [source] });
    vi.spyOn(f.cp.routes, "projectAccess").mockResolvedValue([{ ...source, baseBranch: "main", baseCommit: null }]);
    const base = `/v1/cloud-v2/organizations/${org}/bots`;
    const { projectRevision } = await (await f.call(base + "/options?projectId=" + project.id)).json();
    const { bot } = await (await f.call(base, "POST", {
      projectId: project.id, projectRevision, name: "Scout", agent: "cursor", model: "default",
      avatar: { version: 1, type: "cog", color: "#59d2c4", shading: "plastic", glowColor: "#9fe8ff" },
    }, creator, { "Idempotency-Key": randomUUID() })).json();
    expect((await f.call(base + "/" + bot.id + "/messages", "POST", { text: "Check the tests" }, creator,
      { "Idempotency-Key": randomUUID() })).status).toBe(202);
    const claimed = (await f.cp.store.claimPending(10, 60_000)).find(w => w.projectId === project.id)!;
    expect(claimed.botParent?.id).toBe(bot.id);
    return claimed;
  }

  it("can hydrate the verified checkout from a plain base without granting ordinary workspace access", async () => {
    const issue = vi.fn<ReturnType<typeof selected.createSelectedCloudGithubTokens>>(async (_scope, target, access, purpose, current) => {
      expect([access, purpose, target.repository]).toEqual(["read", "sync", "example/project"]);
      await current?.();
      return { token: "fixture-read-only", expiresAt: Date.now() + 1000, repository: target.repository };
    });
    vi.spyOn(selected, "createSelectedCloudGithubTokens").mockReturnValue(issue);
    const claimed = await prepare();
    const run = vi.spyOn(f.cp.compute, "execLong").mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
    await f.cp.lifecycle!["deps"].prepareRepository!(claimed, "fixture");
    expect(issue).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledOnce();
    await expect(f.cp.store.get(claimed.id, f.creator.id)).rejects.toMatchObject({ status: 404 });
  });

  it("leaves live repository defaults on ordinary workspaces and ignores stale parent pins on both reload paths", async () => {
    const claimed = await prepare();
    const { creator, organizationId: org } = f;
    const env = new CloudEnvironments(pool, f.keys, async () => ({ repositoryId: "42", assertCurrent: async () => {}, assertReadable: async () => {} }));
    const token = await f.cp.store.rotateWorkerToken(claimed.id), boot = randomUUID();
    const features = f.features + ",bot-parent-v1,agent-interactions-v1," + ENVIRONMENT_RELOAD_FEATURE;
    expect((await f.worker("hello", { protocol: 2, bootId: boot, runtimeSha256: "b".repeat(64) }, { boot, token, features })).status).toBe(200);
    await env.patch(org, creator.id, "42", "example/project", { expectedRevision: 0, variables: { LABEL: "changed" } });
    const ids = (await pool.query("SELECT workspace_id FROM cloud_workspace_environment_current_pins WHERE owner_user_id=$1", [creator.id]))
      .rows.map(row => row.workspace_id);
    expect(ids).toContain(f.workspace.id);
    expect.soft(ids).not.toContain(claimed.id);
    await pool.query(`INSERT INTO cloud_workspace_environment_current_pins
      (workspace_id,source_repository,org_id,owner_user_id,repository_id,update_id,version_id)
      SELECT $1,source_repository,org_id,owner_user_id,repository_id,update_id,version_id
        FROM cloud_workspace_environment_current_pins WHERE workspace_id=$2 ON CONFLICT DO NOTHING`, [claimed.id, f.workspace.id]);
    expect.soft(await env.reload(claimed, [])).toHaveLength(0);
    expect(await env.reload(f.workspace, [])).toHaveLength(1);
    const body = { known: [], waitMs: 0 };
    const small = await f.worker("environment-reload", body, { boot, token, features });
    const streamed = await f.app.request("/v2/cloud/worker/environment-reload", { method: "POST", body: JSON.stringify(body),
      headers: { authorization: "Bearer " + token, "x-zeros-worker-boot": boot, "x-zeros-worker-features": features, "content-type": "application/json" } });
    for (const response of [small, streamed]) {
      expect(response.status).toBe(200);
      expect.soft((await response.json()).updates).toHaveLength(0);
    }
  });
});
