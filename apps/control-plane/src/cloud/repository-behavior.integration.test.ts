import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { configureCloudPersonal } from "../db-context.js";
import { HttpError } from "../authz.js";
import { resetMigratedTestDatabase } from "../test-database.js";
import { repositoryBehaviorRoutes } from "./repository-behavior.js";

describe.skipIf(!process.env.TEST_DATABASE_URL)("repository behavior HTTP persistence", () => {
  let pool: pg.Pool;
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await resetMigratedTestDatabase(pool);
  });
  afterAll(async () => { await pool.end(); });
  it("isolates the owner and immutable repository, merges edits, and clears a saved model", async () => {
    const owner = randomUUID(), member = randomUUID(), org = randomUUID();
    for (const id of [owner, member]) await pool.query("INSERT INTO users(id,email,display_name) VALUES($1,$2,'Fixture')", [id, `${id}@example.test`]);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Fixture',$3,false,true)", [org, org, owner]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'member')", [org, owner, member]);
    let user = owner;
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("user", { id: user } as never); await next(); });
    app.onError((error, c) => error instanceof HttpError ? c.json({ error: error.code }, error.status) : c.json({ error: "internal" }, 500));
    app.route("/", repositoryBehaviorRoutes(pool, async () => ({ repositoryId: "31", assertReadable: async () => {}, assertCurrent: async () => {} })));
    const path = `/v1/cloud-v2/organizations/${org}/repository-behavior?repository=fixtures/repo`;
    const patch = (changes: unknown, repositoryId = "31") => app.request(path, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ repositoryId, changes }) });
    expect((await patch({ run: "former override" })).status).toBe(422);
    expect((await patch({ run_mode: "nonconcurrent" })).status).toBe(422);
    expect((await patch({ archive_on_merge: true }, "32")).status).toBe(422);
    expect((await patch({ archive_on_merge: true, review: "saved-model" })).status).toBe(200);
    await pool.query("UPDATE cloud_repository_behavior SET settings=settings || $1::jsonb WHERE org_id=$2 AND owner_user_id=$3",
      [JSON.stringify({ run: "former override" }), org, owner]);
    expect(await (await app.request(path)).json()).toEqual({ repositoryId: "31", settings: { archive_on_merge: true, review: "saved-model" } });
    expect(await (await patch({ review: null })).json()).toEqual({ repositoryId: "31", settings: { archive_on_merge: true } });
    const prompts = (body: unknown) => app.request(path, { method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ repositoryId: "31", prompts: body }) });
    expect((await prompts({ create_pr: "" })).status).toBe(422);
    expect((await prompts({ general: "Not a cloud action prompt" })).status).toBe(422);
    expect((await prompts({ create_pr: "x".repeat(2001) })).status).toBe(422);
    expect((await app.request(path, { method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ repositoryId: "31" }) })).status).toBe(422);
    const promptRows = async () => (await pool.query("SELECT count(*)::int AS n FROM cloud_repository_behavior WHERE prompts <> '{}'::jsonb")).rows[0].n;
    expect(await (await prompts({ create_pr: "  Start titles with JIRA-1  ", code_review: "Check tests." })).json()).toEqual({
      repositoryId: "31", settings: { archive_on_merge: true }, prompts: { create_pr: "Start titles with JIRA-1", code_review: "Check tests." } });
    expect(await promptRows()).toBe(1);
    expect(await (await prompts({ code_review: null })).json()).toEqual({
      repositoryId: "31", settings: { archive_on_merge: true }, prompts: { create_pr: "Start titles with JIRA-1" } });
    expect(await (await app.request(path)).json()).toEqual({
      repositoryId: "31", settings: { archive_on_merge: true }, prompts: { create_pr: "Start titles with JIRA-1" } });
    expect(await (await prompts({ create_pr: null })).json()).toEqual({ repositoryId: "31", settings: { archive_on_merge: true } });
    user = member;
    expect(await (await app.request(path)).json()).toEqual({ repositoryId: "31", settings: {} });
    const personal = randomUUID();
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES ($1,$2,'Personal',$3,true,false)", [personal, personal, owner]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES ($1,$2,'owner')", [personal, owner]);
    await pool.query("INSERT INTO account_entitlements(user_id,plan,status,cloud_workspaces_allowed,source) VALUES ($1,'pro','active',true,'operator')", [owner]);
    configureCloudPersonal(pool, true);
    const personalPath = path.replace(org, personal);
    expect((await app.request(personalPath)).status).toBe(404);
    user = owner;
    expect(await (await app.request(personalPath)).json()).toEqual({ repositoryId: "31", settings: {} });
    expect((await app.request(personalPath, { method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ repositoryId: "31", changes: { auto_run_after_setup: true, review: "personal-choice" } }) })).status).toBe(200);
    expect(await (await app.request(path)).json()).toEqual({ repositoryId: "31", settings: { archive_on_merge: true } });
    expect(await (await app.request(personalPath)).json()).toMatchObject({ settings: { review: "personal-choice", auto_run_after_setup: true } });
    configureCloudPersonal(pool, false);
    expect((await app.request(personalPath)).status).toBe(404);
  });

  it("saves the review effort and Fast, shown only to a desktop that asks for them", async () => {
    const owner = randomUUID(), org = randomUUID();
    await pool.query("INSERT INTO users(id,email,display_name) VALUES($1,$2,'Fixture')", [owner, `${owner}@example.test`]);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Fixture',$3,false,true)", [org, org, owner]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [org, owner]);
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("user", { id: owner } as never); await next(); });
    app.onError((error, c) => error instanceof HttpError ? c.json({ error: error.code }, error.status) : c.json({ error: "internal" }, 500));
    app.route("/", repositoryBehaviorRoutes(pool, async () => ({ repositoryId: "41", assertReadable: async () => {}, assertCurrent: async () => {} })));
    const older = `/v1/cloud-v2/organizations/${org}/repository-behavior?repository=fixtures/repo`, current = `${older}&fields=review-effort`;
    const patch = (changes: unknown) => app.request(current, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ repositoryId: "41", changes }) });
    expect((await patch({ review_effort: "Very High" })).status).toBe(422);
    expect(await (await patch({ review: "gpt-5.6-terra", review_effort: "high", review_fast: true })).json())
      .toEqual({ repositoryId: "41", settings: { review: "gpt-5.6-terra", review_effort: "high", review_fast: true } });
    expect(await (await app.request(older)).json()).toEqual({ repositoryId: "41", settings: { review: "gpt-5.6-terra" } });
    expect(await (await patch({ review_effort: null, review_fast: null })).json())
      .toEqual({ repositoryId: "41", settings: { review: "gpt-5.6-terra" } });
  });

  it("saves run actions and shows them only to a desktop that asks for them", async () => {
    const owner = randomUUID(), org = randomUUID();
    await pool.query("INSERT INTO users(id,email,display_name) VALUES($1,$2,'Fixture')", [owner, `${owner}@example.test`]);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Fixture',$3,false,true)", [org, org, owner]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [org, owner]);
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("user", { id: owner } as never); await next(); });
    app.onError((error, c) => error instanceof HttpError ? c.json({ error: error.code }, error.status) : c.json({ error: "internal" }, 500));
    app.route("/", repositoryBehaviorRoutes(pool, async () => ({ repositoryId: "41", assertReadable: async () => {}, assertCurrent: async () => {} })));
    const older = `/v1/cloud-v2/organizations/${org}/repository-behavior?repository=fixtures/repo`, current = `${older}&fields=review-effort,run-actions`;
    const patch = (changes: unknown) => app.request(current, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ repositoryId: "41", changes }) });
    const dev = { id: "dev", name: "Dev", command: "pnpm dev", default: true };
    expect((await patch({ run_actions: [{ ...dev, env: { TOKEN: "x" } }] })).status).toBe(422);
    expect((await patch({ run_actions: [{ ...dev, command: " " }] })).status).toBe(422);
    expect(await (await patch({ archive_on_merge: true, run_actions: [dev] })).json())
      .toEqual({ repositoryId: "41", settings: { archive_on_merge: true, run_actions: [dev] } });
    expect(await (await app.request(older)).json()).toEqual({ repositoryId: "41", settings: { archive_on_merge: true } });
    expect(await (await patch({ run_actions: null })).json()).toEqual({ repositoryId: "41", settings: { archive_on_merge: true } });
  });
});
