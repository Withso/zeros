import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { executionFixture, type ExecutionFixture } from "./test-fixture.js";
import type { ExecutionContext } from "./store.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("Dev preview commit author", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 10, statement_timeout: 5000 }); });
  afterEach(async () => {
    await f?.close();
    await f?.cp.routes.teamSharing?.signals.close();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
  afterAll(() => pool.end());

  async function setup(deploymentChannel: "development" | "alpha" | "production", preview: boolean) {
    f = await executionFixture(pool, { deploymentChannel, ...(preview && { preview: { promptDelivery: true } }) });
    f.setActorCommits(true);
    const scope = { userId: f.viewer.id, organizationId: f.organizationId };
    const context = { workspace_id: f.workspace.id, org_id: scope.organizationId, user_id: scope.userId,
      kind: "client", operation: "git.commit" } as ExecutionContext;
    const author = async () => (await f.cp.execution.deps.material(context, async () => {})).gitIdentity;
    const removeCredential = async () => {
      await pool.query("DELETE FROM cloud_github_selections WHERE owner_user_id=$1", [f.viewer.id]);
    };
    await pool.query(`INSERT INTO github_authorizations(owner_user_id,app_variant,github_user_id,github_login)
      VALUES ($1,'github.com','34','fixture-b')`, [f.viewer.id]);
    return { author, context, scope, removeCredential };
  }

  it("uses only the acting member's verified GitHub id and login without granting GitHub access", async () => {
    const { author, context, scope, removeCredential } = await setup("development", true);
    expect(await author()).toEqual({ name: "fixture", email: "12+fixture@users.noreply.github.com" });
    await pool.query("UPDATE cloud_github_selections SET selected_method=NULL WHERE owner_user_id=$1", [f.viewer.id]);
    expect(await author()).toBeNull();
    await removeCredential();
    expect(await author()).toEqual({ name: "fixture-b", email: "34+fixture-b@users.noreply.github.com" });
    expect(await f.github.connections.store.selectedIdentity(scope)).toBeNull();
    expect(await f.github.connections.store.status(scope)).toMatchObject({ selectedMethod: null,
      methods: { pat: { configured: false }, "github-app": { configured: false } } });
    const token = f.cp.execution.deps.githubToken!({ ...context, operation: "git.push" }, async () => {}, "git");
    expect(await token.then(() => "issued", error => error.code)).toBe("github_connection_required");
    f.setActorCommits(false);
    expect(await author()).toEqual({ name: "fixture-b", email: "34+fixture-b@users.noreply.github.com" });
    f.setActorCommits(true);
    await pool.query("DELETE FROM github_authorizations WHERE owner_user_id=$1", [f.viewer.id]);
    expect(await author()).toBeNull();
  });

  it("uses the creator's profile for the worker with actor commits off, keeping the teammate's identity separate", async () => {
    const { author, removeCredential } = await setup("development", true);
    await f.login();
    await f.activate();
    await removeCredential();
    await pool.query("DELETE FROM cloud_github_selections WHERE owner_user_id=$1", [f.creator.id]);
    await pool.query(`INSERT INTO github_authorizations(owner_user_id,app_variant,github_user_id,github_login)
      VALUES ($1,'github.com','56','creator')`, [f.creator.id]);
    f.setActorCommits(false);
    const reply = await f.hello(f.features + ",creator-commit-identity-v1");
    expect(reply.status).toBe(200);
    const { gitIdentitySource, gitIdentity } = (await reply.json()).config;
    expect(gitIdentitySource).toBe("creator");
    expect(gitIdentity).toEqual({ name: "creator", email: "56+creator@users.noreply.github.com" });
    expect(await author()).toEqual({ name: "fixture-b", email: "34+fixture-b@users.noreply.github.com" });
  });

  it("keeps membership checks when no credential is stored", async () => {
    const { author, removeCredential } = await setup("development", true);
    await removeCredential();
    await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.viewer.id]);
    await expect(author()).rejects.toMatchObject({ status: 404, code: "not_found" });
  });

  it.each(["alpha", "production", "development"] as const)("does not trust a preview setting in %s", async channel => {
    vi.stubEnv("ZEROS_DEV_ENVIRONMENT", "preview");
    const { author, removeCredential } = await setup(channel, false);
    await removeCredential();
    expect(await author()).toBeNull();
  });
});
